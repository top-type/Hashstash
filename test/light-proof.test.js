// The header chain is tested separately. These fixtures pin synthetic headers
// directly, exercising the node's actual ledger, API and signed transactions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Chain } from '../src/chain.js';
import { ApiServer } from '../src/api.js';
import { buildCoinbase } from '../src/coinbase.js';
import { serializeBlock } from '../src/block.js';
import { processBlock } from '../src/consensus.js';
import { encodeAddress, keyFromSeed } from '../src/keys.js';
import { merkleRoot } from '../src/merkle.js';
import { displayHash, serializeHeader } from '../src/pow.js';
import { decodeTotals, encodeTotals, accountSize } from '../src/statetree.js';
import { signTx, decodeTx, STEP_PARAMS, STEP_DIRECTIONS } from '../src/tx.js';
import { sha256d, toHex } from '../src/util.js';
import { scaled } from '../test-support/scaled.js';
import { verifyLeaves } from '../web/lib/stateproof.js';
import { signedTransaction, receipt, project, PARAMETERS, DIRECTIONS } from '../web/lib/transactions.js';

const alice = keyFromSeed(Buffer.alloc(57, 1)), bob = keyFromSeed(Buffer.alloc(57, 2));
const id = toHex(alice.id), other = toHex(bob.id);
const address = encodeAddress('hash', alice.id);
const corrupt = (s) => (s[0] === '0' ? '1' : '0') + s.slice(1);

function fixture() {
  const params = scaled({ byteRentHeight: 1, leadPeriod: 2, minFee: 0n });
  const chain = new Chain({ params });
  const { chainId, state } = chain;
  const api = new ApiServer({ chain });
  const blocks = new Map(), hashes = new Map();
  chain.rawBlock = (n) => blocks.get(n);
  const headers = { hashAt: (n) => hashes.get(n) };
  const prove = (...names) => api.stateProof(new URLSearchParams({ keys: names.join(',') }));
  const sign = (key, fields) => {
    const { nonce, born } = state.account(toHex(key.id));
    return signTx({ nonce, born, fee: 0n, ...fields }, key, chainId);
  };
  function step(txs = [], reward = alice) {
    const height = chain.tip.height + 1;
    const time = params.genesisTime + height * params.targetSpacing;
    processBlock(state, { height, minerId: toHex(reward.id), target: chain.start, txs: txs.map(decodeTx) }, { params, chainId });
    const coinbase = buildCoinbase({ height, minerId: reward.id, stateRoot: state.root(), extranonce: Buffer.alloc(8) });
    const header = serializeHeader({
      version: 0x20000005, prevHash: chain.tip.hash, time, bits: params.initialBits, nonce: 0,
      merkleRoot: merkleRoot([coinbase, ...txs].map(sha256d)),
    });
    const hash = sha256d(header);
    const raw = serializeBlock(header, coinbase, txs);
    blocks.set(height, raw);
    hashes.set(height, displayHash(hash));
    chain.tip = { height, hash, time, hex: toHex(hash), length: raw.length, prev: chain.tip };
    return { height, header: toHex(header), hash: displayHash(hash), chainId: displayHash(chainId) };
  }
  step();
  return { state, api, headers, prove, sign, step };
}

test('a browser reconstructs the current account from the signed balance checkpoint, byte size and proved rent meter', () => {
  const { prove, sign, step, state } = fixture();
  const memo = 'af2349'.repeat(110);
  step([sign(alice, { type: 'setmemo', memo })], bob);
  const tip = step([], bob);
  const proof = prove('g', 'p', 'a' + id, 'o' + id);
  const checked = verifyLeaves(proof, tip, ['g', 'p', 'a' + id, 'o' + id]);
  const record = state.accounts.get(id);
  const size = accountSize(record);
  assert.deepEqual(checked.get('a' + id), {
    address, exists: true, hashes: record.level - BigInt(size), stash: 0n, size, rentOwed: 0n,
    born: 1, nonce: 1, memo, memoBytes: 330,
  });
  assert.deepEqual(checked.get('g'), decodeTotals(encodeTotals(state)));
  assert.equal(checked.get('p'), null);
  assert.equal(checked.get('o' + id), null);
  assert.throws(() => verifyLeaves(proof, tip, ['a' + id]), /ledger totals/);
  assert.throws(() => verifyLeaves(proof, { ...tip, byteRentHeight: null }, ['g']), /trailing/);
});

test('account absence requires a proof for that exact path at the locally selected header', () => {
  const { prove, sign, step } = fixture();
  const tip = step([sign(alice, { type: 'buyback', amount: 123n })]);
  const names = ['g', 'p', 'a' + id, 'a' + other];
  const original = prove(...names);
  const absent = verifyLeaves(original, tip, names).get('a' + other);
  assert.equal(absent.exists, false);
  assert.equal(absent.born, null);
  assert.equal(absent.hashes, 0n);
  for (const alter of [
    (p) => { delete p.leaves['a' + other]; },
    (p) => { p.leaves['a' + id].value = null; },
    (p) => { p.leaves['a' + other] = p.leaves['a' + id]; },
    (p) => { p.leaves['a' + id].terminal = null; },
    (p) => { p.leaves['a' + id].value += 'ab'; },
    (p) => { p.leaves.g.siblings[0] = corrupt(p.leaves.g.siblings[0]); },
    (p) => { p.leaves.g.value = corrupt(p.leaves.g.value); },
    (p) => { p.asOfBlock++; },
    (p) => { p.blockHash = corrupt(p.blockHash); },
    (p) => { p.commitment.header = corrupt(p.commitment.header); },
    (p) => { p.commitment.coinbase = corrupt(p.commitment.coinbase); },
    (p) => { p.commitment.coinbaseBranch = []; },
    (p) => { p.stateRoot = corrupt(p.stateRoot); },
  ]) {
    const proof = structuredClone(original);
    alter(proof);
    assert.throws(() => verifyLeaves(proof, tip, names));
  }
  assert.throws(() => verifyLeaves(original, step(), names), /different block/);
});

test('a proposal, its backing, its signed payment list and the two order books share one root', () => {
  const { prove, sign, step, state } = fixture();
  step([sign(alice, { type: 'transfer', to: other, amount: 6000n })]);
  const payments = Array.from({ length: 256 }, (_, i) => ({ to: i % 2 ? id : other, amount: BigInt(i + 1) }));
  const steps = [{ param: 'candidates', direction: 'up' }, { param: 'rent', direction: 'halve' }];
  const memo = 'be'.repeat(258);
  const proposal = sign(alice, { type: 'propose', raise: 33000n, mint: 11000n, backing: 321n, burn: 104n, payments, steps, memo });
  const first = step([proposal]);
  const key = toHex(sha256d(proposal));
  const names = ['g', 'p', 'c1', 'c2', 'a' + id, 'o' + id, 'b1:' + id, 'b2:' + id];
  const initial = prove(...names);
  const view = verifyLeaves(initial, first, names);
  assert.equal(view.get('c2'), null);
  assert.equal(view.get('b1:' + id), 321n);
  assert.equal(view.get('b2:' + id), null);
  assert.deepEqual(view.get('c1'), {
    id: 1, key, proposer: id, raise: 33000n, mint: 11000n, burn: 104n, payments, steps,
    memo, created: first.height, backed: 321n, proposalHex: toHex(proposal),
  });
  assert.throws(() => verifyLeaves(initial, { ...first, chainId: corrupt(first.chainId) }, names), /signature/);
  initial.leaves.c1.proposalHex = corrupt(initial.leaves.c1.proposalHex);
  assert.throws(() => verifyLeaves(initial, first, names), /transaction ID/);

  step([sign(bob, { type: 'back', proposal: 1, key, amount: 60n })]);
  step();
  const order = { type: 'bid', proposal: 1, key };
  const last = step([
    sign(alice, { ...order, auction: 'mint', stash: 2n }),
    sign(bob, { ...order, auction: 'nonmint', stash: 7n }),
  ]);
  const proof = prove('g', 'p', 'a' + id, 'o' + id, 'o' + other);
  const verified = verifyLeaves(proof, last, ['g', 'p', 'a' + id, 'o' + id]);
  const active = verified.get('p'), lock = verified.get('o' + id);
  assert.equal(active.buyback - active.collected, 381n);
  assert.equal(active.leader, state.active.leader);
  assert.equal(active.leaderAt, state.active.leaderAt);
  assert.deepEqual(active.totals, state.active.totals);
  assert.deepEqual(active.payments, payments);
  assert.deepEqual(lock, { bids: { mint: 2n, nonmint: 0n }, offers: { mint: 0n, nonmint: 0n }, hashes: 6n, stash: 0n });
  const orders = verifyLeaves(proof, last, ['o' + id, 'o' + other]);
  assert.equal(orders.get('o' + other).bids.nonmint, 7n);
  proof.leaves['o' + other] = proof.leaves['o' + id];
  assert.throws(() => verifyLeaves(proof, last, ['o' + other]));
});

test('receipts require the requested transaction and its inclusion in the local header chain', () => {
  const { sign, step, api, headers } = fixture();
  const transfer = sign(alice, { type: 'transfer', to: other, amount: 205n });
  const buyback = sign(alice, { type: 'buyback', nonce: 1, amount: 455n });
  const found = step([transfer, buyback]);
  const tip = step();
  const proofs = api.receipts([transfer, buyback].map((raw) => toHex(sha256d(raw))));
  for (const raw of [transfer, buyback]) {
    const id = toHex(sha256d(raw));
    const proof = proofs[id];
    const checked = receipt(proof, id, headers, tip);
    assert.equal(checked.tx.from, address);
    assert.equal(checked.tx.amount, raw === transfer ? 205n : 455n);
    assert.equal(checked.confirmations, 2);
    assert.equal(checked.blockHash, found.hash);
    assert.equal(checked.status, 'confirmed');
    assert.throws(() => receipt(proof, corrupt(id), headers, tip));
    assert.throws(() => receipt(proof, id, headers, { ...tip, hash: corrupt(tip.hash) }), /chain changed/);
    for (const wrong of [
      { txHex: corrupt(proof.txHex) }, { branch: [] }, { index: 0 }, { height: '2' },
      { blockHash: tip.hash }, { height: tip.height }, { header: tip.header },
    ]) assert.throws(() => receipt({ ...proof, ...wrong }, id, headers, tip));
  }
});

test('only signed, sequential outgoing transactions reserve pending funds', () => {
  assert.deepEqual(PARAMETERS, STEP_PARAMS);
  assert.deepEqual(DIRECTIONS, STEP_DIRECTIONS);
  const { sign, prove, step } = fixture();
  const tip = step();
  const proof = prove('g', 'p', 'a' + id, 'o' + id);
  const account = verifyLeaves(proof, tip, ['g', 'a' + id]).get('a' + id);
  const status = { chainId: tip.chainId, rent: { perByte: true, perBlock: 1n }, minimums: { feePerByte: 0n } };
  const base = { ...account, locked: [] };
  const transfer = toHex(sign(alice, { type: 'transfer', fee: 1n, to: other, amount: 500n }));
  const memo = toHex(sign(alice, { type: 'setmemo', nonce: 1, memo: 'ff' }));
  const current = project(base, status, null, [transfer, memo]);
  assert.equal(current.pending.hashes, account.hashes - BigInt(account.size) - 501n);
  assert.equal(current.nextNonce, 2);
  assert.equal(current.pending.memo, 'ff');
  assert.throws(() => project(base, status, null, [memo]), /disagree/);
  assert.throws(() => signedTransaction(transfer), /chain ID/);
  assert.throws(() => signedTransaction(transfer, corrupt(tip.chainId)), /signature/);
  assert.throws(() => signedTransaction(transfer.slice(0, -2) + corrupt(transfer.slice(-2)), tip.chainId), /signature/);
});
