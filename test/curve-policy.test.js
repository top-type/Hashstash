import assert from 'node:assert/strict';
import test from 'node:test';
import { MIN_CURVE_BLOCK_BYTES } from '../src/block.js';
import { State, blockBytes, blockTime, candidateLimit, feePerByte, leadSeconds,
  minimumBacking, minersPart, windowSeconds } from '../src/consensus.js';
import { initialCurve } from '../src/curve-market.js';
import { getCurveParams } from '../src/params.js';
import { MAX_BLOCK_TIME } from '../src/pow.js';
import { advanceMonetary } from '../web/lib/curve-flow.js';
import { validateSetting } from '../web/lib/curve-policy.js';

test('curve settings use the actual protocol bounds and no legacy step counter', () => {
  const p = getCurveParams();
  for (const [field, low, high] of [['blocksize', MIN_CURVE_BLOCK_BYTES, 0xffffffff],
    ['halfLife', 1, 0xffffffff], ['reverseHalfLife', 0, 0xffffffff], ['blocktime', 1, MAX_BLOCK_TIME], ['window', 1, 0xffffffff], ['miners', 0, 1000000]]) {
    assert.throws(() => validateSetting(field, low - 1));
    assert.equal(validateSetting(field, low), low);
    assert.equal(validateSetting(field, high), high);
    assert.throws(() => validateSetting(field, high + 1));
  }
  const state = new State();
  const reward = 9876543210987654321n;
  const initial = s => [feePerByte(s, reward, p), minimumBacking(s, reward, p),
    minersPart(s, reward, p), blockBytes(s, p), blockTime(s, p), candidateLimit(s, p), leadSeconds(s, p), windowSeconds(s, p)];
  const before = initial(state);
  const s = { curve: initialCurve(p) };
  assert.deepEqual(initial(s), before);
  Object.assign(s.curve, { miners: 765432, backing: 12345, lead: 0, fee: 0n, window: 623,
    blocksize: 3456, blocktime: 89, candidates: 1 });
  assert.deepEqual(initial(s), [0n, reward * 12345n / 1000000n, reward * 765432n / 1000000n,
    3456, 89, 1, 0, 623]);
  for (const miners of [0, 1000000]) {
    Object.assign(s.curve, { miners, backing: 0 });
    assert.equal(minersPart(s, reward, p), miners ? reward : 0n);
    assert.equal(minimumBacking(s, reward, p), 1n);
  }
});

test('the pool drains from the next interval, including receipts added between half-lives', () => {
  const curve = initialCurve(getCurveParams());
  assert.equal(curve.halfLife, 21600);
  assert.equal(curve.reverseHalfLife, 0);
  assert.throws(() => getCurveParams({ curveReverse: 1n }));
  for (const value of [-1, 1.2, 1n, 2 ** 32]) assert.throws(() => getCurveParams({ curveReverseHalfLife: value }));
  assert.throws(() => getCurveParams({ curveRelease: 7200 }));
  assert.throws(() => getCurveParams({ curveHalfLife: 0 }));
  Object.assign(curve.spot, { reserve: 1000n, supply: 2000n });
  const s = { curve, clock: 0, buyback: 100n, burned: 0n };
  for (const [seconds, pool] of [[21600, 50n], [21600, 25n], [0, 25n]]) {
    const start = s.clock;
    s.clock += seconds;
    advanceMonetary(s, start);
    assert.equal(s.buyback, pool);
    assert.equal(curve.spot.reserve, 1100n - pool);
  }
  s.buyback += 75n;
  curve.halfLife = 300;
  s.clock += 300;
  advanceMonetary(s, s.clock - 300);
  assert.equal(s.buyback, 50n);
  assert.equal(curve.spot.reserve, 1125n);
  assert.equal(curve.spot.supply, 2000n);
  assert.equal(s.burned, 0n);
});

test('both flows follow independent exponential calculations over irregular blocks', () => {
  const curve = initialCurve(getCurveParams());
  const supply = 1000000n;
  Object.assign(curve.spot, { reserve: 1000000n, supply });
  const state = { curve, clock: 0, buyback: 0n, burned: 0n };
  let reserve = Number(curve.spot.reserve), pool = 0, received = 0n;
  let seed = 1507;
  const next = m => {
    seed = Math.imul(1664525, seed) + 1013904223 >>> 0;
    return seed % m;
  };
  for (let i = 0; i < 2500; i++) {
    const receipt = next(4096), elapsed = next(137);
    state.buyback += BigInt(receipt);
    received += BigInt(receipt);
    pool += receipt;
    curve.halfLife = 1 + next(2400);
    curve.reverseHalfLife = 1 + next(7200);
    const before = state.clock;
    state.clock += elapsed;
    advanceMonetary(state, before);

    // The pool only deposits whole hashes. Each book then applies decay
    // to its own reserve, retaining the unpaid fraction for the next block.
    const previous = Math.ceil(pool);
    pool *= 2 ** (-elapsed / curve.halfLife);
    if (pool <= 0.5) pool = 0;
    reserve += previous - Math.ceil(pool);
    reserve = Math.max(1, reserve * 2 ** (-elapsed / curve.reverseHalfLife));
    assert.equal(state.buyback, BigInt(Math.ceil(pool)));
    assert.equal(curve.spot.reserve, BigInt(Math.ceil(reserve)));
    assert.ok(Math.abs(Number(state.buyback) - Number(curve.buybackFraction) / 2 ** 128 - pool) < 1e-8);
    assert.ok(Math.abs(Number(curve.spot.reserve) - Number(curve.spot.burnFraction) / 2 ** 128 - reserve) < 1e-8);
    assert.equal(curve.spot.supply, supply);
    assert.equal(curve.spot.reserve + state.buyback + state.burned, 1000000n + received);
  }
});

test('the same reserve halves regardless of the reserve ratio or stash supply', () => {
  for (const [ratio, supply] of [[1, 1n], [900000, 10n ** 18n], [999999, (1n << 128n) - 1n]]) {
    const curve = initialCurve(getCurveParams({ curveRatio: ratio, curveReverseHalfLife: 600 }));
    Object.assign(curve.spot, { reserve: 32001n, supply });
    const state = { curve, clock: 600, buyback: 0n, burned: 0n };
    advanceMonetary(state, 0);
    assert.equal(curve.spot.reserve, 16001n);
    assert.equal(curve.spot.burnFraction, 1n << 127n);
    assert.equal(state.burned, 16000n);
    state.clock += 600;
    advanceMonetary(state, 600);
    assert.equal(curve.spot.reserve, 8001n);
    assert.equal(curve.spot.burnFraction, 3n << 126n);
    assert.equal(curve.spot.supply, supply);
  }
});

test('a single hash drains with frequent blocks, and very large time gaps finish in one step', () => {
  const curve = initialCurve(getCurveParams());
  Object.assign(curve.spot, { reserve: 1000n, supply: 2000n });
  const state = { curve, clock: 0, buyback: 1n, burned: 0n };
  for (let i = 0; i < 360; i++) {
    state.clock += 60;
    advanceMonetary(state, state.clock - 60);
    assert.equal(state.buyback, i === 359 ? 0n : 1n);
  }
  assert.equal(curve.buybackFraction, 0n);
  const large = (1n << 128n) - 1n;
  state.buyback += large;
  curve.halfLife = 1;
  state.clock += 10 * MAX_BLOCK_TIME;
  advanceMonetary(state, state.clock - 10 * MAX_BLOCK_TIME);
  // The scheduled amount exceeds the precision room of the tiny supply.
  assert.equal(curve.spot.reserve, 1799n * 10n ** 9n);
  assert.equal(state.buyback + curve.spot.reserve, 1001n + large);
  assert.equal(curve.buybackFraction, 0n);
  // With enough supply, even the largest pool can drain in one step.
  curve.spot.supply = 10n ** 32n;
  state.clock += 10 * MAX_BLOCK_TIME;
  advanceMonetary(state, state.clock - 10 * MAX_BLOCK_TIME);
  assert.equal(curve.spot.reserve, 1001n + large);
  assert.equal(state.buyback, 0n);
  assert.equal(curve.buybackFraction, 0n);
});
