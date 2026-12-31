import { toHex } from '../lib/hashstash.js';
import { fromPeers } from '../lib/light.js';
import { verifyLeaves } from '../lib/stateproof.js';
import { marginalPrice } from './impact.js';

const MAX_PROOFS = 120;
const MAX_CACHED = 12 * MAX_PROOFS;
const DAYS = { '1d': 1, '1w': 7, '1m': 30, '1y': 365 };

function timestamp(header) {
  return new DataView(header.buffer, header.byteOffset, 80).getUint32(68, true);
}

// A span is the contiguous suffix of confirmed blocks dated at or after
// the cutoff. The last verified header, not the browser clock, anchors it.
export function priceRange(view, span) {
  view.requireCurrent();
  const { tip, chain } = view;
  const last = tip.height;
  if (span === 'all') return { first: last ? 1 : 0, last };
  if (!Object.hasOwn(DAYS, span)) throw new Error('Invalid history span');
  const cutoff = tip.time - DAYS[span] * 86400;

  // Individual timestamps can go backwards. The median of eleven cannot:
  // each new timestamp must exceed the previous median. Binary search the
  // full windows, then check the handful of blocks at the boundary directly.
  let low = 11, first = last;
  const timeAt = height => timestamp(chain.headerAt(height));
  while (low < first) {
    const mid = low + Math.floor((first - low) / 2);
    const times = Array.from({ length: 11 }, (_, i) => timeAt(mid - i));
    if (times.sort((a, b) => a - b)[5] < cutoff) low = mid + 1;
    else first = mid;
  }
  while (first > 1 && timeAt(first - 1) >= cutoff) first--;
  return { first, last };
}

// Reserve both endpoints. The tip, if requested, needs no proof. Align
// interior points to absolute heights so a moving window reuses the cache.
function sampleHeights(first, last, top) {
  if (first === last) return [first];
  const slots = MAX_PROOFS - (last === top ? 1 : 2);
  const step = Math.max(1, Math.ceil((last - first - 1) / slots));
  const heights = [first];
  for (let h = (Math.floor(first / step) + 1) * step; h < last; h += step) heights.push(h);
  heights.push(last);
  return heights;
}

function sample(height, time, { ratio, spot, round }) {
  // The frozen spot book isn't tradable while the decision is open.
  return Object.freeze({
    height, time,
    spot: round ? null : marginalPrice(spot, ratio),
    pass: round ? marginalPrice(round.pass, ratio) : null,
    fail: round ? marginalPrice(round.fail, ratio) : null,
  });
}

function priced(point) {
  return point.spot !== null || point.pass !== null || point.fail !== null;
}

export function createPriceSampler() {
  // Key by the verified block hash so a reorg never reuses the other
  // branch's price. Keep only compact chart points, never proofs.
  const cache = new Map();
  async function read(view, first, last) {
    view.requireCurrent();
    const { chain, tip, status } = view;
    if (!tip.height) return [];
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) ||
        first < 1 || first > last || last > tip.height) throw new Error('Invalid history range');
    const result = [], missing = [];
    for (const height of sampleHeights(first, last, tip.height)) {
      if (height === tip.height) break;
      const hash = chain.hashAt(height);
      if (!cache.has(hash)) missing.push({ height, hash, index: result.length });
      result.push(cache.get(hash));
    }
    if (missing.length) {
      const path = 'pricehistory?heights=' + missing.map(b => b.height).join(',');
      const verified = await fromPeers(view.peers, async peer => {
        const data = await peer.request(path);
        view.requireCurrent();
        if (!Array.isArray(data?.proofs) || data.proofs.length !== missing.length) {
          throw new Error('Invalid price history');
        }
        return missing.map(({ height, hash }, i) => {
          const bytes = chain.headerAt(height);
          const block = { height, hash, header: toHex(bytes) };
          const totals = verifyLeaves(data.proofs[i], block, ['g']).get('g');
          return sample(height, timestamp(bytes), totals.curve);
        });
      });
      view.requireCurrent();
      missing.forEach(({ hash, index }, i) => {
        result[index] = verified[i];
        cache.set(hash, verified[i]);
      });
    }
    // The snapshot has already verified the tip's globals.
    if (last === tip.height) {
      const latest = sample(tip.height, tip.time, status.curve);
      result.push(latest);
      cache.set(tip.hash, latest);
    }
    while (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value);
    return result;
  }

  // A complete redemption can leave a later block without a price. Check
  // the opening blocks in order, rather than binary-searching supply or
  // assuming the first nonempty sample is the first price. A verified
  // block hash pins the entire prefix, even after the point cache rotates.
  let opening;
  return async (view, first, last) => {
    const points = await read(view, first, last);
    view.requireCurrent();
    if (!points.length) return points;
    const { chain } = view;
    if (opening && chain.hashAt(opening.height) !== opening.hash) opening = null;
    if (first === 1 && !opening?.price) {
      const end = points.find(priced)?.height ?? last;
      let start = (opening?.height ?? 0) + 1;
      while (start <= end) {
        const stop = Math.min(end, start + MAX_PROOFS - 1);
        const page = points.length === last ? points : await read(view, start, stop);
        view.requireCurrent();
        const price = page.find(priced);
        const height = price?.height ?? stop;
        opening = { height, hash: chain.hashAt(height), price };
        if (price) break;
        start = stop + 1;
      }
    }
    const price = opening?.price;
    if (price && first < price.height && price.height < last) {
      const at = points.findIndex(p => p.height >= price.height);
      if (points[at].height !== price.height) points.splice(at, 0, price);
    }
    return points;
  };
}
