// Execute three decisions with disposable identities, the normal --curve rules
// and a simulated block clock. No daemon, disk, network or mining required.
import assert from 'node:assert/strict';
import { genesis } from '../src/block.js';
import { State, processBlock, audit } from '../src/consensus.js';
import { keyFromSeed, generateSeed } from '../src/keys.js';
import { getCurveParams, getLaunchParams } from '../src/params.js';
import { bitsToTarget } from '../src/pow.js';
import { decodeTx, signTx, txSize } from '../src/tx.js';
import { toHex } from '../src/util.js';
import { quote } from '../web/lib/curve.js';

const launch = process.argv[2] === '--launch';
if (process.argv.length !== (launch ? 3 : 2)) throw new Error('Usage: node scripts/curve-demo.js [--launch]');
const params = launch ? getLaunchParams() : getCurveParams();
const chainId = genesis(params).hash;
const target = bitsToTarget(params.initialBits);
const state = new State();
const users = Array.from({ length: 4 }, () => {
  const key = keyFromSeed(generateSeed());
  return { key, id: toHex(key.id) };
});
const [owner, trader, recipient, miner] = users;
const account = user => state.account(user.id);
function block(who = miner, fields) {
  const txs = [];
  if (fields) {
    const { nonce, born } = account(who);
    const fee = BigInt(txSize(fields)) * params.minFee;
    txs.push(decodeTx(signTx({ ...fields, fee, born, nonce }, who.key, chainId)));
  }
  const b = { height: state.height + 1, target, elapsed: params.targetSpacing, txs, minerId: fields ? miner.id : who.id };
  return processBlock(state, b, { params, chainId }).resolved;
}

function swap(who, market, side, amount) {
  const c = state.curve;
  const book = market === 'spot' ? c.spot : c.round[market];
  const estimate = quote(book, c.ratio, side, amount);
  const tx = { type: 'swap', side, market, amount, minOut: estimate * 99n / 100n, expiry: state.height + 1 };
  if (state.active) Object.assign(tx, { proposal: state.active.id, key: state.active.key });
  block(who, tx);
}

console.log('Hashstash local simulation  ·  ' + (launch ? 'v0.4.0 launch rates' : 'CPU test rates') +
  '  ·  90% reserve ratio  ·  60 seconds per block');
for (let i = 0; i < 60; i++) block(owner);
for (let i = 0; i < 30; i++) block(trader);
const scale = launch ? 10n ** 12n : 1n;
swap(owner, 'spot', 'buy', 2000000n * scale);
console.log('Spot reserve after the first buy   ' + state.curve.spot.reserve + ' hashes');
const raise = 20003n * scale;
// Selling on Fail can put Pass ahead even without new deposits on Pass.
// All three proposals fund escrow from the reserve as the window elapses.
for (const [scenario, expected, trade] of [
  ['buy on Pass', 'pass', () => swap(trader, 'pass', 'buy', 1000000n * scale)],
  ['no trades', 'fail', () => block()],
  ['sell on Fail only', 'pass', () => swap(owner, 'fail', 'sell', account(owner).stash / 3n)],
]) {
  console.log('\nProposal ' + state.nextProposalId + '  ·  send ' + raise + ' hashes  ·  ' + scenario);
  const previous = account(recipient)?.hashes ?? 0n;
  block(owner, { type: 'propose', backing: 1000n * scale, burn: 0n, policy: {},
    payments: [{ to: recipient.id, amount: raise }] });
  for (let i = 0; i < params.curveLead / params.targetSpacing; i++) block();
  assert.ok(state.active);
  console.log('Time       Pass ahead     Escrow    Recipient paid this round');
  const row = (round, hours, paid) => {
    console.log([hours + 'h', round.ahead + 's', String(round.escrow), String(paid)]
      .map((s, i) => s.padEnd([11, 15, launch ? 21 : 10, 0][i])).join(''));
  };
  row(state.curve.round, 0, 0n);
  trade();
  for (let i = 2; i <= params.curveWindow / params.targetSpacing; i++) {
    const [resolved] = block();
    if (i % 360 === 0) {
      const { curve, paidByInstruction } = resolved?.result ?? {};
      row(curve ?? state.curve.round, i / 60, paidByInstruction ?? 0n);
      audit(state);
    }
    if (resolved) {
      assert.equal(i, params.curveWindow / params.targetSpacing);
      assert.equal(resolved.status, expected === 'pass' ? 'approved' : 'rejected');
      assert.equal(resolved.result.outcome, expected);
      assert.equal(resolved.result.curve.escrow, raise);
      assert.equal(resolved.result.paidByInstruction, expected === 'pass' ? raise : 0n);
      console.log((expected === 'pass' ? 'Pass' : 'Fail') + ' settled at block ' + state.height);
    }
  }
  assert.equal(state.active, null);
  assert.equal((account(recipient)?.hashes ?? 0n) - previous, expected === 'pass' ? raise : 0n);
}
audit(state);
