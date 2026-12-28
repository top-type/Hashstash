import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chainId } from '../deploy/monitor.mjs';
import { getCurveParams, getLaunchParams } from '../src/params.js';
import { prepareRelease } from '../scripts/prepare-release.mjs';

const cli = fileURLToPath(new URL('../deploy/monitor.mjs', import.meta.url));
const monitor = (...args) => execFileSync(process.execPath, [cli, ...args], {
  encoding: 'utf8', windowsHide: true, stdio: 'pipe',
}).trim();

test('rehearsal monitoring is opt-in and cannot initialize production data', () => {
  const launch = chainId(getLaunchParams());
  assert.equal(monitor('id'), chainId());
  assert.equal(monitor('--launch', 'id'), launch);
  assert.notEqual(launch, chainId());
  assert.notEqual(launch, chainId(getCurveParams()));
  assert.throws(() => monitor('--launch', 'init'), /read-only/);
  assert.throws(() => monitor('--launch', 'preflight', chainId()), /installed release is for/);
});

test('a rehearsal folder cannot provide desktop apps for release signing', t => {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-rehearsal-'));
  t.after(() => fs.rmSync(stage, { force: true, recursive: true }));
  fs.writeFileSync(path.join(stage, 'REHEARSAL.txt'), 'Unsigned');
  const output = path.join(stage, 'signing-kit');
  assert.throws(() => prepareRelease(output, () => assert.fail('unexpected Git access'), stage), /rehearsal packages/);
  assert.equal(fs.existsSync(output), false);
});
