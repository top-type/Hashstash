import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createDesktop, desktopInterfaces, privateIPv4 } from '../src/desktop.js';
import { startNode } from '../src/node.js';

const opts = { apiPort: 0, stratumPort: 0, p2pPort: 0, peers: [] };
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

test('desktop footer shows the installed version beside the chain ID', async (t) => {
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const { url, close } = await setup(t);
  try {
    const html = await (await fetch(url)).text();
    const footer = html.match(/<footer>([\s\S]*?)<\/footer>/)?.[1];
    assert.equal(footer?.match(/Full node v([\d.]+)<\/span>\s*<span id="chain">/)?.[1], version);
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
    assert.match(await index.text(), /<html lang="en" data-desktop>/);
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
    assert.doesNotMatch(await (await fetch(base)).text(), /data-desktop|Full node v\d/);
  } finally { await cli.close(); }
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
