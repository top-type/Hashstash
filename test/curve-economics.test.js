import test from 'node:test';
import assert from 'node:assert/strict';
import { getParams, getCurveParams } from '../src/params.js';
import { genesis, MIN_CURVE_BLOCK_BYTES } from '../src/block.js';
import { keyFromSeed } from '../src/keys.js';
import { bitsToTarget, work } from '../src/pow.js';
import { toHex, MAX_U128 } from '../src/util.js';
import { State, processBlock, startBlock, applyTx, audit, digest } from '../src/consensus.js';
import { curveLeader } from '../src/curve-market.js';
import { ledgerFromText, ledgerText } from '../src/ledgerfile.js';
import { signTx, decodeTx } from '../src/tx.js';
import { quote, decay, currentRatio, abovePremium, effectivePremium, chargeQuote, applyChargeToBooks } from '../web/lib/curve.js';
import { projectCurve } from '../web/lib/curve-flow.js';

const E = 10n ** 18n;
const UNIT = 1n << 128n;
const target = bitsToTarget(0x1f00ffff);
const keys = Array.from({ length: 7 }, (_, n) => keyFromSeed(Buffer.alloc(57, n + 1)));
const id = (n) => toHex(keys[n].id);
const call = (who, fields) => [who, fields];
const send = (to, amount, fee = 0n) => ({ type: 'transfer', to: id(to), amount, fee });
const spot = (amount, side = 'buy', minOut = 1n) => ({
  type: 'swap',
  side,
  amount,
  minOut,
  market: 'spot',
  expiry: 9999,
});
const proposal = (raise = 17n, extra = {}) => ({
  type: 'propose',
  policy: {},
  raise,
  payments: raise ? [{ to: id(2), amount: raise }] : [],
  burn: 0n,
  backing: 1n,
  ...extra,
});

function world(options = {}) {
  const params = getCurveParams({
    curveStorage: 0n,
    minFee: 0n,
    minBackingDivisor: 0,
    curveLead: 0,
    curveWindow: 600,
    ...options,
  });
  const chainId = genesis(params).hash;
  let s = new State();
  const sign = (state, n, fields, index = 0) => {
    const { nonce, born } = state.account(id(n));
    return decodeTx(signTx({ nonce: nonce + index, born, fee: 0n, ...fields }, keys[n], chainId));
  };
  return {
    get s() {
      return s;
    },
    get c() {
      return s.curve;
    },
    get r() {
      return s.curve.round;
    },
    a: (n) => s.account(id(n)),
    swap(market, amount, side = 'buy', minOut = 1n) {
      return { ...spot(amount, side, minOut), market, proposal: s.active.id, key: s.active.key };
    },
    block(elapsed = 60, orders = [], miner = 6) {
      const prev = s,
        before = digest(prev),
        next = prev.clone(),
        counts = new Map();
      const txs = orders.map(([n, f]) => {
        const i = counts.get(n) ?? 0;
        counts.set(n, i + 1);
        return sign(prev, n, f, i);
      });
      const result = processBlock(
        next,
        { height: prev.height + 1, minerId: id(miner), target, elapsed, txs },
        { params, chainId },
      );
      assert.equal(digest(prev), before);
      audit(prev);
      audit(next);
      const restored = ledgerFromText(ledgerText(next));
      audit(restored);
      assert.equal(digest(restored), digest(next));
      s = next;
      return result;
    },
    reject(n, fields, pattern) {
      const scratch = s.clone();
      const height = s.height + 1;
      startBlock(scratch, { height, target, elapsed: 0 }, params);
      const before = ledgerText(scratch);
      const tx = sign(scratch, n, fields);
      assert.throws(() => applyTx(scratch, tx, { height, params, chainId, reward: work(target) }), pattern);
      assert.equal(ledgerText(scratch), before);
    },
    open(p = proposal()) {
      for (const miner of [0, 1, 3]) this.block(60, [], miner);
      this.block(60, [call(0, spot(20000n)), call(0, p)]);
      assert.ok(s.active);
    },
  };
}

test('curve network identity and legacy generation are isolated', () => {
  const old = getParams(),
    curve = getCurveParams();
  assert.notDeepEqual(genesis(old).hash, genesis(curve).hash);
  assert.equal(toHex(genesis(curve).hash), '5a4a164098bc33fb8f4df3dac6e8b95262cf1ef4862c1824144e891a3322bf2b');
  assert.throws(() => getCurveParams({ curveReverse: 1n }), /curveReverseHalfLife/);
  assert.throws(() => getCurveParams({ curveRelease: 1 }), /curveHalfLife/);
  assert.throws(() => getCurveParams({ leadPeriod: 0 }), /curveLead/);
  assert.throws(() => getCurveParams({ stabilityWindow: 10 }), /curveWindow/);
  assert.throws(() => getCurveParams({ rentDivisor: 1 }), /invalid local curve parameters/);
  assert.throws(() => getCurveParams({ byteRentHeight: 1 }), /invalid local curve parameters/);
  const state = new State(),
    chainId = genesis(old).hash;
  const params = getParams({ minFee: 0n, rentDivisor: 0, minBackingDivisor: 0 });
  processBlock(state, { height: 1, minerId: id(0), target, txs: [] }, { params, chainId });
  for (const fields of [spot(100n), proposal()]) {
    const tx = decodeTx(signTx({ nonce: 0, born: 1, fee: 0n, ...fields }, keys[0], chainId));
    assert.throws(
      () => applyTx(state, tx, { height: 2, params, chainId, reward: work(target) }),
      /unknown transaction|disabled/,
    );
  }
  assert.equal(state.curve, null);
  const w = world();
  w.block(60, [], 0);
  const legacy = proposal();
  delete legacy.policy;
  w.reject(0, { ...legacy, mint: 1n }, /curve proposal/);
  w.reject(0, proposal(), /funded stash/);
  w.reject(0, { ...spot(1n), expiry: 1 }, /expired/);
  w.reject(0, spot(10n, 'buy', 0n), /positive/);
});

test('curve exact integer vectors and conservative inverse trades', () => {
  const empty = { reserve: 0n, supply: 0n };
  assert.equal(quote(empty, 900000, 'buy', E), 100n * E);
  assert.equal(quote(empty, 900000, 'buy', 1024n * E), 51200n * E);
  const b = { reserve: 100n * E, supply: 1000n * E };
  assert.equal(quote(b, 500000, 'buy', 21n * E), 100n * E);
  assert.equal(quote(b, 900000, 'sell', b.supply), b.reserve);
  assert.throws(() => quote(b, 900000, 'sell', 1n), /zero/);
  assert.throws(() => quote(b, 900000, 'buy', MAX_U128 + 1n), /invalid/);
  const sample = quote(b, 900000, 'buy', 15n * E);
  assert.ok((b.supply + sample) ** 10n * b.reserve ** 9n <= b.supply ** 10n * (115n * E) ** 9n);
  assert.ok((b.supply + sample + 1n) ** 10n * b.reserve ** 9n > b.supply ** 10n * (115n * E) ** 9n);
  for (const r of [1, 1000, 99999, 200000, 333333, 500000, 866666, 899999, 900000, 999999]) {
    for (const x of [1000000n, E / 50n, E, 2000n * E]) {
      const out = quote(b, r, 'buy', x);
      const raised = { reserve: b.reserve + x, supply: b.supply + out };
      const back = quote(raised, r, 'sell', out);
      assert.ok(back <= x);
      // Losing less than one stash atom on purchase can be worth many
      // hashes at tiny ratios. Bound by the final marginal price plus dust.
      assert.ok(x - back <= (raised.reserve * 1000000n) / (raised.supply * BigInt(r)) + 2n);
    }
    for (const t of [E, 100n * E, 900n * E]) {
      const cash = quote(b, r, 'sell', t);
      assert.ok(cash < b.reserve);
      const units = quote({ reserve: b.reserve - cash, supply: b.supply - t }, r, 'buy', cash);
      assert.ok(units <= t);
    }
  }
});

test('premium comparison is strict, including equality and sub-atom price differences', () => {
  const fail = { reserve: 400n * E, supply: E },
    pass = { reserve: 401n * E, supply: E };
  const round = { fail, pass, premium: 2500 };
  assert.equal(abovePremium(round, 900000), false);
  pass.reserve += 1n;
  assert.equal(abovePremium(round, 900000), true);
  fail.supply = 0n;
  assert.equal(abovePremium(round, 900000), false);
});

test('the premium follows price sensitivity down to sub-ppm levels with the same relative buying threshold', () => {
  // A 0.25% premium at 90% means a reserve multiplier of (401/400)^10.
  const fail = { reserve: 400n ** 10n, supply: 10n ** 30n };
  const boundary = 401n ** 10n - fail.reserve;
  const epsilon = fail.reserve / 100000000n;
  const premium = 2500;
  let last = Infinity;
  for (const ratio of [1, 100000, 500000, 733333, 800000, 900000, 990000, 999000, 999900, 999999]) {
    const effective = effectivePremium(premium, ratio);
    assert.ok(effective > 0 && effective < last);
    assert.equal(effectivePremium(0, ratio), 0);
    assert.equal(abovePremium({ pass: fail, fail, premium: 0 }, ratio), false);
    for (const delta of [-epsilon, epsilon]) {
      const buy = boundary + delta;
      const pass = { reserve: fail.reserve + buy, supply: fail.supply + quote(fail, ratio, 'buy', buy) };
      assert.equal(abovePremium({ pass, fail, premium }, ratio), delta > 0n, 'ratio ' + ratio);
    }
    last = effective;
  }
  assert.equal(effectivePremium(premium, 900000), 2500);
  assert.ok(last > 0.0249 && last < 0.025);
  assert.ok(Number.isFinite(effectivePremium(0xffffffff, 1)));
  // At 80%, the required multiplier is the square of the reference.
  const exact = { pass: { reserve: 401n ** 2n, supply: E }, fail: { reserve: 400n ** 2n, supply: E }, premium };
  assert.equal(abovePremium(exact, 800000), false);
  exact.pass.reserve++;
  assert.equal(abovePremium(exact, 800000), true);
});

test('a ratio ramp scores the past interval at its opening ratio and only then changes the hurdle', () => {
  const w = world();
  w.open(proposal(0n, { policy: { premium: 1 } }));
  w.block(0, [call(1, w.swap('pass', 250n))]);
  assert.equal(curveLeader(w.s), 'fail');
  const totals = { clock: w.s.clock, buyback: 0n, curve: structuredClone(w.c), burned: 0n };
  Object.assign(totals.curve, { origin: 900000, target: 990000, since: totals.clock, adjustment: 60 });
  const active = w.s.active;
  const before = structuredClone(totals);
  const next = projectCurve(totals, active, 60, 600);
  assert.deepEqual(totals, before);
  assert.equal(next.ratio, 990000);
  assert.equal(next.round.ahead, 0);
  assert.equal(abovePremium(next.round, next.ratio), true);
  const later = projectCurve({ ...totals, clock: totals.clock + 60, curve: next }, active, 200, 60);
  assert.equal(later.round.ahead, 60);
  assert.equal(later.round.premium, 2500);
});

test('non-divisible escrow installments reach exactly the raise before one automatic distribution', () => {
  const w = world();
  w.open(
    proposal(101n, {
      burn: 3n,
      payments: [
        { to: id(2), amount: 42n },
        { to: id(4), amount: 56n },
      ],
      policy: { premium: 100, ratio: 850000, halfLife: 120, adjustment: 600, reverseHalfLife: 4000 },
    }),
  );
  const open = w.s.active;
  w.block(0, [call(1, w.swap('pass', 13000n))]);
  const bought = w.s.active.locks.get(id(1)).passStash;
  assert.equal(w.a(1).stash, 0n);
  assert.equal(w.r.ahead, 0);
  assert.equal(w.r.escrow, 0n);
  for (const dt of [1, 0, 58, 111, 229, 200]) {
    w.block(dt);
    assert.equal(w.r.escrow, (101n * BigInt(w.s.clock - w.r.opened)) / 600n);
    assert.equal(w.a(2).hashes + w.a(4).hashes, 0n);
    assert.equal(w.r.ahead, w.s.clock - w.r.opened);
  }
  assert.equal(w.r.escrow, 100n);
  assert.equal(open.locks.size, 0);
  const [closed] = w.block(30).resolved;
  assert.equal(closed.status, 'approved');
  assert.equal(closed.result.curve.escrow, 101n);
  assert.equal(closed.result.curve.ahead, 600);
  assert.equal(w.s.burned, 3n);
  assert.equal(w.a(2).hashes, 42n);
  assert.equal(w.a(4).hashes, 56n);
  assert.equal(w.a(1).stash, bought);
  assert.equal(w.c.spot.reserve, 32899n);
  assert.equal(w.c.halfLife, 120);
  assert.equal(w.c.reverseHalfLife, 4000);
  assert.equal(w.c.premium, 100);
  assert.equal(w.c.ratio, 900000);
  assert.equal(w.c.target, 850000);
  w.block(60);
  assert.equal(w.c.ratio, 850000);
  assert.equal(w.a(2).hashes, 42n);
  assert.equal(w.a(4).hashes, 56n);
});

test('no action, exact half, and short spikes reject; half plus one passes', () => {
  for (const ahead of [0, 1, 299, 300, 301, 599, 600]) {
    const w = world();
    w.open(proposal(0n, { policy: { reverseHalfLife: 2000 } }));
    if (ahead) w.block(600 - ahead, [call(1, w.swap('pass', 50000n))]);
    const [p] = w.block(ahead || 600).resolved;
    assert.equal(p.result.curve.ahead, ahead);
    assert.equal(p.status, ahead > 300 ? 'approved' : 'rejected');
    assert.equal(w.c.reverseHalfLife, ahead > 300 ? 2000 : 0);
  }
});

test('the clock cannot credit an in-block spike or borrow more than ten intervals', () => {
  const w = world({ curveWindow: 1800 });
  w.open(proposal(0n, { policy: { ratio: 890000 } }));
  const output = quote(w.r.pass, 900000, 'buy', 1000n);
  w.block(100000, [call(1, w.swap('pass', 1000n)), call(0, w.swap('pass', output, 'sell'))]);
  assert.equal(w.r.ahead, 0);
  assert.equal(w.s.clock - w.r.opened, 600);
  w.block(90000);
  assert.equal(w.r.ahead, 0);
  assert.equal(w.block(600).resolved[0].status, 'rejected');
});

test('the reserve can pay for a proposal supported only by selling in Fail', () => {
  const w = world();
  w.open(proposal(100n));
  const old = w.a(0).stash;
  w.block(0, [call(0, w.swap('fail', old / 3n, 'sell'))]);
  const [p] = w.block(600).resolved;
  assert.equal(p.result.curve.ahead, 600);
  assert.equal(p.result.curve.escrow, 100n);
  assert.equal(p.status, 'approved');
  assert.equal(w.a(2).hashes, 100n);
  assert.equal(w.a(0).stash, old);
  assert.equal(w.c.spot.reserve, 19900n);
});

test('insufficient backing fails early without a partial payment or a burn', () => {
  const w = world();
  w.open(proposal(50000n));
  w.block(150);
  assert.equal(w.r.escrow, 12500n);
  assert.equal(w.block(150).resolved[0].status, 'rejected');
  assert.equal(w.c.spot.reserve, 20000n);
  assert.equal(w.a(2).hashes, 0n);
  assert.equal(w.s.burned, 0n);
});

test('a Both order credits only the guaranteed minimum, even if its output is used immediately', () => {
  const w = world();
  w.open();
  w.block(0, [call(1, w.swap('pass', 15000n))]);
  const pass = quote(w.r.pass, w.c.ratio, 'buy', 3000n),
    fail = quote(w.r.fail, w.c.ratio, 'buy', 3000n);
  assert.ok(fail > pass);
  const original = w.a(3);
  w.reject(3, w.swap('both', 3000n, 'buy', pass + 1n), /minimum/);
  w.reject(3, { ...w.swap('both', 3n), key: 'f'.repeat(64) }, /decision/);
  w.reject(3, spot(100n), /decision/);
  w.block(0, [call(3, w.swap('both', 3000n, 'buy', pass))]);
  assert.equal(w.a(3).stash, pass);
  assert.equal(w.a(3).hashes, original.hashes - 3000n);
  assert.equal(w.s.active.locks.get(id(3)).failStash, fail - pass);
  w.reject(3, w.swap('pass', pass + 1n, 'sell'), /insufficient/);
  w.block(0, [call(3, w.swap('both', pass, 'sell'))]);
  assert.equal(w.a(3).stash, 0n);
  const hashes = w.a(3).hashes;
  const owed = w.s.active.locks.get(id(3)).passHashes;
  assert.ok(owed > 0n);
  assert.equal(w.block(600).resolved[0].status, 'approved');
  assert.equal(w.a(3).hashes, hashes + owed);
  assert.equal(w.a(3).stash, 0n);
});

test('exclusive inputs share maximum collateral and settling Fail returns unused hashes plus Fail output', () => {
  const w = world();
  w.open();
  const before = w.a(1).hashes;
  w.block(550, [call(1, w.swap('pass', 6000n)), call(1, w.swap('fail', 5000n)), call(1, w.swap('pass', 300n))]);
  assert.equal(w.a(1).hashes, before - 6300n);
  const { failHashes, failStash } = w.s.active.locks.get(id(1));
  const guaranteed = w.a(1).stash;
  assert.ok(guaranteed > 0n);
  assert.equal(failHashes, 1300n);
  w.reject(1, w.swap('fail', guaranteed + failStash + 1n, 'sell'), /insufficient stash/);
  const stale = w.swap('both', 1n);
  assert.equal(w.block(50).resolved[0].status, 'rejected');
  assert.deepEqual([w.a(1).hashes, w.a(1).stash], [before - 5000n, guaranteed + failStash]);
  w.reject(1, stale, /no open decision/);
});

test('a last exit clears fractional burns and pauses both half-lives until the next purchase', () => {
  const w = world({ curveHalfLife: 300, curveReverseHalfLife: 300 });
  w.block(60, [], 0);
  w.block(0, [call(0, spot(10001n)), call(0, { type: 'buyback', amount: 901n })]);
  w.block(300);
  assert.equal(w.c.spot.reserve, 5226n);
  assert.equal(w.s.burned, 5225n);
  assert.equal(w.c.spot.burnFraction, UNIT / 2n);
  assert.equal(w.s.buyback, 451n);
  assert.equal(w.c.buybackFraction, UNIT / 2n);
  w.block(0, [call(0, spot(w.a(0).stash, 'sell'))]);
  assert.equal(w.c.spot.reserve, 0n);
  assert.equal(w.c.spot.burnFraction, 0n);

  // New revenue queues while supply is zero. The opening trade receives
  // none of it in this block and cannot trigger a catch-up burn.
  w.block(60, [call(0, { type: 'buyback', amount: 101n })]);
  w.block(600, [call(0, spot(8010n))]);
  assert.equal(w.s.buyback, 552n);
  assert.equal(w.c.spot.reserve, 8010n);
  assert.equal(w.c.spot.supply, quote({ reserve: 0n, supply: 0n }, w.c.ratio, 'buy', 8010n));
  assert.equal(w.c.buybackFraction, UNIT / 2n);
  assert.equal(w.c.spot.burnFraction, 0n);
  assert.equal(w.s.burned, 5225n);
  w.block(300);
  assert.equal(w.s.buyback, 276n);
  assert.equal(w.c.spot.reserve, 4143n);
  assert.equal(w.s.burned, 5225n + 4143n);
  assert.equal(w.c.buybackFraction, UNIT / 4n);
  assert.equal(w.c.spot.burnFraction, 0n);
});

test('after a complete exit the first purchase uses the original scale and the current ratio', () => {
  const w = world();
  w.open(proposal(1000n, { policy: { ratio: 500000, adjustment: 60 } }));
  w.block(0, [call(0, w.swap('pass', 15000n))]);
  const [payment] = w.block(600).resolved;
  assert.equal(payment.status, 'approved');
  assert.equal(w.c.spot.reserve, 34000n);
  assert.equal(w.a(0).stash, w.c.spot.supply);
  w.block(0, [call(0, spot(w.a(0).stash, 'sell'))]);
  assert.deepEqual(w.c.spot, { reserve: 0n, supply: 0n, destroyed: 0n, burnFraction: 0n });
  assert.equal(w.s.stashSupply, 0n);
  assert.equal(w.c.ratio, 900000);
  // At r = 1/2 a 10^-14 EH purchase mints exactly 100 * 10^-7 stash.
  w.block(60, [call(1, spot(10000n))]);
  assert.equal(w.c.ratio, 500000);
  assert.equal(w.a(1).stash, 10n ** 13n);
  assert.equal(w.s.stashSupply, w.a(1).stash);
  assert.equal(w.c.spot.reserve, 10000n);
});

test('emptying one side rejects and releases identical claims only once', () => {
  const w = world();
  w.open();
  const old = w.a(0).stash;
  const result = w.block(0, [call(0, w.swap('pass', old, 'sell'))]);
  assert.equal(result.resolved[0].status, 'rejected');
  assert.equal(w.a(0).stash, old);
  assert.equal(w.c.spot.supply, old);
  assert.equal(w.a(2).hashes, 0n);
});

test('reserve decay retains the final hash and leaves every stash unit outstanding', () => {
  const w = world({ curveReverseHalfLife: 1 });
  w.block(60, [], 0);
  w.block(0, [call(0, spot(12345n))]);
  const stash = w.a(0).stash;
  w.block(60);
  assert.equal(w.s.burned, 12344n);
  assert.equal(w.c.spot.reserve, 1n);
  assert.equal(w.c.spot.destroyed, 0n);
  w.block(600);
  assert.equal(w.s.burned, 12344n);
  assert.equal(w.c.spot.reserve, 1n);
  assert.equal(w.c.spot.supply, stash);
  assert.equal(w.a(0).stash, stash);
  assert.equal(w.c.spot.burnFraction, 0n);
});

test('a partial withdrawal preserves the outstanding fractional burn when the reserve stays above one', () => {
  const w = world({ curveReverseHalfLife: 60 });
  w.block(60, [], 0);
  w.block(0, [call(0, spot(30001n))]);
  w.block(60, [call(0, spot(w.a(0).stash / 2n, 'sell'))]);
  const { reserve, supply } = w.c.spot;
  const before = w.s.burned;
  assert.equal(before, 15000n);
  assert.equal(w.c.spot.burnFraction, UNIT / 2n);
  w.block(60);
  assert.equal(w.c.spot.reserve, reserve - reserve / 2n);
  assert.equal(w.s.burned, before + reserve / 2n);
  assert.equal(w.c.spot.burnFraction, (reserve % 2n ? 3n : 1n) * UNIT / 4n);
  assert.equal(w.c.spot.supply, supply);
});

test('ratio changes saturate, reverse smoothly, and reach their targets exactly', () => {
  const slow = { origin: 900000, target: 450000, since: 10, adjustment: 259200 };
  assert.equal(currentRatio(slow, 10), 900000);
  assert.equal(currentRatio(slow, 10 + 129600), 636397);
  assert.equal(currentRatio(slow, 10 + 259199), 450002);
  assert.equal(currentRatio(slow, 10 + 259200), 450000);
  assert.equal(currentRatio({ ...slow, target: 950000 }, 10 + 259200), 950000);
  assert.equal(currentRatio({ ...slow, origin: 1, target: 999999 }, 10 + 20 * 259200), 999999);
});

test('random conditional buys, sells, shared inputs and paired swaps conserve both projected ledgers', () => {
  let seed = 1337;
  const random = (n) => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) % n;
  for (const ratio of [900000, 733333, 500000]) {
    const w = world({ curveRatio: ratio, curveHalfLife: 80, curveReverseHalfLife: 5400 });
    w.open(proposal(0n, { policy: { premium: 1 } }));
    for (let i = 0; i < 60; i++) {
      const who = [0, 1, 3][random(3)];
      const market = ['both', 'pass', 'fail'][random(3)];
      const balance = w.a(who);
      const sell = balance.stash > 1000000n && random(2) > 0;
      const amount = sell ? balance.stash / 20n : BigInt(random(1000) + 300);
      w.block(random(11), [call(who, w.swap(market, amount, sell ? 'sell' : 'buy'))]);
    }
    w.block(600);
    assert.equal(w.s.active, null);
    assert.equal(
      w.c.spot.supply,
      [0, 1, 3].map((i) => w.a(i).stash).reduce((a, b) => a + b),
    );
  }
});

test('incoming hashes join one decaying pool without aging early or losing fractional deposits', () => {
  const w = world({ curveHalfLife: 100 });
  w.block(60, [], 0);
  const deposit = amount => call(0, { type: 'buyback', amount });
  w.block(0, [call(0, spot(10000n)), deposit(101n)]);
  w.block(100, [deposit(200n)]);
  assert.equal(w.s.buyback, 251n);
  assert.equal(w.c.buybackFraction, UNIT / 2n);
  assert.equal(w.c.spot.reserve, 10050n);
  w.block(100, [deposit(199n)]);
  assert.equal(w.s.buyback, 325n);
  assert.equal(w.c.buybackFraction, 3n * UNIT / 4n);
  assert.equal(w.c.spot.reserve, 10175n);
  w.block(100);
  assert.equal(w.s.buyback, 163n);
  assert.equal(w.c.buybackFraction, 7n * UNIT / 8n);
  assert.equal(w.c.spot.reserve, 10337n);
  w.block(600);
  assert.equal(w.s.buyback, 3n);
  w.block(300);
  assert.equal(w.s.buyback, 0n);
  assert.equal(w.c.buybackFraction, 0n);
  assert.equal(w.c.spot.reserve, 10500n);
});

test('partial hash burns compound across half-lives without changing total stash', () => {
  const w = world({ curveReverseHalfLife: 60 });
  w.block(60, [], 0);
  w.block(0, [call(0, spot(10003n))]);
  const supply = w.c.spot.supply;
  for (const [reserve, fraction] of [[5002n, UNIT / 2n], [2501n, UNIT / 4n], [1251n, 5n * UNIT / 8n]]) {
    w.block(60);
    assert.equal(w.c.spot.reserve, reserve);
    assert.equal(w.c.spot.burnFraction, fraction);
    assert.equal(w.s.burned, 10003n - reserve);
    assert.equal(w.c.spot.supply, supply);
  }
});

test('a trade or a fee draining the reserve to the last hash clears the previous fractional burn', () => {
  for (const viaFee of [false, true]) {
    const w = world({ curveReverseHalfLife: 60 });
    w.block(60, [], 0);
    w.block(0, [call(0, spot(5n)), call(0, send(1, w.a(0).hashes - 5n))]);
    w.block(60);
    assert.equal(w.c.spot.reserve, 3n);
    assert.equal(w.c.spot.burnFraction, UNIT / 2n);
    assert.equal(w.a(0).hashes, 0n);
    const order = viaFee ? { type: 'setmemo', memo: '01', fee: 2n } : spot(w.a(0).stash - 1n, 'sell');
    w.block(0, [call(0, order)]);
    assert.equal(w.c.spot.reserve, 1n);
    assert.equal(w.c.spot.burnFraction, 0n);
    assert.equal(w.s.burned, 2n);
    w.block(0, [call(1, spot(5n))]);
    assert.equal(w.c.spot.reserve, 6n);
    assert.equal(w.c.spot.burnFraction, 0n);
  }
});

test('a long gap decays the pool by the same amount as successive half-lives', () => {
  function run(times) {
    const w = world({ curveHalfLife: 120 });
    w.block(60, [], 0);
    w.block(0, [call(0, spot(10000n)), call(0, { type: 'buyback', amount: 101n })]);
    w.block(120, [call(0, { type: 'buyback', amount: 203n })]);
    assert.equal(w.s.buyback, 254n);
    assert.equal(w.c.buybackFraction, UNIT / 2n);
    for (const dt of times) w.block(dt);
    assert.equal(w.s.buyback, 8n);
    return w.c;
  }
  const delayed = run([600]);
  assert.deepEqual(delayed, run([120, 120, 120, 120, 120]));
  assert.equal(delayed.buybackFraction, UNIT * 5n / 64n);
  assert.equal(delayed.spot.reserve, 10296n);
});

test('the closing block drains the pool and charges the tail at the old settings before a spot trade', () => {
  const w = world({ curveReverseHalfLife: 4000, curveHalfLife: 1000 });
  w.open(proposal(17n, { backing: 1000n, policy: { reverseHalfLife: 0, halfLife: 30, window: 300 } }));
  w.block(0, [call(1, w.swap('pass', 15000n))]);
  w.block(590);
  const end = decay(w.s.buyback, w.c.buybackFraction, 10, 1000);
  const tail = decay(w.s.buyback - end.amount, end.fraction, 400, 1000);
  const [p] = w.block(410, [call(3, spot(1000n))]).resolved;
  assert.equal(p.status, 'approved');
  assert.equal(p.result.curve.ahead, 600);
  assert.equal(p.result.curve.escrow, 17n);
  assert.equal(w.s.buyback, 500n);
  const winning = p.result.curve.pass;
  const funded = winning.reserve + tail.amount;
  const burn = decay(funded, winning.burnFraction, 400, 4000, 1n);
  assert.ok(tail.amount > 0n && burn.amount > 0n && burn.fraction > 0n);
  assert.equal(w.c.spot.reserve, funded - burn.amount + 1000n);
  assert.equal(w.s.burned, winning.destroyed + burn.amount);
  assert.equal(w.c.spot.destroyed, 0n);
  assert.equal(w.c.reverseHalfLife, 0);
  assert.equal(w.c.spot.burnFraction, 0n);
  assert.equal(w.c.window, 300);
  assert.equal(w.c.halfLife, 30);
  const reserve = w.c.spot.reserve;
  w.block(30);
  assert.equal(w.s.buyback, 250n);
  assert.equal(w.c.spot.reserve, reserve + 250n);
  assert.equal(w.s.burned, winning.destroyed + burn.amount);
});

test('an idle stash-only holder keeps the original balance and fully paid memo across decisions', () => {
  const w = world({ curveStorage: 10n });
  w.block(60, [], 0);
  w.block(60, [
    call(0, { type: 'setmemo', memo: '6869', storageFee: 20n }),
    call(0, spot(w.a(0).hashes - 20n)),
  ], 1);
  const holder = w.a(0);
  assert.ok(holder.stash > 0n);
  assert.equal(holder.hashes, 0n);
  assert.equal(holder.memo, '6869');
  assert.equal(w.s.buyback, 20n);
  for (let i = 0; i < 5; i++) w.block();
  assert.deepEqual(w.a(0), holder);
  assert.equal(w.r, null);
  w.block(60, [call(1, proposal())]);
  assert.deepEqual(w.a(0), holder);
  assert.deepEqual(w.r.pass, w.r.fail);
  assert.equal(w.r.pass.supply, holder.stash);
  assert.equal(w.block(600).resolved[0].status, 'rejected');
  assert.deepEqual(w.a(0), holder);
  assert.equal(w.c.spot.supply, holder.stash);
  assert.equal(w.s.buyback, 21n);
  assert.ok(w.c.buybackFraction > 0n && w.c.buybackFraction < UNIT);
});

test('a fully committed account keeps its identity until the winning claim is released', () => {
  const w = world();
  w.open();
  const trader = w.a(1);
  w.block(0, [call(1, w.swap('pass', trader.hashes))]);
  for (let i = 0; i < 10; i++) w.block(1);
  assert.equal(w.a(1).hashes, 0n);
  assert.equal(w.a(1).born, trader.born);
  assert.equal(w.a(1).stash, 0n);
  const owedStash = w.s.active.locks.get(id(1)).passStash;
  assert.equal(w.block(600).resolved[0].status, 'approved');
  assert.equal(w.a(1).stash, owedStash);
  assert.ok(owedStash > 0n);
  assert.equal(w.a(1).born, trader.born);
  assert.equal(w.a(1).nonce, 1);
});

test('one fee redemption cannot veto a fully escrowed payment with a price majority', () => {
  const w = world();
  w.open(proposal(101n));
  w.block(0, [
    call(0, w.swap('fail', w.a(0).stash / 3n, 'sell')),
    call(1, w.swap('both', 101n)),
    call(0, send(3, w.a(0).hashes)),
  ]);
  assert.equal(w.r.pass.reserve, 20101n);
  w.block(0, [call(0, { type: 'setmemo', memo: 'aa', fee: 1n })]);
  assert.equal(w.r.pass.reserve, 20100n);
  const [p] = w.block(600).resolved;
  assert.equal(p.result.curve.ahead, 600);
  assert.equal(p.result.curve.escrow, 101n);
  assert.equal(p.status, 'approved');
  assert.equal(w.a(2).hashes, 101n);
  assert.equal(w.c.spot.reserve, 19999n);
});

test('a net withdrawal in Pass is allowed if the price and full escrow tests pass', () => {
  const w = world();
  w.open(proposal(101n));
  const stash = w.a(0).stash;
  w.block(0, [call(0, w.swap('fail', stash / 2n, 'sell')), call(0, w.swap('pass', stash / 5n, 'sell'))]);
  const before = w.r.pass.reserve;
  assert.ok(before < 20000n);
  const [p] = w.block(600).resolved;
  assert.equal(p.status, 'approved');
  assert.equal(w.c.spot.reserve, before - 101n);
  assert.equal(w.a(2).hashes, 101n);
});

test('the recipient can also be the buyer and redeem after settlement', () => {
  // Document the economic exposure. Net deposits do not establish that an
  // independent third party paid for the instruction.
  const w = world();
  w.open(proposal(200n, { payments: [{ to: id(1), amount: 200n }] }));
  const before = w.a(1).hashes;
  w.block(0, [call(1, w.swap('pass', 3000n))]);
  const [p] = w.block(600).resolved;
  assert.equal(p.status, 'approved');
  w.block(0, [call(1, spot(w.a(1).stash, 'sell'))]);
  const gain = w.a(1).hashes - before;
  assert.ok(gain > 0n && gain < 200n);
  assert.equal(w.c.spot.reserve, 20000n - gain);
});

test('lead and decision times use exact seconds independent of a change in block spacing', () => {
  const w = world({ curveLead: 71, curveWindow: 253 });
  w.block(60, [], 0);
  w.block(60, [call(0, spot(20000n)), call(0, proposal(0n, { policy: { blocktime: 30 } }))]);
  for (const spacing of [60, 30]) {
    if (spacing === 30) w.block(0, [call(0, proposal(1n))]);
    assert.equal(w.c.blocktime, spacing);
    assert.equal(w.s.lead.at, w.s.clock);
    w.block(70);
    assert.equal(w.s.active, null);
    w.block(1);
    assert.equal(w.r.opened, w.s.clock);
    assert.equal(w.r.duration, 253);
    w.block(1, [call(0, w.swap('pass', 5000n))]);
    w.block(251);
    assert.equal(w.r.ahead, 251);
    assert.equal(w.block(1).resolved[0].status, 'approved');
    assert.equal(w.s.active, null);
  }
});

test('exact policy proposals respect the minimum trade window and conditional order size', () => {
  assert.throws(() => getCurveParams({ targetSpacing: 100, curveWindow: 299 }), /window/);
  assert.equal(getCurveParams({ targetSpacing: 100, curveWindow: 300 }).curveWindow, 300);
  const w = world({ curveWindow: 300, maxBlockBytes: 1360 });
  w.block(60, [], 0);
  w.block(60, [call(0, spot(20000n))], 1);
  for (const policy of [{ window: 179 }, { blocktime: 101 }, { blocktime: 30, window: 89 }, { blocksize: MIN_CURVE_BLOCK_BYTES - 1 }]) {
    const prior = digest(w.s);
    assert.throws(() => w.block(0, [call(0, proposal(0n, { policy }))]), /window|blocksize/);
    assert.equal(digest(w.s), prior);
  }
  const policy = { window: 90, blocktime: 30, blocksize: MIN_CURVE_BLOCK_BYTES };
  w.block(0, [call(0, proposal(0n, { policy }))]);
  assert.equal(w.r.duration, 300);
  w.block(60, [call(1, w.swap('pass', 2000n))]);
  const [p] = w.block(240).resolved;
  assert.equal(p.status, 'approved');
  assert.equal(w.c.window, 90);
  assert.equal(w.c.blocktime, 30);
  assert.equal(w.c.blocksize, MIN_CURVE_BLOCK_BYTES);
  assert.equal('steps' in w.s, false);
  assert.equal('steps' in p, false);
  assert.deepEqual(p.policy, policy);
});

test('payments spend only hashes already held, even while some stash is locked', () => {
  const w = world();
  w.open(proposal(100n));
  const initial = w.a(0).stash, sell = initial / 3n;
  w.block(0, [call(0, w.swap('fail', sell, 'sell'))]);
  const locked = structuredClone(w.s.active.locks.get(id(0)));
  const curve = structuredClone(w.c);
  w.reject(0, send(1, w.a(0).hashes + 1n), /hashes/);
  w.block(0, [call(0, send(1, w.a(0).hashes))]);
  assert.deepEqual(w.s.active.locks.get(id(0)), locked);
  assert.equal(w.a(0).stash, initial - sell);
  assert.equal(w.a(1).stash, 0n);
  assert.deepEqual(w.c, curve);
  const [p] = w.block(600).resolved;
  assert.equal(p.result.curve.ahead, 600);
  assert.equal(p.result.curve.pass.reserve, 19900n);
  assert.equal(p.status, 'approved');
  assert.equal(w.a(2).hashes, 100n);
  assert.equal(w.c.spot.reserve, 19900n);
});

test('Both can spend guaranteed units immediately and cannot borrow a credit missing on one side', () => {
  const w = world();
  w.open();
  w.block(550, [call(1, w.swap('pass', 12500n))]);
  w.reject(1, w.swap('both', w.s.active.locks.get(id(1)).passStash, 'sell'), /stash/);
  const min = quote(w.r.pass, w.c.ratio, 'buy', 2000n);
  const extra = quote(w.r.fail, w.c.ratio, 'buy', 2000n) - min;
  assert.ok(extra > 0n);
  w.block(0, [call(3, w.swap('both', 2000n))]);
  assert.equal(w.a(3).stash, min);
  w.reject(3, w.swap('both', min + 1n, 'sell'), /stash/);
  w.block(0, [call(3, w.swap('both', min, 'sell'))]);
  assert.equal(w.a(3).stash, 0n);
  assert.equal(w.block(50).resolved[0].status, 'rejected');
  assert.equal(w.a(3).stash, extra);
  assert.equal(w.a(1).stash, 0n);
});

test('a last atom of stash survives even if it cannot cover a one-hash fee', () => {
  const w = world({ curveStorage: 1n });
  w.block(60, [], 0);
  w.block(0, [call(0, spot(20000n))], 1);
  w.block(0, [call(1, spot(10000n)), call(0, spot(w.a(0).stash - 1n, 'sell'))]);
  assert.equal(w.a(0).stash, 1n);
  w.reject(0, spot(1n, 'sell'), /zero/);
  w.block(0, [call(0, send(1, w.a(0).hashes))]);
  const supply = w.s.stashSupply;
  assert.equal(w.a(0).hashes, 0n);
  w.reject(0, { type: 'setmemo', memo: 'ab', storageFee: 1n }, /fee/);
  w.block(600);
  assert.equal(w.s.accounts.has(id(0)), true);
  assert.equal(w.a(0).stash, 1n);
  assert.equal(w.a(0).memo, null);
  assert.equal(w.s.stashSupply, supply);
  assert.equal(w.s.burned, 0n);
});

test('a signed Spot or Both sale pays its fee from the guaranteed output without selling twice', () => {
  for (const deciding of [false, true]) {
    const w = world({ minFee: 1n });
    w.block(60, [], 0);
    w.block(60, [call(0, { ...spot(30000n), fee: 300n })], 1);
    const orders = [call(1, { ...spot(w.a(1).hashes - 300n), fee: 300n })];
    if (deciding) orders.push(call(0, { ...proposal(), fee: 400n }));
    w.block(0, orders);
    const stash = w.a(1).stash;
    assert.equal(w.a(1).hashes, 0n);
    w.reject(1, send(2, 1n, 300n), /hashes/);
    const sale = stash / 4n;
    if (deciding) {
      for (const market of ['pass', 'fail']) {
        w.reject(1, { ...w.swap(market, stash, 'sell'), fee: 300n }, /fee/);
      }
    }
    assert.equal(w.a(1).stash, stash);
    assert.equal(w.a(1).nonce, 1);
    const out = quote(w.c.spot, w.c.ratio, 'sell', sale);
    const order = deciding ? w.swap('both', sale, 'sell') : spot(sale, 'sell');
    w.block(0, [call(1, { ...order, fee: 300n })]);
    assert.equal(w.a(1).hashes, out - 300n);
    assert.equal(w.a(1).stash, stash - sale);
    w.block(0, [call(1, send(2, 73n, 241n))]);
    assert.equal(w.a(1).hashes, out - 614n);
    assert.equal(w.a(2).hashes, 73n);
    assert.equal(w.a(2).stash, 0n);
  }
});

test('opening and settling a decision preserves pooled fractions and deposits into both books once', () => {
  const w = world({ curveWindow: 180, curveHalfLife: 60, curveReverseHalfLife: 60 });
  w.block(60, [], 0);
  w.block(60, [call(0, spot(10000n)), call(0, { type: 'buyback', amount: 10n })]);
  w.block(60, [call(0, spot(2000n))]);
  assert.equal(w.s.buyback, 5n);
  w.block(60, [call(0, proposal())]);
  assert.equal(w.s.buyback, 4n);
  assert.equal(w.c.buybackFraction, UNIT / 2n);
  assert.equal(w.c.spot.burnFraction, 3n * UNIT / 4n);
  assert.equal(w.r.pass.burnFraction, w.c.spot.burnFraction);
  assert.deepEqual(w.r.pass, w.r.fail);
  w.block(60);
  assert.equal(w.s.buyback, 2n);
  assert.equal(w.c.buybackFraction, UNIT / 4n);
  assert.equal(w.r.pass.reserve + w.r.escrow, 1753n);
  assert.equal(w.r.fail.reserve, 1753n);
  assert.equal(w.r.pass.burnFraction, 7n * UNIT / 8n);
  assert.equal(w.r.fail.burnFraction, 7n * UNIT / 8n);
  assert.equal(w.block(120).resolved[0].status, 'rejected');
  assert.equal(w.s.buyback, 0n);
  assert.equal(w.c.buybackFraction, 0n);
  assert.equal(w.c.spot.burnFraction, 15n * UNIT / 32n);
  assert.equal(w.c.spot.reserve, 439n);
  assert.equal(w.c.spot.reserve + w.s.burned, 12011n);
});

test('fees sell only the uncovered part, never the payment, and preserve account memos', () => {
  const w = world();
  w.block(60, [], 0);
  w.block(0, [call(0, spot(25000n))]);
  const original = w.a(0);
  const send = original.hashes - 75n;
  const bill = chargeQuote(w.c, 225n, original.stash);
  w.reject(0, { type: 'transfer', to: id(1), amount: original.hashes + 1n, fee: 1n }, /hashes/);
  w.block(0, [call(0, { type: 'transfer', to: id(1), amount: send, fee: 300n })]);
  assert.equal(w.a(1).hashes, send);
  assert.equal(w.a(0).hashes, 0n);
  assert.equal(w.a(0).stash, original.stash - bill.stash);
  assert.equal(w.c.spot.reserve, 25000n - 225n);
  assert.equal(w.s.buyback, 150n);
  w.reject(0, proposal(), /hashes/);
  w.reject(0, { type: 'buyback', amount: 1n, fee: 1n }, /hashes/);
  w.reject(0, spot(1n), /hashes/);
  w.block(0, [call(0, { type: 'setmemo', memo: 'aa', fee: 300n })]);
  assert.equal(w.c.spot.reserve, 24475n);
  assert.equal(w.a(0).memo, 'aa');
  w.block(0, [call(0, { ...spot(100000n, 'sell'), fee: 300n })]);
  assert.equal(w.a(0).memo, 'aa');
  assert.equal(w.a(1).stash, 0n);
  assert.equal(w.a(1).hashes, send);
});

test('automatic sales on different books debit once and refund only the surviving difference', () => {
  for (const market of ['pass', 'fail']) {
    const w = world();
    w.open(proposal(100n));
    w.block(0, [call(0, send(4, 10000n))]);
    w.block(0, [call(4, w.swap('both', 10000n)), call(1, w.swap(market, 15000n))]);
    const given = w.a(4).stash;
    const projected = structuredClone(w.c);
    const bill = chargeQuote(projected, 500n, given);
    assert.ok(bill[market + 'Stash'] > 0n);
    assert.equal(bill.hashes, 500n);
    applyChargeToBooks(projected, bill);
    w.reject(4, { type: 'setmemo', memo: 'ab', fee: 11000n }, /fee/);
    w.block(0, [call(4, { type: 'setmemo', memo: 'ab', fee: 500n })]);
    assert.deepEqual(w.c, projected);
    assert.equal(w.a(4).stash, given - bill.stash);
    const lock = w.s.active.locks.get(id(4));
    assert.equal(lock[market + 'Stash'], bill[market + 'Stash']);
    assert.equal('stash' in lock, false);
    assert.equal(w.a(2).stash, 0n);
    const [closed] = w.block(600).resolved;
    assert.equal(closed.status, market === 'pass' ? 'approved' : 'rejected');
    assert.equal(w.a(4).stash, given - bill.stash + bill[market + 'Stash']);
    assert.equal(w.a(4).nonce, 2);
  }
});

test('a storage payment sells stash once in signed transaction order and preserves conditional refunds', () => {
  const w = world({ curveStorage: 100n });
  w.open();
  const order = [5, 4].sort((a, b) => id(a) > id(b) ? -1 : 1);
  w.block(0, order.map(n => call(0, { ...send(n, 5000n), storageFee: 4300n })));
  w.block(0, [
    call(5, w.swap('both', 5000n)), call(4, w.swap('both', 5000n)), call(1, w.swap('pass', 15000n)),
  ]);
  assert.equal(w.a(4).hashes, 0n);
  const projected = structuredClone(w.c);
  const expected = new Map();
  for (const who of order) {
    const bill = chargeQuote(projected, 500n, w.a(who).stash);
    expected.set(who, w.a(who).stash - bill.stash);
    applyChargeToBooks(projected, bill);
  }
  const initial = w.s.buyback;
  w.block(0, order.map(n => call(n, { type: 'setmemo', memo: 'deadbeef', fee: 100n, storageFee: 400n })));
  assert.equal(w.s.buyback, initial + 900n);
  assert.deepEqual(w.c, projected);
  w.block(0);
  assert.deepEqual(w.c, projected);
  for (const n of [4, 5]) {
    assert.equal(w.a(n).stash, expected.get(n));
    assert.equal(w.a(n).hashes, 0n);
    assert.ok(w.s.active.locks.get(id(n)).passStash > 0n);
    assert.equal(w.a(n).memo, 'deadbeef');
  }
  assert.equal(w.block(600).resolved[0].status, 'approved');
});

test('a fee on a conditional sale cannot spend that pending output or the stash committed to the sale', () => {
  const w = world();
  w.open();
  w.block(0, [call(0, send(4, 10000n))]);
  w.block(0, [call(4, w.swap('both', 10000n))]);
  const given = w.a(4).stash;
  w.reject(4, { ...w.swap('pass', given, 'sell'), fee: 5n }, /fee/);
  const sold = given / 2n;
  w.block(0, [call(4, { ...w.swap('pass', sold, 'sell'), fee: 300n })]);
  assert.equal(w.a(4).hashes, 0n);
  assert.ok(w.a(4).stash < given - sold);
  assert.ok(w.s.active.locks.get(id(4)).failStash >= sold);
  assert.ok(w.s.active.locks.get(id(4)).passHashes > 0n);
  assert.equal(w.r.fail.reserve, 29700n);
  assert.equal(w.block(600).resolved[0].status, 'rejected');
  assert.equal(w.a(4).hashes, 0n);
  assert.ok(w.a(4).stash > sold && w.a(4).stash < given);
});

test('a spot purchase can pay its fee from new units and an invalid combined operation rolls back', () => {
  const w = world();
  w.block(60, [], 0);
  const amount = w.a(0).hashes;
  const output = quote(w.c.spot, w.c.ratio, 'buy', amount);
  w.reject(0, { ...spot(amount), fee: amount + 1n }, /fee/);
  w.block(0, [call(0, { ...spot(amount, 'buy', output), fee: 300n })]);
  assert.equal(w.c.spot.reserve, amount - 300n);
  assert.equal(w.a(0).hashes, 0n);
  assert.ok(w.a(0).stash < output);
  assert.equal(w.a(0).stash, w.c.spot.supply);
});

test('each outcome can recycle its proceeds, with no cross-spending and no repeated debit', () => {
  for (const side of ['pass', 'fail']) {
    const other = side === 'pass' ? 'fail' : 'pass';
    const w = world();
    w.open();
    const start = w.a(1).hashes;
    const opposite = structuredClone(w.r[other]);
    w.block(0, [call(1, w.swap(side, 10000n))]);
    const position = () => w.s.active.locks.get(id(1));
    const acquired = position()[side + 'Stash'];
    assert.ok(acquired > 0n);
    assert.equal(w.a(1).stash, 0n);
    assert.equal(position()[other + 'Hashes'], 10000n);
    w.reject(1, w.swap(other, acquired, 'sell'), /insufficient stash/);
    w.reject(1, w.swap('both', acquired, 'sell'), /insufficient stash/);
    w.reject(1, send(2, start), /hashes/);
    const output = quote(w.r[side], w.c.ratio, 'sell', acquired);
    w.reject(1, w.swap(side, acquired, 'sell', output + 1n), /minimum/);
    w.block(0, [call(1, w.swap(side, acquired, 'sell', output))]);
    assert.equal(w.a(1).hashes, start - 10000n + output);
    assert.equal(position()?.[side + 'Stash'] ?? 0n, 0n);
    assert.deepEqual(w.r[other], opposite);
    assert.equal(w.block(600).resolved[0].status, 'rejected');
    assert.equal(w.a(1).hashes, side === 'pass' ? start : start - 10000n + output);
  }
});

test('a conditional sale can finance a repurchase on its own book even with no common hashes', () => {
  const w = world();
  w.open();
  const sold = w.a(0).stash / 3n;
  w.block(0, [call(0, send(2, w.a(0).hashes)), call(0, w.swap('fail', sold, 'sell'))]);
  const proceeds = w.s.active.locks.get(id(0)).failHashes;
  assert.ok(proceeds > 0n);
  w.reject(0, w.swap('pass', proceeds), /insufficient hashes/);
  w.reject(0, send(2, 1n), /hashes/);
  const returned = quote(w.r.fail, w.c.ratio, 'buy', proceeds);
  const before = w.a(0).stash;
  w.block(0, [call(0, w.swap('fail', proceeds))]);
  assert.equal(w.a(0).hashes, 0n);
  assert.equal(w.a(0).stash, before + returned);
  assert.equal(w.s.active.locks.get(id(0))?.failHashes ?? 0n, 0n);
  assert.equal(w.block(600).resolved[0].status, 'rejected');
  assert.equal(w.a(0).stash, before + returned);
});

test('only the selected branch burns and the new half-lives apply to the next interval', () => {
  for (const market of ['pass', 'fail']) {
    const w = world({ curveHalfLife: 180, curveReverseHalfLife: 90, curveWindow: 180 });
    w.open(proposal(0n, { policy: { halfLife: 90, reverseHalfLife: 30 }, backing: 250n }));
    w.block(0, [call(1, w.swap(market, 15002n))]);
    const [result] = w.block(180).resolved;
    const { pass, fail } = result.result.curve;
    assert.equal(result.result.outcome, market);
    assert.ok(pass.destroyed > 0n && fail.destroyed > 0n);
    assert.notEqual(pass.destroyed, fail.destroyed);
    assert.equal(w.s.burned, result.result.curve[market].destroyed);
    assert.equal(w.c.spot.destroyed, 0n);
    assert.equal(w.s.buyback, 125n);
    assert.notEqual(pass.burnFraction, fail.burnFraction);
    assert.equal(w.c.spot.burnFraction, UNIT / 4n);
    assert.equal(w.c.spot.reserve, 8782n);
    const approved = market === 'pass';
    assert.equal(w.c.halfLife, approved ? 90 : 180);
    assert.equal(w.c.reverseHalfLife, approved ? 30 : 90);
    w.block(0, [call(3, { type: 'buyback', amount: 91n })]);
    const before = w.s.burned;
    // The deposit adds 108 to 8781.75. This leaves 1111.21875 after three
    // reserve half-lives if approved, 2222.4375 after two otherwise.
    w.block(w.c.halfLife);
    assert.equal(w.s.buyback, 108n);
    assert.equal(w.c.spot.burnFraction, approved ? 25n * UNIT / 32n : 9n * UNIT / 16n);
    assert.equal(w.c.spot.reserve, approved ? 1112n : 2223n);
    assert.equal(w.s.burned, before + 8890n - w.c.spot.reserve);
    assert.equal(w.c.spot.reserve + w.s.burned, 35235n);
  }
});

test('a one-second half-life handles a large clock jump and preserves the zero-supply pause', () => {
  const w = world({ targetSpacing: 8191, curveWindow: 86400, curveHalfLife: 1, curveReverseHalfLife: 1 });
  w.block(81910, [], 0);
  w.block(0, [call(0, { type: 'buyback', amount: 500n })]);
  w.block(81910, [call(0, spot(10000n))]);
  assert.equal(w.s.buyback, 500n);
  assert.equal(w.c.spot.burnFraction, 0n);
  assert.equal(w.s.burned, 0n);
  w.block(81910);
  assert.equal(w.s.buyback, 0n);
  assert.equal(w.c.buybackFraction, 0n);
  assert.equal(w.c.spot.burnFraction, 0n);
  assert.equal(w.c.spot.reserve, 1n);
  assert.equal(w.s.burned, 10499n);
});
