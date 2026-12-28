import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chainId } from '../deploy/monitor.mjs';
import { checkStratum, serviceCheck, watchSite } from '../scripts/watch-site.mjs';

const now = 1800000000;
const expires = now + 86401;
const genesis = { chainId: chainId(), height: 0, tip: chainId(), tipTime: now - 5000, stateRoot: 'a'.repeat(64), peers: 1 };
const live = { ...genesis, height: 2, tip: 'b'.repeat(64), tipTime: now - 5, mining: { hashrate: 1234 } };
const peerUrl = 'https://8.8.8.8/';
const amsterdam = 'https://45.76.33.157/';

test('desktop alerts retry, deduplicate and recover', { skip: process.platform !== 'win32' }, () => {
  const script = fileURLToPath(new URL('../scripts/watch-desktop.ps1', import.meta.url));
  const output = execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', script, '-SelfTest',
  ], { encoding: 'utf8', windowsHide: true });
  assert.match(output, /Desktop alert self-test passed/);
});

function check(status, { env = {}, peer = null, page = {}, api = {}, subscribe = () => assert.fail('unexpected Stratum check') } = {}) {
  const peerSite = env.HASHSTASH_PEER_URL ?? peerUrl;
  return watchSite({
    now, subscribe,
    env: peer ? { ...env, HASHSTASH_PEER_URL: peerSite } : env,
    get: async (url) => {
      if (url.endsWith('/api/status')) {
        return { body: JSON.stringify(url.startsWith(peerSite) ? peer : status), expires, ...api };
      }
      return { body: chainId() + '<input id="transfer-expiry">', expires, ...page };
    },
  });
}

test('paused launch requires both Stratum listeners disabled and matching public state', async () => {
  const env = { HASHSTASH_PEER_URL: amsterdam, HASHSTASH_CHECK_STRATUM: 'paused' };
  const status = { ...genesis, mining: null };
  await check(status, { env, peer: status });
  await assert.rejects(check(status, { env, peer: { ...status, mining: {} } }), /expected Stratum to be disabled/);
  await assert.rejects(check(status, { env, peer: { ...status, stateRoot: '4'.repeat(64) } }), /disagree/);
});

test('the public check visits the canonical site and its status endpoint', async () => {
  const urls = [];
  await watchSite({
    env: {}, now,
    get: async (url) => {
      urls.push(url);
      return { body: url.endsWith('/api/status') ? JSON.stringify(genesis) : chainId() + '<input id="transfer-expiry">', expires };
    },
  });
  assert.deepEqual(urls.sort(), ['https://hashstash.org/', 'https://hashstash.org/api/status']);
});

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
  await assert.rejects(check(live, { peer: { ...peer, height: 8 } }), /heights 2 and 8/);
});

test('a persistent check stops tolerating height zero when it sees this chain start', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-monitor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { HASHSTASH_WATCH_DIR: dir, HASHSTASH_REQUIRE_BLOCKS: '' };
  await check(genesis, { env });
  await assert.rejects(check({ ...live, chainId: 'other' }, { env }), /wrong chain/);
  await assert.rejects(check({ ...live, stateRoot: 'x' }, { env }), /invalid state root/);
  assert.deepEqual(fs.readdirSync(dir), []);
  await check(live, { env });
  assert.deepEqual(fs.readdirSync(dir), [chainId() + '.started']);
  await assert.rejects(check(genesis, { env }), /expected a mined chain/);
  await check(genesis); // stateless manual check
});

test('the timer runs local checks even when public checks fail, and is local-only by default', async () => {
  const local = async () => ['no local peers'];
  await assert.rejects(serviceCheck({}, local, () => assert.fail('no URL configured')), /^Error: no local peers$/);
  const env = { HASHSTASH_PEER_URL: peerUrl, STATE_DIRECTORY: 'test-dir' };
  await assert.rejects(serviceCheck(env, local, async (options) => {
    assert.equal(options.env.HASHSTASH_WATCH_DIR, env.STATE_DIRECTORY);
    throw new Error('remote offline');
  }), /remote offline; no local peers/);
});

test('the public checks detect a peer advertising a closed mining port, and Stratum downtime', async () => {
  const primary = { ...genesis, mining: { stratumPort: 3333, localOnly: false } };
  const peer = { ...genesis, mining: { publicStratum: '144.202.10.107:3333' } };
  const env = { HASHSTASH_CHECK_STRATUM: '1' };
  const probes = [];
  const subscribe = async (endpoint) => probes.push(endpoint);
  await check(primary, { env, peer, subscribe });
  assert.deepEqual(probes, [{ host: 'hashstash.org', port: 3333 }]);
  await assert.rejects(check({ ...primary, mining: { localOnly: false, stratumPort: 3334 } }, { env, peer, subscribe }), /wrong public Stratum/);
  await assert.rejects(check(primary, { env, peer: primary, subscribe }), /wrong public Stratum/);
  await assert.rejects(check(primary, { env, peer, subscribe: async () => { throw new Error('offline'); } }), /Stratum offline/);
  await assert.rejects(check(primary, { env: { HASHSTASH_CHECK_STRATUM: 'no' } }), /must be 0 or 1/);
});

test('both public Stratum listeners are checked even at genesis and failures name the affected endpoint', async () => {
  const primary = { ...genesis, mining: { stratumPort: 3333, localOnly: false, hashrate: 0 } };
  const env = { HASHSTASH_PEER_URL: amsterdam, HASHSTASH_CHECK_STRATUM: '1' };
  const probes = [];
  const subscribe = async (endpoint) => probes.push(endpoint);
  await check(primary, { env, peer: primary, subscribe });
  assert.deepEqual(probes, [{ host: 'hashstash.org', port: 3333 }, { host: 'ams.hashstash.org', port: 3333 }]);
  for (const change of [{ localOnly: true }, { publicStratum: '144.202.10.107:3333' }, { stratumPort: 3334 }]) {
    const peer = { ...primary, mining: { ...primary.mining, ...change } };
    await assert.rejects(check(primary, { env, peer, subscribe }), /45\.76\.33\.157.*wrong public Stratum/);
  }
  const offline = async ({ host }) => { if (host === 'ams.hashstash.org') throw new Error('offline'); };
  await assert.rejects(check(primary, { env, peer: primary, subscribe: offline }), /ams\.hashstash\.org:3333 Stratum offline/);
});

test('mining can move to Amsterdam without a low hashrate alert, but cannot disappear from both sites', async () => {
  const env = { HASHSTASH_PEER_URL: amsterdam };
  const idle = { ...live, mining: { hashrate: 0 } };
  const lines = await check(idle, { env, peer: live });
  assert.match(lines[0], /local hashrate 0 H\/s/);
  assert.match(lines[1], /local hashrate 1234 H\/s/);
  await check(live, { env, peer: idle });
  await assert.rejects(check(idle, { env, peer: idle }), /combined Stratum hashrate/);
  await assert.rejects(check(idle, { peer: live }), /local Stratum hashrate/);
});

test('the mining health check only subscribes, validates the reply and disconnects', async (t) => {
  let reply = JSON.stringify({ id: 1, result: [[['mining.notify', 'test']], '00000001', 8] }) + '\n';
  const requests = [];
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    let buf = '';
    socket.on('data', (data) => {
      buf += data;
      if (buf.includes('\n')) {
        requests.push(JSON.parse(buf));
        socket.end(reply);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const endpoint = { host: '127.0.0.1', port: server.address().port };
  await checkStratum(endpoint);
  reply = '{"id":1,"result":true}\n';
  await assert.rejects(checkStratum(endpoint), /invalid subscription/);
  reply = '';
  await assert.rejects(checkStratum(endpoint), /closed before/);
  assert.deepEqual(requests.map(r => r.method), Array(3).fill('mining.subscribe'));
});

test('only distinct public HTTPS roots can be added to the external check', async () => {
  for (const url of ['http://8.8.8.8/', 'https://127.0.0.1/', 'https://[::1]/', 'https://host.test/', 'https://8.8.8.8/path', 'https://144.202.10.107/']) {
    let requested = false;
    await assert.rejects(watchSite({ env: { HASHSTASH_PEER_URL: url }, get: () => { requested = true; } }), /public IP|different site/);
    assert.equal(requested, false);
  }
});
