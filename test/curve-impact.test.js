import test from 'node:test';
import assert from 'node:assert/strict';
import { checkFunds, quoteSwap } from '../web/curve/wallet.js';
import { marginalPrice, priceAt, priceChange, priceImpact } from '../web/curve/impact.js';

const E = 10n ** 18n;
const ratio = 900000;
const empty = { reserve: 0n, supply: 0n };
const first = { reserve: E, supply: 100n * E };
const markets = { ratio, round: { pass: first, fail: { ...first, reserve: 2n * E } } };

test('opening and closing trades have only one defined marginal price', () => {
  assert.deepEqual(priceImpact(null), []);
  const curve = { ratio, spot: empty };
  const buy = quoteSwap(curve, null, { market: 'spot', side: 'buy', amount: E });
  const [start] = priceImpact(curve, buy);
  assert.deepEqual(start, { name: 'spot', before: empty, after: first, leg: buy.legs[0] });
  assert.equal(marginalPrice(start.before, ratio), null);
  assert.equal(priceAt(start.before, ratio, 0), null);
  assert.equal(priceChange(start.before, start.after), null);
  assert.ok(Math.abs(marginalPrice(start.after, ratio) * 90 - 1) < 1e-12);
  assert.equal(priceAt(start.after, ratio, 0), 0);
  const open = { ratio, spot: first };
  const sell = quoteSwap(open, null, { market: 'spot', side: 'sell', amount: first.supply });
  const [end] = priceImpact(open, sell);
  assert.deepEqual(end.after, empty);
  assert.equal(priceChange(end.before, end.after), null);
  assert.equal(marginalPrice(end.after, ratio), null);
});

test('spot, both markets and one-sided trades follow each leg without changing the quote or books', () => {
  for (const market of ['spot', 'both', 'pass', 'fail']) {
    const curve = market === 'spot' ? { ratio, spot: first } : markets;
    for (const side of ['buy', 'sell']) {
      const estimate = quoteSwap(curve, null, { side, market, amount: E / 2n });
      const original = structuredClone({ curve, estimate });
      const books = priceImpact(curve, estimate);
      assert.deepEqual(books.map(b => b.name), market === 'spot' ? ['spot'] : ['pass', 'fail']);
      for (const { name, before, after, leg } of books) {
        assert.deepEqual(before, (curve.round ?? curve)[name]);
        assert.equal(leg, estimate.legs.find(l => l.name === name) ?? null);
        if (!leg) {
          assert.deepEqual(after, before);
          assert.equal(priceChange(before, after), '0%');
          continue;
        }
        const sign = side === 'buy' ? 1n : -1n;
        assert.equal(after.reserve, before.reserve + sign * leg.hashes);
        assert.equal(after.supply, before.supply + sign * leg.stash);
        const expected = marginalPrice(after, ratio);
        const plotted = priceAt(before, ratio, Number(after.supply) / 1e18);
        assert.ok(Math.abs(plotted / expected - 1) < 1e-12);
      }
      assert.deepEqual({ curve, estimate }, original);
    }
  }
});

test('fees never affect the curve or touch a second market', () => {
  const tx = { type: 'swap', market: 'pass', side: 'buy', amount: E / 2n, fee: 1n };
  const estimate = quoteSwap(markets, null, tx);
  const pending = { hashes: tx.amount, stash: E };
  assert.throws(() => checkFunds(pending, tx, estimate), /cover the network fee/);
  checkFunds({ ...pending, hashes: tx.amount + tx.fee }, tx, estimate);
  const [pass, fail] = priceImpact(markets, estimate);
  assert.equal(pass.after.reserve, pass.before.reserve + tx.amount);
  assert.equal(pass.after.supply, pass.before.supply + estimate.minimum);
  assert.deepEqual(fail.after, fail.before);
});

test('percentage changes preserve sign below floating-point precision and round basis points', () => {
  const before = { reserve: 100000n * E, supply: 125n * E };
  const change = d => priceChange(before, { ...before, reserve: before.reserve + d });
  assert.equal(change(0n), '0%');
  assert.equal(change(1n), '+<0.01%');
  assert.equal(change(-1n), '−<0.01%');
  assert.equal(change(10n * E), '+0.01%');
  assert.equal(change(145n * E), '+0.15%');
  assert.equal(change(-80n * E), '−0.08%');
  assert.equal(priceChange(first, { ...first, supply: first.supply / 2n }), '+100.00%');
});

test('plot samples remain anchored at extreme ratios and suppress nonfinite points', () => {
  const max = (1n << 128n) - 1n;
  for (const book of [{ reserve: 1n, supply: max }, { reserve: max, supply: 1n }]) {
    for (const r of [1, 900000, 999999]) {
      const spot = marginalPrice(book, r);
      assert.ok(spot > 0 && Number.isFinite(spot));
      assert.equal(priceAt(book, r, Number(book.supply) / 1e18), spot);
    }
  }
  for (const x of [NaN, Infinity, -1]) assert.equal(priceAt(first, ratio, x), null);
  for (const r of [0, 1000000, NaN]) assert.equal(marginalPrice(first, r), null);
  assert.equal(priceAt(first, 1, 101), null);
  assert.equal(priceAt(first, 1, 99), null);
  assert.ok(Math.abs(priceAt(first, 500000, 50) * 100 - 1) < 1e-12);
});
