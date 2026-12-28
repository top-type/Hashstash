// The ledger and its rules: balances, the block reward, rent, and governance.
// The description below applies to the public chain. The opt-in local
// exchange and settlement rules are in curve-market.js and CURVE.md.
//
// Two assets:
//   hashes  the reference currency. Minted only by mining, one per expected hash.
//   stash   the store of value. A fixed number of units accrues per day of the
//           governance clock. Either auction can issue this stash. Only a pass can
//           also issue the extra stash that funds a proposal. Stash cannot be
//           transferred: it changes hands only in a proposal's two auctions.
//
// Rent pays for the entire canonical account key and value, including the memo.
//   * rentTotal is a running meter of hashes per byte. Each stored balance is
//     paired with the meter reading when the account last changed. Its current
//     balance is that amount minus the meter advance times the record size.
//   * Each block collects the rate times the total paying bytes. The heap
//     identifies the few records that cannot pay. No ledger scan is needed.
//   * If a memo is unaffordable, drop it and charge the rest of the account.
//     An account that cannot pay even then is deleted unless it holds stash.
//     With stash it stays, and future credits first pay any debt into the buyback.
//   * Forced liquidation. If the buyback covers the scheduled stash at opening,
//     each account that owes rent offers stash in Pass. It offers enough at the
//     proposal's price to cover what it owes, or all it has. From there
//     they are offers like any others there, and what they sell for is paid to the
//     account, where it pays the rent first. Stash on offer still counts as stash the
//     account holds. One that has sold all its stash and still cannot pay holds nothing,
//     and is deleted.
//   * An address can be funded again later. That makes a new account with a new birth
//     block. A transaction names the birth block it was signed for, so nothing from the
//     address's earlier life can be replayed.
//   * Hashes backing a proposal or locked in an order are not in an account. They pay no
//     rent, and when released they are credited to the address, which creates the
//     account again if it is gone.
//
// The buyback. Every transaction fee is split between the miner of its block and the buyback: half
// each to begin with. All rent goes into the buyback, and anyone can pay hashes straight
// into it with a buyback transaction. Miners also keep the block reward. The buyback is the
// chain's buyback: governance spends it, in step 3 below.
//
// Governance runs as a cycle, one proposal at a time:
//
//   1. Competition. While nothing is under consideration, anyone can create a proposal
//      and anyone can back any proposal with hashes. The proposal that has held the lead
//      in backing for the lead period is taken under consideration. Every other proposal
//      is refunded and dropped, and no new one is taken until this one is decided: the
//      block after the one that decides it takes proposals again.
//
//   2. Consideration ("simple mint-futarchy"). The proposal has a price, a raise
//      amount and an instruction. Here the price is stated exactly as raise / mint,
//      where mint is the additional stash that would fund the proposal. When trading
//      opens, both auctions offer the same scheduled amount (baseMint) at that price.
//      Only the auction that settles issues it, and the hashes it raises are burned.
//        mint      scheduled stash + proposal stash + offers from holders. Execute
//                  the instruction against the proposal's raise.
//        nonmint   scheduled stash + offers from holders. No instruction.
//      If non-mint fills, it wins (status quo bias). Otherwise, if only mint fills, it
//      wins. If neither fills, nothing happens. A winner locks in only after the
//      leading outcome has held for a stability window; a flip restarts the clock.
//
//   3. The buyback. When a proposal is taken up, its backing joins the buyback
//      permanently. The buyback bids in BOTH auctions and burns the stash it buys
//      in the one that settles. All unspent hashes carry forward to the next proposal
//      alongside new fees, rent and direct payments. If neither auction fills, the
//      entire balance carries forward.
//
// The instruction. It pays the raised hashes to addresses and/or burns them. It can also
// carry steps, "halve X" or "raise X by half", for the rent rate, the minimum fee, the
// minimum backing, the lead period, the stability window, the miners' part of
// transaction fees, the rate of scheduled stash issuance, the block time, the block
// size and the number of places in the competition. Steps apply when the proposal's
// mint locks in. See Governed parameters below for the bounds on each number.
//
// Choices made here where the description above is silent:
//   * A block charges rent first, before its transactions. Every account that exists
//     when a block begins pays for that block; an account created in a block first pays
//     in the next one. (It also means an account cannot be deleted and created again in
//     the same block after sending a transaction, which is what makes naming the birth
//     block enough to stop replays.)
//   * Bids are stated in stash wanted. A bid locks ceil(stash * raise / mint) hashes.
//   * An auction fills when its bids cover its whole sell side: one with nothing for sale
//     is filled with no bids at all. The buyback counts as a bid. Even without
//     existing holders, scheduled supply gives either market something to sell.
//   * Backing and orders cannot be withdrawn or cancelled.
//   * The same hashes (or stash) back a participant's orders in both auctions, because
//     only one auction can ever settle.
//   * "Neither auction is filled" is treated like the other two outcomes: once it has
//     held through the stability window, the proposal closes and nothing happens.
//     Orders are refunded. The buyback keeps all its hashes.
//   * The leading outcome is judged once per block, after all its transactions.
//   * The lead period and the stability window are lengths of time, not counts of blocks:
//     so many block times. They are measured on a clock the ledger keeps, which counts
//     time only while blocks are coming. Each block adds the time that passed before it,
//     going by the dates of the blocks, and never more than ten block times. Counted in
//     blocks, a period could be rushed: after mining has stood still the blocks owed come
//     within seconds, and a miner far stronger than the rest can make blocks faster than
//     the difficulty follows. Counted in plain time, a period would run out while the
//     chain stands still and nobody can place an order. On this clock a stop of days
//     counts as ten block times, and blocks that come fast count as the seconds they took.
//   * Rounding always favours the system: buyers pay rounded up, sellers are paid
//     rounded down, and the difference (at most a few hashes) is burned. The miner's
//     part of a fee is rounded down too, and the odd hash goes to the buyback.
//   * The whole fee of a transaction is split, not only the minimum it has to pay.
//   * Backing and orders name their proposal by number and by the id of the
//     transaction that created it, so they can never attach to a different proposal.
//   * A step that cannot be applied (it would take a value out of its range, or the
//     parameter is switched off on this network) changes nothing; the rest of the
//     proposal stands.
//   * Rent sales enter Pass only when the opening buyback already covers all the
//     scheduled supply in Fail. Then a pass still requires unsold voluntary offers
//     at that price. Otherwise, unsold scheduled stash alone could force a sale.
//   * A forced sale's size is fixed when the proposal is taken up, from what the account
//     owes at that moment. That is before the block's miner is paid: a miner who owes
//     rent and mines that very block has stash offered even though the reward then pays
//     what was owed.
//   * A buyer's stash is paid for out of the hashes locked for the bid. Only what is
//     left of the lock comes back to the account, and only that pays rent it owes.
import { work, MAX_BLOCK_TIME } from './pow.js';
import { SECONDS_PER_DAY } from './params.js';
import { MIN_BLOCK_BYTES, MAX_BLOCK_BYTES } from './block.js';
import { verifyTx, STEP_PARAMS } from './tx.js';
import { sha256, toHex, bigMax, exa, MAX_U128 } from './util.js';
import { syncTree, hashOf, referenceRoot, buildTree, leafName, accountBalance, accountSize } from './statetree.js';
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
const NO_LOCK = Object.freeze({ hashes: 0n, stash: 0n });
const NO_STEPS = Object.freeze(Object.fromEntries(STEP_PARAMS.map((name) => [name, Object.freeze({ up: 0, halve: 0 })])));
/** The name under which the buyback takes its place among the bidders when stash is shared out. */
const BUYBACK = 'buyback';

function copyProposal(p) {
  if (p.policy) return { ...p, locks: new Map(p.locks) };
  return {
    ...p,
    bids: { mint: new Map(p.bids.mint), nonmint: new Map(p.bids.nonmint) },
    offers: { mint: new Map(p.offers.mint), nonmint: new Map(p.offers.nonmint) },
    locks: new Map(p.locks),
    totals: { ...p.totals },
  };
}

// ---------------------------------------------------------------------------
// Which accounts have run out
//
// Queue by the last rent meter reading at which the account can still pay.
// An unmodified record keeps the same deadline even if the rate changes.
// Obsolete entries are skipped when popped. The immutable leftist heap can
// be shared by clones. None of its derived fields enter the state commitment.
const units = (record) => record.rentAt === undefined ? 1n : BigInt(accountSize(record));
function deadline(record) {
  if (record.rentAt === undefined) return record.level;
  if (record.level < 0n) return -1n;
  return record.rentAt + record.level / units(record);
}

function accountRecord(state, old, balance, stash, nonce, memo = old?.memo ?? null) {
  const born = old ? old.born : state.height;
  if (state.curve) return { level: balance, stash, nonce, born, memo };
  return state.byteRent
    ? { level: balance, stash, nonce, born, rentAt: state.rentTotal, memo }
    : { level: state.rentTotal + balance, stash, nonce, born };
}

const rankOf = (node) => (node === null ? 0 : node.rank);
const queueEntry = (level, id) => ({ level, id, left: null, right: null, rank: 1 });

function mergeQueues(a, b) {
  if (a === null) return b;
  if (b === null) return a;
  if (b.level < a.level) [a, b] = [b, a];
  const right = mergeQueues(a.right, b);
  const left = a.left;
  // Keep the shorter path on the right, which is the only side a merge walks down.
  return rankOf(left) >= right.rank
    ? { level: a.level, id: a.id, left, right, rank: right.rank + 1 }
    : { level: a.level, id: a.id, left: right, right: left, rank: rankOf(left) + 1 };
}

/** A heap holding one entry per account that still has hashes to run out of. */
function buildQueue(accounts, rentTotal) {
  let layer = [];
  for (const [id, record] of accounts) {
    const last = deadline(record);
    if (last >= rentTotal) layer.push(queueEntry(last, id));
  }
  while (layer.length > 1) {
    const next = [];
    for (let i = 0; i < layer.length; i += 2) next.push(i + 1 < layer.length ? mergeQueues(layer[i], layer[i + 1]) : layer[i]);
    layer = next;
  }
  return layer.length > 0 ? layer[0] : null;
}

// ---------------------------------------------------------------------------
// State

/**
 * The full ledger state after some block.
 *
 * clone() is a cheap shallow copy: account records are never modified in place, and a
 * proposal record is copied the first time a given State instance writes to it.
 */
export class State {
  constructor() {
    this.height = 0; // the block being processed, or the last one processed
    this.accounts = new Map(); // account id -> immutable balance checkpoint, stash, nonce, birth block and memo
    this.byteRent = false; // becomes true at the start of the first byte-priced block
    this.rentTotal = 0n; // cumulative hashes charged per rent unit
    this.payingUnits = 0n; // derived sum of bytes still able to pay, rebuilt on restore
    this.clock = 0; // seconds of time while blocks were coming: what the periods of governance are counted on
    this.buyback = 0n; // unspent hashes, fee shares, rent and direct payments for the next proposal
    this.curve = null; // present only on the isolated curve network after block one
    this.outOfHashes = 0; // accounts kept for their stash whose hashes have run out: they owe their rent
    this.steps = NO_STEPS; // for each governed parameter, how often it was raised by half and how often halved
    this.candidates = new Map(); // proposals competing for consideration: number -> record
    this.lead = null; // { id, since, at }: the best-backed candidate, the block it took the lead in, and the clock's reading then
    this.active = null; // the one proposal under consideration, if any
    this.nextProposalId = 1;
    this.minted = 0n; // hashes ever created by mining
    this.burned = 0n; // instructions, scheduled sales and rounding
    this.stashSupply = 0n;
    this.pendingStash = 0n; // accrued for the next pair of auctions, still unissued
    // Bookkeeping, not part of the ledger itself:
    this.resolved = []; // proposals that left the ledger in the block being processed
    this.owned = new Set(); // proposal numbers whose records this instance may modify in place
    this.tree = null; // the state tree (statetree.js) as of the last time the root was computed
    this.changed = new Set([leafName.globals]); // leaves of that tree that are out of date since then
    this.queue = null; // accounts by level, lowest on top (see above)
    this.emptied = new Set(); // curve accounts to recheck after settlement and miner credit
    this.queued = 0; // entries in that queue, stale ones included
  }

  clone() {
    // Stale queue entries only leave when they surface. Once they outnumber the
    // accounts, start the queue over with one entry per account.
    if (this.queued > 2 * this.accounts.size + 64) this.reindex();
    const s = new State();
    s.height = this.height;
    s.accounts = new Map(this.accounts);
    s.rentTotal = this.rentTotal;
    s.byteRent = this.byteRent;
    s.payingUnits = this.payingUnits;
    s.clock = this.clock;
    s.buyback = this.buyback;
    s.curve = this.curve && cloneCurve(this.curve);
    s.outOfHashes = this.outOfHashes;
    if (s.curve) delete s.steps;
    else s.steps = this.steps;
    s.candidates = new Map(this.candidates);
    s.lead = this.lead;
    s.active = this.active;
    s.nextProposalId = this.nextProposalId;
    s.minted = this.minted;
    s.burned = this.burned;
    s.stashSupply = this.stashSupply;
    if (this.curve) delete s.pendingStash;
    else s.pendingStash = this.pendingStash;
    s.tree = this.tree; // tree nodes are never modified, so the copy can share them
    s.changed = new Set(this.changed);
    s.queue = this.queue; // likewise
    s.queued = this.queued;
    s.emptied = new Set(this.emptied);
    // The records are now shared, so neither copy may keep modifying them in place.
    this.owned = new Set();
    return s;
  }

  reindex() {
    if (this.curve) return;
    this.queue = buildQueue(this.accounts, this.rentTotal);
    this.queued = this.accounts.size - this.outOfHashes;
  }

  /**
   * A state put together from ledger data that was written down (see ledgerfile.js: a
   * change to what a State holds needs its format number raised). The data is taken as it
   * is given. What a State keeps beside it is worked out here: the state tree, the rent
   * queue, and the count of accounts that owe rent. Whoever calls this checks the result
   * against a block's state root before building on it.
   */
  static restore(data) {
    const s = new State();
    s.height = data.height;
    s.accounts = data.accounts;
    s.rentTotal = data.rentTotal;
    s.byteRent = data.byteRent ?? false;
    s.clock = data.clock;
    s.buyback = data.buyback;
    s.curve = data.curve ?? null;
    if (s.curve) delete s.steps;
    else s.steps = Object.fromEntries(STEP_PARAMS.map((name) => [name, { up: data.steps[name].up, halve: data.steps[name].halve }]));
    s.candidates = data.candidates;
    s.lead = data.lead;
    s.active = data.active;
    s.nextProposalId = data.nextProposalId;
    s.minted = data.minted;
    s.burned = data.burned;
    s.stashSupply = data.stashSupply;
    if (s.curve) delete s.pendingStash;
    else s.pendingStash = data.pendingStash;
    if (!s.curve) for (const record of s.accounts.values()) {
      if (accountBalance(record, s.rentTotal) < 0n) s.outOfHashes += 1;
      else s.payingUnits += units(record);
    }
    s.tree = buildTree(s);
    s.changed = new Set();
    s.reindex();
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

  /** Convert the old flat meter just once, preserving both balances and arrears. */
  beginByteRent() {
    const before = this.rentTotal;
    this.byteRent = true;
    this.rentTotal = 0n;
    this.payingUnits = 0n;
    for (const [id, old] of this.accounts) {
      const record = accountRecord(this, old, accountBalance(old, before), old.stash, old.nonce);
      this.accounts.set(id, record);
      if (record.level >= 0n) this.payingUnits += units(record);
      this.changed.add(leafName.account(id));
    }
    this.reindex();
  }

  /** An address with no account reads as holding nothing. */
  account(id) {
    const record = this.accounts.get(id);
    if (!record) return EMPTY_ACCOUNT;
    const hashes = bigMax(accountBalance(record, this.rentTotal), 0n);
    return { hashes, stash: record.stash, nonce: record.nonce, born: record.born, ...(this.byteRent || this.curve ? { memo: record.memo } : {}) };
  }

  owed(id) {
    const record = this.accounts.get(id);
    return record ? bigMax(-accountBalance(record, this.rentTotal), 0n) : 0n;
  }

  // During rent collection the old record was counted at the previous meter.
  // Elsewhere both sides use the current meter. Replacing a record never
  // retroactively reprices the blocks for which it has already paid.
  replaceAccount(id, record, before = this.rentTotal) {
    const old = this.accounts.get(id);
    const previous = old ? deadline(old) : -1n;
    if (old) {
      if (previous < before) this.outOfHashes -= 1;
      else this.payingUnits -= units(old);
    }
    if (old !== record) this.changed.add(leafName.account(id));
    if (!record) {
      this.accounts.delete(id);
      return;
    }
    this.accounts.set(id, record);
    const last = deadline(record);
    if (last < this.rentTotal) this.outOfHashes += 1;
    else {
      this.payingUnits += units(record);
      if (last !== previous) {
        this.queue = mergeQueues(this.queue, queueEntry(last, id));
        this.queued += 1;
      }
    }
  }

  /** Credits first repay any outstanding rent. Only setmemo changes a memo. */
  setAccount(id, { hashes, stash, nonce }, memo) {
    if (hashes < 0n || stash < 0n) throw new Error('internal error: negative balance');
    if (this.curve) {
      // Retain the nonce even when the account is briefly empty. Another
      // payment or settlement later in this block can still refill it.
      this.accounts.set(id, accountRecord(this, this.accounts.get(id), hashes, stash, nonce, memo));
      this.changed.add(leafName.account(id));
      if (hashes || stash) this.emptied.delete(id);
      else this.emptied.add(id);
      return;
    }
    const owed = this.owed(id);
    const balance = hashes - owed;
    if (owed && hashes) {
      this.buyback += hashes < owed ? hashes : owed;
      this.changed.add(leafName.globals);
    }
    const empty = balance < 0n || (balance === 0n && nonce === 0);
    if (empty && stash === 0n && !this.hasPosition(id)) this.replaceAccount(id, null);
    else this.replaceAccount(id, accountRecord(this, this.accounts.get(id), balance, stash, nonce, memo));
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

  // Keep the account identity while a holder is offering stash or while a
  // curve trader has any contingent output or unused input to settle.
  hasPosition(id) {
    const lock = this.active?.locks.get(id);
    return !!lock && (!!this.curve || lock.stash > 0n);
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

  debit(id, asset, amount) {
    if (amount === 0n) return;
    const a = this.account(id);
    this.setAccount(id, { ...a, [asset]: a[asset] - amount });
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
      this.active = copyProposal(this.active);
      this.owned.add(this.active.id);
    }
    return this.active;
  }

  /** Any proposal still in the ledger: competing, or under consideration. */
  proposal(id) {
    return this.active && this.active.id === id ? this.active : (this.candidates.get(id) ?? null);
  }
}

// ---------------------------------------------------------------------------
// Prices

/** Hashes a buyer pays (and must lock) for `stash` at the proposal's price, rounded up. */
export function costOf(p, stash) {
  return stash === 0n ? 0n : (stash * p.raise + p.mint - 1n) / p.mint;
}

/** Hashes a seller receives for `stash` at the proposal's price, rounded down. */
export function proceedsOf(p, stash) {
  return (stash * p.raise) / p.mint;
}

/** Both balances use 10^18 base units. Keep at least 12 significant digits even below one EH per stash. */
export function priceQuote({ raise, mint }) {
  const places = 12 + Math.max(0, mint.toString().length - raise.toString().length);
  const scale = 10n ** BigInt(places);
  const numerator = raise * scale;
  const scaled = numerator / mint;
  const fraction = (scaled % scale).toString().padStart(places, '0').replace(/0+$/, '');
  const price = fraction ? `${scaled / scale}.${fraction}` : `${scaled / scale}`;
  return { price, priceApproximate: numerator % mint !== 0n };
}

export function priceString(p) {
  return priceQuote(p).price;
}

// ---------------------------------------------------------------------------
// Governed parameters
//
// Ten numbers can be moved by proposals. A step either halves a number or raises it by
// half:
//
//   stash      stash offered per governance day       = stashPerDay
//   rent       hashes per account byte per block      = block reward / rentDivisor
//   fee        smallest fee for a byte of transaction = minFee, an amount of hashes
//   backing    smallest backing of a new proposal     = block reward / minBackingDivisor
//   lead       block times a proposal must lead the competition to be taken up
//   window     block times a leading outcome must hold to lock in
//   miners     the miners' part of every transaction fee, against the buyback's part
//   blocktime  seconds between blocks that the difficulty aims for
//   blocksize  the most bytes a block may have
//   candidates the number of proposals that can compete at once
//
// The network parameters give each number's starting value. The state holds, for each,
// how many times it has been raised by half and how many times it has been halved, and
// the number in force is the starting value x 3^raised / 2^(raised + halved), rounded
// down where it has to be whole. The two kinds of step do not undo each other (half of
// one and a half is three quarters), so between them they can take a number as close as
// anyone likes to any value in its range. Keeping the two counts rather than the number
// means no rounding is carried from one step to the next.
//
// Rent and minimum backing scale with the block reward. The fee per byte and
// scheduled stash per day start from fixed amounts. An initial zero disables an
// amount. A positive starting schedule can round down to zero per day. Its
// step counters are retained so later raises still use the exact fraction.
//
// The fee split is a ratio, miners : buyback, starting at the network's feeSplit (1 : 1, half
// each). Raising `miners` by half makes it 3 : 2, three fifths to miners; halving it
// makes it 1 : 2, one third. No step cuts a side off.
//
// The block time is never less than a second, and never more than a header can state
// (MAX_BLOCK_TIME in pow.js). A block always has room for a proposal that can
// increase the block size. The wire format sets the upper bound.

const RATE_BASE = { rent: 'rentDivisor', backing: 'minBackingDivisor' };
const FIXED_BASE = { fee: 'minFee', stash: 'stashPerDay' };
const minimumAmount = (name) => name === 'stash' ? 0n : 1n;
const maximumAmount = (name) => name === 'stash' ? MAX_U128 * SECONDS_PER_DAY : MAX_U128;
const AMOUNTS = [...Object.keys(FIXED_BASE), ...Object.keys(RATE_BASE)];
const MAX_U32 = 2 ** 32 - 1;
/** The most one block adds to the clock of governance, in block times. */
export const MAX_GAP_BLOCK_TIMES = 10;
// The whole numbers: where each starts, and the range it stays in.
const WHOLE = {
  lead: { base: 'leadPeriod', least: 1, most: MAX_U32 },
  window: { base: 'stabilityWindow', least: 1, most: MAX_U32 },
  blocktime: { base: 'targetSpacing', least: 1, most: MAX_BLOCK_TIME },
  blocksize: { base: 'maxBlockBytes', least: MIN_BLOCK_BYTES, most: MAX_BLOCK_BYTES },
  candidates: { base: 'maxCandidates', least: 1, most: MAX_U32 },
};
// Amounts are below 2^128. Once one side of the fee split outweighs the other by that
// much, a further step would not change how any fee is divided.
const MAX_SPLIT_BITS = 128n;
const MAX_STEPS = MAX_U32; // each count is stored in four bytes

/** 3 to the power n, worked out when asked for. (A table of every power grew with the step counts, without end.) */
const pow3 = (n) => 3n ** BigInt(n);
/** What steps have made of a starting value: value x 3^up / 2^(up + halve), rounded down. */
const stepped = (value, { up, halve }) => (BigInt(value) * pow3(up)) >> BigInt(up + halve);

/** Whether an amount is switched off on this network: nothing can switch it on. */
const startsOff = (params, name) => BigInt(params[FIXED_BASE[name] ?? RATE_BASE[name]]) === 0n;
function startOf(params, name, reward, steps) {
  if (FIXED_BASE[name]) return stepped(params[FIXED_BASE[name]], steps);
  const { up, halve } = steps;
  return (reward * pow3(up)) / (BigInt(params[RATE_BASE[name]]) << BigInt(up + halve));
}

/** Current whole units, including zero if a stash schedule rounds down that far. */
function amountOf(state, params, name, reward) {
  if (startsOff(params, name)) return 0n;
  const amount = startOf(params, name, reward, state.steps[name]);
  const max = maximumAmount(name);
  return amount > max ? max : bigMax(minimumAmount(name), amount);
}

/** Atomic units scheduled for 86,400 seconds on the governance clock. */
export function stashPerDay(state, params) {
  if (params.curve) throw new Error('no scheduled stash issuance on the curve');
  return amountOf(state, params, 'stash');
}

/** Rounded down for clients that still display a whole number of atoms per second. */
export function stashPerSecond(state, params) {
  return stashPerDay(state, params) / SECONDS_PER_DAY;
}

/** Hashes per byte of stored account data (per account on the original network). */
export function rentPerBlock(state, reward, params) {
  return params.curve ? 0n : amountOf(state, params, 'rent', reward);
}

/**
 * Smallest fee a transaction may pay for each of its bytes, in a block with this reward.
 * A transaction pays for its length, so that a long memo costs what it takes up.
 */
export function feePerByte(state, reward, params) {
  return state.curve?.fee ?? amountOf(state, params, 'fee', reward);
}

/** Smallest backing a new proposal must start with. Never below 1. */
export function minimumBacking(state, reward, params) {
  if (params.curve) {
    const ppm = state.curve?.backing ?? params.curveBacking;
    return bigMax(reward * BigInt(ppm) / 1_000_000n, 1n);
  }
  return bigMax(amountOf(state, params, 'backing', reward), 1n);
}

/**
 * The two weights a transaction fee is divided by, miners : buyback. The
 * miner's part of a fee is fee * miners / (miners + buyback).
 */
export function feeSplit(state, params) {
  if (params.curve) {
    const miners = BigInt(state.curve?.miners ?? params.curveMiners);
    return { miners, buyback: 1_000_000n - miners };
  }
  const { up, halve } = state.steps.miners;
  return { miners: BigInt(params.feeSplit.miners) * pow3(up), buyback: BigInt(params.feeSplit.buyback) << BigInt(up + halve) };
}

/** The miner's part of a transaction fee, rounded down. The rest goes to the buyback. */
export function minersPart(state, fee, params) {
  const { miners, buyback } = feeSplit(state, params);
  return (fee * miners) / (miners + buyback);
}

const wholeOf = (state, params, name) => state.curve?.[name] ?? Number(stepped(params[WHOLE[name].base], state.steps[name]));

/** How long the best-backed proposal must hold the lead to be taken under consideration, in block times. */
export function leadPeriod(state, params) {
  return wholeOf(state, params, 'lead');
}

/** How long a leading outcome must hold before it locks in, in block times. */
export function stabilityWindow(state, params) {
  return wholeOf(state, params, 'window');
}

/** The lead period as the length of time it is, in seconds: so many block times. */
export function leadSeconds(state, params) {
  return params.curve ? state.curve?.lead ?? params.curveLead : leadPeriod(state, params) * blockTime(state, params);
}

/** The stability window as the length of time it is, in seconds. */
export function windowSeconds(state, params) {
  return params.curve ? state.curve?.window ?? params.curveWindow : stabilityWindow(state, params) * blockTime(state, params);
}

/** Seconds between blocks that the difficulty aims for. The next block's header must state exactly this. */
export function blockTime(state, params) {
  return wholeOf(state, params, 'blocktime');
}

/** The most bytes the next block may have. */
export function blockBytes(state, params) {
  return wholeOf(state, params, 'blocksize');
}

/** Number of places in the next or current proposal competition. */
export function candidateLimit(state, params) {
  return wholeOf(state, params, 'candidates');
}

/**
 * Applies the steps of a proposal whose mint just locked in. Returns each step with
 * whether it took effect. `reward` is the reward of the block it locks in at.
 */
function applySteps(state, steps, reward, params) {
  const outcome = [];
  for (const { param, direction } of steps) {
    const now = state.steps[param];
    const after = Object.freeze(direction === 'up' ? { up: now.up + 1, halve: now.halve } : { up: now.up, halve: now.halve + 1 });
    let applied;
    if (after.up > MAX_STEPS || after.halve > MAX_STEPS) applied = false;
    else if (AMOUNTS.includes(param)) {
      if (startsOff(params, param)) applied = false;
      // Raised, an amount has to stay a number the chain can state. Nothing else is in its way.
      else if (direction === 'up') applied = startOf(params, param, reward, after) <= maximumAmount(param);
      else applied = amountOf(state, params, param, reward) > minimumAmount(param);
    } else if (param === 'miners') {
      // A side that starts with nothing stays at nothing, so there is no ratio to move.
      const miners = BigInt(params.feeSplit.miners) * pow3(after.up);
      const buyback = BigInt(params.feeSplit.buyback) << BigInt(after.up + after.halve);
      applied = miners > 0n && buyback > 0n && miners <= buyback << MAX_SPLIT_BITS && buyback <= miners << MAX_SPLIT_BITS;
    } else {
      const { base, least, most } = WHOLE[param];
      const next = stepped(params[base], after);
      applied = next >= BigInt(least) && next <= BigInt(most);
    }
    if (applied) {
      state.steps = Object.freeze({ ...state.steps, [param]: after });
      state.changed.add(leafName.globals);
    }
    outcome.push({ param, direction, applied });
  }
  return outcome;
}

// ---------------------------------------------------------------------------
// Transactions

const totalKey = (kind, auction) => `${kind}${auction === 'mint' ? 'Mint' : 'Nonmint'}`;

/** What to tell a sender who cannot cover a transaction. One who owes rent is told that. */
function shortOfHashes(state, id) {
  const owed = state.owed(id);
  if (owed === 0n) return 'not enough hashes';
  return `not enough hashes: the account owes ${exa(owed)} EH of rent, which the first hashes it receives will pay`;
}

// Each kind of transaction has a function below that makes the checks of its kind and
// changes nothing. What it returns makes the changes. applyTx calls that once the
// signature has been checked as well, which it leaves for last (see there).

/** A transfer moves hashes. Stash cannot be transferred. */
function checkTransfer(state, tx, account) {
  if (tx.amount <= 0n) throw new TxError('amount must be positive');
  if (account.hashes < tx.fee + tx.amount) throw new TxError(shortOfHashes(state, tx.sender));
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
  if (account.hashes < tx.fee + tx.amount) throw new TxError(shortOfHashes(state, tx.sender));
  return () => {
    state.setAccount(tx.sender, { ...account, hashes: account.hashes - tx.fee - tx.amount, nonce: account.nonce + 1 });
    state.buyback += tx.amount;
    state.changed.add(leafName.globals);
  };
}

// The memo bytes on this transaction alone replace the signer's public memo.
// An empty payload clears it. No memo on a payment can edit either account.
function checkSetMemo(state, tx, account) {
  if (!state.byteRent && !state.curve) throw new TxError('account memos are not active yet');
  if (account.hashes < tx.fee || (tx.memo && state.owed(tx.sender))) throw new TxError(shortOfHashes(state, tx.sender));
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
  if (state.curve) {
    validatePolicy(tx, state.curve);
    if (!state.curve.spot.supply) throw new TxError('a governance decision needs a funded stash reserve');
  } else {
    if (tx.policy !== undefined) throw new TxError('curve proposals are disabled on this chain');
    if (tx.raise <= 0n) throw new TxError('raise must be positive');
    if (tx.mint <= 0n) throw new TxError('mint must be positive');
  }
  let total = tx.burn;
  for (const payment of tx.payments) {
    if (payment.amount <= 0n) throw new TxError('each payment must be positive');
    total += payment.amount;
  }
  if (total !== tx.raise) throw new TxError('payments plus burn must add up to exactly the raise');
  const stepped = new Set();
  if (!state.curve) for (const step of tx.steps) {
    if (stepped.has(step.param)) throw new TxError(`the instruction changes "${step.param}" more than once`);
    stepped.add(step.param);
  }
  const floor = minimumBacking(state, ctx.reward, ctx.params);
  if (tx.backing < floor) throw new TxError(`a proposal must be backed with at least ${exa(floor)} EH`);
  if (account.hashes < tx.fee + tx.backing) throw new TxError(shortOfHashes(state, tx.sender));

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
      ...(state.curve ? { policy: { ...tx.policy } } : { mint: tx.mint }),
      burn: tx.burn,
      payments: tx.payments.map((p) => ({ to: p.to, amount: p.amount })),
      ...(!state.curve && { steps: tx.steps.map((s) => ({ param: s.param, direction: s.direction })) }),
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
  if (account.hashes < tx.fee + tx.amount) throw new TxError(shortOfHashes(state, tx.sender));
  return () => {
    state.setAccount(tx.sender, { ...account, hashes: account.hashes - tx.fee - tx.amount, nonce: account.nonce + 1 });
    const w = state.writableCandidate(c.id);
    w.backing.set(tx.sender, (w.backing.get(tx.sender) ?? 0n) + tx.amount);
    w.backed += tx.amount;
    state.changed.add(leafName.candidate(c.id));
    state.changed.add(leafName.backing(c.id, tx.sender));
  };
}

function checkOrder(state, tx, account) {
  const p = state.active;
  if (!p || p.id !== tx.proposal) throw new TxError(`proposal ${tx.proposal} is not under consideration`);
  if (p.key !== tx.key) throw new TxError(`proposal ${tx.proposal} is not the proposal this transaction was signed for`);
  if (tx.stash <= 0n) throw new TxError('stash amount must be positive');

  const isBid = tx.type === 'bid';
  const book = isBid ? p.bids : p.offers;
  const mine = { mint: book.mint.get(tx.sender) ?? 0n, nonmint: book.nonmint.get(tx.sender) ?? 0n };
  mine[tx.auction] += tx.stash;
  if (mine[tx.auction] > MAX_U128) throw new TxError('order too large');

  // Only one auction can settle, so the lock is the larger of the two commitments.
  const lock = p.locks.get(tx.sender) ?? NO_LOCK;
  let needHashes = tx.fee;
  let needStash = 0n;
  let newLock;
  if (isBid) {
    const required = bigMax(costOf(p, mine.mint), costOf(p, mine.nonmint));
    needHashes += required - lock.hashes;
    newLock = { hashes: required, stash: lock.stash };
  } else {
    const required = bigMax(mine.mint, mine.nonmint);
    needStash = required - lock.stash;
    newLock = { hashes: lock.hashes, stash: required };
  }
  if (account.hashes < needHashes) throw new TxError(shortOfHashes(state, tx.sender));
  if (account.stash < needStash) throw new TxError('not enough stash');

  return () => {
    const w = state.writableActive();
    (isBid ? w.bids : w.offers)[tx.auction].set(tx.sender, mine[tx.auction]);
    w.totals[totalKey(tx.type, tx.auction)] += tx.stash;
    w.locks.set(tx.sender, newLock);
    state.changed.add(leafName.proposal);
    state.changed.add(leafName.order(tx.sender));
    // The books first: stash on offer still counts as stash the account holds.
    state.setAccount(tx.sender, {
      hashes: account.hashes - needHashes,
      stash: account.stash - needStash,
      nonce: account.nonce + 1,
    });
  };
}

/**
 * Applies one transaction to `state`. Throws TxError and leaves the state untouched if
 * the transaction is not valid at this point. Its fee is split between the miner and the
 * buyback (see feeSplit). Returns the miner's part; the rest has gone to the buyback.
 * ctx = { height, params, chainId, reward } where reward is the block's reward
 *
 * The signature is checked last. Checking it is by far the most work a transaction asks
 * of a node, and every other check costs next to nothing: a transaction that fails one of
 * those is turned down before any of that work is done, so sending them by the thousand
 * costs a node nothing to speak of.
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
    if (!state.curve) throw new TxError('transfer expiry is disabled on this network');
    if (ctx.height > tx.expiry) throw new TxError('transfer has expired');
  }
  const perByte = feePerByte(state, ctx.reward, ctx.params);
  const floor = perByte * BigInt(tx.size);
  if (tx.fee < floor) throw new TxError(`fee is below the minimum of ${exa(floor)} EH for a transaction of ${tx.size} bytes, at ${exa(perByte)} EH a byte`);
  // The signature fixes the exact storage cost. A changed recipient,
  // memo length or fee schedule can never convert it into a miner tip.
  const storage = state.curve
    ? storageCost(tx, state.accounts.has(tx.to), record.memo, state.curve.storage) : 0n;
  if ((tx.storageFee ?? 0n) !== storage) throw new TxError(`storage fee must be exactly ${storage} hashes`);
  const totalFee = tx.fee + storage;
  let sale;
  if (state.curve && tx.type !== 'swap' && totalFee > 0n) {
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
  else if (tx.type === 'swap' && state.curve) change = checkSwap(state, tx, account);
  else if (!state.curve && (tx.type === 'bid' || tx.type === 'offer')) change = checkOrder(state, tx, account);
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
  if (state.curve) {
    // Winning backing can no longer be refunded.
    for (const id of c.backing.keys()) state.emptied.add(id);
    state.buyback += c.backed;
    state.active = {
      ...c, status: 'open', takenUp: height, locks: new Map(),
    };
    openCurve(state, window);
    return;
  }
  // Snapshot the carried balance and fresh collections, then add this proposal's backing.
  const collected = state.buyback;
  state.buyback = 0n;
  // Both books use this one snapshot. Time during trading accrues for the next pair.
  const baseMint = state.pendingStash;
  state.pendingStash = 0n;
  const p = {
    id: c.id,
    key: c.key,
    proposer: c.proposer,
    raise: c.raise,
    mint: c.mint,
    baseMint,
    burn: c.burn,
    payments: c.payments,
    steps: c.steps,
    memo: c.memo,
    created: c.created,
    backing: c.backing, // kept as a record of who backed it
    buyback: c.backed + collected, // its backing has joined the buyback: one buyer in both auctions
    collected, // how much of that was collected before; the rest is the backing
    buybackStash: ((c.backed + collected) * c.mint) / c.raise,
    takenUp: height,
    status: 'open',
    leader: 'none',
    leaderSince: height,
    leaderAt: state.clock, // the clock's reading then: the stability window is counted from here
    bids: { mint: new Map(), nonmint: new Map() }, // account -> stash wanted
    offers: { mint: new Map(), nonmint: new Map() }, // account -> stash offered
    totals: { bidMint: 0n, offerMint: 0n, bidNonmint: 0n, offerNonmint: 0n },
    locks: new Map(), // account -> { hashes, stash } held until the proposal resolves
    resolved: null,
    result: null,
  };
  state.active = p;
  state.owned.add(p.id);
  // Without this condition, scheduled inventory alone could leave Fail unfilled
  // at a price at which no holder volunteered to sell, triggering forced sales.
  if (p.buybackStash >= baseMint) liquidate(state, p);
  p.leader = standing(p).leader;
}

/**
 * When the buyback covers the scheduled issue, offer enough of each debtor's
 * stash in Pass to cover its debt at the opening price. These are
 * offers like any others in that auction: they count in its sell side, they are locked
 * until the proposal is decided, and what they sell for is paid to the account, where it
 * pays the rent owed first. If the mint does not go through, they come back unsold.
 */
function liquidate(state, p) {
  if (state.outOfHashes === 0) return;
  const owing = [];
  for (const [id, record] of state.accounts) if (accountBalance(record, state.rentTotal) < 0n) owing.push(id);
  owing.sort();
  for (const id of owing) {
    const record = state.accounts.get(id);
    const owed = state.owed(id);
    // The least stash whose proceeds, rounded down as for any seller, cover what is owed.
    const needed = (owed * p.mint + p.raise - 1n) / p.raise;
    const stash = needed < record.stash ? needed : record.stash;
    if (stash === 0n) continue;
    p.offers.mint.set(id, stash);
    p.totals.offerMint += stash;
    p.locks.set(id, { hashes: 0n, stash: stash });
    state.changed.add(leafName.order(id));
    state.setAccount(id, { hashes: 0n, stash: record.stash - stash, nonce: record.nonce });
  }
}

// ---------------------------------------------------------------------------
// Governance: the two conditional auctions

/**
 * Which auctions are filled right now, and the outcome that leads because of it.
 * The buyback bids in both auctions alongside everyone else.
 */
export function standing(p) {
  if (p.policy) throw new Error('use curveLeader with the active market books');
  const t = p.totals;
  const bidMint = t.bidMint + p.buybackStash;
  const bidNonmint = t.bidNonmint + p.buybackStash;
  const mintFilled = bidMint >= p.baseMint + p.mint + t.offerMint;
  const nonmintFilled = bidNonmint >= p.baseMint + t.offerNonmint;
  return { mintFilled, nonmintFilled, leader: nonmintFilled ? 'nonmint' : mintFilled ? 'mint' : 'none' };
}

/**
 * Pro-rata allocation of `supply` stash across bids. Each bidder gets
 * floor(bid * supply / totalBids); the little stash left by rounding goes one each to
 * bidders in name order. Requires totalBids >= supply.
 */
function allocate(bids, totalBids, supply) {
  const ids = [...bids.keys()].sort();
  const allocation = new Map();
  let given = 0n;
  for (const id of ids) {
    const share = (bids.get(id) * supply) / totalBids;
    allocation.set(id, share);
    given += share;
  }
  let left = supply - given;
  for (const id of ids) {
    if (left === 0n) break;
    if (allocation.get(id) < bids.get(id)) {
      allocation.set(id, allocation.get(id) + 1n);
      left -= 1n;
    }
  }
  if (left !== 0n) throw new Error('internal error: allocation did not exhaust the supply');
  return allocation;
}

/**
 * Closes the proposal under consideration.
 * outcome: 'mint' | 'nonmint' | 'none' (neither auction filled)
 * ctx = { height, params, reward }
 */
function resolve(state, p, outcome, ctx) {
  const { height } = ctx;
  // The proposal and every order in its books leave the state tree.
  state.changed.add(leafName.proposal);
  state.changed.add(leafName.globals);
  for (const who of p.locks.keys()) state.changed.add(leafName.order(who));
  // What each participant gets back: everything they had locked, as changed by the winning
  // auction's trades. It is handed over in one piece at the end, so a buyer's stash is
  // paid for out of the hashes locked for them before any of those hashes count as
  // received (which matters to an account that owes rent).
  const back = new Map();
  for (const [id, lock] of p.locks) back.set(id, { hashes: lock.hashes, stash: lock.stash });
  const result = {
    outcome,
    height,
    stashSold: 0n,
    stashMinted: 0n, // total scheduled and proposal issuance
    baseMinted: 0n,
    baseBurned: 0n, // hashes paid for scheduled stash, excluding rounding
    stashBurned: 0n, // bought by the buyback and destroyed
    paidByBuyers: 0n, // includes what the buyback paid
    paidToSellers: 0n,
    paidByInstruction: 0n,
    burnedByInstruction: 0n,
    buybackSpent: 0n, // the buyback's hashes that bought stash
    buybackCarried: 0n, // unspent hashes available for the next proposal
    dustBurned: 0n,
    steps: [], // the instruction's parameter steps, and whether each took effect
    allocations: {},
  };

  if (outcome === 'none') {
    // The whole unsold lot joins what accrued while the markets were open.
    state.pendingStash += p.baseMint;
  } else {
    const offered = outcome === 'mint' ? p.totals.offerMint : p.totals.offerNonmint;
    const totalBids = (outcome === 'mint' ? p.totals.bidMint : p.totals.bidNonmint) + p.buybackStash;
    result.baseMinted = p.baseMint;
    result.stashMinted = p.baseMint + (outcome === 'mint' ? p.mint : 0n);
    const supply = result.stashMinted + offered;
    if (supply > 0n) {
      const bids = new Map(p.bids[outcome]);
      if (p.buybackStash > 0n) bids.set(BUYBACK, p.buybackStash);
      for (const [id, stash] of allocate(bids, totalBids, supply)) {
        if (stash === 0n) continue;
        const pay = costOf(p, stash);
        result.paidByBuyers += pay;
        if (id === BUYBACK) {
          // Buy and burn: the buyback pays like any buyer, and its stash ceases to exist.
          result.buybackSpent = pay;
          result.stashBurned = stash;
        } else {
          const mine = back.get(id);
          mine.hashes -= pay;
          mine.stash += stash;
          result.allocations[id] = stash;
        }
      }
      for (const [id, stash] of p.offers[outcome]) {
        const proceeds = proceedsOf(p, stash);
        const mine = back.get(id);
        mine.stash -= stash;
        mine.hashes += proceeds;
        result.paidToSellers += proceeds;
      }
      result.stashSold = supply;
    }
    // Sell the scheduled tranche at exactly the same price as a holder. Only
    // the proposal-specific tranche can finance the instruction.
    state.stashSupply += result.stashMinted;
    result.baseBurned = proceedsOf(p, p.baseMint);
    state.burned += result.baseBurned;
    let owed = result.paidToSellers + result.baseBurned;
    if (outcome === 'mint') {
      // The instruction executes against the raised hashes: pay, then burn.
      for (const payment of p.payments) {
        state.credit(payment.to, 'hashes', payment.amount);
        result.paidByInstruction += payment.amount;
      }
      state.burned += p.burn;
      result.burnedByInstruction = p.burn;
      owed += p.raise;
    }
    state.stashSupply -= result.stashBurned;
    result.dustBurned = result.paidByBuyers - owed;
    if (result.dustBurned < 0n) throw new Error('internal error: buyers paid less than is owed');
    state.burned += result.dustBurned;
  }
  // Keep every unspent hash, including any too small to bid at this price.
  // The next buyback may already contain collections from the trading window.
  result.buybackCarried = p.buyback - result.buybackSpent;
  if (result.buybackCarried < 0n) throw new Error('internal error: the buyback overspent');
  state.buyback += result.buybackCarried;
  // Rate changes affect future accrual. The pending balance was earned at the old rate.
  if (outcome === 'mint') result.steps = applySteps(state, p.steps, ctx.reward, ctx.params);
  // From here the proposal is no longer under consideration and nothing is on offer any
  // more. Not earlier: while the instruction above paid out, stash on offer still counted
  // as held, so a payment to an account that owes rent paid the rent and left the account.
  state.owned.delete(p.id);
  state.active = null;
  // Everyone with an order gets back what is theirs. An account that owes rent pays it
  // out of the hashes it gets; one left owing with no stash holds nothing and is gone.
  for (const [id, mine] of back) {
    if (mine.hashes < 0n || mine.stash < 0n) throw new Error('internal error: an order settled for more than was locked');
    state.give(id, mine.hashes, mine.stash);
  }

  // A closed proposal leaves the ledger state; the caller keeps the record as history.
  const status = outcome === 'mint' ? 'minted' : outcome === 'nonmint' ? 'rejected' : 'unfilled';
  state.resolved.push({ ...p, status, resolved: height, locks: new Map(), result });
}

/**
 * Run at the end of every block: settle or advance the proposal under consideration,
 * then the competition. ctx = { height, params, reward }
 */
function governance(state, ctx) {
  const { height, params } = ctx;
  // Both periods in seconds, as they stood before this block. A step that locks in below
  // counts from the next block on, like every other governed number.
  const lead = leadSeconds(state, params);
  const window = windowSeconds(state, params);
  if (state.active && state.curve) {
    const outcome = decide(state);
    if (outcome) finishCurve(state, outcome, ctx);
  } else if (state.active) {
    let p = state.active;
    const { leader } = standing(p);
    if (leader !== p.leader) {
      p = state.writableActive();
      p.leader = leader;
      p.leaderSince = height;
      p.leaderAt = state.clock;
      state.changed.add(leafName.proposal);
    }
    // Whatever is leading, including "neither auction is filled", locks in once it has
    // held through the stability window, as the clock counts it.
    if (state.clock - p.leaderAt >= window) resolve(state, p, leader, ctx);
  }

  const best = bestBacked(state);
  if (!best) state.lead = null;
  else if (!state.lead || state.lead.id !== best.id) state.lead = { id: best.id, since: height, at: state.clock };

  if (!state.active && state.lead && state.clock - state.lead.at >= lead) {
    if (state.curve && !state.curve.spot.supply) {
      for (const c of state.candidates.values()) dropCandidate(state, c, height);
      state.lead = null;
      return;
    }
    takeUp(state, state.candidates.get(state.lead.id), height, window);
  }
}

// ---------------------------------------------------------------------------
// Blocks

/**
 * The first thing a block does: charge its rent, and deal with the accounts that cannot
 * pay it. Returns { reward, rent, deleted, collected }: the block's reward, the rate per rent
 * unit, how many accounts were deleted, and the hashes that went to the buyback.
 */
export function startBlock(state, { height, target, elapsed }, params) {
  if (height !== state.height + 1) throw new Error('block is not the next height');
  state.height = height;
  if (height === params.byteRentHeight) state.beginByteRent();
  // The clock of governance moves on by the time that passed before this block, and by
  // ten block times at most. `elapsed` is that time in seconds, as the chain reads it off
  // the dates of the blocks (see Chain.elapsedBefore). Left out, the block counts as
  // having come on schedule, which is how the ledger is run on its own.
  const spacing = blockTime(state, params);
  const passed = elapsed === undefined ? spacing : elapsed;
  if (!Number.isSafeInteger(passed) || passed < 0) throw new Error('the time before a block is a whole number of seconds');
  const seconds = Math.min(passed, MAX_GAP_BLOCK_TIMES * spacing);
  // Round only at the interval endpoints. Adjacent intervals then add up to
  // exactly the daily amount, even when the blocks are uneven. Use the current
  // rate for both endpoints so a proposal cannot reprice earlier accrual.
  const beforeClock = state.clock;
  state.clock += seconds;
  if (params.curve) {
    if (height === 1) {
      state.curve = initialCurve(params);
      delete state.pendingStash;
      delete state.steps;
    }
    if (!state.curve) throw new Error('missing curve state');
    advanceCurve(state, beforeClock);
  } else {
    if (state.curve) throw new Error('curve state belongs to another network');
    const daily = stashPerDay(state, params);
    state.pendingStash += (daily * BigInt(state.clock)) / SECONDS_PER_DAY - (daily * BigInt(beforeClock)) / SECONDS_PER_DAY;
  }
  state.resolved = [];
  state.changed.add(leafName.globals);
  const reward = work(target);
  const rent = rentPerBlock(state, reward, params);
  const out = { reward, rent, deleted: 0, collected: 0n };
  if (rent === 0n) return out;

  const before = state.rentTotal;
  state.rentTotal = before + rent;
  out.collected = rent * state.payingUnits;
  const handled = new Set(); // stale entries can share a deadline with a current one
  while (state.queue !== null && state.queue.level < state.rentTotal) {
    const { level, id } = state.queue;
    state.queue = mergeQueues(state.queue.left, state.queue.right);
    state.queued -= 1;
    const record = state.accounts.get(id);
    if (!record || deadline(record) !== level || level < before || handled.has(id)) continue;
    handled.add(id);
  }
  for (const id of handled) {
    const record = state.accounts.get(id);
    const funds = accountBalance(record, before);
    const full = rent * units(record);
    let due = full, memo = record.memo;
    if (memo && funds < full) {
      due -= rent * BigInt(memo.length / 2);
      memo = null;
    }
    const stash = record.stash;
    const balance = funds - due;
    out.collected += (balance < 0n ? funds : due) - full;
    if (balance < 0n && stash === 0n && !state.hasPosition(id)) {
      state.replaceAccount(id, null, before);
      out.deleted += 1;
    } else {
      const next = record.memo ? accountRecord(state, record, balance, stash, record.nonce, memo) : record;
      state.replaceAccount(id, next, before);
    }
  }
  state.buyback += out.collected;
  return out;
}

/**
 * What crediting `pending` (what a block's miner is owed in hashes) does
 * to the miner's account, without doing it: the record afterwards, and how much of the
 * reward goes to the buyback because the miner owed rent. A credit always adds to the level,
 * whether the account had hashes or owed.
 */
export function rewardEffect(state, minerId, pending) {
  const old = state.accounts.get(minerId) ?? pending.retired?.get(minerId);
  const balance = old ? accountBalance(old, state.rentTotal) : 0n;
  const owed = bigMax(-balance, 0n);
  return {
    record: accountRecord(state, old, balance + pending.hashes, old?.stash ?? 0n, old?.nonce ?? 0),
    repaid: pending.hashes < owed ? pending.hashes : owed,
  };
}

/**
 * Everything a block does after its transactions: the reward and governance. `fees` is
 * the miner's part of the block's transaction fees.
 *
 * The miner is paid last. `pending` contains only hashes (reward plus fees).
 * With `minerId` null it is not credited to anyone and is returned instead. That
 * gives the state every miner's block has in common; a particular miner's block differs
 * from it only by `pending` added to that miner's account, and to the buyback whatever part
 * of it pays rent the miner owed (see rewardEffect and Chain.template).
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
  if (state.curve) result.deleted = state.pruneEmpty(result.pending);
  return result;
}

/**
 * Applies a block's effects to `state` (callers pass a clone and discard it on failure).
 * block = { height, minerId (hex), target, txs: decoded transactions }
 * ctx   = { params, chainId }
 * Returns what finishBlock returns, plus `rent`: the rate, amount collected and deletion count.
 */
export function processBlock(state, block, ctx) {
  const start = startBlock(state, block, ctx.params);
  const txCtx = { height: block.height, params: ctx.params, chainId: ctx.chainId, reward: start.reward };
  let fees = 0n;
  for (const tx of block.txs) fees += applyTx(state, tx, txCtx);
  const end = finishBlock(state, { height: block.height, minerId: block.minerId, target: block.target, fees }, ctx.params);
  return {
    ...end,
    ...(!state.curve && { rent: { [state.byteRent ? 'perByte' : 'perAccount']: start.rent, collected: start.collected, deleted: start.deleted } }),
  };
}

// ---------------------------------------------------------------------------
// Inspection

/**
 * Verifies that nothing was created or lost: all hashes and all stash are in an account,
 * backing a proposal, locked in the auctions, or in the buyback, and the books add up. Also
 * checks that no account that has run out is still there unless it holds stash, and
 * that the indexes kept beside the ledger (the state tree, the rent queue) agree with
 * it. Throws on any mismatch. `tree: false` leaves out the comparison of the state tree
 * with one built from scratch, for a state whose tree was built that way a moment ago.
 */
export function audit(state, { tree = true } = {}) {
  // The per-second amount fits in 128 bits. Accumulated amounts can be larger.
  const validBase = (value) => typeof value === 'bigint' && value >= 0n;
  if (!state.curve && !validBase(state.pendingStash)) throw new Error('audit: invalid pending stash');
  let hashes = state.buyback;
  let stash = 0n;
  if (state.buyback < 0n) throw new Error('audit: negative buyback');
  let out = 0;
  let paying = 0n;
  for (const [id, record] of state.accounts) {
    if (record.stash < 0n || record.nonce < 0) throw new Error('audit: negative balance');
    if (record.born < 0 || record.born > state.height) throw new Error(`audit: account ${id} has an impossible birth block`);
    if (state.byteRent !== (record.rentAt !== undefined) || record.rentAt > state.rentTotal) throw new Error('audit: invalid account rent checkpoint');
    const balance = accountBalance(record, state.rentTotal);
    if (balance < 0n) {
      if (record.memo) throw new Error('audit: unpaid account memo');
      if (state.curve) throw new Error('audit: negative curve balance');
      if (record.stash === 0n && !state.hasPosition(id)) throw new Error(`audit: account ${id} has run out, holds no stash, and is still there`);
      out += 1;
    } else {
      hashes += balance;
      if (!state.curve) paying += units(record);
    }
    stash += record.stash;
  }
  if (paying !== state.payingUnits) throw new Error('audit: incorrect total paying size');
  if (out !== state.outOfHashes) throw new Error(`audit: ${out} accounts are out of hashes, the ledger counts ${state.outOfHashes}`);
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
  const p = state.active;
  if (state.curve) {
    ({ hashes, stash } = auditCurve(state, hashes, stash));
  } else if (p) {
    if (!validBase(p.baseMint)) throw new Error('audit: invalid scheduled auction supply');
    if (p.status !== 'open') throw new Error('audit: the active proposal is not open');
    if (!reached(p.leaderAt)) throw new Error('audit: the leading outcome dates from a time the clock has not reached');
    for (const kind of ['bid', 'offer']) {
      for (const auction of ['mint', 'nonmint']) {
        let sum = 0n;
        for (const v of (kind === 'bid' ? p.bids : p.offers)[auction].values()) sum += v;
        if (sum !== p.totals[totalKey(kind, auction)]) throw new Error(`audit: ${kind}/${auction} total`);
      }
    }
    if (standing(p).leader !== p.leader) throw new Error('audit: the recorded leader is stale');
    if (costOf(p, p.buybackStash) > p.buyback) throw new Error('audit: the buyback cannot afford its own bid');
    if (p.collected < 0n || p.collected > p.buyback) throw new Error('audit: more was collected before than the whole buyback holds');
    hashes += p.buyback;
    for (const [who, lock] of p.locks) {
      const wantHashes = bigMax(costOf(p, p.bids.mint.get(who) ?? 0n), costOf(p, p.bids.nonmint.get(who) ?? 0n));
      const wantStash = bigMax(p.offers.mint.get(who) ?? 0n, p.offers.nonmint.get(who) ?? 0n);
      if (lock.hashes !== wantHashes || lock.stash !== wantStash) throw new Error(`audit: lock for ${who}`);
      hashes += lock.hashes;
      stash += lock.stash;
    }
  }
  if (hashes !== state.minted - state.burned) {
    throw new Error(`audit: hashes ${hashes} != minted ${state.minted} - burned ${state.burned}`);
  }
  if (stash !== state.stashSupply) throw new Error(`audit: stash ${stash} != supply ${state.stashSupply}`);

  if (state.curve && (state.queue || state.queued || state.rentTotal || state.byteRent)) throw new Error('audit: unexpected rent state');
  // The rent queue must hold every account that still has hashes, at its current level, lowest level on top.
  const entries = new Set();
  const stack = state.queue === null ? [] : [state.queue];
  let count = 0;
  while (stack.length > 0) {
    const node = stack.pop();
    count += 1;
    entries.add(`${node.id}@${node.level}`);
    for (const child of [node.left, node.right]) {
      if (child === null) continue;
      if (child.level < node.level) throw new Error('audit: the rent queue is out of order');
      stack.push(child);
    }
  }
  if (count !== state.queued) throw new Error('audit: the rent queue miscounts its entries');
  for (const [id, record] of state.accounts) {
    const last = deadline(record);
    if (!state.curve && last >= state.rentTotal && !entries.has(`${id}@${last}`)) throw new Error(`audit: account ${id} is missing from the rent queue`);
  }
  // The incrementally maintained state tree must equal one built from scratch.
  if (tree && !state.root().equals(referenceRoot(state))) throw new Error('audit: the state tree is out of step with the state');
  return { hashes, stash };
}

const sortedEntries = (map) => [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
const stepsText = (steps) => steps.map((s) => `${s.direction}:${s.param}`).join(',');

/** A fingerprint of the whole ledger state; two nodes that agree on it agree on every balance. */
export function digest(state) {
  if (state.curve) return toHex(state.root());
  const lines = [
    `height=${state.height} minted=${state.minted} burned=${state.burned} stash=${state.stashSupply} pending=${state.pendingStash}`,
    `next=${state.nextProposalId}`,
    `lead=${state.lead ? `${state.lead.id}@${state.lead.since}/${state.lead.at}` : 'none'} clock=${state.clock}`,
    `rent=${state.rentTotal} buyback=${state.buyback} out=${state.outOfHashes} steps=${STEP_PARAMS.map((name) => `${state.steps[name].up}/${state.steps[name].halve}`).join(',')}`,
  ];
  if (state.byteRent) lines.push('byte rent');
  for (const [id, a] of sortedEntries(state.accounts)) {
    const extra = state.byteRent ? ` ${a.rentAt} ${a.memo ?? '-'}` : '';
    lines.push(`${id} ${a.level} ${a.stash} ${a.nonce} ${a.born}${extra}`);
  }
  for (const [id, c] of [...state.candidates.entries()].sort(([a], [b]) => a - b)) {
    lines.push(`c${id} ${c.key} ${c.proposer} ${c.raise} ${c.mint} ${c.burn} ${c.created} ${c.backed} ${stepsText(c.steps)}`);
    for (const pay of c.payments) lines.push(` pay ${pay.to} ${pay.amount}`);
    for (const [who, v] of sortedEntries(c.backing)) lines.push(` back ${who} ${v}`);
  }
  const p = state.active;
  if (p) {
    lines.push(
      `p${p.id} ${p.key} ${p.proposer} ${p.raise} ${p.mint} ${p.baseMint} ${p.burn} ${p.created} ${p.takenUp} ${p.buyback} ${p.collected} ${p.buybackStash} ${p.leader} ${p.leaderSince} ${p.leaderAt} ${stepsText(p.steps)}`,
    );
    for (const pay of p.payments) lines.push(` pay ${pay.to} ${pay.amount}`);
    for (const kind of ['bids', 'offers']) {
      for (const auction of ['mint', 'nonmint']) {
        for (const [who, v] of sortedEntries(p[kind][auction])) lines.push(` ${kind} ${auction} ${who} ${v}`);
      }
    }
    for (const [who, lock] of sortedEntries(p.locks)) lines.push(` lock ${who} ${lock.hashes} ${lock.stash}`);
  }
  return sha256(Buffer.from(lines.join('\n'))).toString('hex');
}
