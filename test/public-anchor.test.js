import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PUBLIC_CHAIN_ID, PUBLIC_FINAL, PUBLIC_GENESIS } from '../src/public-genesis.js';
import { chainId } from '../deploy/monitor.mjs';

test('the public chain follows the published height and the two Bitcoin mainnet headers', () => {
  const anchor = '0020e62bcd405047dd5bdfed59afb66b41c23867c3f2cb003ad70000000000000000000042a9cf43f8a8acca316e37e8b763b09e5de3717cd1aa70997fccfadbd906fc5ce027326bda38021776597247';
  const successor = '00e0ff3f8460dcb26198945a32c4cf0f3a4b0d0f8dc33cadbfc600000000000000000000fa6d7f88688d1221fad6db1fd8c7f3eb89bc86e88dba2df52694fc936a1b30781c29326bda38021770a41f53';
  const script = fileURLToPath(new URL('../scripts/derive-curve-genesis.mjs', import.meta.url));
  const record = JSON.parse(execFileSync(process.execPath, [script, '981979', anchor, successor]));
  assert.equal(PUBLIC_FINAL, true);
  assert.equal(record.bitcoinHash, '00000000000000000000c6bfad3cc38d0f0d4b3a0fcfc4325a949861b2dc6084');
  assert.equal(record.successor, '000000000000000000000ed5f9552ca3df944e2f0d55222d51820164d60195e6');
  assert.deepEqual(PUBLIC_GENESIS, { genesisTime: record.genesisTime, genesisMessage: record.genesisMessage });
  assert.equal(PUBLIC_CHAIN_ID, record.chainId);
  assert.equal(chainId(), '83f9cab9f07aa6831a648b19fd80c0f3ec2e25296dc01d70f6728260eb2444f8');
  assert.equal(chainId(), PUBLIC_CHAIN_ID);
});
