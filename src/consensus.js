// Consensus state transitions. Blocks apply to a copy-on-write ledger. The first
// block initializes the curve, leaving the genesis commitment independent of it.
import { work } from './pow.js';
import { verifyTx } from './tx.js';
import { toHex, bigMax, exa } from './util.js';
import { syncTree, hashOf, referenceRoot, buildTree, leafName } from './statetree.js';
import { TxError } from './tx-error.js';
import { storageCost } from '../web/lib/storage.js';
import { settleCharge } from '../web/lib/curve.js';
import {
  initialCurve, cloneCurve, validatePolicy, checkSwap, applyCharge, feeSale, openCurve,
  advanceCurve, decide, finishCurve, auditCurve,
} from './curve-market.js';

/**
 * A transaction that breaks a rule. Anything else thrown from here is a bug.
 *
 * code  'malformed' for bytes that are no transaction, 'bad-signature' for one its sender
 *       did not sign: no node takes either, so no node passes either on. 'invalid' for
 *       every other, which a node can pass on in good faith: whether a transaction is in
 *       order depends on the ledger it meets, and two nodes are not always at the same block.
 */
export { TxError };

const EMPTY_ACCOUNT = Object.freeze({ hashes: 0n, stash: 0n, nonce: 0, born: 0 });

function accountRecord(state, old, balance, stash, nonce, memo = old?.memo ?? null) {
  const born = old ? old.born : state.height;
  return { level: balance, stash, nonce, born, memo };
}

export class State {
  constructor() {
    this.height = 0; // the block being processed, or the last one processed
    this.accounts = new Map(); // account id -> immutable balance checkpoint, stash, nonce, birth block and memo
    this.clock = 0; // seconds of time while blocks were coming: what the periods of governance are counted on
    this.buyback = 0n; // unspent buyback pool
    this.curve = null; // initialized at the start of block one
    this.candidates = new Map(); // proposals competing for consideration: number -> record
    this.lead = null; // { id, since, at }: the best-backed candidate, the block it took the lead in, and the clock's reading then
    this.active = null; // the one proposal under consideration, if any
    this.nextProposalId = 1;
    this.minted = 0n; // hashes ever created by mining
    this.burned = 0n; // hashes removed from circulation
    this.stashSupply = 0n;
    // Bookkeeping, not part of the ledger itself:
    this.resolved = []; // proposals that left the ledger in the block being processed
    this.owned = new Set(); // proposal numbers whose records this instance may modify in place
    this.tree = null; // the state tree (statetree.js) as of the last time the root was computed
    this.changed = new Set([leafName.globals]); // leaves of that tree that are out of date since then
    this.emptied = new Set(); // curve accounts to recheck after settlement and miner credit
  }

  clone() {
    const s = new State();
    s.height = this.height;
    s.accounts = new Map(this.accounts);
    s.clock = this.clock;
    s.buyback = this.buyback;
    s.curve = this.curve && cloneCurve(this.curve);
    s.candidates = new Map(this.candidates);
    s.lead = this.lead;
    s.active = this.active;
    s.nextProposalId = this.nextProposalId;
    s.minted = this.minted;
    s.burned = this.burned;
    s.stashSupply = this.stashSupply;
    s.tree = this.tree; // tree nodes are never modified, so the copy can share them
    s.changed = new Set(this.changed);
    s.emptied = new Set(this.emptied);
    // The records are now shared, so neither copy may keep modifying them in place.
    this.owned = new Set();
    return s;
  }

  // Rebuild the state tree from a saved ledger. Its root must match the block.
  static restore(data) {
    const s = new State();
    s.height = data.height;
    s.accounts = data.accounts;
    s.clock = data.clock;
    s.buyback = data.buyback;
    s.curve = data.curve ?? null;
    s.candidates = data.candidates;
    s.lead = data.lead;
    s.active = data.active;
    s.nextProposalId = data.nextProposalId;
    s.minted = data.minted;
    s.burned = data.burned;
    s.stashSupply = data.stashSupply;
    s.tree = buildTree(s);
    s.changed = new Set();
    return s;
  }

  /**
   * The state root: the commitment to everything in this state. Only the leaves that
   * changed since the last call are rehashed.
   */
  root() {
    if (this.changed.size > 0) {
      this.tree = syncTree(this.tree, this, this.changed);
      this.changed = new Set();
    }
    return hashOf(this.tree);
  }

  /** An address with no account reads as holding nothing. */
  account(id) {
    const record = this.accounts.get(id);
    if (!record) return EMPTY_ACCOUNT;
    return { hashes: record.level, stash: record.stash, nonce: record.nonce, born: record.born, memo: record.memo };
  }

  setAccount(id, { hashes, stash, nonce }, memo) {
    if (hashes < 0n || stash < 0n) throw new Error('internal error: negative balance');
    // Retain the nonce even when the account is briefly empty. Another
    // payment or settlement later in this block can still refill it.
    this.accounts.set(id, accountRecord(this, this.accounts.get(id), hashes, stash, nonce, memo));
    this.changed.add(leafName.account(id));
    if (hashes || stash) this.emptied.delete(id);
    else this.emptied.add(id);
  }

  // At most the accounts emptied in this block and the winning backers
  // need inspection. Pending refunds and conditional balances retain identity.
  pruneEmpty(pending) {
    const candidates = [...this.candidates.values()];
    let count = 0;
    for (const id of this.emptied) {
      const record = this.accounts.get(id);
      if (!record || record.level || record.stash || this.hasPosition(id) ||
          candidates.some(c => c.backing.has(id))) continue;
      // A template does not know its miner yet. Restore this record's
      // nonce and birth height if the block reward refills the account.
      if (pending) (pending.retired ??= new Map()).set(id, record);
      this.accounts.delete(id);
      this.changed.add(leafName.account(id));
      count++;
    }
    this.emptied.clear();
    return count;
  }

  // Preserve identity while conditional claims are outstanding.
  hasPosition(id) {
    return this.active?.locks.has(id) ?? false;
  }

  credit(id, asset, amount) {
    if (amount === 0n) return;
    const a = this.account(id);
    this.setAccount(id, { ...a, [asset]: a[asset] + amount });
  }

  /** Hands hashes and stash to an account in one step. Either may be zero. */
  give(id, hashes, stash) {
    const a = this.account(id);
    this.setAccount(id, { hashes: a.hashes + hashes, stash: a.stash + stash, nonce: a.nonce });
  }

  /** A candidate record this instance may modify in place (copied on first use). */
  writableCandidate(id) {
    const c = this.candidates.get(id);
    if (this.owned.has(id)) return c;
    const copy = { ...c, backing: new Map(c.backing) };
    this.candidates.set(id, copy);
    this.owned.add(id);
    return copy;
  }

  /** The record of the proposal under consideration, safe to modify in place. */
  writableActive() {
    if (!this.owned.has(this.active.id)) {
      this.active = { ...this.active, locks: new Map(this.active.locks) };
      this.owned.add(this.active.id);
    }
    return this.active;
  }

  /** Any proposal still in the ledger: competing, or under consideration. */
  proposal(id) {
    return this.active && this.active.id === id ? this.active : (this.candidates.get(id) ?? null);
  }
}

export const MAX_GAP_BLOCK_TIMES = 10;

/**
 * Smallest fee a transaction may pay for each of its bytes, in a block with this reward.
 * A transaction pays for its length, so that a long memo costs what it takes up.
 */
export function feePerByte(state, reward, params) {
  return state.curve?.fee ?? params.minFee;
}

/** Smallest backing a new proposal must start with. Never below 1. */
export function minimumBacking(state, reward, params) {
  const ppm = state.curve?.backing ?? params.curveBacking;
  return bigMax(reward * BigInt(ppm) / 1_000_000n, 1n);
}

/**
 * The two weights a transaction fee is divided by, miners : buyback. The
 * miner's part of a fee is fee * miners / (miners + buyback).
 */
export function feeSplit(state, params) {
  const miners = BigInt(state.curve?.miners ?? params.curveMiners);
  return { miners, buyback: 1_000_000n - miners };
}

/** The miner's part of a transaction fee, rounded down. The rest goes to the buyback. */
export function minersPart(state, fee, params) {
  const { miners, buyback } = feeSplit(state, params);
  return (fee * miners) / (miners + buyback);
}

export function leadSeconds(state, params) { return state.curve?.lead ?? params.curveLead; }
export function windowSeconds(state, params) { return state.curve?.window ?? params.curveWindow; }
export function blockTime(state, params) { return state.curve?.blocktime ?? params.targetSpacing; }
export function blockBytes(state, params) { return state.curve?.blocksize ?? params.maxBlockBytes; }
export function candidateLimit(state, params) { return state.curve?.candidates ?? params.maxCandidates; }

// Each kind of transaction has a function below that makes the checks of its kind and
// changes nothing. What it returns makes the changes. applyTx calls that once the
// signature has been checked as well, which it leaves for last (see there).

/** A transfer moves hashes. Stash cannot be transferred. */
function checkTransfer(state, tx, account) {
  if (tx.amount <= 0n) throw new TxError('amount must be positive');
  if (account.hashes < tx.fee + tx.amount) throw new TxError('not enough hashes');
  return () => {
    state.setAccount(tx.sender, { ...account, hashes: account.hashes - tx.fee - tx.amount, nonce: account.nonce + 1 });
    state.credit(tx.to, 'hashes', tx.amount);
  };
}

/**
 * Pays hashes straight into the buyback. The whole amount goes there; the fee is split as
 * for any transaction. A memo, if there is one, stays in the transaction: the ledger
 * does nothing with it.
 */
function checkBuyback(state, tx, account) {
  if (tx.amount <= 0n) throw new TxError('amount must be positive');
  if (account.hashes < tx.fee + tx.amount) throw new TxError('not enough hashes');
  return () => {
    state.setAccount(tx.sender, { ...account, hashes: account.hashes - tx.fee - tx.amount, nonce: account.nonce + 1 });
    state.buyback += tx.amount;
    state.changed.add(leafName.globals);
  };
}

// The memo bytes on this transaction alone replace the signer's public memo.
// An empty payload clears it. No memo on a payment can edit either account.
function checkSetMemo(state, tx, account) {
  if (account.hashes < tx.fee) throw new TxError('not enough hashes');
  return () => state.setAccount(tx.sender, {
    hashes: account.hashes - tx.fee, stash: account.stash, nonce: account.nonce + 1,
  }, tx.memo ?? null);
}

/** The candidate that gives way when the competition is full: the least backed, and of those the newest. */
function leastBacked(state) {
  let least = null;
  for (const c of state.candidates.values()) {
    if (!least || c.backed < least.backed || (c.backed === least.backed && c.id > least.id)) least = c;
  }
  return least;
}

/** Takes a proposal out of the competition and gives its backers their hashes back. */
function dropCandidate(state, c, height) {
  state.changed.add(leafName.candidate(c.id));
  for (const who of c.backing.keys()) state.changed.add(leafName.backing(c.id, who));
  state.candidates.delete(c.id);
  for (const [who, amount] of c.backing) state.credit(who, 'hashes', amount);
  state.owned.delete(c.id);
  state.resolved.push({ ...c, status: 'dropped', resolved: height });
}

function checkPropose(state, tx, account, ctx) {
  // One proposal at a time, and the competition waits its turn too: while a proposal is
  // under consideration no new one is taken. So nothing competes then, and nothing can be
  // backed. The block after the one that decides it takes proposals again.
  if (state.active) throw new TxError(`proposal ${state.active.id} is under consideration: new proposals are taken once it is decided`);
  // The competition has room for so many proposals. Once it is full, a new one gets in
  // only with more backing than the least-backed one there, and that one leaves with its
  // backing returned, like any proposal that loses the competition. Backing decides who
  // is taken up; it also decides who competes, so nobody holds the places by being first.
  const giveWay = state.candidates.size >= candidateLimit(state, ctx.params) ? leastBacked(state) : null;
  if (giveWay && tx.backing <= giveWay.backed) {
    throw new TxError(`the competition is full: a new proposal needs more backing than the least-backed one there, which has ${exa(giveWay.backed)} EH`);
  }
  validatePolicy(tx, state.curve);
  if (!state.curve.spot.supply) throw new TxError('a governance decision needs a funded stash reserve');
  let total = tx.burn;
  for (const payment of tx.payments) {
    if (payment.amount <= 0n) throw new TxError('each payment must be positive');
    total += payment.amount;
  }
  if (total !== tx.raise) throw new TxError('payments plus burn must add up to exactly the raise');
  const floor = minimumBacking(state, ctx.reward, ctx.params);
  if (tx.backing < floor) throw new TxError(`a proposal must be backed with at least ${exa(floor)} EH`);
  if (account.hashes < tx.fee + tx.backing) throw new TxError('not enough hashes');

  return () => {
    state.setAccount(tx.sender, { ...account, hashes: account.hashes - tx.fee - tx.backing, nonce: account.nonce + 1 });
    // Only now, with the sender charged: the one that gives way may be the sender's own, and its backing comes back on top.
    if (giveWay) dropCandidate(state, giveWay, ctx.height);
    const id = state.nextProposalId;
    state.nextProposalId += 1;
    state.candidates.set(id, {
      id,
      key: toHex(tx.id), // the creating transaction: what backing and orders must name
      proposer: tx.sender,
      raise: tx.raise,
      policy: { ...tx.policy },
      burn: tx.burn,
      payments: tx.payments.map((p) => ({ to: p.to, amount: p.amount })),
      memo: tx.memo ?? null, // carried along for whoever reads the proposal; no rule looks at it (the key already commits to it)
      created: ctx.height,
      status: 'competing',
      backing: new Map([[tx.sender, tx.backing]]), // account -> hashes put behind it
      backed: tx.backing,
    });
    state.owned.add(id);
    state.changed.add(leafName.globals);
    state.changed.add(leafName.candidate(id));
    state.changed.add(leafName.backing(id, tx.sender));
  };
}

function checkBack(state, tx, account) {
  const c = state.candidates.get(tx.proposal);
  if (!c) throw new TxError(`proposal ${tx.proposal} is not competing for consideration`);
  if (c.key !== tx.key) throw new TxError(`proposal ${tx.proposal} is not the proposal this transaction was signed for`);
  if (tx.amount <= 0n) throw new TxError('amount must be positive');
  if (account.hashes < tx.fee + tx.amount) throw new TxError('not enough hashes');
  return () => {
    state.setAccount(tx.sender, { ...account, hashes: account.hashes - tx.fee - tx.amount, nonce: account.nonce + 1 });
    const w = state.writableCandidate(c.id);
    w.backing.set(tx.sender, (w.backing.get(tx.sender) ?? 0n) + tx.amount);
    w.backed += tx.amount;
    state.changed.add(leafName.candidate(c.id));
    state.changed.add(leafName.backing(c.id, tx.sender));
  };
}

/**
 * Applies one transaction to `state`. Throws TxError and leaves the state untouched if
 * the transaction is not valid at this point. Its fee is split between the miner and the
 * buyback (see feeSplit). Returns the miner's part; the rest has gone to the buyback.
 * ctx = { height, params, chainId, reward } where reward is the block's reward
 *
 * Check the signature only once other rules have passed, before applying any changes.
 */
export function applyTx(state, tx, ctx) {
  const record = state.accounts.get(tx.sender);
  if (!record) throw new TxError('the sending address holds nothing, so there is no account to send from');
  if (tx.born !== record.born) {
    throw new TxError(`the account at this address was created in block ${record.born}; this transaction was signed for one created in block ${tx.born}`);
  }
  let account = state.account(tx.sender);
  if (tx.nonce !== account.nonce) throw new TxError(`nonce must be ${account.nonce}`);
  if (tx.type === 'transfer' && tx.expiry !== undefined) {
    if (ctx.height > tx.expiry) throw new TxError('transfer has expired');
  }
  const perByte = feePerByte(state, ctx.reward, ctx.params);
  const floor = perByte * BigInt(tx.size);
  if (tx.fee < floor) throw new TxError(`fee is below the minimum of ${exa(floor)} EH for a transaction of ${tx.size} bytes, at ${exa(perByte)} EH a byte`);
  // The signature fixes the exact storage cost. A changed recipient,
  // memo length or fee schedule can never convert it into a miner tip.
  const storage = storageCost(tx, state.accounts.has(tx.to), record.memo, state.curve.storage);
  if ((tx.storageFee ?? 0n) !== storage) throw new TxError(`storage fee must be exactly ${storage} hashes`);
  const totalFee = tx.fee + storage;
  let sale;
  if (tx.type !== 'swap' && totalFee > 0n) {
    const principal = tx.type === 'propose' ? tx.backing
      : ['transfer', 'back', 'buyback'].includes(tx.type) ? tx.amount : 0n;
    const remaining = account.hashes - principal;
    if (remaining >= 0n && remaining < totalFee) {
      sale = feeSale(state.curve, totalFee - remaining, account.stash);
      const net = settleCharge(state.active?.locks.get(tx.sender), sale);
      account = { ...account, hashes: account.hashes + net.hashes, stash: account.stash - net.stash };
    }
  }
  if (storage) {
    if (account.hashes < storage) throw new TxError('not enough hashes for storage');
    account = { ...account, hashes: account.hashes - storage };
  }
  let change; // what the transaction does, once every check of its kind has passed
  if (tx.type === 'transfer') change = checkTransfer(state, tx, account);
  else if (tx.type === 'setmemo') change = checkSetMemo(state, tx, account);
  else if (tx.type === 'buyback') change = checkBuyback(state, tx, account);
  else if (tx.type === 'propose') change = checkPropose(state, tx, account, ctx);
  else if (tx.type === 'back') change = checkBack(state, tx, account);
  else if (tx.type === 'swap') change = checkSwap(state, tx, account);
  else throw new TxError('unknown transaction type');
  // Nothing has been changed so far, and nothing is unless the sender signed this.
  if (!verifyTx(tx, ctx.chainId)) throw new TxError('bad signature', 'bad-signature');
  if (sale) applyCharge(state, tx.sender, sale);
  change();
  const toMiner = minersPart(state, tx.fee, ctx.params);
  if (totalFee > toMiner) {
    state.buyback += totalFee - toMiner;
    state.changed.add(leafName.globals);
  }
  return toMiner;
}

// ---------------------------------------------------------------------------
// Governance: the competition

/** A snapshot commits to candidate IDs, never their iteration order. A tied leader stays ahead. */
export function compareCandidates(a, b, leaderId) {
  if (a.backed !== b.backed) return a.backed > b.backed ? -1 : 1;
  if (a.id === b.id) return 0;
  if (a.id === leaderId) return -1;
  if (b.id === leaderId) return 1;
  return a.id - b.id;
}

function bestBacked(state) {
  let best = null;
  for (const c of state.candidates.values()) {
    if (!best || compareCandidates(c, best, state.lead?.id) < 0) best = c;
  }
  return best;
}

/** Moves the winning candidate under consideration and ends the round for the others. */
function takeUp(state, c, height, window) {
  // Every competing proposal leaves the state tree; the winner returns as the proposal under consideration.
  for (const candidate of state.candidates.values()) {
    state.changed.add(leafName.candidate(candidate.id));
    for (const who of candidate.backing.keys()) state.changed.add(leafName.backing(candidate.id, who));
  }
  state.changed.add(leafName.proposal);
  state.changed.add(leafName.globals);
  state.candidates.delete(c.id);
  for (const other of state.candidates.values()) {
    for (const [who, amount] of other.backing) state.credit(who, 'hashes', amount);
    state.owned.delete(other.id);
    state.resolved.push({ ...other, status: 'dropped', resolved: height });
  }
  state.candidates = new Map();
  state.lead = null;
  // Winning backing can no longer be refunded.
  for (const id of c.backing.keys()) state.emptied.add(id);
  state.buyback += c.backed;
  state.active = {
    ...c, status: 'open', takenUp: height, locks: new Map(),
  };
  openCurve(state, window);
}

/**
 * Run at the end of every block: settle or advance the proposal under consideration,
 * then the competition. ctx = { height, params, reward }
 */
function governance(state, ctx) {
  const { height, params } = ctx;
  // Governance changes apply next block.
  const lead = leadSeconds(state, params);
  const window = windowSeconds(state, params);
  if (state.active) {
    const outcome = decide(state);
    if (outcome) finishCurve(state, outcome, ctx);
  }

  const best = bestBacked(state);
  if (!best) state.lead = null;
  else if (!state.lead || state.lead.id !== best.id) state.lead = { id: best.id, since: height, at: state.clock };

  if (!state.active && state.lead && state.clock - state.lead.at >= lead) {
    if (!state.curve.spot.supply) {
      for (const c of state.candidates.values()) dropCandidate(state, c, height);
      state.lead = null;
      return;
    }
    takeUp(state, state.candidates.get(state.lead.id), height, window);
  }
}

// ---------------------------------------------------------------------------
// Blocks

export function startBlock(state, { height, target, elapsed }, params) {
  if (height !== state.height + 1) throw new Error('block is not the next height');
  state.height = height;
  // The clock of governance moves on by the time that passed before this block, and by
  // ten block times at most. `elapsed` is that time in seconds, as the chain reads it off
  // the dates of the blocks (see Chain.elapsedBefore). Left out, the block counts as
  // having come on schedule, which is how the ledger is run on its own.
  const spacing = blockTime(state, params);
  const passed = elapsed === undefined ? spacing : elapsed;
  if (!Number.isSafeInteger(passed) || passed < 0) throw new Error('the time before a block is a whole number of seconds');
  const seconds = Math.min(passed, MAX_GAP_BLOCK_TIMES * spacing);
  const beforeClock = state.clock;
  state.clock += seconds;
  if (height === 1) state.curve = initialCurve(params);
  if (!state.curve) throw new Error('missing curve state');
  advanceCurve(state, beforeClock);
  state.resolved = [];
  state.changed.add(leafName.globals);
  return { reward: work(target) };
}

// Project the pending miner credit onto the common block template.
export function rewardEffect(state, minerId, pending) {
  const old = state.accounts.get(minerId) ?? pending.retired?.get(minerId);
  return { record: accountRecord(state, old, (old?.level ?? 0n) + pending.hashes, old?.stash ?? 0n, old?.nonce ?? 0) };
}

/**
 * Everything a block does after its transactions: the reward and governance. `fees` is
 * the miner's part of the block's transaction fees.
 *
 * The miner is paid last. `pending` contains only hashes (reward plus fees).
 * With `minerId` null it is not credited to anyone and is returned instead. That
 * allows Chain.template to substitute the winner's account at job creation.
 *
 * Returns { reward, stash, fees, resolved, pending }. The compatibility field stash
 * is always zero. The resolved list includes decided and dropped proposals.
 */
export function finishBlock(state, { height, minerId, target, fees }, params) {
  if (height !== state.height) throw new Error('internal error: the block was not started');
  // One coin per expected hash: the reward is exactly the work the block proves.
  const reward = work(target);
  const stash = 0n;
  const pending = { hashes: reward + fees, stash };
  state.minted += reward;
  governance(state, { height, params, reward });
  state.changed.add(leafName.globals);
  if (minerId !== null) state.credit(minerId, 'hashes', pending.hashes);
  const result = { reward, stash, fees, resolved: state.resolved, pending: minerId === null ? pending : null };
  result.deleted = state.pruneEmpty(result.pending);
  return result;
}

/**
 * Applies a block's effects to `state` (callers pass a clone and discard it on failure).
 * block = { height, minerId (hex), target, txs: decoded transactions }
 * ctx   = { params, chainId }
 */
export function processBlock(state, block, ctx) {
  const start = startBlock(state, block, ctx.params);
  const txCtx = { height: block.height, params: ctx.params, chainId: ctx.chainId, reward: start.reward };
  let fees = 0n;
  for (const tx of block.txs) fees += applyTx(state, tx, txCtx);
  return finishBlock(state, { height: block.height, minerId: block.minerId, target: block.target, fees }, ctx.params);
}

// ---------------------------------------------------------------------------
// Inspection

/** Check conservation, proposal references, timing and the incremental state tree. */
export function audit(state, { tree = true } = {}) {
  let hashes = state.buyback;
  let stash = 0n;
  if (state.buyback < 0n) throw new Error('audit: negative buyback');
  for (const [id, record] of state.accounts) {
    if (record.stash < 0n || record.nonce < 0) throw new Error('audit: negative balance');
    if (record.born < 0 || record.born > state.height) throw new Error(`audit: account ${id} has an impossible birth block`);
    if (record.level < 0n) throw new Error('audit: negative hash balance');
    hashes += record.level;
    stash += record.stash;
  }
  for (const [id, c] of state.candidates) {
    if (c.status !== 'competing' || c.id !== id) throw new Error(`audit: candidate ${id} is in the wrong place`);
    let sum = 0n;
    for (const amount of c.backing.values()) sum += amount;
    if (sum !== c.backed || sum <= 0n) throw new Error(`audit: candidate ${id} backing total`);
    hashes += sum;
  }
  if (state.lead && !state.candidates.has(state.lead.id)) throw new Error('audit: the lead names a missing candidate');
  // Taking a proposal up drops every other, and no new one is taken until it is decided.
  if (state.active && state.candidates.size > 0) throw new Error('audit: a proposal competes while another is under consideration');
  // The clock of governance only moves forward, and nothing was taken or led at a time it has not reached.
  const reached = (at) => Number.isSafeInteger(at) && at >= 0 && at <= state.clock;
  if (!reached(state.clock)) throw new Error('audit: the clock of governance is not a count of seconds');
  if (state.lead && !reached(state.lead.at)) throw new Error('audit: the lead was taken at a time the clock has not reached');
  if (state.curve) ({ hashes, stash } = auditCurve(state, hashes, stash));
  if (hashes !== state.minted - state.burned) {
    throw new Error(`audit: hashes ${hashes} != minted ${state.minted} - burned ${state.burned}`);
  }
  if (stash !== state.stashSupply) throw new Error(`audit: stash ${stash} != supply ${state.stashSupply}`);

  // The incrementally maintained state tree must equal one built from scratch.
  if (tree && !state.root().equals(referenceRoot(state))) throw new Error('audit: the state tree is out of step with the state');
  return { hashes, stash };
}

/** A fingerprint of the whole ledger state; two nodes that agree on it agree on every balance. */
export function digest(state) {
  return toHex(state.root());
}
