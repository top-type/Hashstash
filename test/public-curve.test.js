// Drive the real default CLI with temporary data and loopback listeners only.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { genesis } from '../src/block.js';
import { startNode } from '../src/node.js';
import { CURVE_DIR, LAUNCH_DIR, LEGACY_DIR, NETWORK_DIR, PUBLIC_PEERS, PUBLIC_WALLET, defaultPeers,
  getCurveParams, getLaunchParams, getParams, getPublicParams } from '../src/params.js';
import { displayHash } from '../src/pow.js';
import { PUBLIC_FINAL, PUBLIC_GENESIS } from '../src/public-genesis.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const exec = promisify(execFile);
const run = async (cwd, ...args) => (await exec(process.execPath, [cli, ...args], { cwd, timeout: 20000 })).stdout;
const id = params => displayHash(genesis(params).hash);
const params = getPublicParams();
const temps = t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-public-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 }));
  return folder;
};

test('public rules match rehearsal economics with distinct identity, data, keys and peer defaults', () => {
  assert.equal(params.publicCurve, true);
  assert.equal(params.launch, false);
  assert.equal(params.curve, true);
  assert.equal(params.genesisMessage, PUBLIC_GENESIS.genesisMessage);
  assert.equal(params.genesisTime, PUBLIC_GENESIS.genesisTime);
  const other = [getParams(), getCurveParams(), getLaunchParams()];
  assert.equal(new Set([params, ...other].map(id)).size, 4);
  assert.equal(new Set([NETWORK_DIR, LEGACY_DIR, CURVE_DIR, LAUNCH_DIR]).size, 4);
  assert.equal(NETWORK_DIR, 'curve-main-v040');
  assert.equal(PUBLIC_WALLET, 'wallet-v040.json');
  const expected = getLaunchParams(PUBLIC_GENESIS);
  assert.deepEqual(params, { ...expected, launch: false, publicCurve: true });
  assert.deepEqual(defaultPeers(params), PUBLIC_FINAL ? PUBLIC_PEERS : []);
  assert.equal(PUBLIC_PEERS.length, 2);
  for (const isolated of other) assert.deepEqual(defaultPeers(isolated), []);
});

test('public CLI never chooses a test wallet, test data directory, legacy profile or rehearsal API', async t => {
  const cwd = temps(t);
  const help = await run(cwd, 'help');
  assert.match(help, /public curve network/);
  assert.match(help, /--no-stratum/);
  assert.match(help, /--no-peers/);
  assert.doesNotMatch(help, /--mint|--price|offer ID|bid ID/);
  assert.ok((await run(cwd, 'wallet', 'new')).includes(PUBLIC_WALLET));
  assert.deepEqual(fs.readdirSync(cwd), [PUBLIC_WALLET]);
  const address = (await run(cwd, 'address')).trim();
  assert.match(address, /^hash1/);
  for (const folder of [CURVE_DIR, LAUNCH_DIR, LEGACY_DIR]) {
    await assert.rejects(run(cwd, 'node', '--no-peers', '--no-stratum', '--data', 'data/' + folder), /separate curve data/);
  }
  for (const bad of ['--no-peers=false', '--no-stratum=true']) {
    await assert.rejects(run(cwd, 'node', bad), /does not take a value/);
  }
  for (const flag of ['--no-peers', '--no-stratum']) {
    await assert.rejects(run(cwd, 'help', '--data', flag), /--data needs a value/);
  }
  await assert.rejects(run(cwd, 'node', '--no-peers', '--peer', '127.0.0.1:8443'), /choose --no-peers/);
  for (const alternate of [getParams(), getLaunchParams()]) {
    const server = await startNode({ params: alternate, apiPort: 0, p2pPort: 0, noStratum: true });
    try {
      const api = 'http://127.0.0.1:' + server.api.port;
      await assert.rejects(run(cwd, 'status', '--api', api), /another chain/);
      await assert.rejects(run(cwd, 'balance', '--api', api), /another chain/);
    } finally { await server.close(); }
  }
});

async function server(cwd, stratumPort, peers) {
  const child = spawn(process.execPath, [cli, 'node', '--api-port', '0', '--p2p-port', '0',
    '--stratum-port', String(stratumPort), '--no-stratum', ...peers], {
    cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HASHSTASH_PUBLIC_STRATUM: 'invalid endpoint ignored while disabled' },
  });
  let output = '';
  child.stdout.on('data', bytes => { output += bytes; });
  child.stderr.on('data', bytes => { output += bytes; });
  const closed = once(child, 'close');
  const stop = async () => {
    if (child.exitCode === null) child.kill();
    await closed;
  };
  try {
    for (let i = 0; i < 400 && child.exitCode === null; i++) {
      if (output.includes('Node running.')) {
        assert.match(output, /Stratum +disabled/);
        assert.ok(output.includes(path.join(cwd, 'data', NETWORK_DIR)));
        const api = output.match(/API +(http:\/\/127\.0\.0\.1:\d+)/)[1];
        const p2p = output.match(/listening on (127\.0\.0\.1:\d+)/)[1];
        return { api, p2p, stop, status: async () => (await fetch(api + '/api/status')).json() };
      }
      await sleep(25);
    }
    assert.fail('Public CLI failed to start: ' + output);
  } catch (error) {
    await stop();
    throw error;
  }
}

test('two default nodes agree at genesis with P2P and HTTP active and no Stratum binding', async t => {
  const first = temps(t), second = temps(t);
  // Occupy the configured mining port to prove neither process tries to bind it.
  const guard = net.createServer(socket => socket.destroy());
  guard.listen(0, '127.0.0.1');
  await once(guard, 'listening');
  const port = guard.address().port;
  let a, b;
  try {
    a = await server(first, port, ['--no-peers']);
    b = await server(second, port, ['--peer', a.p2p]);
    for (let i = 0; i < 200 && (!(await a.status()).peers || !(await b.status()).peers); i++) await sleep(25);
    for (const node of [a, b]) {
      const status = await node.status();
      assert.equal(status.chainId, id(params));
      assert.equal(status.tip, status.chainId);
      assert.equal(status.profile, 'curve-main');
      assert.equal(status.desktop, false);
      assert.equal(status.peers, 1);
      assert.equal(status.mining, null);
      assert.equal(status.accounts, 0);
      assert.equal(status.height, 0);
      assert.equal(status.curve, null);
      assert.equal(status.nextBlock.curve, null);
      assert.equal(status.minimums.feePerByte, String(params.minFee));
      assert.equal(status.minimums.backing, String(BigInt(status.nextBlock.reward) / 100n));
      assert.deepEqual(await (await fetch(node.api + '/api/miners')).json(), []);
      assert.equal((await fetch(node.api + '/node')).status, 404);
      for (const route of ['/', '/index.html', '/light.html', '/cold.html']) {
        const file = route === '/cold.html' ? 'cold.html' : 'light.html';
        const response = await fetch(node.api + route);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('x-frame-options'), 'DENY');
        assert.equal(response.headers.has('content-security-policy'), false);
        const html = await response.text();
        assert.ok(html.includes(status.chainId), route + ' must pin the public genesis');
        assert.ok(html.includes('script-src \'sha256-'), route + ' must authenticate its own script');
        assert.ok(html === fs.readFileSync(new URL('../web/' + file, import.meta.url), 'utf8'), route + ' differs from download');
      }
    }
    assert.match(await run(first, 'status', '--api', b.api), /Stratum disabled/);
    await assert.rejects(run(first, '--launch', 'status', '--api', b.api), /another chain/);
  } finally {
    await Promise.all([a?.stop(), b?.stop()]);
    guard.close();
  }
});
