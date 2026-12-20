import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chainId } from '../deploy/monitor.mjs';
import { watchSite } from '../scripts/watch-site.mjs';

const now = 1800000000;
const expires = now + 86401;
const genesis = { chainId: chainId(), height: 0, tip: chainId(), tipTime: now - 5000, stateRoot: 'a'.repeat(64), peers: 1 };
const live = { ...genesis, height: 2, tip: 'b'.repeat(64), tipTime: now - 5, mining: { hashrate: 1234 } };
const peerUrl = 'https://8.8.8.8/';

function check(status, { env = {}, peer = null, page = {}, api = {} } = {}) {
  return watchSite({
    now,
    env: peer ? { ...env, HASHSTASH_PEER_URL: peerUrl } : env,
    get: async (url) => {
      if (url.endsWith('/api/status')) {
        return { body: JSON.stringify(url.startsWith(peerUrl) ? peer : status), expires, ...api };
      }
      return { body: '<script type="module" src="app.js"></script>', expires, ...page };
    },
  });
}

test('the public check distinguishes waiting for block 1 from a return to genesis', async () => {
  assert.match((await check(genesis))[0], /waiting for first block/);
  await assert.rejects(check({ ...genesis, peers: 0 }), /peers 0/);
  await assert.rejects(check({ ...genesis, chainId: 'other' }), /wrong chain/);
  const env = { HASHSTASH_REQUIRE_BLOCKS: '1' };
  await assert.rejects(check(genesis, { env }), /found height 0/);
  assert.match((await check(live, { env }))[0], /height 2.*1234 H\/s/);
  await assert.rejects(check({ ...live, tipTime: now - 900, mining: null }), /stale tip.*hashrate/);
});

test('fail on an unavailable site, broken API or expiring public certificate', async () => {
  const offline = async () => { throw new Error('offline'); };
  await assert.rejects(watchSite({ env: {}, now, get: offline }), /offline/);
  await assert.rejects(check(live, { page: { body: 'maintenance' } }), /missing application/);
  await assert.rejects(check(live, { api: { body: '{}' } }), /wrong chain/);
  await assert.rejects(check(live, { api: { expires: now + 86400 } }), /TLS certificate expires/);
});

test('a second site checks the same chain and state without needing its own miner', async () => {
  const peer = { ...live, mining: null };
  assert.equal((await check(live, { peer })).length, 2);
  assert.equal((await check(live, { peer: { ...peer, height: 1, tip: 'c'.repeat(64) } })).length, 2);
  await assert.rejects(check(live, { peer: genesis }), /still at genesis/);
  await assert.rejects(check(live, { peer: { ...peer, tip: 'c'.repeat(64) } }), /nodes disagree/);
  await assert.rejects(check(live, { peer: { ...peer, stateRoot: 'd'.repeat(64) } }), /nodes disagree/);
  await assert.rejects(check(live, { peer: { ...peer, peers: 0 } }), /peers 0/);
});

test('only distinct public HTTPS roots can be added to the external check', async () => {
  for (const url of ['http://8.8.8.8/', 'https://127.0.0.1/', 'https://[::1]/', 'https://host.test/', 'https://8.8.8.8/path', 'https://144.202.10.107/']) {
    let requested = false;
    await assert.rejects(watchSite({ env: { HASHSTASH_PEER_URL: url }, get: () => { requested = true; } }), /public IP|different site/);
    assert.equal(requested, false);
  }
});
