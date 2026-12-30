import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chainId, checkDirectory } from '../deploy/monitor.mjs';
import { verifyRecovery } from '../scripts/verify-recovery.js';
import { ApiServer } from '../src/api.js';
import { Chain } from '../src/chain.js';
import { keyFromSeed } from '../src/keys.js';
import { mineBlock } from '../src/mining.js';
import { getPublicParams } from '../src/params.js';
import { signTx } from '../src/tx.js';
import { scaled } from '../test-support/scaled.js';

function directory(t, params) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-snapshot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  checkDirectory(dir, chainId(params), true);
  return dir;
}

function snapshot(chain) {
  const { chainId, height, tip, stateRoot, mempool } = new ApiServer({ chain, webDir: null }).status();
  return { chainId, height, tip, stateRoot, mempool };
}

test('offline recovery command verifies the public chain at genesis and needs blocks.dat', (t) => {
  const params = getPublicParams();
  const dir = directory(t, params);
  const chain = new Chain({ params });
  const status = snapshot(chain);
  chain.close();
  assert.equal(status.chainId, '14b0494accd70ed8d73b1d6e9ccad8d25af489bdc63902f1990455c19fa9f880');
  assert.equal(status.stateRoot, 'e8ab18904140f8302981ec4cc2943d263fe65a25814ccdf6b762c5cd3998bea9');
  const file = path.join(dir, 'status.json');
  fs.writeFileSync(file, JSON.stringify(status));
  assert.throws(() => verifyRecovery(dir, status), /blocks\.dat/);
  fs.writeFileSync(path.join(dir, 'blocks.dat'), '');
  const script = fileURLToPath(new URL('../scripts/verify-recovery.js', import.meta.url));
  const out = execFileSync(process.execPath, [script, dir, file], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out), { ...status, pendingIds: [] });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['blocks.dat', 'chain-id', 'status.json']);
  assert.throws(() => verifyRecovery(dir, { ...status, chainId: 'ABCD' }), /different chain/);
  fs.writeFileSync(path.join(dir, 'chain-id'), 'ABCD');
  assert.throws(() => verifyRecovery(dir, status), /chain ID/);
});

test('a separate restore replays history without ledger caches and recovers dependent payments in order', (t) => {
  const params = scaled({ initialBits: 0x2000ffff, minFee: 0n });
  const dir = directory(t, params);
  const sender = keyFromSeed(Buffer.alloc(57, 1));
  const to = '22'.repeat(20);
  const chain = new Chain({ params, dataDir: dir, clock: () => params.genesisTime + 10000 });
  const mine = () => chain.addBlock(mineBlock(chain, { minerId: sender.id, time: chain.tip.time + params.targetSpacing }));
  const pay = (amount) => {
    const { nonce, born } = chain.pendingState().account(sender.id.toString('hex'));
    return chain.addTx(signTx({ type: 'transfer', to, amount, nonce, born, fee: 1n }, sender, chain.chainId));
  };
  let expected;
  try {
    mine();
    pay(20n);
    for (let i = 0; i < 64; i++) mine();
    assert.equal(chain.state.account(to).hashes, 20n);
    const pendingIds = [pay(11n), pay(7n)];
    expected = { ...snapshot(chain), pendingIds };
  } finally {
    chain.close();
  }

  const backup = directory(t, params);
  const pending = path.join(backup, 'pending.dat');
  const blocks = path.join(backup, 'blocks.dat');
  fs.copyFileSync(path.join(dir, 'blocks.dat'), blocks);
  assert.throws(() => verifyRecovery(backup, expected, params), /restored mempool/);
  fs.copyFileSync(path.join(dir, 'pending.dat'), pending);
  assert.deepEqual(verifyRecovery(backup, expected, params), expected);
  assert.throws(() => verifyRecovery(backup, { ...expected, pendingIds: expected.pendingIds.toReversed() }, params), /reference queue/);
  assert.deepEqual(fs.readdirSync(backup).sort(), ['blocks.dat', 'chain-id', 'pending.dat']);
  for (const field of ['tip', 'height', 'stateRoot']) {
    assert.throws(() => verifyRecovery(backup, { ...expected, [field]: null }, params), new RegExp('restored ' + field));
  }

  // A normal startup trims a partial record. A restore check must report it
  // and keep the original bytes intact for the operator.
  fs.appendFileSync(pending, Buffer.from([1, 2]));
  const torn = fs.readFileSync(pending);
  assert.throws(() => verifyRecovery(backup, expected, params), /pending\.dat/);
  assert.deepEqual(fs.readFileSync(pending), torn);
  fs.appendFileSync(blocks, fs.readFileSync(blocks).subarray(0, 2));
  const partial = fs.readFileSync(blocks);
  assert.throws(() => verifyRecovery(backup, expected, params), /blocks\.dat/);
  assert.deepEqual(fs.readFileSync(blocks), partial);
});
