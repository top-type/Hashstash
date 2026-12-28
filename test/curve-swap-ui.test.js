import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAmount } from '../web/lib/hashstash.js';
import { quoteSwap, relaxedMinimum, updateSwapLimit, swapBalances, estimateFeeSale } from '../web/curve/wallet.js';

test('the 0.5% minimum follows edited amounts but a refresh cannot silently lower it', () => {
  const field = { value: '', dataset: {} };
  const curve = { ratio: 900000, spot: { reserve: 0n, supply: 0n } };
  const buy = amount => quoteSwap(curve, null, { market: 'spot', side: 'buy', amount });
  const small = buy(1800n), large = buy(18000n);
  updateSwapLimit(field, 'allow', small);
  assert.equal(parseAmount(field.value), 5340333n);
  updateSwapLimit(field, 'amount', large);
  assert.equal(parseAmount(field.value), 42419773n);
  updateSwapLimit(field, 'refresh', small);
  assert.equal(parseAmount(field.value), relaxedMinimum(large.minimum));
  updateSwapLimit(field, 'amount', null);
  assert.equal(field.value, '');
  updateSwapLimit(field, 'amount', small);
  assert.equal(parseAmount(field.value), relaxedMinimum(small.minimum));
  field.value = '0.000000000002';
  updateSwapLimit(field, 'minimum', small);
  updateSwapLimit(field, 'amount', large);
  assert.equal(field.value, '0.000000000002');
  updateSwapLimit(field, 'market', null);
  assert.equal(field.value, '');
  updateSwapLimit(field, 'amount', large);
  assert.equal(field.value, '');
  updateSwapLimit(field, 'allow', { output: 'hashes', minimum: 5000n });
  updateSwapLimit(field, 'amount', { output: 'hashes', minimum: 500n });
  assert.equal(field.value, '498');
  updateSwapLimit(field, 'side', null);
  assert.equal(field.value, '');
});

const book = { supply: 100000n, reserve: 100000n };
const curve = { ratio: 900000, round: { pass: book, fail: { ...book, reserve: 120000n } } };

test('Both uses one lower quote for either direction, including the 0.5% shortcut in EH or hashes', () => {
  const E = 10n ** 18n;
  const pass = { supply: 1000n * E, reserve: 1000n * E };
  const fail = { ...pass, reserve: 1200n * E };
  const markets = { ratio: 900000, round: { pass, fail } };
  for (const side of ['buy', 'sell']) {
    const est = quoteSwap(markets, null, { side, market: 'both', amount: E });
    const [lower, higher] = side === 'buy' ? [est.legs[1], est.legs[0]] : est.legs;
    assert.ok(higher.result > lower.result);
    assert.equal(est.minimum, lower.result);
    const minimum = relaxedMinimum(lower.result);
    const field = { value: '', dataset: {} };
    updateSwapLimit(field, 'allow', est, 'eh');
    assert.equal(parseAmount(field.value), minimum);
    updateSwapLimit(field, 'amount', est, 'hashes');
    assert.equal(side === 'sell' ? BigInt(field.value) : parseAmount(field.value), minimum);
  }
});

test('spot net amounts include the fee, any automatic stash sale, and surplus from rounding', () => {
  const market = { ratio: 900000, spot: book };
  const fee = 283n, amount = 800n;
  for (const side of ['buy', 'sell']) {
    const tx = { type: 'swap', market: 'spot', side, amount, fee };
    const estimate = quoteSwap(market, null, tx);
    const pending = { hashes: 2000n, stash: 8000n, locked: [] };
    const noSale = swapBalances(pending, market, tx, estimate, null);
    const gross = estimate.legs[0].result;
    assert.deepEqual(noSale.net, side === 'buy'
      ? { hashes: -amount - fee, stash: gross }
      : { hashes: gross - fee, stash: -amount });
  }
  const tx = { type: 'swap', market: 'spot', side: 'buy', amount, fee };
  const pending = { hashes: amount, stash: 0n, locked: [] };
  const expensive = { ...market, spot: { ...book, reserve: 1000000n } };
  const est = quoteSwap(expensive, null, tx);
  const sale = estimateFeeSale(pending, expensive, tx, est);
  assert.ok(sale.stash > 0n && sale.hashes > fee);
  const result = swapBalances(pending, expensive, tx, est, sale);
  assert.deepEqual(result.net, { hashes: -amount + sale.hashes - fee, stash: est.minimum - sale.stash });
  assert.equal(result.spendable.stash, result.net.stash);
});

test('conditional balances include existing credits, one net debit and one fee', () => {
  const pending = { hashes: 2000n, stash: 8000n, locked: [{ passHashes: 100n, failStash: 500n }] };
  for (const market of ['both', 'pass', 'fail']) {
    for (const side of ['buy', 'sell']) {
      const tx = { type: 'swap', market, side, amount: 800n, fee: 283n };
      const est = quoteSwap(curve, pending.locked[0], tx);
      const result = swapBalances(pending, curve, tx, est, null);
      for (const name of ['pass', 'fail']) {
        const leg = est.legs.find(leg => leg.name === name);
        const sign = side === 'buy' ? 1n : -1n;
        assert.deepEqual(result[name], {
          hashes: (name === 'pass' ? 2100n : 2000n) - tx.fee - sign * (leg?.hashes ?? 0n),
          stash: (name === 'fail' ? 8500n : 8000n) + sign * (leg?.stash ?? 0n),
        });
      }
    }
  }
});

test('fee sales use each market’s change and full redemption leaves only rejection possible', () => {
  const pending = { hashes: 800n, stash: 8000n, locked: [] };
  const tx = { type: 'swap', market: 'pass', side: 'buy', amount: 800n, fee: 283n };
  const est = quoteSwap(curve, null, tx);
  const sale = estimateFeeSale(pending, curve, tx, est);
  const result = swapBalances(pending, curve, tx, est, sale);
  assert.ok(sale.stash > 0n);
  assert.equal(result.pass.stash, pending.stash - sale.stash + sale.lock.passStash);
  assert.equal(result.fail.hashes, sale.hashes - tx.fee + sale.lock.failHashes);
  const exit = { ...tx, side: 'sell', amount: book.supply };
  const full = { ...pending, stash: book.supply };
  const end = swapBalances(full, curve, exit, quoteSwap(curve, null, exit), null);
  assert.equal(end.pass, null);
  assert.deepEqual(end.fail, { hashes: full.hashes - tx.fee, stash: full.stash });
});
