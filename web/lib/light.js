// The browser trusts its network parameters and verifies a chain of headers.
// Servers locate records. They never supply the confirmed balance, signing
// counters, rates, proposal terms or order totals used in a transaction.
import { HeaderChain } from './headers.js';
import { NETWORK, emptyTotals, walletStatus, proposalView } from './wallet-state.js';
import { decodeAddress, encodeAddress, txId } from './hashstash.js';
import { verifyLeaves, TipChanged } from './stateproof.js';
import { project, receipt, signedTransaction } from './transactions.js';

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

// Prefer one server for reads, especially those that disclose an address.
// If it stalls, let the next matching server try. Only a verified result
// can win. Writes never use this helper.
async function fromPeers(peers, read) {
  if (peers.length === 1) return read(peers[0]);
  if (!peers.length) throw new Error('No node has the verified tip');
  const controller = new AbortController();
  const { signal } = controller;
  let next = 0;
  let pending = 0;
  let timer;
  let failure;
  try {
    return await new Promise((resolve, reject) => {
      async function start() {
        const peer = peers[next++];
        pending++;
        if (next < peers.length) timer = setTimeout(start, PEER_GRACE_MS);
        try {
          resolve(await read({ origin: peer.origin, request: (path) => peer.request(path, undefined, signal) }));
        } catch (error) {
          if (signal.aborted) return;
          if (!failure || error instanceof TipChanged) failure = error;
          pending--;
          clearTimeout(timer);
          if (next < peers.length) start();
          else if (!pending) reject(failure);
        }
      }
      start();
    });
  } finally {
    clearTimeout(timer);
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
  constructor(chain, tip, params, proofs) {
    this.chain = chain;
    this.tip = { ...tip, chainId: params.chainId, byteRentHeight: params.byteRentHeight };
    this.params = params;
    this.peers = tip.peers;
    this.proofs = proofs;
  }

  async leaves(keys) {
    const names = [...new Set(keys)];
    const values = new Map();
    const missing = names.filter((key) => !this.proofs.has(key));
    // Fetch related evidence together. Do not split account data from its rent meter.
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
        if (page.includes('g') && !this.proofs.has('g')) {
          const totals = verified.get('g');
          const ids = proof.candidateIds;
          if (!Array.isArray(ids) || ids.some((n) => !Number.isSafeInteger(n) || n < 1 || n >= totals.nextProposalId) ||
              new Set(ids).size !== ids.length || (totals.lead ? !ids.includes(totals.lead.id) : ids.length !== 0)) {
            throw new Error('Invalid proposal index');
          }
        }
        return { result: verified, proof };
      });
      // Only the winning response can populate this view's cache.
      if (page.includes('g') && !this.proofs.has('g')) {
        this.proofs.set('index', proof.candidateIds);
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
      this.proofs.set('index', []);
    }
    const leaves = await this.leaves(['g', 'p']);
    this.active = leaves.get('p');
    const totals = leaves.get('g');
    this.ids = this.proofs.get('index');
    const leader = totals.lead && await this.candidate(totals.lead.id);
    const verified = walletStatus(params, tip, totals, this.active, leader, this.ids.length);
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

  async account(address) {
    const id = decodeAddress(address);
    if (!this.tip.height) {
      return project({ address, exists: false, hashes: 0n, stash: 0n, nonce: 0, born: null, size: 0, rentOwed: 0n,
        memo: null, memoBytes: 0, locked: [], backing: [] }, this.status, null, []);
    }
    const backingKey = (n) => 'b' + n + ':' + id;
    const values = await this.leaves(['g', 'a' + id, 'o' + id, ...this.ids.map(backingKey)]);
    const record = values.get('a' + id);
    const order = values.get('o' + id);
    const locked = order ? [{ ...order, proposal: this.active.id }] : [];
    const backing = this.ids.flatMap((proposal) => {
      const hashes = values.get(backingKey(proposal));
      return hashes ? [{ proposal, hashes }] : [];
    });
    const account = { ...record, locked, backing };
    if (!record.exists) return project(account, this.status, this.active, []);
    return fromPeers(this.peers, async (peer) => {
      const result = await peer.request('pending/' + address);
      if (!Array.isArray(result.transactions)) throw new Error('Invalid waiting transactions');
      return project(account, this.status, this.active, result.transactions);
    });
  }

  // Check status and identity before preparing the request and again immediately
  // before broadcasting. An old, correctly signed proposal can already be closed.
  async signing(address, tx) {
    const account = await this.account(address);
    let proposalHex;
    if (tx.type === 'back') {
      const c = await this.candidate(tx.proposal);
      if (!c || c.key !== tx.key) throw new Error('This proposal is no longer competing');
    }
    if (tx.type === 'propose' && this.active) throw new Error('A proposal is already under consideration');
    if (tx.type === 'bid' || tx.type === 'offer') {
      if (!this.active || this.active.id !== tx.proposal || this.active.key !== tx.key) throw new Error('This proposal is no longer open');
      proposalHex = this.active.proposalHex;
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
    const rows = await this.read('proposals?' + query);
    const ids = rows.map((r) => r.id);
    const leader = this.status.governance.leader.proposal;
    if (new Set(ids).size !== ids.length || ids.some((id) => !this.ids.includes(id)) ||
        (!offset && ids[0] !== leader) || ids.length !== Math.min(limit, Math.max(0, this.ids.length - offset))) {
      throw new TipChanged('The competition changed. Refresh to see current proposals');
    }
    const values = await this.leaves(ids.map((id) => 'c' + id));
    return ids.map((id) => proposalView(values.get('c' + id), this.status.governance));
  }

  async proposal(id) {
    const active = this.active?.id === id;
    const live = active ? this.active : await this.candidate(id);
    const info = await this.read('proposal/' + id);
    if (!live) {
      if (['open', 'competing'].includes(info.status)) throw new TipChanged('Proposal status disagrees with the ledger');
      return info; // Historical data, never used for orders.
    }
    const p = proposalView(live, this.status.governance);
    const names = (list) => [...new Set(list.map((x) => decodeAddress(x.address)))];
    if (!active) {
      const ids = names(info.backers);
      const key = (who) => 'b' + id + ':' + who;
      const verified = await this.leaves(ids.map(key));
      p.backers = ids.map((who) => {
        const amount = verified.get(key(who));
        if (!amount) throw new Error('Unconfirmed backing');
        return { address: encodeAddress(who), amount };
      });
    } else {
      const ids = names([info.bids.mint, info.bids.nonmint, info.offers.mint, info.offers.nonmint].flat());
      const orders = await this.leaves(ids.map((who) => 'o' + who));
      p.bids = { mint: [], nonmint: [] };
      p.offers = { mint: [], nonmint: [] };
      for (const who of ids) {
        const order = orders.get('o' + who);
        if (!order) throw new Error('Unconfirmed order');
        for (const type of ['bids', 'offers']) for (const side of ['mint', 'nonmint']) {
          const stash = order[type][side];
          if (stash) p[type][side].push({ address: encodeAddress(who), stash });
        }
      }
      p.backers = info.backers; // The opening block refunded or spent these. Historical only.
    }
    return p;
  }

  async item(item, expected, queues = new Map()) {
    if (item.id !== expected || !/^[0-9a-f]{64}$/.test(expected)) throw new Error('Wrong transaction ID');
    if (item.status === 'unknown') return { ...item, tx: null };
    if (item.status === 'pending') {
      const address = item.tx.from;
      decodeAddress(address);
      return fromPeers(this.peers, async (peer) => {
        const name = peer.origin + '/' + address;
        if (!queues.has(name)) queues.set(name, peer.request('pending/' + address));
        const queue = await queues.get(name);
        const raw = queue.transactions.find((hex) => txId(hex) === expected);
        if (!raw) throw new Error('The transaction left the queue. Refresh to check it again');
        return { id: expected, status: 'pending', tx: signedTransaction(raw, this.tip.chainId), confirmations: 0 };
      });
    }
    if (item.status !== 'confirmed') throw new Error('Invalid transaction status');
    return fromPeers(this.peers, async (peer) => receipt(await peer.request('inclusion/' + expected), expected, this.chain, this.tip));
  }

  async history(path, address) {
    const data = await this.read(path);
    const ids = data.items.map((item) => item.id);
    if (ids.length > 100 || new Set(ids).size !== ids.length || ids.some((id) => !/^[0-9a-f]{64}$/.test(id))) {
      throw new Error('Invalid transaction index');
    }
    const found = new Map();
    const confirmed = data.items.filter((item) => item.status === 'confirmed').map((item) => item.id);
    for (let i = 0; i < confirmed.length; i += 20) {
      const batch = confirmed.slice(i, i + 20);
      const rows = await fromPeers(this.peers, async (peer) => {
        const { receipts } = await peer.request('inclusions?ids=' + batch.join(','));
        return batch.map((id) => receipt(receipts[id], id, this.chain, this.tip));
      });
      for (const row of rows) found.set(row.id, row);
    }
    const queues = new Map();
    const items = [];
    for (const item of data.items) {
      const row = found.get(item.id) ?? await this.item(item, item.id, queues);
      if (!row.tx || (row.tx.from !== address && row.tx.to !== address)) throw new Error('Unrelated transaction in account history');
      items.push(row);
    }
    return { ...data, address, items };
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
      const item = await this.read(path);
      return { fromHeight: item.fromHeight, tipHeight: this.tip.height, ...await this.item(item, id) };
    }
    if (name === 'proposal') return this.proposal(Number(id));
    if (name === 'proposals') {
      const query = new URLSearchParams(search);
      if (query.get('status') === 'open') return this.active ? [proposalView(this.active, this.status.governance)] : [];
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
    });
    const all = Promise.allSettled(polls);
    try { await Promise.any(polls); }
    catch { throw headerError ?? new Error(reported ? 'No node reported this network.' : 'Cannot reach any wallet node'); }
    let timer;
    const grace = new Promise((resolve) => { timer = setTimeout(resolve, PEER_GRACE_MS); });
    await Promise.allSettled([Promise.race([all, grace]), ...polls.filter((_, i) => waitFor[i])]);
    clearTimeout(timer);
    collected = true;
    for (;;) {
      const peers = replies.filter(Boolean);
      try { return await this.load(peers); }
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

  async load(peers) {
    const tip = await this.chain.sync(peers);
    const proofs = this.current?.tip.hash === tip.hash ? this.current.proofs : new Map();
    const view = await new View(this.chain, tip, this.params, proofs).load();
    this.current = view;
    return view;
  }
}
