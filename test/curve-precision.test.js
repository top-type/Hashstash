import test from 'node:test';
import assert from 'node:assert/strict';
import { getLaunchParams } from '../src/params.js';
import { genesis } from '../src/block.js';
import { State, processBlock, audit, digest } from '../src/consensus.js';
import { initialCurve } from '../src/curve-market.js';
import { ledgerFromText, ledgerText } from '../src/ledgerfile.js';
import { keyFromSeed } from '../src/keys.js';
import { bitsToTarget, work } from '../src/pow.js';
import { toHex } from '../src/util.js';
import { decodeTx, signTx, txSize } from '../src/tx.js';
import { INITIAL_STORAGE_FEE, ACCOUNT_BYTES } from '../web/lib/storage.js';
import { quote } from '../web/lib/curve.js';
import { advanceMonetary, projectCurve } from '../web/lib/curve-flow.js';

const EH = 10n ** 18n, GH = 10n ** 9n;
const params = getLaunchParams();
const target = bitsToTarget(params.initialBits), reward = work(target);
const ctx = { params, chainId: genesis(params).hash };
const key = keyFromSeed(Buffer.alloc(57, 68)), owner = toHex(key.id);
const other = toHex(keyFromSeed(Buffer.alloc(57, 69)).id);

test('launch rates: one atom after a near-total sale stays tradable through storage receipts and restart', () => {
  let state = new State();
  function block(fields) {
    const txs = [];
    if (fields) {
      const { nonce, born } = state.account(owner);
      const fee = params.minFee * BigInt(txSize(fields));
      txs.push(decodeTx(signTx({ ...fields, nonce, born, fee }, key, ctx.chainId)));
    }
    const projected = state.curve && !fields && projectCurve(state, state.active, 60, 600);
    processBlock(state, { height: state.height + 1, elapsed: 60, target, minerId: owner, txs }, ctx);
    if (projected) assert.deepEqual(state.curve, projected);
  }
  for (let i = 0; i < 60; i++) block();
  const buy = { type: 'swap', market: 'spot', side: 'buy', amount: EH, minOut: 1n, expiry: 900 };
  block(buy);
  assert.equal(state.curve.spot.supply, 100n * EH);
  block({ ...buy, side: 'sell', amount: 100n * EH - 1n });
  assert.equal(state.curve.spot.supply, 1n);
  assert.equal(state.curve.spot.reserve, 1n);
  block({ type: 'transfer', amount: EH / 10n, to: other, storageFee: INITIAL_STORAGE_FEE * BigInt(ACCOUNT_BYTES) });
  const held = state.buyback;
  assert.ok(held > 86n * EH / 100n);
  for (let i = 0; i < 360; i++) {
    block();
    if (i === 179) {
      const before = digest(state);
      state = ledgerFromText(ledgerText(state));
      assert.equal(digest(state), before);
    }
  }
  audit(state);
  const out = quote(state.curve.spot, state.curve.ratio, 'buy', reward);
  assert.ok(out > 0n);
  assert.equal(state.buyback, held);
  assert.equal(state.curve.spot.reserve, 1n);
  block({ ...buy, amount: reward, minOut: out });
  assert.equal(state.curve.spot.supply, 1n + out);
  block();
  assert.ok(state.buyback < held);
  audit(state);
});

function book(supply, reserve = 1n) {
  return { supply, reserve, burnFraction: 0n, destroyed: 0n };
}
function fixture(spot, pool, ratio = 900000) {
  const curve = initialCurve({ ...params, curveRatio: ratio, curveHalfLife: 60 });
  curve.spot = spot;
  return { curve, buyback: pool, burned: 0n, clock: 60 };
}

test('a tiny opening purchase can accept a partial deposit without losing trade precision', () => {
  const supply = quote(book(0n, 0n), 900000, 'buy', 1n);
  const state = fixture(book(supply), EH);
  advanceMonetary(state, 0);
  const { spot } = state.curve;
  assert.ok(spot.reserve > 1n && spot.reserve < EH / 2n);
  assert.ok(quote(spot, 900000, 'buy', GH) >= 1n);
  assert.equal(state.buyback + spot.reserve, EH + 1n);
  const kept = state.buyback;
  state.clock += 60;
  advanceMonetary(state, 60);
  assert.equal(state.buyback, kept);
});

test('both markets share the tighter capacity, with one pool debit and no disturbance to the time test', () => {
  for (const side of ['pass', 'fail']) {
    const state = fixture(book(EH, EH), EH);
    state.active = { raise: 0n };
    const round = state.curve.round = {
      opened: 0, duration: 600, ahead: 0, premium: 0, escrow: 0n,
      pass: book(EH, EH), fail: book(EH, EH), [side]: book(2n),
    };
    const expected = projectCurve({ ...state, clock: 0 }, state.active, 60, 600);
    advanceMonetary(state, 0);
    assert.deepEqual(state.curve, expected);
    assert.equal(round.ahead, side === 'pass' ? 0 : 60);
    const paid = EH - state.buyback;
    assert.equal(paid, 800000000n - 1n);
    assert.equal(round[side].reserve, 1n + paid);
    assert.equal(round[side === 'pass' ? 'fail' : 'pass'].reserve, EH + paid);
    assert.ok(quote(round[side], 900000, 'buy', GH) > 0n);
  }
});

test('a blocked buyback never confiscates principal or blocks burns, even at a low ratio', () => {
  const state = fixture(book(1000000n, EH), EH, 1);
  state.curve.reverseHalfLife = 60;
  state.curve.buybackFraction = 73n;
  advanceMonetary(state, 0);
  assert.equal(state.buyback, EH);
  assert.equal(state.curve.buybackFraction, 73n);
  assert.equal(state.curve.spot.reserve, EH / 2n);
  assert.equal(state.burned, EH / 2n);
});

test('at the capacity boundary a gigahash still buys stash across reserve ratios', () => {
  for (const ratio of [1, 1000, 250000, 500000, 900000, 999999]) {
    for (const n of [2n, 29n, 1000001n, 10n ** 18n, 10n ** 28n]) {
      const state = fixture(book(n), (1n << 128n) - 1n, ratio);
      advanceMonetary(state, 0);
      const { spot } = state.curve;
      const maximum = 1000n * BigInt(ratio) * n - GH;
      if (maximum < 1n) assert.equal(spot.reserve, 1n);
      else {
        assert.equal(spot.reserve, maximum);
        assert.ok(quote(spot, ratio, 'buy', GH) >= 1n);
      }
    }
  }
});
