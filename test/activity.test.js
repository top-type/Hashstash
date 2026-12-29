import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { LightWallet } from '../web/lib/light.js';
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
const settings = { initialBits: 0x2000ffff, minFee: 0n, curveLead: 0 };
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
  const chain = open();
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
  assert.deepEqual([sender.hashes, sender.pending.hashes, sender.nextNonce], ['256', '235', 1]);
  const recipient = await get(`/api/account/${address(bob)}`);
  assert.equal(recipient.exists, false);
  assert.deepEqual(recipient.pending, { exists: true, born: 2, hashes: '20', stash: '0', locked: [], memo: null });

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
  const chain = open();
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
  const chain = open();
  const get = await serve(t, chain);
  mine(chain);
  const buy = { type: 'swap', market: 'spot', side: 'buy', amount: 100n, minOut: 1n, expiry: 50 };
  send(chain, buy);
  const key = send(chain, {
    type: 'propose', burn: 0n, backing: 1n, policy: {}, payments: [{ to: toHex(bob.id), amount: 20n }],
  });
  mine(chain, carol);
  assert.deepEqual((await get(`/activity/${address(bob)}`)).items, []);
  send(chain, { ...buy, market: 'pass', amount: 50n, proposal: 1, key });
  const a = await get(`/account/${address(alice)}`);
  assert.deepEqual(a.locked, []);
  assert.deepEqual([a.hashes, a.pending.hashes, a.pending.stash], ['155', '105', a.stash]);
  assert.equal(a.pending.locked.length, 1);
  const [position] = a.pending.locked;
  assert.equal(position.proposal, 1);
  assert.ok(BigInt(position.passStash) > 0n);
  assert.equal(position.failHashes, '50');
  mine(chain, carol);
  assert.deepEqual((await get(`/account/${address(alice)}`)).locked, a.pending.locked);
  assert.deepEqual((await get(`/activity/${address(bob)}`)).items, []);
});

test('the API tracks the buyback flowing through both branches and a rejected decision', async (t) => {
  const chain = open({ curveHalfLife: 30 });
  const get = await serve(t, chain);
  for (let i = 0; i < 12; i++) mine(chain);
  send(chain, { type: 'swap', market: 'spot', side: 'buy', amount: 100n, minOut: 1n, expiry: 20 });
  send(chain, { type: 'propose', policy: {}, burn: 20n, backing: 100n, payments: [] });
  mine(chain);
  assert.equal((await get('/status')).buyback, '100');
  for (let i = 0; i < 6; i++) mine(chain);
  const closed = await get('/proposal/1');
  const status = await get('/status');
  assert.equal(closed.status, 'rejected');
  assert.equal(closed.curve.escrow, '20');
  assert.equal(closed.curve.fail.reserve, status.curve.spot.reserve);
  assert.equal(BigInt(status.curve.spot.reserve) + BigInt(status.buyback), 200n);
  assert.ok(BigInt(status.buyback) < 100n);
  assert.equal(status.hashes.burned, '0');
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

async function ready(api) {
  for (let i = 0; i < 200 && !api.fullIndex.ready; i++) {
    assert.ok(!api.fullIndex.failed, 'full index failed');
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(api.fullIndex.ready, true);
}

const query = (api, url) => {
  const [route, search] = url.split('?');
  return api.route({ method: 'GET' }, route.split('/'), new URLSearchParams(search));
};

test('full transaction search and light wallet proofs reach past recent history, then resume from disk', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-full-'));
  const params = { initialBits: 0x207fffff };
  let chain = open(params, dir);
  let api;
  t.after(async () => {
    await api?.close();
    chain.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  mine(chain);
  const first = send(chain, transfer(bob, 1n));
  const second = send(chain, transfer(bob, 1n));
  mine(chain);
  const other = send(chain, transfer(alice, 1n), bob);
  while (chain.tip.height < 1443) mine(chain);
  const small = new ApiServer({ chain });
  assert.equal((await query(small, 'tx/' + first)).status, 'unknown');
  assert.equal((await query(small, 'status')).fullIndex.enabled, false);
  assert.equal(fs.existsSync(path.join(dir, 'full-index.sqlite')), false);
  await small.close();
  api = new ApiServer({ chain, fullIndex: true });
  assert.equal((await query(api, 'status')).fullIndex.ready, false);
  assert.equal((await query(api, 'tx/' + first)).status, 'unknown');
  await new Promise(resolve => setImmediate(resolve));
  const partial = api.fullIndex.height;
  assert.ok(partial > 0 && partial < chain.tip.height);
  await api.close();
  api = new ApiServer({ chain, fullIndex: true });
  assert.equal(api.fullIndex.height, partial);
  await ready(api);
  const origin = 'http://127.0.0.1:' + await api.listen();
  const wallet = new LightWallet({ origins: [origin], params: { ...chain.params, chainId: displayHash(chain.chainId) }, cache: false });
  const view = await wallet.sync();
  const confirmed = await view.api('tx/' + first);
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.height, 2);
  assert.equal(confirmed.tx.amount, 1n);
  assert.equal(confirmed.confirmations, 1442);
  const page = await view.api('activity/' + address(bob) + '?limit=2');
  assert.equal(page.fullIndex, true);
  assert.deepEqual(page.items.map(row => row.id), [other, second]);
  const tail = await page.nextPage();
  assert.deepEqual(tail.items.map(row => row.id), [first]);
  assert.equal(tail.nextPage, null);
  await api.close();
  chain.close();
  chain = open(params, dir);
  const reads = t.mock.method(chain, 'rawBlock');
  api = new ApiServer({ chain, fullIndex: true });
  assert.equal(api.fullIndex.ready, true);
  assert.equal(reads.mock.callCount(), 0);
  const result = await query(api, 'tx/' + second);
  assert.equal(result.height, 2);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal((await query(api, 'tx/' + 'ad'.repeat(32))).status, 'unknown');
  assert.equal(reads.mock.callCount(), 1);
});

test('full history pages cross pending and confirmed rows without duplicates or stale cursors', async t => {
  const chain = open();
  const api = new ApiServer({ chain, fullIndex: true });
  t.after(async () => { await api.close(); chain.close(); });
  mine(chain);
  const first = send(chain, transfer(alice, 1n));
  const second = send(chain, transfer(bob, 2n));
  mine(chain);
  const third = send(chain, transfer(carol, 3n));
  mine(chain);
  await ready(api);
  const pending = send(chain, transfer(bob, 4n));
  const path = 'activity/' + address(alice) + '?limit=1';
  const head = await query(api, path);
  assert.equal(head.items[0].id, pending);
  send(chain, transfer(bob, 5n)); // appending does not shift older rows
  const ids = [];
  for (let page = head; page; page = page.next ? await query(api, path + '&cursor=' + page.next) : null) {
    ids.push(...page.items.map(x => x.id));
    assert.equal(page.more, !!page.next);
    assert.ok(ids.length <= 4);
  }
  assert.deepEqual(ids, [pending, third, second, first]);
  for (const cursor of ['', '3', head.next + '&cursor=' + head.next, '199_0_' + head.tip]) {
    await assert.rejects(query(api, path + '&cursor=' + cursor), { status: 400 });
  }
  mine(chain);
  await ready(api);
  await assert.rejects(query(api, path + '&cursor=' + head.next), { status: 409 });
  const bobHistory = await query(api, 'activity/' + address(bob));
  assert.deepEqual(bobHistory.items.map(x => x.tx.amount), [5n, 4n, 2n]);
});

test('full index drops orphaned txs and receipts across live and offline reorgs', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-reorg-'));
  const a = open({}, dir), b = open();
  let api = new ApiServer({ chain: a, fullIndex: true });
  t.after(async () => {
    await api.close();
    a.close();
    b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  b.receive(mine(a));
  const displaced = send(a, transfer(bob, 10n));
  const returning = send(a, transfer(carol, 15n));
  mine(a);
  await ready(api);
  assert.equal((await query(api, 'inclusion/' + displaced)).height, 2);
  const replacement = send(b, { type: 'buyback', amount: 1n });
  a.receive(mine(b, bob));
  a.receive(mine(b, bob));
  assert.equal(api.fullIndex.ready, false);
  await ready(api);
  assert.equal((await query(api, 'tx/' + displaced)).status, 'unknown');
  await assert.rejects(query(api, 'inclusion/' + displaced), { status: 404 });
  assert.equal((await query(api, 'tx/' + returning)).status, 'pending');
  assert.equal((await query(api, 'tx/' + replacement)).height, 2);
  assert.deepEqual((await query(api, 'activity/' + address(bob))).items, []);
  await api.close();
  // Reopen the old DB against a different chain of equal height and genesis.
  const c = open();
  c.receive(a.rawBlock(1));
  const newTx = send(c, transfer(carol, 9n));
  mine(c, carol);
  mine(c, carol);
  c.dataDir = dir;
  api = new ApiServer({ chain: c, fullIndex: true });
  assert.equal(api.fullIndex.ready, false);
  await ready(api);
  assert.equal((await query(api, 'tx/' + replacement)).status, 'unknown');
  assert.equal((await query(api, 'tx/' + newTx)).height, 2);
  c.close();
});

test('an unreadable optional index leaves block production and recent history operational', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-index-'));
  const chain = open({}, dir);
  const file = path.join(dir, 'full-index.sqlite');
  fs.writeFileSync(file, 'not a database');
  const api = new ApiServer({ chain, fullIndex: true });
  t.after(async () => {
    await api.close();
    chain.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.equal((await query(api, 'status')).fullIndex.failed, true);
  mine(chain);
  const id = send(chain, transfer(bob, 8n));
  mine(chain);
  assert.equal((await query(api, 'tx/' + id)).height, 2);
  assert.equal(fs.readFileSync(file, 'utf8'), 'not a database');
});
