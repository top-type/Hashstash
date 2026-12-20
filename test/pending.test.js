import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Chain } from '../src/chain.js';
import { keyFromSeed } from '../src/keys.js';
import { mineBlock } from '../src/mining.js';
import { signTx } from '../src/tx.js';
import { scaled } from '../test-support/scaled.js';

const params = scaled({ initialBits: 0x2000ffff, targetSpacing: 60, minFee: 0n, rentDivisor: 0 });
const alice = keyFromSeed(Buffer.alloc(57, 1));
const bob = keyFromSeed(Buffer.alloc(57, 2));
const recipient = bob.id.toString('hex');

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-pending-'));
  const file = path.join(dataDir, 'pending.dat');
  const lines = [];
  const open = () => new Chain({ params, dataDir, clock: () => params.genesisTime + 10000, log: (line) => lines.push(line) });
  let active = open();
  t.after(() => {
    active.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const restart = () => {
    active.close();
    active = open();
    return active;
  };
  const first = mine(active);
  return { chain: active, restart, file, lines, first };
}

function mine(chain, miner = alice) {
  const raw = mineBlock(chain, { minerId: miner.id, time: chain.tip.time + params.targetSpacing });
  chain.addBlock(raw);
  return raw;
}

function payment(chain, amount = 20n) {
  const { nonce, born } = chain.pendingState().account(alice.id.toString('hex'));
  return signTx({ type: 'transfer', fee: 1n, amount, nonce, born, to: recipient }, alice, chain.chainId);
}

test('pending local and peer transactions survive in nonce order and confirm exactly once', (t) => {
  const { chain, restart, file } = fixture(t);
  const first = payment(chain);
  const a = chain.addTx(first, { source: 'peer' });
  const b = chain.addTx(payment(chain, 17n));
  const bytes = fs.readFileSync(file); // already saved before close
  const next = restart();
  assert.deepEqual(next.mempool.map((x) => x.idHex), [a, b]);
  assert.equal(next.pendingState().account(recipient).hashes, 37n);
  assert.equal(next.mempoolBytes, bytes.length - 8);
  assert.throws(() => next.addTx(first), /already waiting/);
  mine(next);
  assert.equal(fs.existsSync(file), false);
  // Simulate interruption after the block was stored but before queue compaction.
  fs.writeFileSync(file, bytes);
  const recovered = restart();
  assert.equal(recovered.state.account(recipient).hashes, 37n);
  assert.equal(recovered.mempool.length, 0);
  assert.equal(fs.existsSync(file), false);
});

test('recovery checks complete records and repairs a torn tail before appending', (t) => {
  const { chain, restart, file, lines } = fixture(t);
  const id = chain.addTx(payment(chain));
  const clean = fs.readFileSync(file);
  const invalid = Buffer.from(clean);
  invalid[invalid.length - 1] ^= 1;
  fs.writeFileSync(file, Buffer.concat([invalid, clean, clean, clean.subarray(0, -1)]));
  const next = restart();
  assert.deepEqual(next.mempool.map((x) => x.idHex), [id]);
  assert.deepEqual(fs.readFileSync(file), clean);
  assert.ok(lines.some((line) => line.includes('2 stale or invalid')));
  const other = next.addTx(payment(next));
  assert.deepEqual(restart().mempool.map((x) => x.idHex), [id, other]);
});

test('a failed append cannot relay a payment or advance the sender nonce', (t) => {
  const { chain, file, restart } = fixture(t);
  const raw = payment(chain);
  let relayed = 0;
  chain.on('tx', () => relayed++);
  fs.mkdirSync(file);
  assert.throws(() => chain.addTx(raw), { code: 'pending-storage' });
  assert.equal(chain.mempool.length, 0);
  assert.equal(chain.mempoolBytes, 0);
  assert.equal(relayed, 0);
  fs.rmdirSync(file);
  const id = chain.addTx(raw);
  assert.equal(relayed, 1);
  assert.deepEqual(restart().mempool.map((x) => x.idHex), [id]);
});

test('an interrupted append restores the previous file, even when the write reached disk', (t) => {
  const { chain, restart, file } = fixture(t);
  const id = chain.addTx(payment(chain));
  const saved = fs.readFileSync(file);
  const append = fs.appendFileSync;
  const write = t.mock.method(fs, 'appendFileSync', (...args) => {
    append(...args);
    throw new Error('flush failed');
  });
  assert.throws(() => chain.addTx(payment(chain)), { code: 'pending-storage' });
  write.mock.restore();
  assert.deepEqual(fs.readFileSync(file), saved);
  assert.deepEqual(restart().mempool.map((x) => x.idHex), [id]);
});

test('a failed compaction cannot undo a block and is retried before the next append', (t) => {
  const { chain, restart, file } = fixture(t);
  chain.addTx(payment(chain));
  const remove = fs.rmSync;
  const faulty = t.mock.method(fs, 'rmSync', (name, options) => {
    if (name === file) throw new Error('file busy');
    return remove(name, options);
  });
  mine(chain);
  faulty.mock.restore();
  assert.ok(fs.existsSync(file));
  assert.equal(chain.mempool.length, 0);
  const next = chain.addTx(payment(chain));
  assert.equal(fs.statSync(file).size, chain.mempoolBytes + 4);
  assert.deepEqual(restart().mempool.map((x) => x.idHex), [next]);
});

test('a reorg can replace a queued transaction without changing queue length', (t) => {
  const { chain, restart, first } = fixture(t);
  const fork = new Chain({ params, clock: () => params.genesisTime + 10000 });
  fork.addBlock(first);
  const a = chain.addTx(payment(chain, 25n));
  mine(chain);
  // On this branch Alice can spend another block reward. Without that reward
  // the second payment is too large and only the first one belongs in the queue.
  chain.addTx(payment(chain, 300n));
  chain.receive(mine(fork, bob));
  chain.receive(mine(fork, bob));
  assert.deepEqual(chain.mempool.map((x) => x.idHex), [a]);
  assert.deepEqual(restart().mempool.map((x) => x.idHex), [a]);
});
