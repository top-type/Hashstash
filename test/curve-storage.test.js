import assert from 'node:assert/strict';
import test from 'node:test';
import { genesis } from '../src/block.js';
import { State, processBlock, startBlock, applyTx, audit } from '../src/consensus.js';
import { keyFromSeed } from '../src/keys.js';
import { ledgerFromText, ledgerText } from '../src/ledgerfile.js';
import { getCurveParams, getParams, PARAMS } from '../src/params.js';
import { bitsToTarget, work } from '../src/pow.js';
import { accountSize } from '../src/statetree.js';
import { decodeTx, signTx, txSize } from '../src/tx.js';
import { MAX_U128, toHex } from '../src/util.js';
import { storageCost, INITIAL_STORAGE_FEE } from '../web/lib/storage.js';

const [alice, bob, miner] = [91, 92, 93].map(n => keyFromSeed(Buffer.alloc(57, n)));
const id = key => toHex(key.id);
const transfer = (recipient, amount) => ({ type: 'transfer', amount, to: id(recipient) });
const memo = (hex, storageFee) => ({ type: 'setmemo', memo: hex, ...(storageFee && { storageFee }) });
const buy = amount => ({ type: 'swap', market: 'spot', side: 'buy', amount, minOut: 1n, expiry: 5000 });
const proposal = (backing, storage) => ({
  type: 'propose', policy: { storage }, payments: [], burn: 0n, backing,
});

// Supply expected storage charges independently and audit every block.
function world(params = getCurveParams({ minFee: 0n, curveStorage: 1n })) {
  const context = { params, chainId: genesis(params).hash };
  const target = bitsToTarget(params.initialBits);
  let state = new State();
  const account = key => state.account(id(key));
  function sign(key, fields, nonce = account(key).nonce) {
    const fee = BigInt(txSize(fields)) * params.minFee;
    return decodeTx(signTx({ ...fields, born: account(key).born, nonce, fee }, key, context.chainId));
  }
  function block(payTo = miner, ...txs) {
    const result = processBlock(state, { target, height: state.height + 1, minerId: id(payTo), txs }, context);
    audit(state);
    return result;
  }
  function reject(tx, message) {
    const s = state.clone();
    const { reward } = startBlock(s, { height: state.height + 1, target }, params);
    const before = ledgerText(s);
    assert.throws(() => applyTx(s, tx, { ...context, height: s.height, reward }), message);
    assert.equal(ledgerText(s), before);
    audit(s);
  }
  return { get state() { return state; }, account, sign, block, reject, reward: work(target),
    restore() { state = ledgerFromText(ledgerText(state)); audit(state); } };
}

test('launch-scale amounts charge 0.86 EH once and keep storage out of miner fees', () => {
  const w = world(getCurveParams({ initialBits: PARAMS.initialBits, minFee: PARAMS.minFee, curveStorage: INITIAL_STORAGE_FEE }));
  for (let i = 0; i < 30; i++) w.block(alice);
  const before = w.account(alice).hashes;
  assert.equal(before, 30n * w.reward);
  const storageFee = 860_000_000_000_000_000n;
  const payment = { ...transfer(bob, 1n), memo: 'cc'.repeat(100) };
  w.reject(w.sign(alice, payment), /storage fee/);
  w.reject(w.sign(alice, { ...payment, storageFee: storageFee + 1n }), /storage fee/);
  const tx = w.sign(alice, { ...payment, storageFee });
  const { fees } = w.block(miner, tx);
  assert.equal(fees, tx.fee / 2n);
  assert.equal(w.account(miner).hashes, w.reward + fees);
  assert.equal(w.account(alice).hashes, before - 1n - tx.fee - storageFee);
  assert.equal(w.state.buyback, tx.fee - fees + storageFee);
  assert.equal(w.account(bob).hashes, 1n);
  assert.equal(w.account(bob).memo, null);
  assert.equal(accountSize(w.state.accounts.get(id(bob))), 43);
  w.reject(w.sign(alice, { ...payment, storageFee }), /storage fee/);
  w.block(miner, w.sign(alice, payment));
  w.restore();
  for (let i = 0; i < 1440; i++) w.block();
  assert.equal(w.account(bob).hashes, 2n);
  assert.equal(w.state.queue, null);
  assert.equal(w.state.queued, 0);
});

test('memo storage bills growth only, including shrink and regrowth within one block', () => {
  const w = world();
  w.block(alice);
  w.block(miner, w.sign(alice, memo('c3a9', 2n)));
  w.restore();
  const balance = w.account(alice).hashes;
  w.block(miner, w.sign(alice, memo('ff00')), w.sign(alice, memo('00'), 2), w.sign(alice, memo('000000', 2n), 3));
  assert.equal(w.account(alice).hashes, balance - 2n);
  assert.equal(w.state.buyback, 4n);
  assert.equal(accountSize(w.state.accounts.get(id(alice))), 46);
  w.block(miner, w.sign(alice, memo(null)));
  assert.equal(w.state.buyback, 4n);
  assert.equal(w.account(alice).memo, null);
  assert.equal(accountSize(w.state.accounts.get(id(alice))), 43);
});

test('same-block refill preserves identity, later recreation pays again and rejects old signatures', () => {
  const w = world();
  w.block(alice);
  w.block(bob);
  const signed = w.sign(alice, transfer(bob, w.reward));
  w.block(miner, signed, w.sign(bob, transfer(alice, 1n)));
  assert.equal(w.account(alice).born, 1);
  assert.equal(w.account(alice).nonce, 1);
  w.reject(signed, /nonce/);
  const result = w.block(miner, w.sign(alice, transfer(bob, 1n)));
  assert.equal(result.deleted, 1);
  assert.equal(w.state.accounts.has(id(alice)), false);
  w.reject(w.sign(bob, transfer(alice, 1n)), /storage fee/);
  w.block(miner, w.sign(bob, { ...transfer(alice, w.reward), storageFee: 43n }));
  assert.equal(w.account(alice).born, 5);
  assert.equal(w.account(alice).nonce, 0);
  w.reject(signed, /created in block/);
});

test('pending backing protects a zero account through restart until its refund or selection', () => {
  const w = world(getCurveParams({ curveLead: 120, minFee: 0n, curveStorage: 1n }));
  w.block(alice);
  w.block(bob);
  w.block(miner);
  w.block(miner, w.sign(miner, buy(20000n)));
  w.block(miner, w.sign(alice, proposal(w.reward, 2n)), w.sign(bob, proposal(w.reward, 3n)));
  w.restore();
  assert.equal(w.account(alice).born, 1);
  assert.equal(w.account(bob).born, 2);
  w.block();
  w.block();
  assert.equal(w.state.active.id, 1);
  assert.equal(w.state.accounts.has(id(alice)), false);
  assert.equal(w.account(bob).hashes, w.reward);
  assert.equal(w.account(bob).born, 2);
  assert.equal(w.account(bob).nonce, 1);
  assert.equal(w.state.buyback, w.reward);
});

test('closing block uses the old price and governance can turn storage charges off and back on', () => {
  const w = world(getCurveParams({ curveLead: 0, curveWindow: 240, minFee: 0n, curveStorage: 1n }));
  w.block(alice);
  w.block(miner);
  w.block(miner, w.sign(miner, buy(20000n)));
  function change(next, closing) {
    w.block(miner, w.sign(miner, proposal(1000n, next)));
    const { key, id: proposalId } = w.state.active;
    w.block(miner, w.sign(miner, { ...buy(10000n), market: 'pass', key, proposal: proposalId }));
    w.block();
    w.block();
    const { resolved } = w.block(miner, w.sign(alice, closing));
    assert.equal(resolved[0].status, 'approved');
    assert.equal(w.state.curve.storage, next);
    w.restore();
  }
  change(0n, memo('00', 1n));
  w.block(miner, w.sign(alice, transfer(bob, 1n)));
  change(5n, memo('0000'));
  w.reject(w.sign(alice, memo('000000')), /storage fee/);
  w.block(miner, w.sign(alice, memo('000000', 5n)));
  assert.equal(w.account(alice).hashes, w.reward - 7n);
});

test('extreme rates never wrap and storage-bearing transfers cannot enter the public chain', () => {
  const w = world(getCurveParams({ curveStorage: MAX_U128 }));
  w.block(alice);
  const send = { ...transfer(bob, 1n), storageFee: MAX_U128 };
  assert.equal(storageCost(send, false, null, MAX_U128), 43n * MAX_U128);
  w.reject(w.sign(alice, send), /storage fee/);
  assert.throws(() => getCurveParams({ curveStorage: MAX_U128 + 1n }));
  assert.throws(() => getCurveParams({ curveStorage: -1n }));
  const p = world(getParams({ minFee: 0n }));
  p.block(alice);
  p.reject(p.sign(alice, { ...send, storageFee: 1n }), /storage fee/);
});
