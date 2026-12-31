import { toHex } from '../lib/hashstash.js';
import { fromPeers } from '../lib/light.js';
import { verifyLeaves } from '../lib/stateproof.js';
import { marginalPrice } from './impact.js';
import { headerSample } from './trends.js';

const WINDOW = 1440;
const MAX_PROOFS = 120;

function sample(height, time, { ratio, spot, round }) {
  // The frozen spot book isn't tradable while the decision is open.
  return Object.freeze({
    height, time,
    spot: round ? null : marginalPrice(spot, ratio),
    pass: round ? marginalPrice(round.pass, ratio) : null,
    fail: round ? marginalPrice(round.fail, ratio) : null,
  });
}

export function createPriceSampler() {
  // Key by the verified block hash so a reorg never reuses the other
  // branch's price. Keep only compact chart points, never proofs.
  const cache = new Map();
  return async (view, length) => {
    if (!Number.isSafeInteger(length) || length < 1 || length > WINDOW) throw new Error('Invalid history length');
    view.requireCurrent();
    const { chain, tip, status } = view;
    if (!tip.height) return [];
    // Align samples to block heights so a new tip doesn't move every point.
    const first = Math.max(1, tip.height - length + 1);
    const step = Math.ceil(Math.min(length, tip.height) / MAX_PROOFS);
    const result = [], missing = [];
    for (let height = Math.ceil(first / step) * step; height < tip.height; height += step) {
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
          return sample(height, headerSample(bytes).time, totals.curve);
        });
      });
      view.requireCurrent();
      missing.forEach(({ hash, index }, i) => {
        result[index] = verified[i];
        cache.set(hash, verified[i]);
      });
    }
    // The snapshot has already verified the tip's globals.
    const latest = sample(tip.height, tip.time, status.curve);
    result.push(latest);
    cache.set(tip.hash, latest);
    while (cache.size > WINDOW) cache.delete(cache.keys().next().value);
    return result;
  };
}
