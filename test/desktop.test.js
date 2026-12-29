import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { createDesktop, desktopInterfaces, privateIPv4 } from '../src/desktop.js';
import { startNode } from '../src/node.js';
import { getPublicParams } from '../src/params.js';

const opts = { apiPort: 0, stratumPort: 0, p2pPort: 0, peers: [], params: getPublicParams() };
const local = '127.0.0.1';
const lan = '192.168.1.28';
const internet = '8.8.8.8'; // Just a form value, never contacted.
const network = {
  'vEthernet (WSL)': [{ address: '172.20.1.1' }],
  'Wi-Fi': [{ address: lan }, { address: 'fe80::1' }],
  dns: [{ address: internet }],
  lo: [{ address: local, internal: true }],
};

async function setup(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-desktop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, 'data');
  const start = async (extra = {}) => {
    const app = await createDesktop({ ...opts, dataDir, settingsDir: dir, networkInterfaces: () => network, ...options, ...extra });
    const endpoint = app.url + 'api/desktop';
    const info = await (await fetch(endpoint)).json();
    const headers = { origin: new URL(app.url).origin, 'content-type': 'application/json', 'x-hashstash-token': info.token };
    const post = (body, overrides, suffix = '') => fetch(endpoint + suffix, {
      method: 'POST', body: JSON.stringify(body), headers: { ...headers, ...overrides },
    });
    return { ...app, endpoint, info, post };
  };
  const app = await start();
  return { ...app, start, file: path.join(dir, 'mining.json') };
}

// Exercise the real listener shutdown/restart path without opening up a test
// machine's LAN adapter. All incoming connections stay on loopback.
function simulateAdapter(t, stratum, onBind = () => {}) {
  const { server } = stratum;
  const listen = server.listen;
  t.mock.method(server, 'listen', (port, host, ready) => {
    onBind(host);
    return listen.call(server, port, local, ready);
  });
}

test('LAN choices prefer physical adapters and exclude public or non-IPv4 addresses', () => {
  assert.deepEqual(desktopInterfaces(network), [
    { name: 'Wi-Fi', address: lan }, { name: 'vEthernet (WSL)', address: '172.20.1.1' },
  ]);
  for (const ip of ['10.1.1.2', lan, '172.16.5.2', '172.31.1.1']) assert.equal(privateIPv4(ip), true);
  for (const ip of [local, '10.256.1.2', '172.15.0.1', '172.32.0.1', internet, '::1', '0.0.0.0']) {
    assert.equal(privateIPv4(ip), false);
  }
});

test('desktop shows the installed version and chain ID on a separate node panel', async (t) => {
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const { url, close } = await setup(t);
  try {
    const html = await (await fetch(url)).text();
    const panelHead = await fetch(url + 'node', { method: 'HEAD', redirect: 'error' });
    assert.equal(panelHead.status, 200);
    assert.match(panelHead.headers.get('content-type'), /^text\/html/);
    assert.equal(await panelHead.text(), '');
    const panel = await (await fetch(url + 'node')).text();
    assert.ok(panel.includes('Full node v' + version));
    assert.match(panel, /id="chain"/);
    assert.match(panel, /Restore default peers/);
    assert.match(panel, /Check public reachability/);
    assert.match(panel, /Enable full history/);
    assert.match(panel, /full-index\.sqlite/);
    assert.doesNotMatch(panel, /Launch rehearsal|Test balances/);
    assert.equal(await (await fetch(url + 'index.html')).text(), html);
    const head = await fetch(url, { method: 'HEAD' });
    assert.equal(Number(head.headers.get('content-length')), Buffer.byteLength(html));
  } finally { await close(); }
});

test('desktop controls stay on the exact local origin and are absent on CLI nodes', async (t) => {
  const { node, url, endpoint, info, post, file, close } = await setup(t);
  try {
    assert.equal(node.api.host, local);
    assert.equal(node.p2p.host, local);
    assert.equal(info.mode, 'local');
    assert.equal(info.listening, true);
    assert.equal(info.lanAddress, lan);
    assert.equal(info.workers, 0);
    assert.equal(info.endpoint, 'stratum+tcp://127.0.0.1:' + node.stratum.port);
    assert.match(info.token, /^[0-9a-f]{64}$/);
    const index = await fetch(url);
    assert.match(index.headers.get('content-security-policy'), /connect-src 'self';/);
    assert.equal(await index.text(), fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'));
    const statusInfo = await (await fetch(url + 'api/status')).json();
    assert.equal(statusInfo.profile, 'curve-main');
    assert.equal(statusInfo.desktop, true);
    assert.equal((await fetch(url + 'node', { headers: { 'x-forwarded-host': 'example.invalid' } })).status, 404);
    assert.ok(!(await (await fetch(url + 'api/status')).text()).includes(info.token));
    const get = await fetch(endpoint);
    assert.equal(get.headers.get('cache-control'), 'no-store');
    assert.equal(get.headers.get('access-control-allow-origin'), null);
    for (const headers of [{ origin: 'null' }, { origin: 'https://example.org' }, { 'x-forwarded-for': local }]) {
      assert.equal((await fetch(endpoint, { headers })).status, 404);
    }
    const status = await new Promise((resolve, reject) => {
      http.get(endpoint, { headers: { host: 'not-the-app.example' } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
    });
    assert.equal(status, 404);
    assert.equal((await fetch(endpoint, { method: 'OPTIONS' })).status, 405);
    assert.equal((await fetch(endpoint + '/stop')).status, 405);
    assert.equal((await fetch(endpoint + '/check')).status, 405);
    assert.equal((await post({}, { 'x-hashstash-token': 'bad' }, '/check')).status, 403);
    assert.equal((await post({ ip: internet }, undefined, '/check')).status, 400);
    assert.equal((await post({}, undefined, '/check')).status, 409);
    const body = { mode: 'local' };
    assert.equal((await post(body, { 'x-hashstash-token': 'bad' })).status, 403);
    assert.equal((await post(body, { origin: 'https://example.org' })).status, 404);
    assert.equal((await post(body, { 'content-type': 'text/plain' })).status, 415);
    assert.equal((await post({ ...body, excess: 'x'.repeat(1024) })).status, 413);
    assert.equal((await post({ mode: 'lan', lanAddress: '192.168.7.2' })).status, 400);
    for (const addr of [local, lan, 'example.org', '0.0.0.0', '8.8.8.8:1234', null]) {
      assert.equal((await post({ mode: 'public', publicAddress: addr })).status, 400);
    }
    assert.equal(fs.existsSync(file), false);
  } finally { await close(); }
  const cli = await startNode(opts);
  try {
    const base = 'http://' + local + ':' + cli.api.port + '/';
    assert.equal((await fetch(base + 'api/desktop')).status, 404);
    assert.equal((await fetch(base + 'api/desktop/peers')).status, 404);
    assert.equal((await fetch(base + 'api/desktop/index')).status, 404);
    assert.equal((await fetch(base + 'node')).status, 404);
    assert.equal((await fetch(base + 'node', { method: 'HEAD' })).ok, false);
    assert.equal((await (await fetch(base + 'api/status')).json()).desktop, false);
  } finally { await cli.close(); }
});

test('full history is opt-in and only an authenticated local desktop can schedule it', async t => {
  const { post, endpoint, info, node, file, close } = await setup(t);
  const indexFile = path.join(path.dirname(file), 'explorer.json');
  const change = (body, headers) => post(body, headers, '/index');
  try {
    assert.equal(info.fullIndex, false);
    assert.equal((await fetch(endpoint + '/index')).status, 405);
    for (const headers of [{ origin: 'null' }, { 'sec-fetch-site': 'cross-site' }, { 'x-forwarded-for': lan }]) {
      assert.equal((await change({ fullIndex: true }, headers)).status, 404);
    }
    assert.equal((await change({ fullIndex: true }, { 'x-hashstash-token': 'bad' })).status, 403);
    for (const body of [{}, { fullIndex: 1 }, { fullIndex: 'true' }, { fullIndex: true, mode: 'public' }]) {
      assert.equal((await change(body)).status, 400);
    }
    assert.equal(fs.existsSync(indexFile), false);
    t.mock.method(node.stratum, 'miners', () => [{}]);
    for (const fullIndex of [true, false]) {
      assert.deepEqual(await (await change({ fullIndex })).json(), { fullIndex });
      assert.deepEqual(JSON.parse(fs.readFileSync(indexFile)), { fullIndex });
      assert.equal((await (await fetch(endpoint)).json()).fullIndex, fullIndex);
    }
    assert.equal(node.stratum.port, info.port);
    assert.equal(node.stratum.server.listening, true);
    assert.equal(fs.existsSync(file), false);
  } finally { await close(); }
});

test('enabling and disabling full history applies at restart, leaving the current node running', async t => {
  const first = await setup(t);
  const status = async app => (await (await fetch(app.url + 'api/status')).json()).fullIndex;
  const db = path.join(first.node.chain.dataDir, 'full-index.sqlite');
  try {
    assert.equal((await status(first)).enabled, false);
    assert.equal((await first.post({ fullIndex: true }, undefined, '/index')).status, 200);
    assert.equal((await status(first)).enabled, false);
    assert.equal(fs.existsSync(db), false);
  } finally { await first.close(); }
  const second = await first.start();
  try {
    assert.equal(second.info.fullIndex, true);
    assert.deepEqual(await status(second), { enabled: true, ready: true, height: 0 });
    assert.equal((await second.post({ fullIndex: false }, undefined, '/index')).status, 200);
    assert.equal((await status(second)).enabled, true);
  } finally { await second.close(); }
  const third = await first.start();
  try {
    assert.equal(third.info.fullIndex, false);
    assert.equal((await status(third)).enabled, false);
    assert.equal(fs.existsSync(db), true);
  } finally { await third.close(); }
});

test('failed history writes leave settings unchanged and invalid files keep indexing off', async t => {
  const app = await setup(t);
  const dir = path.dirname(app.file);
  const indexFile = path.join(dir, 'explorer.json');
  try {
    fs.mkdirSync(indexFile);
    assert.equal((await app.post({ fullIndex: true }, undefined, '/index')).status, 409);
    assert.equal((await (await fetch(app.endpoint)).json()).fullIndex, false);
    assert.equal(fs.readdirSync(dir).some(f => f.endsWith('.tmp')), false);
    fs.rmdirSync(indexFile);
    fs.writeFileSync(indexFile, '{"fullIndex":"true"}');
  } finally { await app.close(); }
  const other = await app.start();
  try {
    assert.equal(other.info.fullIndex, false);
    assert.match(other.info.indexWarning, /history setting/);
    assert.equal((await other.post({ fullIndex: false }, undefined, '/index')).status, 200);
    assert.equal((await (await fetch(other.endpoint)).json()).indexWarning, '');
  } finally { await other.close(); }
});

test('desktop peer changes are local, authenticated and validated before dialling', async (t) => {
  const { endpoint, info, post, close, node } = await setup(t);
  try {
    const dial = t.mock.method(node.p2p, 'dial', () => {}); // No DNS or external connections.
    const read = await fetch(endpoint + '/peers');
    assert.equal(read.headers.get('cache-control'), 'no-store');
    assert.equal(read.headers.get('access-control-allow-origin'), null);
    assert.deepEqual(await read.json(), { peers: [], defaults: [], warning: '', token: info.token });
    const add = (address, headers) => post({ action: 'add', address }, headers, '/peers');
    for (const headers of [{ origin: 'null' }, { 'sec-fetch-site': 'cross-site' }, { 'x-forwarded-for': local }]) {
      assert.equal((await fetch(endpoint + '/peers', { headers })).status, 404);
      assert.equal((await add(local, headers)).status, 404);
    }
    assert.equal((await add(local, { 'x-hashstash-token': 'bad' })).status, 403);
    assert.equal((await post({ action: 'set' }, undefined, '/peers')).status, 400);
    for (const bad of [null, [], '', 'a b', '-x', 'x-.com', 'a..b', 'http://x', 'user@peer', 'host/path',
      '::1', '[::1', '[::gg]:8443', '0.0.0.0', '127.1', '1.2.3.256', 'host:', 'host:0', 'host:65536']) {
      assert.equal((await add(bad)).status, 400, String(bad));
    }
    assert.equal(dial.mock.callCount(), 0);
    assert.equal((await add(' Node.Example. ')).status, 200);
    assert.equal((await add('node.example:8443')).status, 409);
    assert.equal((await add('[0:0:0:0:0:0:0:1]:8000')).status, 200);
    assert.equal((await add('[::1]:8000')).status, 409);
    const result = await (await add(lan)).json();
    assert.deepEqual(result.peers.map((p) => p.address), ['node.example:8443', '[::1]:8000', lan + ':8443']);
    assert.equal(dial.mock.callCount(), 3);
  } finally { await close(); }
});

test('peer edits apply live and persist, including confirmed empty lists', async (t) => {
  const remote = await startNode(opts);
  t.after(() => remote.close());
  const custom = local + ':' + remote.p2p.port;
  const app = await setup(t);
  const read = async (a) => (await fetch(a.endpoint + '/peers')).json();
  const change = (a, body) => a.post(body, undefined, '/peers');
  try {
    const connected = once(app.node.p2p, 'peer', { signal: AbortSignal.timeout(5000) });
    assert.equal((await change(app, { action: 'add', address: custom })).status, 200);
    await connected;
    assert.deepEqual((await read(app)).peers, [{ address: custom, status: 'connected', height: remote.chain.tip.height }]);
    assert.equal(fs.existsSync(app.file), false); // Mining settings are independent.
    assert.equal(app.node.stratum.port, app.info.port);
  } finally { await app.close(); }
  const other = await startNode(opts);
  t.after(() => other.close());
  const standard = local + ':' + other.p2p.port;
  const second = await app.start({ peers: [standard] });
  try {
    const saved = await read(second);
    assert.deepEqual(saved.defaults, [standard]);
    assert.deepEqual(saved.peers.map((p) => p.address), [custom]);
    const restored = await (await change(second, { action: 'restore' })).json();
    assert.deepEqual(restored.peers.map((p) => p.address), [custom, standard]);
    const results = await Promise.all([custom, standard].map((address) => change(second, { action: 'remove', address })));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    const [{ address }] = (await read(second)).peers;
    const removed = await change(second, { action: 'remove', address, allowEmpty: true });
    assert.deepEqual((await removed.json()).peers, []);
    assert.deepEqual(second.node.p2p.ready(), []);
  } finally { await second.close(); }
  const third = await app.start({ peers: [standard] });
  try {
    assert.deepEqual((await read(third)).peers, []);
  } finally { await third.close(); }
});

test('failed peer writes preserve live targets and invalid settings never silently restore defaults', async (t) => {
  const app = await setup(t);
  const peerFile = path.join(path.dirname(app.file), 'peers.json');
  try {
    fs.mkdirSync(peerFile); // Force the atomic rename to fail.
    const result = await app.post({ action: 'add', address: local }, undefined, '/peers');
    assert.equal(result.status, 409);
    assert.deepEqual(app.node.p2p.configuredPeers(), []);
    fs.rmdirSync(peerFile);
    fs.writeFileSync(peerFile, JSON.stringify([local, 'bad:port']));
  } finally { await app.close(); }
  const restarted = await app.start({ peers: [local + ':' + app.node.p2p.port] });
  try {
    const start = await (await fetch(restarted.endpoint + '/peers')).json();
    assert.match(start.warning, /saved peer list/);
    assert.deepEqual(start.peers, []);
    const recovered = await (await restarted.post({ action: 'restore' }, undefined, '/peers')).json();
    assert.equal(recovered.warning, '');
    assert.deepEqual(recovered.peers.map((p) => p.address), start.defaults);
  } finally { await restarted.close(); }
});

test('offline desktop startup ignores saved peers, listener and index settings without rewriting them', async t => {
  const app = await setup(t);
  await app.close();
  const peerFile = path.join(path.dirname(app.file), 'peers.json');
  const indexFile = path.join(path.dirname(app.file), 'explorer.json');
  const peers = JSON.stringify(['127.0.0.1:8443']);
  const mining = JSON.stringify({ mode: 'public', publicAddress: internet, addresses: [lan, internet] });
  fs.writeFileSync(peerFile, peers);
  fs.writeFileSync(indexFile, '{"fullIndex":true}');
  fs.writeFileSync(app.file, mining);
  const offline = await app.start({ offline: true, peers: ['127.0.0.1:9443'] });
  try {
    assert.equal(offline.info.mode, 'local');
    assert.equal(offline.info.fullIndex, false);
    assert.equal(offline.node.stratum.host, local);
    assert.deepEqual(offline.node.p2p.configuredPeers(), []);
    assert.equal((await offline.post({ action: 'restore' }, undefined, '/peers')).status, 409);
    assert.equal((await offline.post({ mode: 'local' })).status, 409);
    assert.equal((await offline.post({ fullIndex: false }, undefined, '/index')).status, 409);
    assert.equal(fs.readFileSync(indexFile, 'utf8'), '{"fullIndex":true}');
    assert.equal(fs.readFileSync(peerFile, 'utf8'), peers);
    assert.equal(fs.readFileSync(app.file, 'utf8'), mining);
  } finally { await offline.close(); }
});

test('mode changes rebind just Stratum and restore only the confirmed network', async (t) => {
  const app = await setup(t);
  const { node, info, post, start, file } = app;
  const bound = [];
  try {
    simulateAdapter(t, node.stratum, (ip) => bound.push(ip));
    const selected = { mode: 'lan', lanAddress: lan };
    const result = await (await post(selected)).json();
    assert.equal(result.mode, 'lan');
    assert.equal((await post({}, undefined, '/check')).status, 409);
    assert.equal(result.endpoint, 'stratum+tcp://' + lan + ':' + info.port);
    assert.equal(node.stratum.acceptClient(lan), true);
    assert.equal(node.stratum.acceptClient(internet), false);
    assert.equal((await post(selected)).status, 200);
    assert.deepEqual(bound, [lan]);
    assert.equal(JSON.parse(fs.readFileSync(file)).mode, 'lan');
    const opened = await (await post({ mode: 'public', publicAddress: internet })).json();
    assert.equal(opened.endpoint, 'stratum+tcp://' + internet + ':' + info.port);
    assert.deepEqual(bound, [lan, '0.0.0.0']);
    assert.equal(node.api.server.address().address, local);
    assert.equal(node.stratum.acceptClient, undefined);
  } finally { await app.close(); }
  // Mock only the network adapter during restore so no public socket opens.
  const second = await start({ bind: async (stratum, host) => { bound.push(host); stratum.host = host; } });
  try {
    assert.deepEqual(bound, [lan, '0.0.0.0', '0.0.0.0']);
    assert.equal(second.info.mode, 'public');
    assert.notEqual(second.info.token, info.token);
    assert.equal((await second.post({ mode: 'local' }, { 'x-hashstash-token': info.token })).status, 403);
  } finally { await second.close(); }
  const moved = await start({ networkInterfaces: () => ({}) });
  try {
    assert.equal(moved.info.mode, 'local');
    assert.match(moved.info.warning, /could not be restored/);
    assert.equal(moved.info.lanAddress, '');
    assert.equal(moved.node.stratum.host, local);
    assert.equal((await moved.post({ mode: 'local' })).status, 200);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), { mode: 'local' });
  } finally { await moved.close(); }
});

test('failed listener and settings writes roll back to the original live endpoint', async (t) => {
  const { node, post, close, file, endpoint } = await setup(t);
  try {
    const bound = [];
    simulateAdapter(t, node.stratum, (ip) => {
      bound.push(ip);
      if (ip === lan) throw new Error('adapter gone');
    });
    assert.equal((await post({ mode: 'lan', lanAddress: lan })).status, 409);
    assert.equal(fs.existsSync(file), false);
    fs.mkdirSync(file); // the final rename will fail
    assert.equal((await post({ mode: 'public', publicAddress: internet })).status, 409);
    assert.deepEqual(bound, [lan, local, '0.0.0.0', local]);
    const info = await (await fetch(endpoint)).json();
    assert.equal(info.mode, 'local');
    assert.equal(info.listening, true);
    assert.equal(node.stratum.host, local);
    assert.equal(node.stratum.acceptClient(internet), false);
  } finally { await close(); }
});

test('active workers require confirmation, and stop replies before releasing the data directory', async (t) => {
  const done = Promise.withResolvers();
  const { node, post, close, start } = await setup(t, { onStop: (err) => err ? done.reject(err) : done.resolve() });
  try {
    t.mock.method(node.stratum, 'miners', () => [{}]);
    const conflict = await post({ mode: 'lan', lanAddress: lan });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).workers, 1);
    assert.equal((await post({}, undefined, '/stop')).status, 409);
    assert.deepEqual(await (await post({ disconnect: true }, undefined, '/stop')).json(), { stopping: true });
    await done.promise;
  } finally { await close(); }
  const reopened = await start();
  await reopened.close();
});
