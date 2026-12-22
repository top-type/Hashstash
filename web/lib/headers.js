// Browser header chain. The genesis identity and difficulty rules come with the
// wallet. A server supplies bytes, never a checkpoint, work score or trusted tip.
import { fromHex, toHex, sha256d } from './hashstash.js';

export const MAINNET = Object.freeze({
  chainId: '78399ee3d304e5aaa3d006613de154945c98ea635d696b4e5bbc505e934507a7',
  genesisTime: 1797742532,
  initialBits: 0x1a021344,
  easiestBits: 0x1d00ffff,
  targetSpacing: 60,
  asertHalflife: 21600,
  maxFutureTime: 7200,
});

const PAGE = 2000;
const SIZE = 80;
const blockWork = (target) => (1n << 256n) / (target + 1n);
const display = (hash) => toHex(hash.slice().reverse());

// Match Chain.displaces in src/chain.js. A direct extension always clears
// this margin because its lead includes at least its entire last block.
function displaces(candidate, current) {
  const lighter = candidate.blockWork < current.blockWork ? candidate.blockWork : current.blockWork;
  return candidate.work - current.work > lighter / 2n;
}

// Compact targets and integer ASERT use exactly the rounding in src/pow.js.
// Decode only locally calculated bits. A remote header must match them exactly.
function targetOf(bits) {
  const exponent = bits >>> 24;
  return BigInt(bits & 0x7fffff) << BigInt(8 * (exponent - 3));
}

function compact(target) {
  let size = Math.ceil(target.toString(16).length / 2);
  let word = Number(target >> BigInt(8 * (size - 3)));
  if (word & 0x800000) {
    word >>>= 8;
    size++;
  }
  return (size * 0x1000000) + word;
}

function nextBits(tip, params) {
  if (!tip.height) return params.initialBits;
  const delta = BigInt(tip.time - tip.anchorTime - tip.scheduled) << 16n;
  const half = BigInt(params.asertHalflife);
  // Round down, including when ahead of schedule.
  const exponent = delta / half - (delta % half < 0n ? 1n : 0n);
  const shifts = exponent >> 16n;
  if (shifts > 256n) return params.easiestBits;
  const f = exponent & 65535n;
  const factor = 65536n + ((195766423245049n * f + 971821376n * f * f + 5127n * f * f * f + (1n << 47n)) >> 48n);
  const target = (targetOf(params.initialBits) * factor << shifts) >> 16n;
  const limit = targetOf(params.easiestBits);
  return compact(target > limit ? limit : target || 1n);
}

// Like the full node we keep the bottom 192 bits of the parent's little-endian
// hash. The remaining eight bytes in that field must be zero.
function links(header, parent) {
  for (let i = 0; i < 32; i++) {
    if (header[i + 4] !== (i < 24 ? parent.digest[i] : 0)) return false;
  }
  return true;
}

function checked(bytes, parent, params, now) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const blockTime = view.getUint32(0, true) & 0x1fff;
  const time = view.getUint32(68, true);
  const bits = view.getUint32(72, true);
  if (!links(bytes, parent)) throw new Error('Header has the wrong parent.');
  if (!blockTime) throw new Error('Header states no block time.');
  if (time <= parent.median || time > now + params.maxFutureTime) throw new Error('Invalid header timestamp.');
  if (bits !== nextBits(parent, params)) throw new Error('Header has the wrong difficulty.');
  const digest = sha256d(bytes);
  const target = targetOf(bits);
  if (BigInt('0x' + display(digest)) > target) throw new Error('Invalid header proof of work.');
  const times = parent.times.slice(-10);
  times.push(time);
  const median = times.slice().sort((a, b) => a - b)[Math.floor(times.length / 2)];
  const earned = blockWork(target);
  return {
    digest, time, times, median, blockTime,
    height: parent.height + 1,
    anchorTime: parent.height ? parent.anchorTime : time,
    scheduled: parent.height ? parent.scheduled + blockTime : 0,
    work: parent.work + earned,
    blockWork: earned,
    elapsed: Math.max(0, median - parent.median),
  };
}

// Keep raw bytes in pages, with a running verification state only at each
// page boundary. Forks share unchanged pages. A failed download cannot modify
// the verified branch, even if several pages have already been checked.
function append(pages, parent, bytes, params, now) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length % SIZE ||
      (parent.height % PAGE) + bytes.length / SIZE > PAGE) throw new Error('Malformed header page.');
  let end = parent;
  for (let i = 0; i < bytes.length; i += SIZE) end = checked(bytes.subarray(i, i + SIZE), end, params, now);
  if (parent.height % PAGE) {
    const prev = pages.pop().bytes;
    const joined = new Uint8Array(prev.length + bytes.length);
    joined.set(prev);
    joined.set(bytes, prev.length);
    bytes = joined;
  }
  pages.push({ bytes, end });
  return end;
}

async function fetchHeaders(peer, from, count) {
  const data = await peer.request(`headers?from=${from}&limit=${count}`);
  if (data.chainId !== peer.chainId || data.from !== from || typeof data.headers !== 'string' ||
      data.headers.length !== count * SIZE * 2) throw new Error('Incomplete or unrelated header reply.');
  return fromHex(data.headers);
}

// A fork may start before the last cached page. Find the last common complete
// page. The subsequent parent checks establish continuity even if a server's
// answers change during the search.
async function sharedPages(pages, height, peer) {
  let low = 0;
  let high = Math.floor(Math.min(height, peer.height) / PAGE);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const head = await fetchHeaders(peer, mid * PAGE, 1);
    if (display(sha256d(head)) === display(pages[mid - 1].end.digest)) low = mid;
    else high = mid - 1;
  }
  return low;
}

// The database is only a download cache. Replay every cached byte through the
// same verifier as the network and never persist a server-supplied work score.
async function headerStore(chainId) {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('hashstash-headers-' + chainId, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('pages');
    req.onblocked = req.onerror = reject;
    req.onsuccess = () => resolve(req.result);
  });
  db.onversionchange = () => db.close();
  return {
    read: (index) => new Promise((resolve, reject) => {
      const req = db.transaction('pages').objectStore('pages').get(index);
      req.onsuccess = () => resolve(req.result);
      req.onerror = reject;
    }),
    replace: (start, pages) => new Promise((resolve, reject) => {
      const tx = db.transaction('pages', 'readwrite');
      tx.oncomplete = resolve;
      tx.onabort = reject;
      const store = tx.objectStore('pages');
      store.delete(IDBKeyRange.lowerBound(start));
      for (let i = start; i < pages.length; i++) store.put(pages[i].bytes, i);
    }),
  };
}

export class HeaderChain {
  constructor({ params = MAINNET, cache = true, clock = () => Math.floor(Date.now() / 1000), progress } = {}) {
    this.progress = progress;
    this.params = params;
    this.clock = clock;
    this.cache = cache;
    this.pages = [];
    this.genesis = {
      height: 0, digest: fromHex(params.chainId, 32).reverse(), work: 0n, blockWork: 0n,
      time: params.genesisTime, times: [params.genesisTime], median: params.genesisTime, blockTime: 0, elapsed: 0,
    };
  }

  get tip() {
    return this.pages.at(-1)?.end ?? this.genesis;
  }

  headerAt(height) {
    if (!Number.isSafeInteger(height) || height < 1 || height > this.tip.height) return null;
    const offset = ((height - 1) % PAGE) * SIZE;
    return this.pages[Math.floor((height - 1) / PAGE)].bytes.slice(offset, offset + SIZE);
  }

  hashAt(height) {
    if (height === 0) return this.params.chainId;
    const header = this.headerAt(height);
    return header ? display(sha256d(header)) : null;
  }

  async restore() {
    try {
      if (this.cache === true) this.cache = await headerStore(this.params.chainId);
      while (this.cache) {
        const bytes = await this.cache.read(this.pages.length);
        if (bytes === undefined) break;
        try {
          append(this.pages, this.tip, bytes, this.params, this.clock());
          this.progress?.(this.tip.height);
        } catch {
          // Keep the verified prefix. The next download replaces the bad tail.
          break;
        }
        if (bytes.length < PAGE * SIZE) break;
      }
    } catch {
      // Private browsing or unavailable storage.
      this.cache = null;
    }
  }

  async branch(peer) {
    let end = this.tip;
    const read = () => fetchHeaders(peer, end.height + 1, Math.min(peer.height - end.height, PAGE - end.height % PAGE));
    let next = null;
    if (peer.height > end.height) next = peer.height === end.height + 1 && peer.lastHeader ? peer.lastHeader : await read();
    let pages;
    if (next && links(next, end)) {
      pages = this.pages.slice();
    } else {
      pages = this.pages.slice(0, await sharedPages(this.pages, end.height, peer));
      end = pages.at(-1)?.end ?? this.genesis;
      next = null;
    }
    while (end.height < peer.height) {
      end = append(pages, end, next ?? await read(), this.params, this.clock());
      if (end.height < peer.height) this.progress?.(end.height, peer.height);
      next = null;
    }
    if (display(end.digest) !== peer.tip) throw new Error('Headers do not reach the advertised tip.');
    return { pages, end };
  }

  eligible(peer) {
    return peer.chainId === this.params.chainId && Number.isSafeInteger(peer.height) && peer.height >= 0 &&
      typeof peer.tip === 'string' && /^[0-9a-f]{64}$/.test(peer.tip);
  }

  // New tips may come from different branches. Check that each reporting
  // node actually serves its tip before waiting on a full branch download.
  // For the usual one-block extension this is the only header request.
  async prepare(peer) {
    this.ready ??= this.restore();
    await this.ready;
    if (!peer.height || this.hashAt(peer.height) === peer.tip) return;
    const header = await fetchHeaders(peer, peer.height, 1);
    if (display(sha256d(header)) !== peer.tip) throw new Error('Headers do not reach the advertised tip.');
    peer.lastHeader = header;
  }

  /** Each peer supplies {chainId, height, tip, request(path)}. Keep the
   * first verified branch until a competing branch clears the node's margin. */
  async sync(peers) {
    this.ready ??= this.restore();
    await this.ready;
    const eligible = peers.filter((p) => this.eligible(p));
    if (!eligible.length) throw new Error('No node reported this network.');
    let best = this.pages;
    let end = this.tip;
    const failed = new Set();
    let failure;
    for (const peer of eligible) {
      if ((peer.height === end.height && peer.tip === display(end.digest)) || peer.tip === this.hashAt(peer.height)) continue;
      try {
        const candidate = await this.branch(peer);
        if (displaces(candidate.end, end)) ({ pages: best, end } = candidate);
      } catch (error) {
        failed.add(peer);
        failure = error;
      }
    }
    const hash = display(end.digest);
    const matching = eligible.filter((p) => p.tip === hash && p.height === end.height && !failed.has(p));
    if (!matching.length) throw failure ?? new Error('No node has the selected chain tip.');
    if (best !== this.pages) {
      let from = 0;
      while (from < best.length && best[from] === this.pages[from]) from++;
      this.pages = best;
      if (this.cache) {
        try { await this.cache.replace(from, best); } catch { this.cache = null; }
      }
    }
    const bits = nextBits(end, this.params);
    const target = targetOf(bits);
    return {
      chainId: this.params.chainId, height: end.height, hash, work: end.work, peers: matching,
      header: end.height ? toHex(this.headerAt(end.height)) : null,
      nextBits: bits, reward: blockWork(target),
      difficulty: Number(((0xffffn << 208n) * 1_000_000_000_000n) / target) / 1e12,
      time: end.time, blockWork: end.blockWork, blockTime: end.blockTime, elapsed: end.elapsed,
    };
  }
}
