import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ApiServer } from '../src/api.js';
import { Chain } from '../src/chain.js';
import { encodeAddress, keyFromSeed, seedFromPassphrase } from '../src/keys.js';
import { LEDGER_EVERY } from '../src/ledgerfile.js';
import { mineBlock } from '../src/mining.js';
import { displayHash } from '../src/pow.js';
import { StratumServer } from '../src/stratum.js';
import { signTx } from '../src/tx.js';
import { scaled } from '../test-support/scaled.js';

const params = scaled();
const id = Buffer.alloc(20, 1);
const address = encodeAddress(params.hrp, id);

async function fixture(t, chain = new Chain({ params })) {
  const stratum = new StratumServer({ chain });
  const api = new ApiServer({ chain, stratum });
  const port = await api.listen();
  t.after(async () => {
    await api.close();
    chain.close();
  });
  const request = (path, method = 'GET') => fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: { Origin: 'https://example.org', 'X-Forwarded-For': '192.0.2.10' },
  });
  return { api, stratum, request };
}

test('public mining activity sums only current connections for one payout address', async (t) => {
  const { stratum, request } = await fixture(t);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const seconds = Math.floor(now / 1000);
  const empty = {
    address, workers: 0, hashrate: 0, accepted: 0, lastShareTime: null,
    tip: displayHash(stratum.chain.tip.hash), blocksFound: 0, totalEarned: '0',
  };
  const read = async () => {
    const response = await request('/api/mining/' + address.toUpperCase());
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.json();
  };
  const first = {
    ready: true, socket: { destroyed: false }, minerId: id, connected: now - 10000,
    address, worker: 'private-label', agent: 'private-agent', remote: '192.0.2.5:1234',
    hashes: 1000n, shares: 2, rejected: 4, lastShareTime: seconds - 3,
  };
  stratum.clients.add({ ...first, minerId: Buffer.alloc(20, 2) });
  stratum.clients.add({ ...first, ready: false });
  assert.deepEqual(await read(), empty);
  const second = { ...first, connected: now - 20000, hashes: 800n, shares: 3, lastShareTime: seconds - 5 };
  stratum.clients.add(first);
  stratum.clients.add(second);
  assert.deepEqual(await read(), { ...empty, workers: 2, hashrate: 140, accepted: 5, lastShareTime: seconds - 3 });
  stratum.clients.delete(first);
  assert.deepEqual(await read(), { ...empty, workers: 1, hashrate: 40, accepted: 3, lastShareTime: seconds - 5 });
  second.socket.destroyed = true;
  assert.deepEqual(await read(), empty);
});

// Tiny local test chains with 256 hashes per block on schedule.
const rules = scaled({ initialBits: 0x2000ffff, minFee: 0n, rentDivisor: 64 });
const fresh = (options) => new Chain({ params: rules, clock: () => rules.genesisTime + 100000, ...options });
function block(chain, minerId) {
  const bytes = mineBlock(chain, { minerId, time: chain.tip.time + rules.targetSpacing });
  chain.addBlock(bytes);
  return bytes;
}

test('payout history counts only canonical blocks and the miner’s fee share, even with no connected workers', async (t) => {
  const chain = fresh();
  const other = fresh();
  t.after(() => other.close());
  const { request } = await fixture(t, chain);
  const read = async () => {
    const data = await (await request('/api/mining/' + address)).json();
    assert.equal(data.tip, displayHash(chain.tip.hash));
    assert.equal(data.workers, 0);
    return [data.blocksFound, data.totalEarned];
  };
  const sender = keyFromSeed(seedFromPassphrase('mining history fixture'));
  other.receive(block(chain, sender.id));
  chain.addTx(signTx({ type: 'transfer', to: id.toString('hex'), amount: 10n, fee: 9n, born: 1, nonce: 0 }, sender, chain.chainId));
  block(chain, id);
  assert.deepEqual(await read(), [1, '260']); // 256 + floor(9/2), excluding the transfer itself
  const competing = block(other, Buffer.alloc(20, 2));
  assert.equal(chain.receive(competing).status, 'side');
  assert.equal(chain.receive(competing).status, 'known');
  assert.deepEqual(await read(), [1, '260']);
  assert.equal(chain.receive(block(other, sender.id)).status, 'tip');
  assert.deepEqual(await read(), [0, '0']);
  block(chain, id); // the requeued transfer is included once
  assert.deepEqual(await read(), [1, '260']);
});

test('checkpoint resume, reorg and replay rebuild payout totals without disk reads per lookup', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-payouts-'));
  const lines = [];
  const open = () => fresh({ dataDir, log: (line) => lines.push(line) });
  let chain = open();
  const branch = fresh();
  t.after(() => {
    branch.close();
    chain.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const first = id.toString('hex');
  const second = Buffer.alloc(20, 2);
  const check = (count) => assert.deepEqual(chain.miningHistory(first), { blocksFound: count, totalEarned: BigInt(count) * 256n });
  for (let i = 0; i < LEDGER_EVERY - 1; i++) branch.receive(block(chain, id));
  block(chain, id);
  block(chain, id);
  chain.close();
  chain = open();
  assert.ok(lines.some((line) => line.includes('read from disk')));
  check(LEDGER_EVERY + 1);
  // The fork predates the checkpoint. Its bodies are fetched once its
  // headers have enough work to justify a replay from the previous ledger.
  const alternative = Array.from({ length: 3 }, () => block(branch, second));
  for (const raw of alternative) chain.addHeader(raw.subarray(0, 80));
  for (const raw of alternative) chain.receive(raw);
  assert.equal(chain.tip.hex, branch.tip.hex);
  check(LEDGER_EVERY - 1);
  assert.deepEqual(chain.miningHistory(second.toString('hex')), { blocksFound: 3, totalEarned: 768n });
  chain.close();
  fs.unlinkSync(path.join(dataDir, 'outcomes.log'));
  chain = open();
  const reads = t.mock.method(chain, 'didOf');
  check(LEDGER_EVERY - 1);
  assert.deepEqual(chain.miningHistory(second.toString('hex')), { blocksFound: 3, totalEarned: 768n });
  assert.equal(reads.mock.callCount(), 0);
});

test('an unreadable payout summary during reorg suppresses totals without affecting the winning chain', (t) => {
  const a = fresh();
  const b = fresh();
  t.after(() => { a.close(); b.close(); });
  const other = Buffer.alloc(20, 3);
  block(a, id);
  a.receive(block(b, other));
  t.mock.method(a, 'didOf', () => { throw new Error('cannot read local history'); });
  assert.equal(a.receive(block(b, other)).status, 'tip');
  assert.equal(a.tip.hex, b.tip.hex);
  assert.deepEqual(a.stateRoot, b.stateRoot);
  assert.deepEqual(a.miningHistory(id.toString('hex')), { blocksFound: null, totalEarned: null });
  assert.deepEqual(a.miningHistory(other.toString('hex')), { blocksFound: null, totalEarned: null });
});

test('public mining lookup requires a valid address and keeps connection details local', async (t) => {
  const { api, request } = await fixture(t);
  const path = '/mining/' + address;
  assert.equal((await request(path)).status, 200);
  assert.equal((await request(path, 'POST')).status, 405);
  assert.equal((await request(path + '/worker')).status, 404);
  for (const bad of ['/mining', '/api/mining/bad', '/api/mining/' + encodeAddress('bc', id)]) {
    assert.equal((await request(bad)).status, 400);
  }
  for (const route of ['/miners', '/api/miners', '/peers', '/api/peers']) {
    const response = await request(route);
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }
  api.stratum = null;
  assert.equal((await request(path)).status, 503);
});
