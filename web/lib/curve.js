// Pure integer arithmetic shared by the node and local light wallet.
// Prices use marginal reserve ratios. Swaps always integrate the full curve.
const PPM = 1000000n;
const Q = 1n << 256n;
const MAX_AMOUNT = (1n << 128n) - 1n;
const div = (n, d, up) => up ? (n + d - 1n) / d : n / d;

function gcd(a, b) {
  while (b) [a, b] = [b, a % b];
  return a;
}

// Start above the root and use monotone integer Newton iteration.
function root(n, degree) {
  if (n <= 1n || degree === 1n) return n;
  let x = 1n << div(BigInt(n.toString(2).length), degree, true);
  for (;;) {
    const y = ((degree - 1n) * x + n / (x ** (degree - 1n))) / degree;
    if (y >= x) return x;
    x = y;
  }
}

// Return scale * (a/b)^(p/q), conservatively rounded in the requested direction.
// Small rational exponents, including 90% and its inverse, are exact to an atom.
// Other exponents use 160 fractional binary digits with 256-bit fixed-point
// intermediates. Round the exponent toward the safe side of 1, then each base,
// square root, multiplication and final division in the SAME direction. This
// bounds work independently of the denominator and never credits rounding dust.
function power(scale, a, b, p, q, up = false) {
  if (a === b || p === 0n || scale === 0n) return scale;
  if (a === 0n) return 0n;
  const g = gcd(p, q);
  p /= g;
  q /= g;
  if (p <= 16n && q <= 16n) {
    const n = (scale ** q) * (a ** p), d = b ** p;
    const x = root(n / d, q);
    return up && (x ** q) * d < n ? x + 1n : x;
  }
  const bits = 160n;
  const exp = div(p << bits, q, up === (a > b));
  const mul = (x, y) => div(x * y, Q, up);
  let v = Q, base = div(a * Q, b, up);
  let whole = exp >> bits, x = base;
  while (whole > 0n) {
    if (whole & 1n) v = mul(v, x);
    whole >>= 1n;
    if (whole) x = mul(x, x);
  }
  for (let bit = 1n << (bits - 1n); bit; bit >>= 1n) {
    const n = base * Q;
    base = root(n, 2n);
    if (up && base * base < n) base++;
    if (exp & bit) v = mul(v, base);
  }
  return div(scale * v, Q, up);
}

// The common account funds both outcomes once. For each side, spend that
// side's credits first. Every unit of common input not needed there becomes
// a credit on that side. Matching output on both sides is already certain.
export function tradePosition(position, market, side, amount, passOut, failOut) {
  const lock = {
    passHashes: position?.passHashes ?? 0n, passStash: position?.passStash ?? 0n,
    failHashes: position?.failHashes ?? 0n, failStash: position?.failStash ?? 0n,
  };
  const input = side === 'buy' ? 'Hashes' : 'Stash';
  const output = side === 'buy' ? 'Stash' : 'Hashes';
  const pass = (market === 'fail' ? 0n : amount) - lock['pass' + input];
  const fail = (market === 'pass' ? 0n : amount) - lock['fail' + input];
  const need = pass > fail ? pass : fail;
  const debit = need > 0n ? need : 0n;
  lock['pass' + input] = debit - pass;
  lock['fail' + input] = debit - fail;
  const a = lock['pass' + output] + passOut;
  const b = lock['fail' + output] + failOut;
  const immediate = a < b ? a : b;
  lock['pass' + output] = a - immediate;
  lock['fail' + output] = b - immediate;
  return { debit, immediate, lock };
}

// A sale can round down to zero whole hashes. Voluntary swaps reject that result.
export function redemptionValue({ reserve, supply }, ratio, amount) {
  if (amount <= 0n || amount > supply) throw new Error('sell exceeds outstanding stash');
  return reserve - power(reserve, supply - amount, supply, PPM, BigInt(ratio), true);
}

export function quote(book, ratio, side, amount) {
  if (!Number.isInteger(ratio) || ratio < 1 || ratio >= 1000000) throw new Error('invalid reserve ratio');
  if (typeof amount !== 'bigint' || amount <= 0n || amount > MAX_AMOUNT) throw new Error('invalid swap input');
  const { reserve: h, supply: s } = book;
  const r = BigInt(ratio);
  let out;
  if (side === 'buy') {
    out = h === 0n
      ? power(100n * 10n ** 18n, amount, 10n ** 18n, r, PPM)
      : power(s, h + amount, h, r, PPM) - s;
    if (s + out > MAX_AMOUNT) throw new Error('stash supply exceeds the curve amount range');
  } else if (side === 'sell') {
    out = redemptionValue(book, ratio, amount);
  } else throw new Error('unknown swap side');
  if (out <= 0n || out > MAX_AMOUNT) throw new Error('swap output is zero or outside the amount range');
  return out;
}

// Stash required for a given redemption, rounded up. Used to cover a fee shortfall.
export function stashForHashes(book, ratio, hashes) {
  const { reserve: h, supply: s } = book;
  return hashes >= h ? s : s - power(s, h - hashes, h, BigInt(ratio), PPM);
}

// A hash-denominated bill is a redemption for a target output. Each book
// sells only what its price requires. Keep overpayment from rounding with
// the owner. The caller rejects fees that cannot be covered in full.
function chargeLeg(book, ratio, due, available) {
  const needed = stashForHashes(book, ratio, due);
  let stash = needed > available ? available : needed;
  let hashes = stash ? redemptionValue(book, ratio, stash) : 0n;
  // A fixed-point inverse and its conservative forward quote can straddle
  // an integer boundary. Check the actual proceeds before using the quote.
  if (hashes < due && stash < available && stash < book.supply) {
    hashes = redemptionValue(book, ratio, ++stash);
  }
  return { stash, hashes };
}

// Fees may sell at most the spendable stash
// explicitly available after reserving the transaction's principal.
export function chargeQuote(curve, hashesNeeded, stashAvailable) {
  const result = { stash: 0n, hashes: 0n, passStash: 0n, passHashes: 0n, failStash: 0n, failHashes: 0n };
  if (hashesNeeded <= 0n || stashAvailable <= 0n) return result;
  const { ratio, round, spot } = curve;
  if (!round || curve.settling) return { ...result, ...chargeLeg(spot, ratio, hashesNeeded, stashAvailable) };
  const pass = chargeLeg(round.pass, ratio, hashesNeeded, stashAvailable);
  const fail = chargeLeg(round.fail, ratio, hashesNeeded, stashAvailable);
  result.stash = pass.stash > fail.stash ? pass.stash : fail.stash;
  result.hashes = pass.hashes < fail.hashes ? pass.hashes : fail.hashes;
  result.passStash = result.stash - pass.stash;
  result.failStash = result.stash - fail.stash;
  result.passHashes = pass.hashes - result.hashes;
  result.failHashes = fail.hashes - result.hashes;
  return result;
}

// Net refunds against the opposite credit without altering either book's
// quoted sale. A matching amount is already certain in both outcomes.
export function settleCharge(position, sale) {
  const lock = {};
  for (const k of ['passHashes', 'passStash', 'failHashes', 'failStash']) {
    lock[k] = (position?.[k] ?? 0n) + sale[k];
  }
  function release(asset) {
    const a = 'pass' + asset, b = 'fail' + asset;
    const common = lock[a] < lock[b] ? lock[a] : lock[b];
    lock[a] -= common;
    lock[b] -= common;
    return common;
  }
  return { stash: sale.stash - release('Stash'), hashes: sale.hashes + release('Hashes'), lock };
}

// Mutate only the supplied books. The node records any conditional excess
// in the trader's claim. The wallet calls this on its own projection.
export function applyChargeToBooks(curve, sale) {
  function redeem(book, stash, hashes) {
    book.supply -= stash;
    changeReserve(book, -hashes);
  }
  if (curve.round && !curve.settling) {
    redeem(curve.round.pass, sale.stash - sale.passStash, sale.hashes + sale.passHashes);
    redeem(curve.round.fail, sale.stash - sale.failStash, sale.hashes + sale.failHashes);
  } else redeem(curve.spot, sale.stash, sale.hashes);
}

// Keep rounding from a partial hash between blocks. A half-life of zero
// turns the flow off. The pool may empty, but an active reserve keeps one hash.
const UNIT = 1n << 128n;
export function decay(balance, fraction, elapsed, halfLife, floor = 0n) {
  if (!halfLife || balance <= floor) return { amount: 0n, fraction: 0n };
  if (!elapsed) return { amount: 0n, fraction };
  const remaining = power(balance * UNIT - fraction, 1n, 2n, BigInt(elapsed), BigInt(halfLife));
  const left = remaining <= UNIT / 2n ? 0n : div(remaining, UNIT, true);
  if (left <= floor) return { amount: balance - floor, fraction: 0n };
  return { amount: balance - left, fraction: left * UNIT - remaining };
}

// At the reserve floor no fractional burn can follow the next buyer.
export function changeReserve(book, delta) {
  book.reserve += delta;
  if (book.reserve <= 1n) book.burnFraction = 0n;
}

// Interpolate from the original policy point, never from a rounded previous
// sample. Calling this on many short intervals cannot stall the transition.
export function currentRatio({ origin, since, target, adjustment }, clock) {
  if (origin === target || clock <= since) return origin;
  const up = target > origin;
  const dt = clock - since;
  if (dt >= 20 * adjustment) return target; // 2^20 exceeds the full ppm range
  const moved = Number(power(BigInt(origin), up ? 2n : 1n, up ? 1n : 2n, BigInt(dt), BigInt(adjustment), !up));
  return up ? Math.min(target, moved) : Math.max(target, moved);
}

// With no other flows, buying x times the reserve multiplies price by
// (1+x)^(1-r). Calibrate the configured premium at r=0.90 so the same
// proportional buy clears the same hurdle as the ratio moves. Keep the
// price comparison in integers even when the premium is below one ppm.
const FACTOR_SCALE = 10n ** 30n;
const REFERENCE_RATIO = 900000;
function priceFactor(premium, ratio) {
  if (!Number.isInteger(ratio) || ratio <= 0 || ratio >= 1000000) throw new Error('invalid reserve ratio');
  if (!premium) return FACTOR_SCALE;
  if (ratio === REFERENCE_RATIO) return (PPM + BigInt(premium)) * (FACTOR_SCALE / PPM);
  return power(FACTOR_SCALE, PPM + BigInt(premium), PPM, PPM - BigInt(ratio), PPM - BigInt(REFERENCE_RATIO));
}

// Display only. Consensus always uses the full integer factor.
export function effectivePremium(premium, ratio) {
  return Number(priceFactor(premium, ratio) - FACTOR_SCALE) / Number(FACTOR_SCALE / PPM);
}

export function abovePremium({ pass, fail, premium }, ratio) {
  return pass.supply > 0n && fail.supply > 0n &&
    pass.reserve * fail.supply * FACTOR_SCALE > fail.reserve * pass.supply * priceFactor(premium, ratio);
}
