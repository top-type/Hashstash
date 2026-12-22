import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiServer } from '../src/api.js';
import { Chain } from '../src/chain.js';
import { encodeAddress } from '../src/keys.js';
import { StratumServer } from '../src/stratum.js';
import { scaled } from '../test-support/scaled.js';

const params = scaled();
const id = Buffer.alloc(20, 1);
const address = encodeAddress(params.hrp, id);

async function fixture(t) {
  const chain = new Chain({ params });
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
  const empty = { address, workers: 0, hashrate: 0, accepted: 0, lastShareTime: null };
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
  assert.deepEqual(await read(), { address, workers: 2, hashrate: 140, accepted: 5, lastShareTime: seconds - 3 });
  stratum.clients.delete(first);
  assert.deepEqual(await read(), { address, workers: 1, hashrate: 40, accepted: 3, lastShareTime: seconds - 5 });
  second.socket.destroyed = true;
  assert.deepEqual(await read(), empty);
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
