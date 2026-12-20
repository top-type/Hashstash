import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewCost, orderLock } from '../web/lib/review.js';

const from = 'mine';
const status = { chainId: 'chain', minimums: { feePerByte: '1', backing: '1' }, nextBlock: { maxTxBytes: 5000 } };
const account = {
  address: from, nextNonce: 3, born: 1, hashes: '2000',
  pending: { exists: true, born: 1, hashes: '1200', stash: '400', locked: [] },
};
const request = (fields) => ({ chain: 'chain', from, tx: { fee: 250n, nonce: 3, born: 1, ...fields } });
const preview = (fields) => reviewCost(request(fields), account, status, 250);

test('account memos require activation and changes are checked against the pending version', () => {
  const current = { ...status, rent: { perByte: true } };
  const wallet = { ...account, memo: null, pending: { ...account.pending, memo: '00' } };
  const review = (memo, network = current) => reviewCost(request({ type: 'setmemo', memo }), wallet, network, 206);
  assert.throws(() => review('01', status), /not active/);
  assert.throws(() => review('01', { ...status, rent: { perByte: false } }), /not active/);
  assert.throws(() => review('00'), /unchanged/);
  assert.equal(review('ab').total, 250n);
  assert.equal(review(null).remaining, 950n);
});

test('review charges the fee exactly once, accounts for queued debits, and credits a self-transfer back', () => {
  const transfer = { type: 'transfer', amount: 900n, to: 'other' };
  assert.equal(preview(transfer).remaining, 50n);
  assert.equal(preview({ ...transfer, to: from }).remaining, 950n);
  assert.equal(preview({ type: 'buyback', amount: 355n }).total, 605n);
  assert.equal(preview({ type: 'back', amount: 120n }).backing, 120n);
  const proposal = preview({ type: 'propose', backing: 50n, raise: 10000n });
  assert.equal(proposal.total, 300n);
  assert.equal(proposal.backing, 50n);
  assert.throws(() => preview({ ...transfer, amount: 951n }), /including the fee/);
  assert.throws(() => preview({ ...transfer, amount: 0n }), /greater than zero/);
  assert.throws(() => preview({ type: 'propose', backing: 0n }), /minimum backing/);
});

test('reviews account for shared locks, prior orders and rounding before subtracting the current lock', () => {
  const terms = { raise: 5n, mint: 3n };
  const locked = [{ proposal: 2, bids: { mint: '2', nonmint: '5' }, offers: { mint: '3', nonmint: '4' }, hashes: '9', stash: '4' }];
  const tx = { type: 'bid', auction: 'mint', stash: 2n, proposal: 2 };
  assert.equal(orderLock(tx, terms, locked).hashes, 0n);
  assert.equal(orderLock({ ...tx, stash: 4n }, terms, locked).hashes, 1n);
  assert.equal(orderLock({ ...tx, proposal: 3 }, terms, locked).hashes, 4n);
  const quote = (fields) => reviewCost({ ...request({ ...tx, ...fields }), terms }, { ...account, pending: { ...account.pending, locked } }, status, 250);
  assert.equal(quote({ stash: 4n }).remaining, 949n);
  assert.equal(quote({ type: 'offer' }).remainingStash, 399n);
  assert.throws(() => quote({ type: 'offer', stash: 402n }), /stash to lock/);
  assert.throws(() => quote({ stash: 1n << 128n }), /too large/);
});

test('the broadcast preflight rejects stale, unsupported and oversized requests', () => {
  const tx = request({ type: 'transfer', amount: 5n, to: 'other' });
  const check = (a, s = {}, size = 250) => reviewCost(tx, { ...account, ...a }, { ...status, ...s }, size);
  assert.throws(() => check({ pending: undefined }), /Update the node/);
  assert.throws(() => check({ pending: { exists: false } }), /Add hashes before sending/);
  assert.throws(() => check({ nextNonce: 4 }), /transaction number/);
  assert.throws(() => check({ pending: { ...account.pending, born: 10 } }), /transaction number/);
  assert.throws(() => check({}, { chainId: 'other' }), /Network/);
  assert.throws(() => check({}, { minimums: { feePerByte: '2' } }), /fee increased/);
  assert.throws(() => check({}, {}, 5001), /too large/);
});
