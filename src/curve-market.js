// Local curve network. One ledger, with two contingent sets of reserves during
// a decision. Each branch can reuse its own credits. Payments use common funds.
import { quote, changeReserve, abovePremium, chargeQuote, applyChargeToBooks, tradePosition, settleCharge } from '../web/lib/curve.js';
import { advanceMonetary, adoptBook, cloneCurve, decide } from '../web/lib/curve-flow.js';
import { POLICY_FIELDS, validateSetting, validateTiming } from '../web/lib/curve-policy.js';
import { validateFractions } from '../web/lib/curve-state.js';
import { leafName } from './statetree.js';
import { TxError } from './tx-error.js';

export { cloneCurve, decide };
const blank = () => ({
  reserve: 0n, supply: 0n,
  destroyed: 0n, burnFraction: 0n,
});

export function initialCurve(params) {
  return {
    ratio: params.curveRatio, target: params.curveRatio, origin: params.curveRatio, since: 0,
    adjustment: params.curveAdjustment, premium: params.curvePremium,
    halfLife: params.curveHalfLife, reverseHalfLife: params.curveReverseHalfLife, storage: params.curveStorage,
    fee: params.minFee, backing: params.curveBacking, miners: params.curveMiners,
    lead: params.curveLead, window: params.curveWindow, candidates: params.maxCandidates,
    blocktime: params.targetSpacing, blocksize: params.maxBlockBytes, spot: blank(), round: null,
    buybackFraction: 0n,
  };
}

export function validatePolicy(tx, current) {
  if (!tx.policy || 'mint' in tx) throw new TxError('expected a curve proposal without a fixed mint');
  if (tx.steps?.length) throw new TxError('curve proposals require exact settings');
  if (!tx.raise && !Object.keys(tx.policy).length) throw new TxError('empty proposal');
  try {
    for (const [k, value] of Object.entries(tx.policy)) validateSetting(k, value);
    validateTiming(tx.policy, current);
  } catch (e) {
    throw new TxError(e.message);
  }
}

function policyChange(c, policy, clock) {
  if (policy.ratio !== undefined || policy.adjustment !== undefined) {
    c.origin = c.ratio;
    c.since = clock;
    c.target = policy.ratio ?? c.target;
  }
  if (policy.reverseHalfLife === 0) c.spot.burnFraction = 0n;
  for (const [name, value] of Object.entries(policy)) {
    if (name !== 'ratio') c[name] = value;
  }
}

function trade(b, side, amount, out) {
  const buy = side === 'buy';
  changeReserve(b, buy ? amount : -out);
  b.supply += buy ? out : -amount;
}

const emptyLock = {
  passHashes: 0n, passStash: 0n, failHashes: 0n, failStash: 0n,
};

function output(b, ratio, tx) {
  let out;
  try {
    out = quote(b, ratio, tx.side, tx.amount);
  } catch (e) {
    throw new TxError(e.message);
  }
  if (out < tx.minOut) throw new TxError('swap would return less than the signed minimum');
  return out;
}

// Called before signature verification. No ledger mutations until the returned
// closure runs, including when the second leg fails an ordinary swap's limit.
export function checkSwap(state, tx, account) {
  const c = state.curve, r = c.settling ? null : c.round, p = state.active;
  if (tx.expiry < state.height) throw new TxError('swap has expired');
  if (tx.minOut <= 0n || tx.amount <= 0n) throw new TxError('input and minimum output must be positive');
  const both = tx.market === 'both', buy = tx.side === 'buy';
  if (r) {
    if (tx.market === 'spot' || tx.key !== p.key || tx.proposal !== p.id) throw new TxError('swap names the wrong decision');
    if (decide(state) !== null) throw new TxError('the governance window is closed');
  } else if (tx.market !== 'spot') throw new TxError('no open decision for this swap');
  const a = !r ? output(c.spot, c.ratio, tx)
    : both || tx.market === 'pass' ? output(r.pass, c.ratio, tx) : 0n;
  const b = r && (both || tx.market === 'fail') ? output(r.fail, c.ratio, tx) : 0n;
  const { debit, immediate, lock } = r
    ? tradePosition(p.locks.get(tx.sender), tx.market, tx.side, tx.amount, a, b)
    : { debit: tx.amount, immediate: a };
  if (!buy && account.stash < debit) throw new TxError('insufficient stash');
  if (buy && account.hashes < debit) throw new TxError('insufficient hashes');
  let hashes = account.hashes - tx.fee + (buy ? -debit : immediate);
  let stash = account.stash + (buy ? immediate : -debit);
  function execute(books) {
    if (r) {
      if (a) trade(books.round.pass, tx.side, tx.amount, a);
      if (b) trade(books.round.fail, tx.side, tx.amount, b);
    } else trade(books.spot, tx.side, tx.amount, a);
  }
  let sale;
  if (hashes < 0n) {
    const projected = cloneCurve(c);
    execute(projected);
    sale = feeSale(projected, -hashes, stash);
    const net = settleCharge(lock, sale);
    hashes += net.hashes;
    stash -= net.stash;
  }
  return () => {
    execute(c);
    if (r) {
      const held = Object.values(lock).some(value => value > 0n);
      if (held || p.locks.has(tx.sender)) {
        const positions = state.writableActive().locks;
        if (held) positions.set(tx.sender, lock);
        else positions.delete(tx.sender);
        state.changed.add(leafName.order(tx.sender));
      }
    } else {
      state.stashSupply = c.spot.supply;
    }
    applyCharge(state, tx.sender, sale);
    state.setAccount(tx.sender, { hashes, stash, nonce: account.nonce + 1 });
    state.changed.add(leafName.globals);
  };
}

// Apply the two actual sales to the two books, but debit the account only
// once. Any stash needed only in the other outcome, or extra hashes from
// rounding, is an ordinary contingent claim with no borrowing against it.
export function applyCharge(state, id, sale) {
  if (!sale?.stash) return;
  const c = state.curve;
  applyChargeToBooks(c, sale);
  if (!c.round || c.settling) state.stashSupply = c.spot.supply;
  if (sale.passStash || sale.failStash || sale.passHashes || sale.failHashes) {
    const p = state.writableActive();
    const { lock } = settleCharge(p.locks.get(id), sale);
    if (Object.values(lock).some(n => n > 0n)) p.locks.set(id, lock);
    else p.locks.delete(id);
    state.changed.add(leafName.order(id));
  }
  state.changed.add(leafName.globals);
}

// The explicit payment, swap or backing must be independently affordable.
// Only the fee shortfall may draw on stash, at execution prices.
export function feeSale(curve, hashesNeeded, available) {
  const sale = chargeQuote(curve, hashesNeeded, available);
  if (sale.hashes < hashesNeeded) throw new TxError('not enough hashes or spendable stash to cover the fee');
  return sale;
}

export function openCurve(state, duration) {
  const c = state.curve;
  c.round = {
    pass: { ...c.spot }, fail: { ...c.spot }, opened: state.clock, duration,
    ahead: 0, escrow: 0n, premium: c.premium,
  };
}

// The wallet runs the identical transition on verified leaves. Only the
// full node tracks which commitments must be updated after the transition.
export function advanceCurve(state, start) {
  advanceMonetary(state, start);
  state.changed.add(leafName.globals);
}

function claim(lock, outcome) {
  return { hashes: lock[outcome + 'Hashes'], stash: lock[outcome + 'Stash'] };
}

export function finishCurve(state, outcome, ctx) {
  const c = state.curve, r = c.round, p = state.active;
  const pass = outcome === 'pass';
  const amount = pass ? r.escrow : 0n;
  const result = {
    outcome, height: ctx.height, curve: r,
    paidByInstruction: pass ? amount - p.burn : 0n, burnedByInstruction: pass ? p.burn : 0n,
  };
  if (!c.settling) adoptBook(state, outcome); // an exit emptied a branch in this block
  delete c.settling;
  c.round = null;
  state.burned += result.burnedByInstruction;
  state.active = null;
  state.owned.delete(p.id);
  state.changed.add(leafName.proposal);
  state.changed.add(leafName.globals);
  // Settle each address once, including zero balances that just lost their last claim.
  const credits = new Map();
  for (const [id, lock] of p.locks) {
    state.changed.add(leafName.order(id));
    credits.set(id, claim(lock, outcome));
  }
  if (pass) {
    for (const payment of p.payments) {
      const credit = credits.get(payment.to);
      if (credit) credit.hashes += payment.amount;
      else credits.set(payment.to, { hashes: payment.amount, stash: 0n });
    }
  }
  for (const [id, { hashes, stash }] of credits) state.give(id, hashes, stash);
  if (pass) {
    policyChange(c, p.policy, state.clock);
  }
  state.resolved.push({ ...p, status: pass ? 'approved' : 'rejected', resolved: ctx.height, locks: new Map(), result });
}

export function curveLeader(state) {
  return abovePremium(state.curve.round, state.curve.ratio) ? 'pass' : 'fail';
}

function checkBook(b, reverseHalfLife) {
  if ((!reverseHalfLife || b.reserve <= 1n) && b.burnFraction) throw new Error('audit: stray reserve fraction');
  for (const k of ['reserve', 'supply', 'destroyed']) {
    if (typeof b[k] !== 'bigint' || b[k] < 0n) throw new Error('audit: invalid curve book ' + k);
  }
  if (!!b.reserve !== !!b.supply) throw new Error('audit: curve backing mismatch');
}

// Each branch must independently account for the entire supply. The opening
// snapshot and the sums locked as inputs must not get counted a second time.
export function auditCurve(state, hashes, stash) {
  const c = state.curve, p = state.active, r = c.round;
  for (const name of POLICY_FIELDS) validateSetting(name, c[name]);
  validateFractions(c);
  validateTiming(c);
  checkBook(c.spot, c.reverseHalfLife);
  if (c.spot.supply !== state.stashSupply || c.spot.destroyed || state.pendingStash ||
      !!p !== !!r || c.settling ||
      (!state.buyback && c.buybackFraction) ||
      c.origin <= 0 || c.origin >= 1000000 || c.target <= 0 || c.target >= 1000000 ||
      c.ratio <= 0 || c.ratio >= 1000000 || c.since > state.clock) {
    throw new Error('audit: inconsistent curve state');
  }
  if (!r) return { hashes: hashes + c.spot.reserve, stash };
  if (!r.duration || r.ahead > state.clock - r.opened || state.clock < r.opened ||
      r.premium !== c.premium || p.status !== 'open' || decide(state) !== null) {
    throw new Error('audit: invalid active curve decision');
  }
  for (const outcome of ['pass','fail']) {
    const b = outcome === 'pass' ? r.pass : r.fail;
    checkBook(b, c.reverseHalfLife);
    let h = hashes + b.reserve + b.destroyed + (outcome === 'pass' ? r.escrow : 0n);
    let s = stash;
    for (const [id, lock] of p.locks) {
      if (!state.accounts.has(id) || Object.keys(lock).length !== 4 ||
          Object.keys(emptyLock).some(k => typeof lock[k] !== 'bigint' || lock[k] < 0n) ||
          (lock.passHashes && lock.failHashes) || (lock.passStash && lock.failStash) ||
          !Object.values(lock).some(n => n > 0n)) {
        throw new Error('audit: invalid swap commitment');
      }
      const amount = claim(lock, outcome);
      h += amount.hashes;
      s += amount.stash;
    }
    if (h !== state.minted - state.burned || s !== b.supply) throw new Error('audit: curve conservation failed for ' + outcome);
  }
  return { hashes: state.minted - state.burned, stash: state.stashSupply };
}
