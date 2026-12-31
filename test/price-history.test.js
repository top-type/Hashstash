import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { ApiServer } from '../src/api.js';
import { Chain } from '../src/chain.js';
import { keyFromSeed } from '../src/keys.js';
import { LEDGER_EVERY } from '../src/ledgerfile.js';
import { mineBlock } from '../src/mining.js';
import { displayHash } from '../src/pow.js';
import { signTx } from '../src/tx.js';
import { toHex } from '../src/util.js';
import { scaled } from '../test-support/scaled.js';
import { verifyLeaves } from '../web/lib/stateproof.js';

const params = scaled({ initialBits: 0x2000ffff, minFee: 0n });
const alice = keyFromSeed(Buffer.alloc(57, 7)), bob = keyFromSeed(Buffer.alloc(57, 8));
const open = (dataDir, profile = params) => new Chain({ params: profile, dataDir, clock: () => profile.genesisTime + 100_000 });
const read = (api, heights) => api.priceHistory(new URLSearchParams({ heights: heights.join(',') }));

async function ready(api) {
  for (let n = 0; api.prices.task && n < 2000; n++) await tick();
  assert.ok(!api.prices.task);
  assert.equal(api.prices.rows.length, api.chain.tip.height);
}

function storage(t, profile = params) {
  const dir = mkdtempSync(join(tmpdir(), 'hashstash-prices-'));
  let chain, api;
  async function stop() {
    await api?.close();
    chain?.close();
    chain = api = null;
  }
  t.after(async () => {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    file: join(dir, 'price-history.dat'), stop,
    open() {
      assert.ok(!chain);
      chain = open(dir, profile);
      api = new ApiServer({ chain });
      return { chain, api };
    },
  };
}

function step(chain, miner = alice) {
  const raw = mineBlock(chain, { minerId: miner.id, time: chain.tip.time + params.targetSpacing });
  chain.addBlock(raw);
  return raw;
}

function buy(chain, amount) {
  const { born, nonce } = chain.state.account(toHex(alice.id));
  chain.addTx(signTx({ type: 'swap', market: 'spot', side: 'buy', amount, minOut: 1n,
    expiry: chain.tip.height + 1, born, nonce, fee: 0n }, alice, chain.chainId));
  step(chain);
}

function curve(chain, proof, height) {
  const entry = chain.index[height];
  const tip = { height, hash: displayHash(entry.hash), header: toHex(chain.headerOf(entry)) };
  assert.deepEqual(Object.keys(proof.leaves), ['g']);
  return verifyLeaves(proof, tip, ['g']).get('g').curve;
}

test('price history returns only verified totals, in request order, over the public API', async t => {
  const chain = open(), api = new ApiServer({ chain });
  t.after(async () => { await api.close(); chain.close(); });
  step(chain);
  buy(chain, 100n);
  buy(chain, 50n);
  const port = await api.listen();
  await ready(api);
  const get = query => fetch(`http://127.0.0.1:${port}/api/pricehistory?heights=${query}`);
  const result = await get('2,1,3');
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('access-control-allow-origin'), '*');
  const { proofs } = await result.json();
  assert.deepEqual(proofs.map((p, i) => curve(chain, p, [2, 1, 3][i]).spot.reserve), [100n, 0n, 150n]);
  assert.deepEqual(proofs[2], api.stateProof(new URLSearchParams('keys=g')));
  for (const query of ['', '0', '1,', '1,1', '1&heights=2', '01', '1.5', '-2', '2e0', '4']) {
    assert.equal((await get(query)).status, 400, query);
  }
});

test('a reorg invalidates old proofs and repairs the persisted branch before restart', async t => {
  const disk = storage(t), fork = open();
  const { chain, api } = disk.open();
  t.after(() => fork.close());
  fork.receive(step(chain));
  buy(chain, 50n);
  api.prices.start();
  await ready(api);
  const old = read(api, [2]).proofs[0];
  assert.equal(curve(chain, old, 2).spot.reserve, 50n);
  chain.receive(step(fork, bob));
  chain.receive(step(fork, bob));
  assert.equal(chain.tip.hex, fork.tip.hex);
  const current = read(api, [2]).proofs[0];
  assert.notEqual(old.blockHash, current.blockHash);
  assert.equal(curve(chain, current, 2).spot.reserve, 0n);
  assert.throws(() => curve(chain, old, 2));
  await ready(api);
  await disk.stop();
  const again = disk.open();
  const replay = t.mock.method(again.chain, 'run');
  again.api.prices.start();
  await ready(again.api);
  assert.deepEqual(read(again.api, [2]).proofs[0], current);
  assert.equal(replay.mock.callCount(), 0);
});

test('a restarted node backfills old prices off the request path once, then serves cached proofs', async t => {
  const disk = storage(t);
  let { chain, api } = disk.open();
  step(chain);
  buy(chain, 75n);
  while (chain.tip.height < LEDGER_EVERY) step(chain);
  buy(chain, 25n);
  await disk.stop();
  assert.equal(existsSync(disk.file), false, 'a status-only API does not create an index');
  ({ chain, api } = disk.open());
  const run = t.mock.method(chain, 'run');
  const heights = [1, 2, LEDGER_EVERY, LEDGER_EVERY + 1];
  assert.throws(() => read(api, heights), { status: 503 });
  assert.throws(() => read(api, [3]), { status: 503 });
  assert.equal(run.mock.callCount(), 0);
  await ready(api);
  const { proofs } = read(api, heights);
  assert.deepEqual(proofs.map((p, i) => curve(chain, p, heights[i]).spot.reserve), [0n, 75n, 75n, 100n]);
  const count = run.mock.callCount();
  assert.ok(count > 0 && count < chain.tip.height);
  assert.equal(curve(chain, read(api, [3]).proofs[0], 3).spot.reserve, 75n);
  assert.equal(run.mock.callCount(), count);
  await disk.stop();
  ({ chain, api } = disk.open());
  const replay = t.mock.method(chain, 'run');
  api.prices.start();
  await ready(api);
  assert.deepEqual(read(api, heights), { proofs });
  assert.equal(replay.mock.callCount(), 0, 'a healthy index skips historical replay');
  buy(chain, 10n);
  await ready(api);
  assert.equal(curve(chain, read(api, [chain.tip.height]).proofs[0], chain.tip.height).spot.reserve, 110n);
  assert.equal(replay.mock.callCount(), 1, 'a new block is executed once by the chain only');
});

test('all heights remain available after 1440 blocks, page size is bounded and shutdown cancels replay', async t => {
  const chain = new Chain({ params: scaled({ initialBits: 0x207fffff }), clock: () => params.genesisTime + 100_000 });
  const api = new ApiServer({ chain });
  t.after(() => chain.close());
  while (chain.tip.height < 1440) step(chain);
  const heights = Array.from({ length: 120 }, (_, i) => 1 + 12 * i);
  assert.throws(() => read(api, [...heights, 1440]), { status: 400 });
  assert.throws(() => read(api, heights), { status: 503 });
  await ready(api);
  assert.deepEqual(read(api, heights).proofs.map(p => p.asOfBlock), heights);
  step(chain);
  await ready(api);
  for (const h of [1, 2, 1441]) curve(chain, read(api, [h]).proofs[0], h);
  await api.close();
  const cold = new ApiServer({ chain });
  assert.throws(() => read(cold, [2]), { status: 503 });
  await cold.close();
  await tick();
  assert.equal(cold.prices.task, null);
  assert.equal(cold.prices.rows.length, 0);
});

test('an interrupted disk build retains its prefix and serves the whole chain without the transaction index', async t => {
  const disk = storage(t, scaled({ initialBits: 0x207fffff }));
  let { chain, api } = disk.open();
  while (chain.tip.height < 1450) step(chain);
  assert.equal(api.fullIndex, null);
  api.prices.start();
  await tick();
  assert.ok(api.prices.rows.length > 0 && api.prices.rows.length < chain.tip.height);
  const prefix = readFileSync(disk.file);
  await disk.stop();
  ({ chain, api } = disk.open());
  api.prices.start();
  await ready(api);
  assert.deepEqual(readFileSync(disk.file).subarray(0, prefix.length), prefix);
  const expected = read(api, [1, 3, 1450]);
  await disk.stop();
  ({ chain, api } = disk.open());
  const run = t.mock.method(chain, 'run');
  api.prices.start();
  await ready(api);
  assert.deepEqual(read(api, [1, 3, 1450]), expected);
  curve(chain, expected.proofs[0], 1);
  assert.equal(run.mock.callCount(), 0);
});

test('oversized totals proofs stay out of the cache without triggering repeated requests for the same block', async t => {
  const chain = open(), api = new ApiServer({ chain });
  t.after(async () => { await api.close(); chain.close(); });
  step(chain);
  const prove = t.mock.method(api, 'proofPage', () => ({ value: 'ab'.repeat(20_000) }));
  assert.throws(() => read(api, [1]), { status: 503 });
  await ready(api);
  assert.throws(() => read(api, [1]), { status: 503 });
  assert.equal(prove.mock.callCount(), 1);
  assert.ok(!api.prices.task);
});

test('a torn suffix resumes at a checkpoint and a damaged row triggers repair off the read path', async t => {
  const disk = storage(t);
  let { chain, api } = disk.open();
  const last = LEDGER_EVERY * 2 + 1;
  while (chain.tip.height < last) step(chain);
  api.prices.start();
  await ready(api);
  const expected = read(api, [1, LEDGER_EVERY, last]);
  const prefix = api.prices.rows[LEDGER_EVERY - 1];
  await disk.stop();
  truncateSync(disk.file, prefix + 2);
  ({ chain, api } = disk.open());
  const replay = t.mock.method(chain, 'run');
  api.prices.start();
  await ready(api);
  assert.deepEqual(read(api, [1, LEDGER_EVERY, last]), expected);
  assert.equal(replay.mock.calls[0].arguments[1].height, LEDGER_EVERY + 1);
  await disk.stop();
  ({ chain, api } = disk.open());
  api.prices.start();
  await ready(api);
  const bytes = readFileSync(disk.file);
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(disk.file, bytes);
  assert.throws(() => read(api, [last]), { status: 503 });
  await ready(api);
  assert.deepEqual(read(api, [1, LEDGER_EVERY, last]), expected);
});

test('unrecognized files are untouched and a storage error never interrupts the chain', async t => {
  const disk = storage(t);
  const { chain, api } = disk.open();
  writeFileSync(disk.file, 'not a price index');
  api.prices.start();
  assert.equal(api.prices.failed, true);
  step(chain);
  assert.equal(curve(chain, read(api, [1]).proofs[0], 1).spot.supply, 0n);
  assert.equal(readFileSync(disk.file, 'utf8'), 'not a price index');
});

test('failure writing a proof stops the index but leaves the node and recent state readable', async t => {
  const disk = storage(t);
  const { chain, api } = disk.open();
  api.prices.start();
  t.mock.method(api.prices.file, 'append', () => { throw new Error('disk full'); });
  step(chain);
  await tick();
  assert.equal(api.prices.failed, true);
  buy(chain, 25n);
  assert.equal(curve(chain, read(api, [2]).proofs[0], 2).spot.reserve, 25n);
  assert.equal(api.status().height, 2);
});
