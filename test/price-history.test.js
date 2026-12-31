import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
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
const open = dataDir => new Chain({ params, dataDir, clock: () => params.genesisTime + 100_000 });
const read = (api, heights) => api.priceHistory(new URLSearchParams({ heights: heights.join(',') }));

async function ready(api) {
  for (let n = 0; api.prices.task && n < 500; n++) await tick();
  assert.ok(!api.prices.task);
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

test('a reorg replaces old proofs at the same heights without restarting the API', async t => {
  const chain = open(), fork = open(), api = new ApiServer({ chain });
  t.after(async () => { await api.close(); chain.close(); fork.close(); });
  fork.receive(step(chain));
  buy(chain, 50n);
  const old = read(api, [2]).proofs[0];
  assert.equal(curve(chain, old, 2).spot.reserve, 50n);
  chain.receive(step(fork, bob));
  chain.receive(step(fork, bob));
  assert.equal(chain.tip.hex, fork.tip.hex);
  const current = read(api, [2]).proofs[0];
  assert.notEqual(old.blockHash, current.blockHash);
  assert.equal(curve(chain, current, 2).spot.reserve, 0n);
  assert.throws(() => curve(chain, old, 2));
});

test('a restarted node backfills old prices off the request path once, then serves cached proofs', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hashstash-prices-'));
  let chain = open(dir), api;
  t.after(async () => {
    await api?.close();
    chain.close();
    rmSync(dir, { recursive: true, force: true });
  });
  step(chain);
  buy(chain, 75n);
  while (chain.tip.height < LEDGER_EVERY) step(chain);
  buy(chain, 25n);
  chain.close();
  chain = open(dir);
  api = new ApiServer({ chain });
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
});

test('history pages are bounded by count and a rolling window, and a queued replay can be cancelled', async t => {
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
  assert.throws(() => read(api, [1]), { status: 400 });
  for (const h of [2, 1441]) curve(chain, read(api, [h]).proofs[0], h);
  await api.close();
  const cold = new ApiServer({ chain });
  assert.throws(() => read(cold, [2]), { status: 503 });
  await cold.close();
  await tick();
  assert.equal(cold.prices.task, null);
  assert.equal(cold.prices.rows.length, 0);
});

test('oversized totals proofs stay out of the cache without triggering repeated requests for the same block', async t => {
  const chain = open(), api = new ApiServer({ chain });
  t.after(async () => { await api.close(); chain.close(); });
  step(chain);
  const prove = t.mock.method(api, 'proofPage', () => ({ value: 'ab'.repeat(10_000) }));
  assert.throws(() => read(api, [1]), { status: 503 });
  assert.throws(() => read(api, [1]), { status: 503 });
  assert.equal(prove.mock.callCount(), 1);
  assert.ok(!api.prices.task);
});
