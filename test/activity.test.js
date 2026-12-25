import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ApiServer } from '../src/api.js';
import { Chain } from '../src/chain.js';
import { encodeAddress, keyFromSeed, seedFromPassphrase } from '../src/keys.js';
import { mineBlock } from '../src/mining.js';
import { displayHash } from '../src/pow.js';
import { MIN_TX_BYTES, signTx } from '../src/tx.js';
import { toHex } from '../src/util.js';
import { scaled } from '../test-support/scaled.js';

const key = (name) => keyFromSeed(seedFromPassphrase(`activity-test:${name}`));
const alice = key('alice');
const bob = key('bob');
const carol = key('carol');
const settings = { initialBits: 0x2000ffff, minFee: 0n, rentDivisor: 0, leadPeriod: 0, stabilityWindow: 50 };
function open(overrides = {}, dataDir = null) {
  const params = scaled({ ...settings, ...overrides });
  return new Chain({ params, clock: () => params.genesisTime + 100_000, dataDir });
}
const address = (who) => encodeAddress('hash', who.id);
function mine(chain, miner = alice) {
  const raw = mineBlock(chain, { minerId: miner.id, time: chain.tip.time + chain.params.targetSpacing });
  chain.addBlock(raw);
  return raw;
}
function signed(chain, fields, sender = alice) {
  const { nonce, born } = chain.pendingState().account(toHex(sender.id));
  return signTx({ nonce, born, fee: 0n, ...fields }, sender, chain.chainId);
}
const send = (chain, fields, sender) => chain.addTx(signed(chain, fields, sender));
const transfer = (recipient, amount) => ({ type: 'transfer', to: toHex(recipient.id), amount });

async function serve(t, chain) {
  const api = new ApiServer({ chain });
  const port = await api.listen();
  t.after(async () => {
    await api.close();
    chain.close();
  });
  return async (route, status = 200, init) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, init);
    assert.equal(response.status, status, route);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.json();
  };
}

test('wallet queries follow submission, confirmation and subsequent blocks on the active chain', async (t) => {
  const chain = open({ rentDivisor: 64 }); // 4 hashes per block
  const get = await serve(t, chain);
  const absent = await get(`/api/tx/${'11'.repeat(32)}`);
  assert.deepEqual([absent.status, absent.tx, absent.fromHeight, absent.tipHeight], ['unknown', null, null, 0]);
  assert.deepEqual((await get(`/activity/${address(alice)}`)).items, []);
  await get('/api/tx/nope', 400);
  await get('/api/activity/nope', 400);
  await get(`/activity/${address(bob)}?limit=1.2`, 400);
  await get(`/api/tx/${absent.id}/extra`, 404);
  mine(chain);
  const { nextBlock } = await get('/api/status');
  assert.equal(nextBlock.maxTxBytes, chain.longestTx());
  const hex = toHex(signed(chain, { ...transfer(bob, 20n), fee: 1n, memo: 'ab'.repeat(300) }));
  const { id } = await get('/api/tx', 200, { method: 'POST', body: JSON.stringify({ hex }) });
  const pending = await get(`/tx/${id.toUpperCase()}`);
  assert.deepEqual([pending.id, pending.status, pending.confirmations], [id, 'pending', 0]);
  assert.deepEqual([pending.height, pending.time, pending.blockHash], [null, null, null]);
  assert.deepEqual(pending.tx, (await get('/mempool'))[0]);
  assert.equal(pending.tx.memoBytes, 300);
  assert.equal(pending.tx.memo, 'ab'.repeat(256));
  const sender = await get(`/account/${address(alice)}`);
  assert.deepEqual([sender.hashes, sender.pending.hashes, sender.nextNonce], ['256', '231', 1]);
  const recipient = await get(`/api/account/${address(bob)}`);
  assert.equal(recipient.exists, false);
  assert.deepEqual(recipient.pending, { exists: true, born: 2, hashes: '20', stash: '0', locked: [] });

  // The existing mempool index must pick up later additions without a new tip.
  const second = send(chain, transfer(alice, 1n));
  const byAlice = await get(`/api/activity/${address(alice)}`);
  assert.deepEqual(byAlice.items.map((item) => item.id), [second, id]); // self-transfer counted once
  const byBob = await get(`/api/activity/${address(bob).toUpperCase()}`);
  assert.equal(byBob.address, address(bob));
  assert.deepEqual(byBob.items.map((item) => item.id), [id]);
  assert.deepEqual((await get(`/activity/${address(carol)}`)).items, []);

  mine(chain, carol);
  const block = chain.blockSummary(2);
  const result = await get(`/api/tx/${id}`);
  assert.deepEqual([result.status, result.height, result.time, result.blockHash, result.confirmations], ['confirmed', 2, block.time, block.hash, 1]);
  assert.deepEqual(result.tx, pending.tx);
  mine(chain, carol);
  const newer = send(chain, { type: 'buyback', amount: 1n });
  const page = await get(`/api/activity/${address(alice)}?limit=2`);
  assert.equal(page.more, true);
  assert.deepEqual(page.items.map((item) => [item.id, item.confirmations]), [[newer, 0], [second, 2]]);
  assert.deepEqual([page.tipHeight, page.fromHeight, page.tip], [3, 1, displayHash(chain.tip.hash)]);
  assert.equal((await get(`/api/tx/${id}`)).confirmations, 2);
});

test('activity shows account memo changes only for the signer and preserves the history after clearing', async (t) => {
  const chain = open({ byteRentHeight: 1 });
  const get = await serve(t, chain);
  mine(chain);
  // The only limit is room in a block. This size uses a five-byte length prefix.
  const memoBytes = chain.longestTx() - MIN_TX_BYTES - 4;
  const memo = 'ac'.repeat(memoBytes);
  assert.throws(() => send(chain, { type: 'setmemo', memo: memo + '00' }), /a block has room for/);
  const set = send(chain, { type: 'setmemo', memo });
  const url = `/account/${address(alice)}`;
  const pending = await get(`/tx/${set}`);
  assert.deepEqual([pending.status, pending.tx.type, pending.tx.memo, pending.tx.memoBytes], ['pending', 'setmemo', memo.slice(0, 512), memoBytes]);
  assert.equal((await get(url)).memo, null);
  mine(chain, bob);
  assert.equal((await get(url)).memo, memo);
  assert.deepEqual((await get(`/activity/${address(bob)}`)).items, []);
  const clear = send(chain, { type: 'setmemo', memo: null });
  mine(chain, bob);
  assert.equal((await get(url)).memo, null);
  const { items } = await get(`/activity/${address(alice)}`);
  assert.deepEqual(items.map(({ id, status, tx }) => [id, status, tx.memoBytes]), [[clear, 'confirmed', 0], [set, 'confirmed', memoBytes]]);
});

test('projected balances and market locks apply waiting orders without counting conditional payments as transfers', async (t) => {
  const chain = open({ stashPerSecond: 1n, stabilityWindow: 1 });
  const get = await serve(t, chain);
  mine(chain);
  for (let n = 1; n < 10; n++) mine(chain, carol);
  const terms = {
    type: 'propose', raise: 20n, mint: 10n, burn: 0n, backing: 1n, payments: [{ to: toHex(bob.id), amount: 20n }],
  };
  // Alice has only the hashes she mined. A bid in fail buys the scheduled
  // sale at 2 hashes per stash. Bob's proposed payment never takes place.
  const first = send(chain, terms);
  mine(chain, carol);
  assert.equal((await get(`/account/${address(alice)}`)).stash, '0');
  assert.equal((await get('/proposal/1')).baseMint, '25'); // five 5-second intervals on the median clock
  send(chain, { type: 'bid', proposal: 1, key: first, auction: 'nonmint', stash: 25n });
  mine(chain, carol);
  mine(chain, carol);
  const { result } = await get('/proposal/1');
  assert.deepEqual([result.baseMinted, result.baseBurned, result.paidByInstruction], ['25', '50', '0']);
  assert.equal((await get(`/account/${address(alice)}`)).stash, '25');
  const proposal = send(chain, terms);
  mine(chain, carol);
  assert.deepEqual((await get(`/api/activity/${address(bob)}`)).items, []);
  const order = { proposal: 2, key: proposal };
  send(chain, { ...order, type: 'bid', auction: 'mint', stash: 7n });
  // Three intervals since the first opening. Covering all 15 in fail
  // changes the lead, so the orders stay locked for the next block.
  assert.equal((await get('/proposal/2')).baseMint, '15');
  send(chain, { ...order, type: 'bid', auction: 'nonmint', stash: 15n });
  send(chain, { ...order, type: 'offer', auction: 'mint', stash: 4n });
  const a = await get(`/account/${address(alice)}`);
  assert.deepEqual(a.locked, []);
  assert.deepEqual([a.pending.hashes, a.pending.stash], ['174', '21']);
  assert.deepEqual(a.pending.locked, [{
    proposal: 2, hashes: '30', stash: '4',
    bids: { mint: '7', nonmint: '15' }, offers: { mint: '4', nonmint: '0' },
  }]);
  mine(chain, carol);
  assert.deepEqual((await get(`/account/${address(alice)}`)).locked, a.pending.locked);
});

test('the API carries the full buyback and more than a day of scheduled stash through an unfilled proposal', async (t) => {
  const chain = open({ targetSpacing: 1200, stashPerSecond: 1n, stabilityWindow: 1 });
  const get = await serve(t, chain);
  for (let i = 0; i < 79; i++) mine(chain);
  const terms = { type: 'propose', raise: 20n, mint: 10n, burn: 20n, backing: 1n, payments: [] };
  const before = await get('/status');
  assert.deepEqual([before.governance.clock, before.pendingStash], [87600, '87600']);
  send(chain, terms);
  mine(chain);
  assert.equal((await get('/proposal/1')).baseMint, '88800');
  mine(chain);
  const closed = await get('/proposal/1');
  assert.deepEqual([closed.status, closed.result.buybackSpent, closed.result.buybackCarried], ['unfilled', '0', '1']);
  const after = await get('/status');
  assert.equal(after.buyback, closed.buyback);
  assert.deepEqual([after.pendingStash, after.stash.supply], ['90000', '0']);
  send(chain, terms);
  mine(chain);
  const next = await get('/proposal/2');
  assert.deepEqual([next.collected, next.buyback, next.buybackBidsFor], ['1', '2', '1']);
  assert.deepEqual([next.baseMint, next.nonmintAuction.forSale, next.mintAuction.forSale], ['91200', '91200', '91210']);
});

test('after a reorganisation a displaced transaction may return to waiting or become unknown', async (t) => {
  const a = open();
  const b = open();
  const get = await serve(t, a);
  b.receive(mine(a));
  const displaced = send(a, transfer(bob, 10n));
  const returning = send(a, transfer(carol, 15n));
  mine(a);
  assert.equal((await get(`/api/tx/${displaced}`)).status, 'confirmed');
  const replacement = send(b, { type: 'buyback', amount: 1n }); // spends nonce 0
  a.receive(mine(b, bob));
  assert.equal((await get(`/api/tx/${replacement}`)).status, 'unknown');
  a.receive(mine(b, bob)); // b has more work now
  assert.equal((await get(`/api/tx/${displaced}`)).status, 'unknown');
  assert.equal((await get(`/api/tx/${returning}`)).status, 'pending');
  assert.deepEqual((await get(`/activity/${address(bob)}`)).items, []); // mining rewards are not signed transactions
  const page = await get(`/activity/${address(alice)}`);
  assert.deepEqual(page.items.map((item) => item.id), [returning, replacement]);
  assert.equal(page.items[1].blockHash, displayHash(b.index[2].hash));
  mine(a);
  assert.equal((await get(`/api/tx/${returning}`)).height, 4);
});

test('activity limits its output and reuses indexed blocks, including after a restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-activity-'));
  let chain = open({}, dir);
  try {
    mine(chain);
    const ids = Array.from({ length: 101 }, () => send(chain, transfer(bob, 1n)));
    mine(chain);
    chain.close();
    chain = open({}, dir);
    const api = new ApiServer({ chain });
    const reads = t.mock.method(chain, 'rawBlock');
    const route = (limit) => api.route({ method: 'GET' }, ['activity', address(bob)], new URLSearchParams(limit));
    const page = await route('');
    const largest = await route('limit=1000');
    assert.equal(page.items.length, 20);
    assert.equal(largest.items.length, 100);
    assert.equal(largest.more, true);
    assert.equal(largest.items[0].id, ids.at(-1));
    assert.equal(api.recent.status(ids[0]).height, 2);
    assert.equal(reads.mock.callCount(), 2);
    mine(chain);
    assert.equal(api.recent.status(ids[0]).confirmations, 2);
    assert.equal(reads.mock.callCount(), 3);
  } finally {
    chain.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('recent coverage follows the height and byte limits and never calls an older transaction failed', () => {
  const chain = open({ initialBits: 0x207fffff, maxBlockBytes: 5 * 1024 * 1024 });
  const recent = new ApiServer({ chain }).recent;
  mine(chain);
  const first = send(chain, transfer(bob, 1n));
  while (chain.tip.height < 1441) mine(chain);
  assert.deepEqual([recent.status(first).fromHeight, recent.status(first).height], [2, 2]);
  mine(chain);
  assert.deepEqual([recent.status(first).fromHeight, recent.status(first).status], [3, 'unknown']);
  const large = send(chain, { ...transfer(bob, 1n), memo: 'ab'.repeat(4 * 1024 * 1024) });
  mine(chain);
  const one = recent.status(large);
  assert.equal(one.fromHeight, chain.tip.height);
  assert.equal(one.tx.memo.length, 512);
  assert.equal(one.tx.memoBytes, 4 * 1024 * 1024);
  mine(chain);
  const after = recent.activity(address(bob), 10);
  assert.deepEqual([after.fromHeight, after.items, after.more], [chain.tip.height, [], false]);
  assert.equal(recent.status(large).status, 'unknown');
});
