// A full local governance day at the shipped cadence, with the ordinary fee,
// storage, reward, backing, premium and buyback half-life settings.
import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { genesis } from '../src/block.js';
import { State, processBlock, audit } from '../src/consensus.js';
import { keyFromSeed } from '../src/keys.js';
import { ledgerFromText, ledgerText } from '../src/ledgerfile.js';
import { getCurveParams } from '../src/params.js';
import { bitsToTarget, work } from '../src/pow.js';
import { decodeTx, signTx, txSize } from '../src/tx.js';
import { toHex } from '../src/util.js';

test('default curve day: competition, checkpoint, exact payout and a rejected follow-up', () => {
  const transcript = createHash('sha256');
  const params = getCurveParams();
  const ctx = { params, chainId: genesis(params).hash };
  const target = bitsToTarget(params.initialBits);
  const reward = work(target);
  const { targetSpacing, curveLead, curveWindow, curveHalfLife } = params;
  assert.deepEqual([targetSpacing, curveLead, curveWindow, curveHalfLife], [60, 21600, 86400, 21600]);
  const leadBlocks = curveLead / targetSpacing, windowBlocks = curveWindow / targetSpacing;
  const [maker, first, second, trader, recipient, miner] = Array.from({ length: 6 }, (_, i) => {
    const key = keyFromSeed(Buffer.alloc(57, i + 70));
    return { key, id: toHex(key.id) };
  });
  let state = new State();
  let uninterrupted;
  let receipts = 0n, expectedPool = 0;
  function collect(amount) {
    receipts += amount;
    expectedPool += Number(amount);
  }
  let settled = 0n, passInput = 0n, failInput = 0n;
  const account = (who) => state.account(who.id);
  function sign(who, fields) {
    const { born, nonce } = account(who);
    const fee = params.minFee * BigInt(txSize(fields));
    const bytes = signTx({ ...fields, born, nonce, fee }, who.key, ctx.chainId);
    transcript.update(bytes);
    return decodeTx(bytes);
  }
  function block(txs = [], who = miner) {
    const b = { height: state.height + 1, elapsed: targetSpacing, target, minerId: who.id, txs };
    if (state.stashSupply) expectedPool *= 0.5 ** (targetSpacing / curveHalfLife);
    const result = processBlock(state, b, ctx);
    if (uninterrupted) processBlock(uninterrupted, b, ctx);
    assert.equal(state.curve.storage, params.curveStorage);
    assert.equal(result.fees, txs.reduce((sum, tx) => sum + tx.fee / 2n, 0n));
    collect(txs.reduce((sum, tx) => sum + tx.fee + (tx.storageFee ?? 0n), 0n) - result.fees);
    return result.resolved;
  }
  function advance(count, who = miner) {
    for (let i = 0; i < count; i++) assert.equal(block([], who).length, 0);
  }
  // Independently approximate the pool's decay. Use exact integers when
  // checking the amount transferred into the reserve, including both books.
  // Both books receive the same deposits. Only Pass sets aside a payment.
  function check() {
    const { buybackFraction, reverseHalfLife, spot, round } = state.curve;
    assert.equal(state.minted, BigInt(state.height) * reward);
    assert.equal(state.burned, 0n);
    assert.equal(state.clock, state.height * targetSpacing);
    assert.ok(buybackFraction >= 0n && buybackFraction < 1n << 128n);
    assert.equal(reverseHalfLife, 0);
    assert.equal(spot.burnFraction, 0n);
    if (round) {
      assert.equal(round.pass.burnFraction, 0n);
      assert.equal(round.fail.burnFraction, 0n);
    }
    const actualPool = Number(state.buyback) - Number(buybackFraction) / 2 ** 128;
    assert.ok(Math.abs(expectedPool - actualPool) < 0.000001);
    const released = receipts - state.buyback;
    if (round) {
      assert.equal(round.pass.reserve + round.escrow, settled + released + passInput);
      assert.equal(round.fail.reserve, settled + released + failInput);
    } else {
      assert.equal(spot.reserve, settled + released);
    }
    transcript.update(state.root());
    audit(state); // includes comparing the incremental root to a fresh rebuild
    if (uninterrupted) assert.deepEqual(state.root(), uninterrupted.root());
  }

  // Fund real accounts entirely from block rewards. Separate the miner from
  // both proposers so a returning deposit can be measured exactly.
  advance(350, maker);
  advance(20, first);
  advance(20, second);
  advance(130, trader);
  const memo = sign(trader, { type: 'setmemo', memo: 'aabbcc', storageFee: 3n * params.curveStorage });
  block([memo]);
  assert.equal(account(trader).hashes, 130n * reward - memo.fee - memo.storageFee);
  const buy = (market, amount) => ({
    type: 'swap', side: 'buy', amount, market, minOut: 1n, expiry: state.height + 1,
    ...(market !== 'spot' && { proposal: state.active.id, key: state.active.key }),
  });
  settled = 300n * reward;
  block([sign(maker, buy('spot', settled))]);
  check();

  const raise = 2n * reward + 17n; // not divisible into 1,440 equal installments
  const propose = (backing) => ({
    type: 'propose', policy: {}, backing, burn: 0n,
    payments: [{ to: recipient.id, amount: raise }],
  });
  const low = 2n * reward, high = 3n * reward;
  block([sign(first, propose(low))]);
  advance(5);
  assert.equal(state.lead.id, 1);
  block([sign(second, propose(high))]);
  const leaderHeight = state.height;
  assert.equal(state.lead.id, 2);
  advance(leadBlocks - 1);
  assert.equal(state.active, null);
  check();
  const loserBalance = account(first).hashes;
  const [loser] = block();
  collect(high);
  assert.equal(loser.status, 'dropped');
  assert.equal(loser.id, 1);
  assert.equal(account(first).hashes, loserBalance + low);
  assert.equal(state.candidates.size, 0);
  assert.equal(state.active.id, 2);
  assert.equal(state.active.takenUp, leaderHeight + leadBlocks);
  assert.equal(state.active.raise, raise);
  const { opened, duration } = state.curve.round;
  assert.equal(duration, 86400);
  assert.equal(state.curve.round.premium, 2500);
  const openingBuyback = state.buyback;
  assert.ok(openingBuyback >= high);
  check();

  passInput = 100n * reward;
  failInput = 5n * reward;
  block([sign(trader, buy('pass', passInput))]);
  assert.ok(state.buyback < openingBuyback);
  assert.equal(state.curve.round.ahead, 0); // the first minute preceded the trade
  assert.equal(state.active.locks.get(trader.id).failHashes, passInput);
  const afterPass = account(trader);
  const secondBuy = sign(trader, buy('fail', failInput));
  // Conditional trade credits and balance changes never grow billed storage.
  block([secondBuy]);
  assert.equal(account(trader).hashes, afterPass.hashes - secondBuy.fee);
  const { pass, fail } = state.curve.round;
  const matched = fail.supply - state.curve.spot.supply;
  assert.ok(matched > 0n);
  assert.deepEqual(state.active.locks.get(trader.id), {
    passHashes: 0n, passStash: pass.supply - fail.supply, failHashes: passInput - failInput, failStash: 0n,
  });
  advance(windowBlocks / 2 - 2);
  assert.equal(state.clock - opened, duration / 2);
  assert.equal(state.curve.round.escrow, raise / 2n);
  assert.equal(account(recipient).hashes, 0n);
  assert.equal(account(trader).stash, matched);
  check();

  // Continue from serialized state and compare against an uninterrupted run
  // as the same pool continues to drain in both books.
  uninterrupted = state;
  state = ledgerFromText(ledgerText(uninterrupted));
  check();
  advance(windowBlocks / 2 - 1);
  assert.equal(state.clock - opened, duration - targetSpacing);
  assert.equal(state.curve.round.escrow, raise * 1439n / 1440n);
  const { pass: nearPass, fail: nearFail, escrow } = state.curve.round;
  assert.equal(nearPass.reserve - nearFail.reserve + escrow, passInput - failInput);
  assert.equal(state.accounts.has(recipient.id), false);
  const claim = state.active.locks.get(trader.id).passStash;
  assert.ok(claim > 0n);
  check();
  const [winner] = block();
  assert.equal(state.clock - opened, duration);
  assert.equal(winner.status, 'approved');
  assert.equal(winner.result.outcome, 'pass');
  assert.equal(winner.result.curve.ahead, duration - targetSpacing);
  assert.equal(winner.result.curve.escrow, raise);
  assert.equal(winner.result.paidByInstruction, raise);
  assert.equal(account(recipient).hashes, raise);
  assert.equal(account(trader).stash, matched + claim);
  assert.equal(state.active, null);
  // Four half-lives have passed. Only two trade fees joined the pool
  // after opening, so the remainder stays close to one sixteenth.
  assert.ok(state.buyback >= openingBuyback / 16n && state.buyback <= openingBuyback / 16n + 32n);
  settled += passInput - raise;
  passInput = failInput = 0n;
  check();
  uninterrupted = null;

  // An identical request without any new buying must leave the original
  // payment alone and adopt Fail, including its accrued reserve income.
  block([sign(second, propose(high))]);
  advance(leadBlocks);
  collect(high);
  assert.equal(state.active.id, 3);
  check();
  advance(windowBlocks - 1);
  assert.equal(state.curve.round.ahead, 0);
  check();
  const [rejected] = block();
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.result.outcome, 'fail');
  assert.equal(rejected.result.paidByInstruction, 0n);
  assert.equal(account(recipient).hashes, raise);
  assert.equal(account(trader).memo, 'aabbcc');
  assert.ok(state.buyback > 0n && state.buyback < high / 8n);
  assert.equal(state.curve.spot.reserve, rejected.result.curve.fail.reserve);
  check();
  // Frozen on v0.4.1. Check signed wire bytes and state roots on both sides of settlement.
  assert.equal(transcript.digest('hex'), '961ec5e79d091f5009572584bcf06692a65ead22e355946d8e68747f7cd38325');
});
