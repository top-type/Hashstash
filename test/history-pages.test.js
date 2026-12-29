import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiServer } from '../src/api.js';
import { Chain } from '../src/chain.js';
import { encodeAddress, keyFromSeed } from '../src/keys.js';
import { mineBlock } from '../src/mining.js';
import { displayHash } from '../src/pow.js';
import { signTx } from '../src/tx.js';
import { toHex } from '../src/util.js';
import { scaled } from '../test-support/scaled.js';
import { LightWallet } from '../web/lib/light.js';
import { TipChanged } from '../web/lib/stateproof.js';

// Give peers different index capabilities over the same local chain. Only
// pagination is simulated. The wallet verifies real signed bytes and proofs.
async function fixture(t, origins = ['recent', 'archive']) {
  const params = scaled({ initialBits: 0x2000ffff, minFee: 0n });
  const chain = new Chain({ params });
  t.after(() => chain.close());
  const api = new ApiServer({ chain });
  const key = keyFromSeed(Buffer.alloc(57, 45));
  const other = keyFromSeed(Buffer.alloc(57, 46));
  const owner = encodeAddress(params.hrp, key.id);
  const recipient = encodeAddress(params.hrp, other.id);
  const step = () => chain.addBlock(mineBlock(chain, { minerId: key.id, time: chain.tip.time + params.targetSpacing }));
  const send = fields => {
    const { born, nonce } = chain.pendingState().account(toHex(key.id));
    return chain.addTx(signTx({ born, nonce, fee: 0n, ...fields }, key, chain.chainId));
  };
  step();
  const donation = send({ type: 'buyback', amount: 1n });
  const ids = [];
  for (const amount of [1n, 2n, 3n]) {
    ids.push(send({ type: 'transfer', amount, to: toHex(other.id) }));
    step();
  }
  const calls = [];
  const respond = async (origin, path, body, signal) => {
    assert.equal(body, undefined);
    signal?.throwIfAborted();
    calls.push([origin, path]);
    const [route, query] = path.split('?');
    const q = new URLSearchParams(query);
    const [type, id] = route.split('/');
    const full = origin !== 'recent';
    if (type === 'activity' && full) {
      const data = api.recent.activity(id, 100);
      const offset = q.has('cursor') ? Number(q.get('cursor').slice(1)) : 0;
      const end = offset + Number(q.get('limit'));
      const more = data.items.length > end;
      return { ...data, fullIndex: true, items: data.items.slice(offset, end), more, next: more ? 'p' + end : null };
    }
    const data = await api.route({ method: 'GET' }, route.split('/'), q);
    if (type === 'status' && full) data.fullIndex = { enabled: true, ready: true, height: data.height };
    if (type === 'tx' && full) data.fullIndex = true;
    return JSON.parse(JSON.stringify(data, (_, v) => typeof v === 'bigint' ? String(v) : v));
  };
  const wallet = new LightWallet({
    origins, params: { ...params, chainId: displayHash(chain.chainId) }, cache: false, transport: respond,
  });
  const view = await wallet.sync();
  calls.length = 0;
  return { view, wallet, ids, recipient, owner, calls, step, send, donation, respond, path: 'activity/' + recipient + '?limit=2' };
}

test('history and old transaction receipts prefer the indexed peer even when listed second', async t => {
  const { view, ids, calls, path } = await fixture(t);
  const page = await view.api(path);
  assert.equal(page.fullIndex, true);
  assert.deepEqual(page.items.map(x => x.tx.amount), [3n, 2n]);
  const older = await page.nextPage();
  assert.equal(older.nextPage, null);
  assert.equal(older.items[0].id, ids[0]);
  assert.equal(older.items[0].confirmations, 3);
  assert.equal((await view.api('tx/' + ids[0])).tx.amount, 1n);
  assert.ok((await view.api('tx/' + '00'.repeat(32))).fullIndex);
  assert.ok(calls.every(([origin]) => origin === 'archive'));
  assert.ok(calls.some(([, url]) => url === path + '&cursor=p2'));
  assert.ok(calls.some(([, url]) => url === 'inclusions?ids=' + ids[0]));
  assert.ok(calls.some(([, url]) => url === 'inclusion/' + ids[0]));
});

test('failover is allowed before choosing a cursor, never when continuing it', async t => {
  const { wallet, respond, calls, path } = await fixture(t, ['broken', 'archive', 'recent']);
  wallet.transport = async (origin, url, ...args) => {
    const data = await respond(origin, url, ...args);
    if (origin === 'broken' && url === path) data.fullIndex = false;
    if (url.includes('&cursor=')) throw new Error('Cursor unavailable');
    return data;
  };
  const view = await wallet.sync();
  const page = await view.api(path);
  calls.length = 0;
  await assert.rejects(page.nextPage(), /Cursor unavailable/);
  assert.deepEqual(calls, [['archive', path + '&cursor=p2']]);
});

test('history rejects bad continuations, unrelated receipts and duplicates across pages', async t => {
  const { wallet, respond, path, donation } = await fixture(t);
  let mutate;
  wallet.transport = async (origin, url, ...args) => {
    const data = await respond(origin, url, ...args);
    if (url.startsWith(path)) mutate(data);
    return data;
  };
  const view = await wallet.sync();
  for (const next of [null, '', 'p2&limit=500', 'x'.repeat(201)]) {
    mutate = page => { page.next = next; };
    await assert.rejects(view.api(path), /cursor/);
  }
  mutate = () => {};
  const first = await view.api(path);
  mutate = page => { page.items[0].id = first.items[0].id; };
  await assert.rejects(first.nextPage(), /Invalid transaction index/);
  mutate = page => { page.items[0].id = donation; };
  await assert.rejects(first.nextPage(), /Unrelated transaction/);
  mutate = page => { page.tip = 'ab'.repeat(32); };
  await assert.rejects(first.nextPage(), TipChanged);
  mutate = () => {};
  assert.equal((await first.nextPage()).items[0].tx.amount, 1n);
});

test('later pages and transaction details reject altered receipts without falling back to a shorter index', async t => {
  const { wallet, respond, path, ids } = await fixture(t);
  wallet.transport = async (origin, url, ...args) => {
    const data = await respond(origin, url, ...args);
    if (origin === 'archive') {
      if (url === 'inclusions?ids=' + ids[0]) data.receipts[ids[0]].header = '00'.repeat(80);
      if (url === 'inclusion/' + ids[0]) data.header = '00'.repeat(80);
    }
    return data;
  };
  const view = await wallet.sync();
  await assert.rejects((await view.api(path)).nextPage(), /verified chain/);
  await assert.rejects(view.api('tx/' + ids[0]), /verified chain/);
});

test('a changed tip expires the old cursor and recent-only nodes still return verified items', async t => {
  const { view, path, step, wallet, respond } = await fixture(t);
  const page = await view.api(path);
  step();
  wallet.transport = async (origin, url, ...args) => {
    const data = await respond(origin, url, ...args);
    if (data.fullIndex?.enabled) data.fullIndex.ready = false;
    return data;
  };
  const updated = await wallet.sync();
  await assert.rejects(page.nextPage(), TipChanged);
  const recent = await updated.api(path);
  assert.equal(recent.fullIndex, false);
  assert.equal(recent.more, true);
  assert.equal(recent.nextPage, null);
  assert.deepEqual(recent.items.map(x => x.tx.amount), [3n, 2n]);
});
