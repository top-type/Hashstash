// No services or network required. Exercise the real status shape and inject
// timestamps and connection failures rather than changing the system clock.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ApiServer } from '../src/api.js';
import { Chain } from '../src/chain.js';
import { getPublicParams } from '../src/params.js';
import { chainId, checkDirectory, checkIdentity, monitor, thresholds } from '../deploy/monitor.mjs';

const params = getPublicParams();
const id = chainId();
const now = params.genesisTime + 3600;
const status = new ApiServer({ chain: new Chain({ params }), webDir: null }).status();
const live = { ...status, height: 1, tipTime: now - 30, mining: { hashrate: 1000 } };

test('preflight accepts an empty launch chain and rejects a different checkout or malformed response', () => {
  checkIdentity(status, id);
  const other = chainId({ ...params, genesisMessage: params.genesisMessage + ' (previous network)' });
  assert.throws(() => checkIdentity(status, other), /wrong chain/);
  assert.throws(() => checkIdentity({ ...status, tip: other }, id), /invalid chain tip/);
  assert.throws(() => checkIdentity({ chainId: id }, id), /invalid chain tip/);
});

test('launch directories are only initialized while empty and never reassigned', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-monitor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'blocks.dat');
  fs.writeFileSync(file, 'prior chain');
  assert.throws(() => checkDirectory(dir, id, true), /chain ID/);
  assert.deepEqual(fs.readdirSync(dir), ['blocks.dat']);
  assert.equal(fs.readFileSync(file, 'utf8'), 'prior chain');
  fs.unlinkSync(file);
  assert.throws(() => checkDirectory(dir, id), /chain ID/);
  checkDirectory(dir, id, true);
  fs.writeFileSync(file, 'current chain');
  checkDirectory(dir, id);
  checkDirectory(dir, id, true);
  assert.throws(() => checkDirectory(dir, 'a'.repeat(64), true), /chain ID/);
  assert.equal(fs.readFileSync(path.join(dir, 'chain-id'), 'utf8').trim(), id);
  assert.equal(fs.readFileSync(file, 'utf8'), 'current chain');
});

test('monitor defaults to solo unless bootstrap targets are configured', async () => {
  assert.deepEqual(thresholds({}), { peers: 0, age: 900, hashrate: 1, tls: 24 });
  const env = { HASHSTASH_PEERS: '--peer node.example:8443 --seed seed.example --seed other.example:8443' };
  assert.equal(thresholds(env).peers, 1);
  assert.equal(thresholds({ ...env, HASHSTASH_MIN_PEERS: '0' }).peers, 0);
  for (const value of ['--peer', '--peer host:0', '--seed host:65536', '--seed localhost', '--data old', '--peer a:1 --peer bad']) {
    assert.throws(() => thresholds({ HASHSTASH_PEERS: value }), /HASHSTASH_PEERS/);
  }
  for (const bad of ['-1', '', 'NaN', '0.1']) {
    assert.throws(() => thresholds({ HASHSTASH_MIN_HPS: bad }), /HASHSTASH_MIN_HPS/);
  }
  assert.deepEqual(await monitor(id, thresholds({}), now, () => live, () => now + 86401), []);
});

test('waiting for block one still checks peers and TLS, and never exempts a mined block', async () => {
  const limits = thresholds({ HASHSTASH_WAIT_FOR_FIRST_BLOCK: '1', HASHSTASH_MIN_PEERS: '1' });
  const check = (s) => monitor(id, limits, now, () => s, () => now + 86401);
  assert.throws(() => thresholds({ HASHSTASH_WAIT_FOR_FIRST_BLOCK: '2' }), /WAIT_FOR_FIRST_BLOCK/);
  assert.deepEqual(await check({ ...status, peers: 1 }), []);
  assert.match((await check({ ...status, peers: 0 }))[0], /peers/);
  const errors = await check({ ...status, height: 1, peers: 1, mining: { hashrate: 0 } });
  assert.match(errors[0], /stale tip/);
  assert.match(errors[1], /hashrate/);
  assert.equal((await monitor(id, thresholds({}), now, () => status, () => now + 86401)).length, 2);
});

test('a stopped tip, absent peer, low local hashrate and expiring TLS certificate all alert in the same run', async () => {
  const limits = thresholds({ HASHSTASH_MIN_PEERS: '1', HASHSTASH_MIN_HPS: '1001', HASHSTASH_MAX_TIP_AGE: '30' });
  const alerts = await monitor(id, limits, now, () => live, () => now + 86400);
  assert.equal(alerts.length, 4);
  assert.match(alerts[0], /stale tip/);
  assert.match(alerts[1], /peers/);
  assert.match(alerts[2], /hashrate/);
  assert.match(alerts[3], /TLS certificate expires/);
  const observer = thresholds({ HASHSTASH_MIN_HPS: '0', HASHSTASH_TLS_HOURS: '0' });
  assert.deepEqual(await monitor(id, observer, now, () => ({ ...live, mining: null }), () => assert.fail('TLS disabled')), []);
});

test('a broken API does not hide a separate TLS failure, and disabled thresholds still check the chain ID', async () => {
  const errors = await monitor(id, thresholds({}), now, () => { throw new Error('offline'); }, () => { throw new Error('expired'); });
  assert.deepEqual(errors, ['/status: offline', 'TLS: expired']);
  const limits = thresholds({ HASHSTASH_TLS_HOURS: '0', HASHSTASH_MAX_TIP_AGE: '0', HASHSTASH_MIN_HPS: '0' });
  const mismatch = await monitor(id, limits, now, () => ({ ...status, chainId: '' }));
  assert.match(mismatch[0], /wrong chain/);
});
