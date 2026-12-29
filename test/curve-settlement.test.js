import assert from 'node:assert/strict';
import test from 'node:test';
import { genesis } from '../src/block.js';
import { State, startBlock, applyTx, finishBlock, audit } from '../src/consensus.js';
import { advanceCurve, decide, feeSale, initialCurve, openCurve } from '../src/curve-market.js';
import { keyFromSeed } from '../src/keys.js';
import { getCurveParams } from '../src/params.js';
import { bitsToTarget } from '../src/pow.js';
import { signTx, decodeTx, txSize } from '../src/tx.js';
import { toHex } from '../src/util.js';
import { applyChargeToBooks, chargeQuote, settleCharge } from '../web/lib/curve.js';

test('fee redemption only uses available stash and can release newly matched credits', () => {
  // Each outcome has 20 spendable atoms. The other 100 belong only to
  // Pass. It takes 19 atoms on Pass and 2 on Fail to cover a two-hash bill.
  const curve = { ratio: 900000, round: {
    pass: { reserve: 1000n, supply: 10000n, burnFraction: 13n },
    fail: { reserve: 10000n, supply: 10000n, burnFraction: 23n },
  } };
  const prior = { passStash: 100n, failStash: 0n, passHashes: 0n, failHashes: 0n };
  const before = structuredClone(curve);
  assert.throws(() => feeSale(curve, 10n, 20n), /available stash to cover the fee/);
  assert.deepEqual(curve, before);
  const sale = feeSale(curve, 2n, 20n);
  assert.equal(sale.stash, 19n);
  assert.equal(sale.failStash, 17n);
  const net = settleCharge(prior, sale);
  assert.deepEqual(net, { hashes: 2n, stash: 2n,
    lock: { passStash: 83n, failStash: 0n, passHashes: 0n, failHashes: 0n } });
  applyChargeToBooks(curve, sale);
  assert.equal(curve.round.pass.supply, 9981n);
  assert.equal(curve.round.pass.reserve, 998n);
  assert.equal(curve.round.fail.supply, 9998n);
  assert.equal(curve.round.fail.reserve, 9998n);
  assert.equal(curve.round.pass.burnFraction, 13n);
  assert.equal(curve.round.fail.burnFraction, 23n);
});

test('a fee cannot take unsellable dust or spend a claim before the closing block settles', () => {
  const curve = { ratio: 900000, round: {
    pass: { reserve: 100n, supply: 10000n }, fail: { reserve: 10000n, supply: 10000n },
  } };
  const prior = { passStash: 2n, failStash: 0n, passHashes: 0n, failHashes: 0n };
  assert.throws(() => feeSale(curve, 1n, 3n), /cover the fee/);
  curve.settling = true;
  curve.spot = { ...curve.round.pass };
  assert.throws(() => feeSale(curve, 1n, 3n), /cover the fee/);
  curve.spot = { ...curve.round.fail };
  assert.deepEqual(settleCharge(prior, chargeQuote(curve, 1n, 3n)), { stash: 1n, hashes: 1n, lock: prior });
});

test('escrow uses reserves after the pooled deposit and reserve burn, preserving one hash in both books', () => {
  for (const reverseHalfLife of [0, 12]) {
    for (const pool of [0n, 2n]) {
      const s = new State();
      const c = s.curve = initialCurve(getCurveParams({ curveReverseHalfLife: reverseHalfLife, curveHalfLife: 12 }));
      c.spot.reserve = 1n;
      c.spot.supply = s.stashSupply = 1000n;
      s.clock = 12;
      s.buyback = pool;
      s.active = { raise: 100n };
      openCurve(s, 1200); // one additional hash due every 12 seconds
      s.clock = 24;
      advanceCurve(s, 12);
      const deposit = pool / 2n;
      const burn = reverseHalfLife ? deposit : 0n;
      const payment = deposit - burn;
      assert.equal(s.buyback, pool - deposit);
      assert.equal(c.buybackFraction, 0n);
      assert.equal(c.round.pass.burnFraction, 0n);
      assert.equal(c.round.fail.burnFraction, 0n);
      assert.equal(c.round.fail.reserve, 1n + payment);
      assert.equal(c.round.escrow, payment);
      assert.equal(c.round.pass.reserve, 1n);
      assert.equal(c.round.pass.destroyed, burn);
      assert.equal(c.round.fail.destroyed, burn);
      assert.equal(s.burned, payment ? 0n : burn); // insufficient escrow adopts Fail immediately
      assert.equal(c.spot.destroyed, 0n);
      assert.equal(decide(s), payment ? null : 'fail');
    }
  }
});

test('escrow clears the fractional burn only on the side reduced to the reserve floor', () => {
  const s = new State();
  const c = s.curve = initialCurve(getCurveParams({ curveReverseHalfLife: 12 }));
  c.spot.reserve = 3n;
  c.spot.supply = s.stashSupply = 1000n;
  s.active = { raise: 100n };
  openCurve(s, 1200);
  s.clock = 12;
  advanceCurve(s, 0);
  assert.equal(c.round.escrow, 1n);
  assert.equal(c.round.pass.reserve, 1n);
  assert.equal(c.round.pass.burnFraction, 0n);
  assert.equal(c.round.fail.reserve, 2n);
  assert.equal(c.round.fail.burnFraction, 1n << 127n);
  assert.equal(c.round.pass.destroyed, 1n);
  assert.equal(c.round.fail.destroyed, 1n);
  assert.equal(s.burned, 0n);
  assert.equal(decide(s), null);
});

// The trader has no hashes left after placing a conditional order. It is
// also a recipient of the payment. All credits arrive at the same close.
for (const side of ['sell', 'buy']) {
  test(`settling a Pass ${side} and two payments together preserves the trader and pays both addresses in full`, () => {
    const params = getCurveParams({ curveLead: 0, curveWindow: 600 });
    const chainId = genesis(params).hash, target = bitsToTarget(params.initialBits);
    const [owner, trader, other, miner] = [31, 32, 33, 34].map(n => keyFromSeed(Buffer.alloc(57, n)));
    const id = user => toHex(user.id);
    const s = new State();
    const balance = user => s.account(id(user));
    const feeOf = fields => params.minFee * BigInt(txSize(fields));
    function block(run, paid = miner) {
      const height = s.height + 1;
      const { reward } = startBlock(s, { height, target, elapsed: 60 }, params);
      let fees = 0n;
      run?.((user, fields) => {
        const { nonce, born } = balance(user);
        const signed = signTx({ nonce, born, fee: feeOf(fields), ...fields }, user, chainId);
        fees += applyTx(s, decodeTx(signed), { params, chainId, height, reward });
      });
      const result = finishBlock(s, { height, target, minerId: id(paid), fees }, params);
      audit(s);
      return result.resolved;
    }
    const buy = { type: 'swap', side: 'buy', market: 'spot', minOut: 1n, expiry: 100 };
    block(null, owner);
    block(null, trader);
    block(send => {
      send(owner, { ...buy, amount: 10000n });
      if (side === 'sell') send(trader, { ...buy, amount: 100n });
    });
    block(send => send(owner, {
      type: 'propose', burn: 1n, policy: {}, backing: 1000n,
      payments: [{ to: id(trader), amount: 20n }, { to: id(other), amount: 1n }, { to: id(trader), amount: 1980n }],
    }));
    assert.equal(s.active.raise, 2002n);
    block(send => {
      const pass = { ...buy, market: 'pass', proposal: 1, key: s.active.key };
      send(trader, { ...pass, side, amount: side === 'sell' ? balance(trader).stash : 3000n });
      const transfer = { type: 'transfer', to: id(owner), amount: 1n };
      send(trader, { ...transfer, amount: balance(trader).hashes - feeOf(transfer) });
      send(owner, { ...pass, amount: 35000n });
    });
    const { born, nonce, hashes, stash } = balance(trader);
    assert.deepEqual([born, hashes, stash], [2, 0n, 0n]);
    const { passHashes, passStash } = s.active.locks.get(id(trader));
    assert.ok(side === 'sell' ? passHashes > 0n : passStash > 0n);
    for (let i = 0; i < 8; i++) block();
    assert.deepEqual(balance(trader), { born, nonce, hashes: 0n, stash: 0n, memo: null });
    const [p] = block();
    assert.equal(p.status, 'approved');
    assert.equal(p.result.outcome, 'pass');
    assert.equal(p.result.paidByInstruction, 2001n);
    assert.equal(p.result.burnedByInstruction, 1n);
    assert.equal(p.locks.size, 0);
    assert.equal(balance(other).hashes, 1n);
    assert.deepEqual(balance(trader), { born, nonce, hashes: 2000n + passHashes, stash: passStash, memo: null });
    assert.equal(s.curve.spot.reserve, p.result.curve.pass.reserve);
  });
}
