// The browser trusts its network parameters and verifies a chain of headers.
// Servers locate records. They never supply the confirmed balance, signing
// counters, rates, proposal terms or order totals used in a transaction.
import { HeaderChain } from './headers.js';
import { NETWORK, emptyTotals, walletStatus, proposalView } from './wallet-state.js';
import { decodeAddress, encodeAddress, txId } from './hashstash.js';
import { verifyLeaves, TipChanged } from './stateproof.js';
import { project, receipt, signedTransaction } from './transactions.js';
import { projectCurve } from './curve-flow.js';

export const PUBLIC_NODES = ['https://hashstash.org', 'https://45.76.33.157'];

export function nodeOrigins(text) {
  const origins = new Set();
  for (const value of text.trim().split(/\s+/).filter(Boolean)) {
    const url = new URL(value);
    const local = ['localhost', '127.0.0.1'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
        url.username || url.password || url.search || url.hash || !['/', '/api', '/api/'].includes(url.pathname)) {
      throw new Error('Enter a node origin such as https://hashstash.org or http://127.0.0.1:8442');
    }
    origins.add(url.origin);
  }
  if (!origins.size) throw new Error('Enter at least one node');
  return [...origins];
}

async function request(origin, path, body, signal) {
  const method = body ? 'POST' : 'GET';
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => controller.abort(), path === 'status' ? 4000 : 12000);
  try {
    const r = await fetch(origin + '/api/' + path, {
      method, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', signal: controller.signal,
      ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const data = await r.json();
    if (!r.ok) throw Object.assign(new Error(data.error || 'Node request failed'), { status: r.status });
    return data;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

const PEER_GRACE_MS = 200;

async function withinGrace(pending) {
  let timer;
  const grace = new Promise(resolve => { timer = setTimeout(resolve, PEER_GRACE_MS); });
  try { await Promise.race([pending, grace]); }
  finally { clearTimeout(timer); }
}

// Prefer one server for reads, especially those that disclose an address.
// If it stalls, let the next matching server try. Only a verified result
// can win. Writes never use this helper.
export async function fromPeers(peers, read, discoveries = []) {
  if (peers.length === 1 && !discoveries.length) return read(peers[0]);
  if (!peers.length) throw new Error('No node has the verified tip');
  const controller = new AbortController();
  const { signal } = controller;
  let next = 0;
  let pending = 0;
  let discovering = discoveries.length;
  let timer;
  let deadline;
  let failure;
  try {
    return await new Promise((resolve, reject) => {
      // Discovery only appends eligible peers. A late arrival may join an
      // unresolved read once the previous node has had its head start.
      function discovered() {
        discovering--;
        if (timer === undefined) start();
      }
      for (const check of discoveries) check.then(discovered, discovered);
      async function start() {
        if (signal.aborted) return;
        clearTimeout(timer);
        timer = undefined;
        if (next === peers.length) {
          if (pending) return;
          if (!discovering) reject(failure);
          // A failed read should not wait for the full status timeout.
          else deadline ??= setTimeout(() => reject(failure), PEER_GRACE_MS);
          return;
        }
        clearTimeout(deadline);
        deadline = undefined;
        const peer = peers[next++];
        pending++;
        if (next < peers.length || discovering) timer = setTimeout(start, PEER_GRACE_MS);
        try {
          resolve(await read({ origin: peer.origin, request: (path) => peer.request(path, undefined, signal) }));
        } catch (error) {
          if (signal.aborted) return;
          if (!failure || error instanceof TipChanged) failure = error;
          pending--;
          start();
        }
      }
      start();
    });
  } finally {
    clearTimeout(timer);
    clearTimeout(deadline);
    controller.abort();
  }
}

async function retryTip(read) {
  try { return await read(); }
  catch (error) {
    if (!(error instanceof TipChanged)) throw error;
    return read();
  }
}

// A response cannot swap the account or proposal between pages. All proofs in
// this view, even if served by different peers, must lead to one exact header.
class View {
  constructor(chain, tip, params, proofs, late) {
    this.chain = chain;
    this.tip = { ...tip, chainId: params.chainId };
    this.params = params;
    this.peers = tip.peers;
    const indexed = peer => {
      const index = peer.info.fullIndex;
      return peer.chainId === params.chainId && peer.height === tip.height && peer.tip === tip.hash &&
        index?.enabled === true && index.ready === true && index.height === tip.height;
    };
    // A prepared peer arriving after sync may serve the history of this exact
    // tip. Never add it to the snapshot's proof, signing or broadcast peers.
    this.indexPeers = this.peers.filter(indexed);
    this.indexReady = new Promise(resolve => {
      if (this.indexPeers.length) resolve(true);
      this.indexChecks = late.map(async poll => {
        const peer = await poll;
        if (!indexed(peer)) return;
        this.indexPeers.push(peer);
        resolve(true);
      });
      Promise.allSettled(this.indexChecks).then(() => {
        this.indexChecks = [];
        resolve(false);
      });
    });
    this.proofs = proofs;
  }

  async leaves(keys) {
    const names = [...new Set(keys)];
    const values = new Map();
    const missing = names.filter((key) => !this.proofs.has(key));
    // Decode account data with the matching global state.
    if (missing.some((name) => name.startsWith('a'))) {
      const i = missing.indexOf('g');
      if (i !== -1) missing.splice(i, 1);
      missing.unshift('g');
    }
    for (let i = 0; i < missing.length; i += 50) {
      const page = missing.slice(i, i + 50);
      const { result, proof } = await fromPeers(this.peers, async (peer) => {
        const proof = await peer.request('stateproof?keys=' + page.join(','));
        const verified = verifyLeaves(proof, this.tip, page);
        return { result: verified, proof };
      });
      // Only the winning response can populate this view's cache.
      if (page.includes('g') && !this.proofs.has('g')) {
        this.proofs.set('root', proof.stateRoot);
      }
      for (const [name, value] of result) {
        values.set(name, value);
        // Bound the cache to this tip. Do not retain watched addresses or
        // arbitrarily many order, backing or candidate records.
        if (name === 'g' || name === 'p' || name === 'c' + this.proofs.get('g')?.lead?.id) this.proofs.set(name, value);
      }
    }
    for (const key of names) if (!values.has(key)) values.set(key, this.proofs.get(key));
    return values;
  }

  async load() {
    const { tip, params } = this;
    if (tip.height === 0) {
      // No coinbase exists yet. The pinned genesis has no accounts or markets.
      this.proofs.set('g', emptyTotals());
      this.proofs.set('p', null);
    }
    const leaves = await this.leaves(['g', 'p']);
    this.active = leaves.get('p');
    const totals = leaves.get('g');
    // Curve totals commit the complete candidate list under this header.
    this.ids = totals.candidateIds;
    const leader = totals.lead && await this.candidate(totals.lead.id);
    const verified = walletStatus(params, tip, totals, this.active, leader, this.ids.length);
    verified.nextBlock.curve = projectCurve(totals, this.active, tip.elapsed, verified.governance.longestGap);
    // These operational figures have no bearing on balances or signing.
    const info = this.peers[0].info;
    this.status = { ...verified, peers: info.peers, mempool: info.mempool, mining: info.mining,
      sync: info.sync, stateRoot: this.proofs.get('root') ?? null, sources: this.peers.map((p) => p.origin) };
    return this;
  }

  async candidate(id) {
    if (!this.tip.height || !Number.isSafeInteger(id) || id < 1 || id > 0xffffffff) return null;
    const key = 'c' + id;
    return (await this.leaves([key])).get(key);
  }

  async account(address, recipient) {
    const id = decodeAddress(address);
    if (!this.tip.height) {
      return project({ address, exists: false, hashes: 0n, stash: 0n, nonce: 0, born: null, size: 0,
        memo: null, memoBytes: 0, locked: [], backing: [] }, this.status);
    }
    const backingKey = (n) => 'b' + n + ':' + id;
    // During transfer review, prove both the sender's identity and the
    // presence or absence of the destination against the very same header.
    const keys = ['g', 'a' + id, 'o' + id];
    if (recipient !== undefined) keys.push('a' + recipient);
    const values = await this.leaves([...keys, ...this.ids.map(backingKey)]);
    const record = values.get('a' + id);
    const order = values.get('o' + id);
    const locked = order ? [{ ...order, proposal: this.active.id }] : [];
    const backing = this.ids.flatMap((proposal) => {
      const hashes = values.get(backingKey(proposal));
      return hashes ? [{ proposal, hashes }] : [];
    });
    const account = { ...record, locked, backing };
    if (recipient !== undefined) account.recipient = { id: recipient, exists: values.get('a' + recipient).exists };
    if (!record.exists) return project(account, this.status);
    return fromPeers(this.peers, async (peer) => {
      const result = await peer.request('pending/' + address);
      if (!Array.isArray(result.transactions)) throw new Error('Invalid waiting transactions');
      // Pending swaps depend on the eventual execution order. Keep the proven
      // balance visible, but never sign a second request against a guessed fill.
      const projected = project(account, this.status);
      return { ...projected, waiting: result.transactions.length };
    });
  }

  // Check status and identity before preparing the request and again immediately
  // before broadcasting. An old, correctly signed proposal can already be closed.
  async signing(address, tx) {
    if (tx.type === 'transfer' && Object.hasOwn(tx, 'expiry')) {
      if (!Number.isSafeInteger(tx.expiry) || tx.expiry < 1) throw new Error('Invalid transfer expiry');
      if (tx.expiry <= this.tip.height) throw new Error('The transfer has expired');
    }
    const account = await this.account(address, tx.type === 'transfer' ? tx.to : undefined);
    let proposalHex;
    if (tx.type === 'back') {
      const c = await this.candidate(tx.proposal);
      if (!c || c.key !== tx.key) throw new Error('This proposal is no longer competing');
      proposalHex = c.proposalHex;
    }
    if (tx.type === 'propose' && this.active) throw new Error('A proposal is already under consideration');
    if (account.waiting) throw new Error('Wait for your pending transaction to confirm');
    if (!['transfer', 'back', 'buyback', 'setmemo', 'swap', 'propose'].includes(tx.type) || (tx.type === 'propose' && (!tx.policy || 'mint' in tx || 'steps' in tx))) throw new Error('Use a curve transaction');
    if (tx.type === 'swap') {
      if (tx.expiry <= this.tip.height) throw new Error('The swap has expired');
      const decision = this.status.nextBlock.curve?.round ? this.active : null;
      if (tx.market === 'spot' ? decision : (!decision || decision.id !== tx.proposal || decision.key !== tx.key)) {
        throw new Error('The market changed. Review a new quote');
      }
      proposalHex = decision?.proposalHex;
    }
    this.requireCurrent();
    return { status: this.status, account, proposalHex };
  }

  requireCurrent() {
    if (this.tip.height !== this.chain.tip.height || this.chain.hashAt(this.tip.height) !== this.tip.hash) {
      throw new TipChanged('A new block arrived. Review the transaction again');
    }
  }

  async broadcast(hex) {
    this.requireCurrent();
    const { id } = signedTransaction(hex, this.params.chainId);
    const attempts = this.peers.map(async (peer) => {
      const result = await peer.request('tx', { hex });
      if (result.id !== id) throw new Error('Node returned the wrong transaction ID');
      return { id };
    });
    try { return await Promise.any(attempts); }
    catch (e) { throw e.errors?.find((x) => x.status) ?? e.errors?.[0] ?? e; }
  }

  async competing(query) {
    if (!this.ids.length) return [];
    const offset = Number(query.get('offset') || 0);
    const limit = Number(query.get('limit') || 50);
    const leader = this.status.governance.leader.proposal;
    // Sort the proven candidates before paging. A server-supplied page
    // cannot omit a candidate or repeat one across page boundaries.
    const values = await this.leaves(this.ids.map(id => 'c' + id));
    const candidates = this.ids.map(id => values.get('c' + id));
    if (candidates.some(p => !p)) throw new Error('Missing verified candidate');
    candidates.sort((a, b) => a.backed !== b.backed ? (a.backed > b.backed ? -1 : 1)
      : a.id === leader ? -1 : b.id === leader ? 1 : a.id - b.id);
    return candidates.slice(offset, offset + limit).map(p => proposalView(p, this.status.governance));
  }

  async proposal(id) {
    const active = this.active?.id === id;
    const live = active ? this.active : await this.candidate(id);
    if (active) return proposalView(live, this.status.governance, this.status.curve);
    const info = await this.read('proposal/' + id);
    if (!live) {
      if (['open', 'competing'].includes(info.status)) throw new TipChanged('Proposal status disagrees with the ledger');
      return info; // Historical data, never used for orders.
    }
    const p = proposalView(live, this.status.governance);
    const ids = [...new Set(info.backers.map((x) => decodeAddress(x.address)))];
    const key = (who) => 'b' + id + ':' + who;
    const verified = await this.leaves(ids.map(key));
    p.backers = ids.map((who) => {
      const amount = verified.get(key(who));
      if (!amount) throw new Error('Unconfirmed backing');
      return { address: encodeAddress(who), amount };
    });
    return p;
  }

  // Choose a node for an entire lookup, including its receipts. A recent-only
  // node cannot tell us that an old transaction is missing from a full index.
  async indexed(path, origin, read) {
    // Only history gets extra time for discovery. All lookups on this view
    // share one bounded wait even if another node never answers.
    if (!origin && !this.indexPeers.length) {
      this.indexGrace ??= withinGrace(this.indexReady);
      await this.indexGrace;
    }
    this.requireCurrent();
    const full = this.indexPeers.length > 0;
    const peers = full ? this.indexPeers : this.peers;
    return fromPeers(origin ? peers.filter(p => p.origin === origin) : peers, async peer => {
      this.requireCurrent();
      const data = await peer.request(path);
      if (data.tip !== this.tip.hash || data.tipHeight !== this.tip.height) {
        throw new TipChanged('Transaction history changed. Refresh and try again.');
      }
      if (full && (data.fullIndex !== true || (this.tip.height && data.fromHeight !== 1))) {
        throw new Error('Full history is unavailable');
      }
      const result = await read(peer, data, full);
      this.requireCurrent();
      return result;
    }, full && !origin ? this.indexChecks : []);
  }

  async item(peer, item, expected, queues = new Map()) {
    if (item.id !== expected || !/^[0-9a-f]{64}$/.test(expected)) throw new Error('Wrong transaction ID');
    if (item.status === 'unknown') return { id: expected, status: 'unknown', tx: null };
    if (item.status === 'pending') {
      const address = item.tx.from;
      decodeAddress(address);
      if (!queues.has(address)) queues.set(address, peer.request('pending/' + address));
      const queue = await queues.get(address);
      const raw = queue.transactions.find((hex) => txId(hex) === expected);
      if (!raw) throw new Error('The transaction left the queue. Refresh to check it again');
      return { id: expected, status: 'pending', tx: signedTransaction(raw, this.tip.chainId), confirmations: 0 };
    }
    if (item.status !== 'confirmed') throw new Error('Invalid transaction status');
    return receipt(await peer.request('inclusion/' + expected), expected, this.chain, this.tip);
  }

  async history(path, address, previous) {
    const query = new URLSearchParams(path.split('?')[1]);
    if (query.has('cursor')) throw new Error('Use the preceding history page');
    const limit = Math.min(100, Math.max(1, Number(query.get('limit') ?? 20)));
    if (!Number.isSafeInteger(limit)) throw new Error('Invalid transaction page size');
    const url = previous ? path + (path.includes('?') ? '&' : '?') + 'cursor=' + previous.cursor : path;
    return this.indexed(url, previous?.origin, async (peer, data, full) => {
      if (data.address !== address || !Array.isArray(data.items) || data.items.length > limit ||
          typeof data.more !== 'boolean') throw new Error('Invalid transaction page');
      const seen = previous?.seen ?? new Set();
      const ids = data.items.map(item => item.id);
      if (new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string' ||
          !/^[0-9a-f]{64}$/.test(id) || seen.has(id))) throw new Error('Invalid transaction index');
      if (full && data.more && (!ids.length || typeof data.next !== 'string' ||
          !/^[a-zA-Z0-9_-]{1,200}$/.test(data.next) || data.next === previous?.cursor)) {
        throw new Error('Invalid transaction cursor');
      }
      const items = await this.historyItems(peer, data, address);
      for (const id of ids) seen.add(id);
      // The first read may race peers. Never forward a cursor to another
      // origin or retain the race's short-lived AbortSignal for the next read.
      const continuation = { origin: peer.origin, cursor: data.next, seen };
      const nextPage = full && data.more ? () => this.history(path, address, continuation) : null;
      return { ...data, fullIndex: full, items, nextPage, origin: peer.origin };
    });
  }

  async historyItems(peer, data, address) {
    const found = new Map();
    const confirmed = data.items.filter((item) => item.status === 'confirmed').map((item) => item.id);
    for (let i = 0; i < confirmed.length; i += 20) {
      const batch = confirmed.slice(i, i + 20);
      const { receipts } = await peer.request('inclusions?ids=' + batch.join(','));
      for (const id of batch) found.set(id, receipt(receipts[id], id, this.chain, this.tip));
    }
    const queues = new Map();
    const items = [];
    for (const item of data.items) {
      const row = found.get(item.id) ?? await this.item(peer, item, item.id, queues);
      if (!row.tx || (row.tx.from !== address && row.tx.to !== address)) throw new Error('Unrelated transaction in account history');
      items.push(row);
    }
    return items;
  }

  read(path) {
    return fromPeers(this.peers, (peer) => peer.request(path));
  }

  async api(path) {
    const [route, search] = path.split('?');
    const [name, id] = route.split('/');
    if (name === 'account') return this.account(id);
    if (name === 'activity') return this.history(path, id);
    if (name === 'tx') {
      return this.indexed(path, null, async (peer, item, fullIndex) => ({
        fromHeight: item.fromHeight, tipHeight: item.tipHeight, tip: item.tip, fullIndex,
        ...await this.item(peer, item, id),
      }));
    }
    if (name === 'proposal') return this.proposal(Number(id));
    if (name === 'proposals') {
      const query = new URLSearchParams(search);
      if (query.get('status') === 'open') return this.active ? [proposalView(this.active, this.status.governance, this.status.curve)] : [];
      if (query.get('status') === 'competing') return this.competing(query);
      const closed = await this.read(path);
      return closed.filter((p) => p.id !== this.active?.id && !this.ids.includes(p.id) && !['open', 'competing'].includes(p.status));
    }
    // Uncommitted explorer indices, mining statistics and block summaries.
    return this.read(path);
  }
}

export class LightWallet {
  constructor({ origins, params = NETWORK, cache = true, transport = request, progress }) {
    this.origins = origins;
    this.params = params;
    this.transport = transport;
    this.chain = new HeaderChain({ params, cache, progress });
    this.lateTips = new Map();
  }

  async sync() {
    if (this.syncing) return this.syncing;
    this.syncing = retryTip(() => this.update());
    try { return await this.syncing; }
    finally { this.syncing = null; }
  }

  // Re-read the whole page if the chain advances between related proofs.
  // Only reads may run here. A broadcast must never be repeated.
  readSnapshot(read) {
    return retryTip(async () => {
      const view = await this.sync();
      const result = await read(view);
      view.requireCurrent();
      return { view, result };
    });
  }

  // Both preparation and the final preflight must use a complete, fresh
  // account and proposal view. Never repeat the actual POST here.
  signing(address, tx) {
    return retryTip(async () => {
      const snapshot = await this.sync();
      return { snapshot, ...await snapshot.signing(address, tx) };
    });
  }

  async update() {
    const replies = [];
    let reported = false;
    let headerError;
    let collected = false;
    // A slower peer may know a competing branch. Give it a fresh chance
    // next round, without ever changing an already issued snapshot.
    const waitFor = this.origins.map((origin) => this.lateTips.has(origin) &&
      this.lateTips.get(origin) !== this.current?.tip.hash);
    this.lateTips.clear();
    const polls = this.origins.map(async (origin, index) => {
      const ask = (path, body, signal) => this.transport(origin, path, body, signal);
      const info = await ask('status');
      reported = true;
      const peer = { origin, request: ask, info, chainId: info.chainId, height: info.height, tip: info.tip };
      if (!this.chain.eligible(peer)) throw new Error('No node reported this network.');
      if (this.origins.length > 1) {
        try { await this.chain.prepare(peer); }
        catch (err) { headerError ??= err; throw err; }
      }
      replies[index] = peer;
      if (collected) this.lateTips.set(origin, peer.tip);
      return peer;
    });
    const all = Promise.allSettled(polls);
    try { await Promise.any(polls); }
    catch { throw headerError ?? new Error(reported ? 'No node reported this network.' : 'Cannot reach any wallet node'); }
    await Promise.allSettled([withinGrace(all), ...polls.filter((_, i) => waitFor[i])]);
    collected = true;
    for (;;) {
      const peers = replies.filter(Boolean);
      const late = polls.filter((_, i) => !replies[i]);
      try { return await this.load(peers, late); }
      catch (error) {
        // A failed fast response must not exclude a later, valid one. Each
        // pass needs at least one new peer. Never wait for every straggler.
        if (error instanceof TipChanged) throw error;
        const remaining = polls.filter((_, i) => !peers.includes(replies[i]));
        if (!remaining.length) throw error;
        try { await Promise.any(remaining); }
        catch { throw error; }
      }
    }
  }

  async load(peers, late = []) {
    const tip = await this.chain.sync(peers);
    const proofs = this.current?.tip.hash === tip.hash ? this.current.proofs : new Map();
    const view = await new View(this.chain, tip, this.params, proofs, late).load();
    this.current = view;
    return view;
  }
}
