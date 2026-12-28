// Pure transition shared by block validation and light-wallet quotes. No
// node-provided price, clock advance or decision outcome enters the wallet.
import { currentRatio, abovePremium, decay, changeReserve } from './curve.js';

export function cloneCurve(c) {
  const r = c.round;
  return { ...c, spot: { ...c.spot },
    round: r && { ...r, pass: { ...r.pass }, fail: { ...r.fail } } };
}

// All fractions that must end at a specific amount are computed from an
// absolute elapsed time. Never sum individually rounded per-block rates.
const cumulative = (amount, elapsed, duration) => amount * BigInt(elapsed) / BigInt(duration);

export function adoptBook(state, outcome) {
  const c = state.curve, r = c.round;
  const winner = r[outcome];
  c.spot = { ...winner, destroyed: 0n };
  state.stashSupply = winner.supply;
  state.burned += winner.destroyed;
}

// Test the cumulative escrow requirement after the monetary flows.
function withdraw(r, due) {
  const delta = due - r.escrow;
  if (delta && delta < r.pass.reserve) {
    changeReserve(r.pass, -delta);
    r.escrow = due;
  }
}

// Reserve additions must leave enough price precision for a 1 GH buy.
// With supply S, ratio r, reserve R and input X, unrounded output is
// S*((1 + X/R)^r - 1) >= S*r*X/(R + X). Requiring the lower bound to
// reach one atom gives R <= X*(r*S - 1). Use the same deposit in both
// outcomes. This constrains only the pool, never a trade or existing funds.
const GH = 1_000_000_000n;
function buybackDeposit(state, books, elapsed) {
  const c = state.curve;
  let room = state.buyback;
  for (const book of books) {
    const available = GH * BigInt(c.ratio) * book.supply / 1_000_000n - GH - book.reserve;
    if (available < room) room = available;
  }
  if (room <= 0n) return 0n;
  const { amount, fraction } = decay(state.buyback, c.buybackFraction, elapsed, c.halfLife);
  const paid = amount < room ? amount : room;
  // When capacity is reached the unpaid balance waits in the pool.
  // No accumulated, overdue deposit is forced into a later block.
  c.buybackFraction = paid === room ? 0n : fraction;
  state.buyback -= paid;
  return paid;
}

// Both outcomes receive the same flow, debited once. Only the winning
// book commits its reverse burn. A zero supply pauses both operations.
function advanceBooks(state, start, end, r) {
  if (end <= start) return;
  const c = state.curve, elapsed = end - start;
  c.ratio = currentRatio(c, end);
  if (!c.spot.supply) return;

  const books = r ? [r.pass, r.fail] : [c.spot];
  const deposit = buybackDeposit(state, books, elapsed);
  for (const b of books) {
    b.reserve += deposit;
    const burn = decay(b.reserve, b.burnFraction, elapsed, c.reverseHalfLife, 1n);
    b.reserve -= burn.amount;
    b.burnFraction = burn.fraction;
    b.destroyed += burn.amount;
  }
  if (r) withdraw(r, cumulative(state.active.raise, end - r.opened, r.duration));
  else {
    state.burned += c.spot.destroyed;
    c.spot.destroyed = 0n;
  }
}

// Weight only the price committed before this interval. A swap in the new
// block cannot rewrite the elapsed interval, even after catch-up or a reorg.
export function advanceMonetary(state, start) {
  const c = state.curve, r = c.round;
  if (state.clock <= start) return;
  if (!r) return advanceBooks(state, start, state.clock, null);
  const end = Math.min(r.opened + r.duration, state.clock);
  if (abovePremium(r, c.ratio)) r.ahead += end - start;
  advanceBooks(state, start, end, r);
  const outcome = decide(state);
  if (outcome) {
    // Freeze before closing-block trades. A tail after the deadline still
    // uses the old settings. Apply instructions and settle at block end.
    adoptBook(state, outcome);
    advanceBooks(state, end, state.clock, null);
    c.settling = true;
  }
}

export function decide(state) {
  const r = state.curve.round;
  if (!r) return null;
  const age = Math.min(state.clock - r.opened, r.duration);
  const due = cumulative(state.active.raise, age, r.duration);
  if (!r.pass.supply || !r.fail.supply || r.escrow !== due) return 'fail';
  if (age < r.duration) return null;
  return 2 * r.ahead > r.duration ? 'pass' : 'fail';
}

// Project trading at the next block using only verified data. Settlement
// payouts remain unavailable until block end, even when trading has switched
// back to spot. No account activity is needed to advance the books.
export function projectCurve(totals, active, elapsed, longestGap) {
  if (!totals.curve) return null;
  if (!Number.isSafeInteger(elapsed) || elapsed < 0) throw new Error('Missing verified block interval');
  const curve = cloneCurve(totals.curve);
  const start = totals.clock;
  const projected = {
    ...totals, active, curve, clock: start + Math.min(elapsed, longestGap),
  };
  advanceMonetary(projected, start);
  if (curve.settling) {
    curve.round = null;
    delete curve.settling;
  }
  return curve;
}
