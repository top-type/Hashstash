import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { displayHash, hashHeader, parseHeader } from '../src/pow.js';
import { MAINNET } from '../web/lib/headers.js';

const bitcoin = '0020fa26842725ee3be73fcd2680f099bce51c17231260940da801000000000000000000355a274fa21091cc320444effed98e8b8bb1dc1354d0c30bd13d8b563b1baf6326b02d6b0917021773582b4d';
const successor = '0040c43f20090bb35516a03cd73ecda1dc588aa853bf007e10310000000000000000000014415c261d8ea4faeb949f27a2658827a96ad4429e275b41a648f31082b3e7eecbb12d6b09170217354e11c3';

test('curve genesis rehearsal uses the exact anchor and checks the immediate successor', () => {
  const deriveCurve = fileURLToPath(new URL('../scripts/derive-curve-genesis.mjs', import.meta.url));
  const run = (...args) => execFileSync(process.execPath, [deriveCurve, ...args], { stdio: 'pipe' });
  // Reuse historical headers as fixtures only.
  const record = JSON.parse(run('981486', bitcoin, successor));
  assert.equal(record.genesisTime, parseHeader(Buffer.from(bitcoin, 'hex')).time);
  assert.equal(record.genesisMessage, 'Hashstash v0.4.0 / curve / Bitcoin block 981486 / 0000000000000000000031107e00bf53a88a58dca1cd3ed73ca01655b30b0920');
  assert.equal(record.successor, displayHash(hashHeader(Buffer.from(successor, 'hex'))));
  assert.notEqual(record.chainId, MAINNET.chainId);
  assert.throws(() => run('981486', bitcoin, bitcoin), /immediate successor/);
  assert.throws(() => run('981486', '00' + bitcoin.slice(2, -2) + 'ff', successor), /proof of work/);
  assert.throws(() => run('981486', bitcoin), /Usage/);
});
