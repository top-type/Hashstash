import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Script } from 'node:vm';
import { genesis } from '../src/block.js';
import { createDesktop } from '../src/desktop.js';
import { startNode } from '../src/node.js';
import { getLaunchParams, getPublicParams, getCurveParams, curvePeer, LAUNCH_DIR, CURVE_DIR, NETWORK_DIR } from '../src/params.js';
import { displayHash } from '../src/pow.js';
import { CURVE_ID } from '../web/curve/network.js';

const production = getPublicParams(), cpu = getCurveParams(), params = getLaunchParams();
const id = p => displayHash(genesis(p).hash);
const opts = { params, apiPort: 0, p2pPort: 0, stratumPort: 0 };
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const exec = promisify(execFile);
const run = async (cwd, ...args) => (await exec(process.execPath, [cli, '--launch', ...args], { cwd, timeout: 20000 })).stdout;
const url = node => 'http://127.0.0.1:' + node.api.port;
function temp(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-launch-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

test('launch rehearsal keeps the production rates, with its own identity and curve governance', () => {
  assert.equal(params.curve, true);
  assert.equal(params.launch, true);
  assert.equal(cpu.launch, false);
  assert.equal(id(cpu), CURVE_ID);
  assert.equal(id(params), '8ee135c63834faf94c458ff8149f7f6992231fb4becff88ce339833ff1003a7a');
  assert.match(params.genesisMessage, /rehearsal.*anchor pending/);
  assert.equal(new Set([id(production), id(cpu), id(params)]).size, 3);
  assert.equal(new Set([NETWORK_DIR, CURVE_DIR, LAUNCH_DIR]).size, 3);
  assert.equal(CURVE_DIR, 'curve-local-v11');
  for (const field of ['initialBits', 'easiestBits', 'startDifficulty', 'minFee', 'apiPort',
    'p2pPort', 'stratumPort', 'targetSpacing', 'asertHalflife', 'maxBlockBytes']) {
    assert.equal(params[field], production[field], field);
  }
  assert.equal(params.minFee, 5_000_000_000_000n);
  assert.equal(params.curveStorage, 20_000_000_000_000_000n);
  assert.equal(params.curveBacking, 10000);
  assert.equal(params.curveMiners, 500000);
  assert.equal(params.curveRatio, 900000);
  assert.equal(params.curveLead, 21600);
  assert.equal(params.curveWindow, 86400);
  assert.equal(params.curveHalfLife, 21600);
  assert.equal(params.curveReverseHalfLife, 0);
  assert.equal(cpu.curveStorage, 4000n);
  assert.equal(cpu.minFee, 1n);
  assert.notEqual(id(getLaunchParams({ genesisMessage: 'another fixture' })), id(params));
});

test('launch CLI has separate key and data paths and rejects a public listener even for reads', async t => {
  const cwd = temp(t);
  assert.match(await run(cwd, 'help'), /launch rehearsal.*test balances only/);
  assert.match(await run(cwd, 'wallet', 'new'), /wallet-launch\.json/);
  assert.deepEqual(fs.readdirSync(cwd), ['wallet-launch.json']);
  await assert.rejects(run(cwd, '--curve', 'status'), /either --curve or --launch/);
  await assert.rejects(run(cwd, '--launch=true', 'status'), /does not take a value/);
  await assert.rejects(run(cwd, 'status', '--api', 'https://example.invalid:8442'), /private HTTP/);
  await assert.rejects(run(cwd, 'node', '--data', 'data/' + NETWORK_DIR), /separate curve data/);
  await assert.rejects(run(cwd, 'node', '--data', 'data/' + CURVE_DIR), /separate curve data/);
  const publicNode = await startNode({ ...opts, params: production, peers: [] });
  t.after(() => publicNode.close());
  await assert.rejects(run(cwd, 'status', '--api', url(publicNode)), /another chain/);
  await assert.rejects(run(cwd, 'balance', '--api', url(publicNode)), /another chain/);
  for (const file of ['launch/light.html', 'launch/signer.html', 'launch/cold.html']) assert.equal((await fetch(url(publicNode) + '/' + file)).status, 404);
});

test('launch node serves the staged wallets alone and requires explicit private peers', async t => {
  for (const address of ['192.168.1.12:8443', '172.16.0.11:8443', '10.2.3.4:8443', '[fd00::42]:8443']) {
    assert.equal(curvePeer(params, address), true);
    assert.equal(curvePeer(cpu, address), false);
  }
  for (const address of ['0.0.0.0:8443', '[::]:8443', '192.168.1.1:0', '172.32.1.2:8443', 'example.invalid:8443']) {
    assert.equal(curvePeer(params, address), false);
  }
  for (const bad of [{ seeds: ['example.invalid'] }, { peers: ['example.invalid:8443'] }, { p2pHost: '0.0.0.0' },
    { stratumHost: '::' }, { apiHost: '0.0.0.0' }, { publicStratum: '192.168.1.25:3333' }]) {
    await assert.rejects(startNode({ ...opts, ...bad }), /loopback or private/);
  }
  const node = await startNode(opts);
  t.after(() => node.close());
  for (const listener of [node.api, node.p2p, node.stratum]) assert.equal(listener.host, '127.0.0.1');
  assert.deepEqual(node.p2p.configuredPeers(), []);
  assert.deepEqual(node.p2p.seeds, []);
  const base = url(node);
  const statusResponse = await fetch(base + '/api/status', { headers: { Origin: 'null' } });
  assert.equal(statusResponse.headers.get('access-control-allow-origin'), '*');
  const info = await statusResponse.json();
  assert.equal(info.profile, 'launch-rehearsal');
  assert.equal(info.desktop, false);
  assert.equal(info.chainId, id(params));
  assert.equal(info.height, 0);
  assert.equal(info.nextBlock.reward, '34722261719285059');
  assert.equal(info.minimums.feePerByte, String(params.minFee));
  assert.equal(info.minimums.backing, String(BigInt(info.nextBlock.reward) / 100n));
  assert.match(await run(temp(t), 'status', '--api', base), /launch rehearsal/);
  const wallet = name => fs.readFileSync(new URL('../web/launch/' + name, import.meta.url));
  for (const route of ['/', '/index.html', '/light.html', '/signer.html', '/cold.html']) {
    const file = wallet(['/signer.html', '/cold.html'].includes(route) ? 'signer.html' : 'light.html');
    const r = await fetch(base + route);
    assert.equal(r.status, 200);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), file);
    assert.ok(file.includes(id(params)));
    const head = await fetch(base + route, { method: 'HEAD' });
    assert.equal(Number(head.headers.get('content-length')), file.length);
    assert.equal(await head.text(), '');
  }
  for (const route of ['/node', '/api/desktop', '/curve.html', '/app.js', '/curve-cold.html', '/launch/light.html']) {
    assert.equal((await fetch(base + route)).status, 404, route);
  }
  const second = await startNode({ ...opts, peers: ['127.0.0.1:' + node.p2p.port] });
  t.after(() => second.close());
  // Each end processes the other's hello on its own socket callback.
  for (let i = 0; i < 200 && (!second.p2p.ready().length || !node.p2p.ready().length); i++) await sleep(25);
  assert.equal(second.p2p.ready().length, 1);
  assert.equal(second.p2p.configuredPeers()[0].status, 'connected');
  assert.equal(node.p2p.ready().length, 1);
});

test('desktop rehearsal serves its wallet untouched and keeps node settings local', async t => {
  const dataDir = temp(t);
  const desktop = await createDesktop({ ...opts, dataDir });
  try {
    const { url } = desktop;
    assert.equal((await (await fetch(url + 'api/status')).json()).desktop, true);
    assert.equal(await (await fetch(url)).text(), fs.readFileSync(new URL('../web/launch/light.html', import.meta.url), 'utf8'));
    const panel = await fetch(url + 'node');
    assert.equal(panel.status, 200);
    const html = await panel.text();
    assert.match(html, /Open wallet/);
    const [, nonce, browser] = html.match(/<script nonce="([^"]+)">([\s\S]*?)<\/script>/);
    assert.ok(panel.headers.get('content-security-policy').includes("script-src 'nonce-" + nonce + "'"));
    new Script(browser);
    assert.equal((await fetch(url + 'node', { headers: { 'x-forwarded-host': 'example.invalid' } })).status, 404);
    const settings = await (await fetch(url + 'api/desktop/peers')).json();
    assert.deepEqual(settings.peers, []);
    assert.deepEqual(settings.defaults, []);
    const post = (path, body) => fetch(url + 'api/desktop' + path, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'X-Hashstash-Token': settings.token, origin: new URL(url).origin },
    });
    assert.equal((await post('/peers', { action: 'add', address: 'example.invalid:8443' })).status, 400);
    assert.equal((await post('', { mode: 'public' })).status, 400);
    assert.equal((await post('', { mode: 'local' })).status, 200);
    assert.equal(desktop.node.stratum.host, '127.0.0.1');
    assert.deepEqual(desktop.node.p2p.configuredPeers(), []);
  } finally { await desktop.close(); }
});
