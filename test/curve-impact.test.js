import test from 'node:test';
import assert from 'node:assert/strict';
import { applyChargeToBooks, chargeQuote } from '../web/lib/curve.js';
import { estimateFeeSale, quoteSwap } from '../web/curve/wallet.js';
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

test('the final price reflects the actual fee redemption, including surplus hashes from rounding', () => {
  const curve = { ratio, spot: { reserve: 1000000n, supply: 100000n } };
  const tx = { type: 'swap', market: 'spot', side: 'buy', amount: 800n, fee: 283n };
  const pending = { hashes: tx.amount, stash: 0n };
  const estimate = quoteSwap(curve, null, tx);
  const sale = estimateFeeSale(pending, curve, tx, estimate);
  assert.ok(sale.hashes > tx.fee);
  const [trade] = priceImpact(curve, estimate, sale);
  assert.deepEqual(trade.after, {
    reserve: curve.spot.reserve + tx.amount - sale.hashes,
    supply: curve.spot.supply + estimate.minimum - sale.stash,
  });
  assert.deepEqual(priceImpact(curve)[0].after, curve.spot);
});

test('a fee sale can change even the untraded book and release matching credits', () => {
  const pass = { reserve: 10000n, supply: 500000n };
  const fail = { ...pass, reserve: 15000n };
  const curve = { ratio, round: { pass, fail } };
  const pending = { hashes: 0n, stash: 100000n };
  const credits = { passHashes: 500n, failHashes: 0n, passStash: 10000n, failStash: 0n };
  const tx = { type: 'swap', market: 'pass', side: 'buy', amount: 500n, fee: 100n };
  const estimate = quoteSwap(curve, credits, tx);
  assert.throws(() => estimateFeeSale({ ...pending, stash: 0n }, curve, tx, estimate), /cover the network fee/);
  const sale = estimateFeeSale(pending, curve, tx, estimate);
  const expected = structuredClone(curve);
  expected.round.pass.reserve += tx.amount;
  expected.round.pass.supply += estimate.minimum;
  const raw = chargeQuote(expected, tx.fee, pending.stash);
  assert.ok(sale.stash < raw.stash);
  applyChargeToBooks(expected, raw);
  const original = structuredClone({ curve, estimate, sale });
  const [a, b] = priceImpact(curve, estimate, sale);
  assert.deepEqual(a.after, expected.round.pass);
  assert.equal(b.leg, null);
  assert.deepEqual(b.after, expected.round.fail);
  assert.notDeepEqual(b.after, b.before);
  assert.deepEqual({ curve, estimate, sale }, original);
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
