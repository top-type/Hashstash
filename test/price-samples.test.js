import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { ApiServer } from '../src/api.js';
import { Chain } from '../src/chain.js';
import { keyFromSeed } from '../src/keys.js';
import { mineBlock } from '../src/mining.js';
import { displayHash } from '../src/pow.js';
import { signTx } from '../src/tx.js';
import { toHex } from '../src/util.js';
import { scaled } from '../test-support/scaled.js';
import { createPriceSampler, priceRange } from '../web/curve/price-samples.js';
import { LightWallet } from '../web/lib/light.js';
import { TipChanged } from '../web/lib/stateproof.js';

// Use a real light wallet and the same proof pages as the node's public API.
// The transport permits replacing individual responses without opening a port.
function fixture(t) {
  const params = scaled({ initialBits: 0x2000ffff, curveLead: 10, minFee: 0n });
  const miner = keyFromSeed(Buffer.alloc(57, 9));
  const chain = new Chain({ params });
  const api = new ApiServer({ chain });
  t.after(async () => { await api.close(); chain.close(); });
  const requests = [];
  const wallet = new LightWallet({
    params: { ...params, chainId: displayHash(chain.chainId) }, origins: ['local'], cache: false,
    transport(origin, path) {
      const [name, search] = path.split('?');
      const query = new URLSearchParams(search);
      if (name === 'status') return api.status();
      if (name === 'headers') return api.headers(query);
      if (name === 'stateproof') return api.stateProof(query);
      assert.equal(name, 'pricehistory');
      const heights = query.get('heights').split(',').map(Number);
      requests.push(heights);
      return structuredClone(api.priceHistory(query));
    },
  });
  function block(tx) {
    if (tx) {
      const { nonce, born } = chain.state.account(toHex(miner.id));
      chain.addTx(signTx({ nonce, born, fee: 0n, ...tx }, miner, chain.chainId));
    }
    chain.addBlock(mineBlock(chain, { minerId: miner.id, time: chain.tip.time + params.targetSpacing }));
  }
  async function ready() {
    api.prices.start();
    while (api.prices.task) await tick();
  }
  return { chain, wallet, block, requests, ready };
}

const buy = { type: 'swap', side: 'buy', market: 'spot', amount: 100n, minOut: 1n, expiry: 50 };

test('verified price history skips genesis, keeps empty blocks and distinguishes conditional prices', async t => {
  const { wallet, chain, block, requests } = fixture(t);
  const read = createPriceSampler();
  const genesis = await wallet.sync();
  assert.deepEqual(priceRange(genesis, 'all'), { first: 0, last: 0 });
  assert.deepEqual(priceRange(genesis, '1d'), { first: 0, last: 0 });
  assert.deepEqual(await read(genesis, 0, 0), []);
  block();
  block(buy);
  const { reserve, supply } = chain.state.curve.spot;
  const price = Number(reserve) * 1e6 / (Number(supply) * chain.state.curve.ratio);
  block({ type: 'propose', raise: 7n, burn: 7n, payments: [], backing: 4n, policy: {} });
  for (let i = 0; !chain.state.curve.round?.escrow && i < 10; i++) block();
  block();
  const view = await wallet.sync();
  const series = await read(view, 1, view.tip.height);
  assert.equal(series.length, view.tip.height);
  assert.deepEqual(series[0], { height: 1, time: chain.params.genesisTime + chain.params.targetSpacing,
    spot: null, pass: null, fail: null });
  assert.equal(series[1].spot, price);
  assert.equal(series[1].pass, null);
  assert.equal(series[1].fail, null);
  for (const point of series.slice(-2)) {
    assert.equal(point.spot, null);
    assert.ok(point.pass > 0 && point.pass < point.fail);
  }
  assert.equal(series.at(-1).time, view.tip.time);
  assert.deepEqual(await read(view, 1, view.tip.height), series);
  block();
  const next = await wallet.sync();
  assert.deepEqual((await read(next, 1, next.tip.height)).slice(0, -1), series);
  assert.deepEqual(requests, [series.slice(0, -1).map(p => p.height)]);
});

test('individual heights and historical subranges include both endpoints, never an unrelated tip', async t => {
  const { wallet, block, requests } = fixture(t);
  block();
  block(buy);
  block();
  block();
  const read = createPriceSampler(), view = await wallet.sync();
  assert.deepEqual(priceRange(view, '1w'), { first: 1, last: 4 });
  assert.deepEqual((await read(view, 4, 4)).map(p => p.height), [4]);
  assert.deepEqual(requests, []);
  const historical = await read(view, 2, 2);
  assert.deepEqual(historical.map(p => p.height), [2]);
  assert.ok(historical[0].spot > 0);
  const range = await read(view, 1, 3);
  assert.deepEqual(range.map(p => p.height), [1, 2, 3]);
  assert.deepEqual(range[1], historical[0]);
  assert.deepEqual(requests, [[2], [1, 3]]);
  for (const args of [[0, 1], [1.5, 3], [3, 2], [1, 5], [1, '3'], [1]]) {
    await assert.rejects(read(view, ...args), /Invalid history range/);
  }
});

test('wrong, incomplete or altered proofs cannot enter the cache or win over a valid peer', async t => {
  const { wallet, block, requests } = fixture(t);
  block();
  block(buy);
  block();
  const view = await wallet.sync(), good = view.peers[0], read = createPriceSampler();
  for (const corrupt of [p => p.pop(), p => p.reverse(), p => { p[1].leaves.g.value += '01'; }]) {
    view.peers = [{ request(path) {
      const data = good.request(path);
      corrupt(data.proofs);
      return data;
    } }];
    await assert.rejects(read(view, 1, 3), /Invalid price history|different block|Invalid state proof/);
  }
  view.peers.push(good);
  assert.ok((await read(view, 1, 3))[1].spot > 0);
  assert.deepEqual(requests, Array.from({ length: 5 }, () => [1, 2]));
});

test('reject a view that becomes stale during a read and never reuse prices by height alone', async t => {
  const a = fixture(t), b = fixture(t);
  for (const f of [a, b]) { f.block(); f.block(f === a ? buy : undefined); f.block(); }
  const read = createPriceSampler(), view = await a.wallet.sync();
  const peer = view.peers[0];
  const gate = Promise.withResolvers();
  view.peers = [{ request: async path => { await gate.promise; return peer.request(path); } }];
  const pending = read(view, 1, 3);
  a.block();
  const next = await a.wallet.sync();
  gate.resolve();
  await assert.rejects(pending, TipChanged);
  await assert.rejects(read(view, 1, 3), TipChanged);
  assert.throws(() => priceRange(view, 'all'), TipChanged);
  assert.ok((await read(next, 1, 4))[1].spot > 0);
  assert.equal((await read(await b.wallet.sync(), 1, 3))[1].spot, null);
});

test('All includes the exact first price between samples, reuses it and follows a replacement branch', async t => {
  const read = createPriceSampler();
  for (const open of [57, 59]) {
    const { wallet, block, requests, ready } = fixture(t);
    for (let h = 1; h <= 200; h++) block(h === open ? { ...buy, expiry: 210 } : null);
    await ready();
    const view = await wallet.sync();
    const points = await read(view, 1, 200);
    assert.equal(points[0].height, 1);
    assert.equal(points.at(-1).height, 200);
    const price = points.find(p => p.spot);
    assert.equal(price.height, open);
    assert.deepEqual(points.filter(p => p.height === open), [price]);
    assert.deepEqual(await read(view, open, open), [price]);
    assert.equal(requests.length, 2);
    assert.ok(requests[1].every(h => h <= open && h % 2));
    block();
    assert.equal((await read(await wallet.sync(), 1, 201)).find(p => p.spot).height, open);
    assert.equal(requests.length, 2);
  }
});

test('a single priced block between empty samples survives full redemption, even beyond the first proof page', async t => {
  const { wallet, block, requests, ready, chain } = fixture(t);
  for (let h = 1; h < 153; h++) block();
  block({ ...buy, expiry: 160 });
  block({ ...buy, side: 'sell', amount: chain.state.curve.spot.supply, expiry: 160 });
  while (chain.tip.height < 200) block();
  await ready();
  const read = createPriceSampler(), view = await wallet.sync();
  const points = await read(view, 1, 200);
  assert.deepEqual(points.filter(p => p.spot).map(p => p.height), [153]);
  assert.equal(requests.length, 3);
  assert.ok(requests.every(h => h.length <= 120));
  assert.deepEqual((await read(view, 25, 199)).filter(p => p.spot).map(p => p.height), [153]);
  assert.ok((await read(view, 1, 150)).every(p => p.spot === null));
});

test('an unverified opening price cannot be added to an otherwise valid chart', async t => {
  const { wallet, block, ready } = fixture(t);
  for (let h = 1; h <= 140; h++) block(h === 3 ? buy : null);
  await ready();
  const read = createPriceSampler(), view = await wallet.sync(), good = view.peers[0];
  view.peers = [{ request(path) {
    const data = good.request(path);
    const first = data.proofs.find(p => p.asOfBlock === 3);
    if (first) first.leaves.g.value += '01';
    return data;
  } }];
  await assert.rejects(read(view, 1, 140), /Invalid state proof/);
  view.peers = [good];
  assert.equal((await read(view, 1, 140)).find(p => p.spot).height, 3);
});

test('wide ranges request at most 120 historical proofs per page, preserving exact endpoints and aligned interiors', async () => {
  const read = createPriceSampler();
  const calls = [];
  const top = 1_000_003;
  const view = {
    tip: { height: top }, requireCurrent() {}, chain: { hashAt: h => String(h) },
    peers: [{ request(path) { calls.push(path); throw new Error('No archive'); } }],
  };
  async function requested(first, last) {
    await assert.rejects(read(view, first, last), /No archive/);
    assert.equal(calls.length, 1);
    return calls.pop().split('=')[1].split(',').map(Number);
  }
  for (const [first, last] of [[1, top], [100, 78321], [100, 219], [1, 1501], [top - 120, top]]) {
    const heights = await requested(first, last);
    assert.ok(heights.length <= 120 && heights.length >= 60);
    assert.equal(heights[0], first);
    if (last === top) assert.ok(heights.at(-1) < top);
    else assert.equal(heights.at(-1), last);
    assert.deepEqual(heights, [...new Set(heights)].sort((a, b) => a - b));
    const stride = heights[2] - heights[1];
    assert.ok(heights.slice(1, -1).every(h => h % stride === 0));
  }
  const before = await requested(1, 2000);
  const after = await requested(2, 2001);
  assert.deepEqual(before.slice(1, -1), after.slice(1, -1));
});

function headers(height, time) {
  return {
    tip: { height, time: time(height) }, requireCurrent() {},
    chain: { headerAt(h) {
      assert.ok(h > 0 && h <= height);
      const raw = Buffer.alloc(80);
      raw.writeUInt32LE(time(h), 68);
      return raw;
    } },
  };
}

test('time spans use actual tip time and a logarithmic number of local header lookups', () => {
  const last = 1_000_000;
  for (const [span, days] of [['all', 0], ['1d', 1], ['1w', 7], ['1m', 30], ['1y', 365]]) {
    let reads = 0;
    const view = headers(last, h => { reads++; return 1_800_000_000 + h * 60; });
    assert.deepEqual(priceRange(view, span), { first: days ? last - days * 1440 : 1, last });
    assert.ok(reads <= (days ? 240 : 1));
  }
  assert.throws(() => priceRange(headers(1, h => h), 'today'), /Invalid history span/);
});

test('a span includes its exact cutoff, skips a premature timestamp spike and tolerates a backwards clock', () => {
  const time = h => 1_800_000_000 + h * 60;
  const last = 2000, boundary = last - 1440;
  const view = headers(last, h => {
    if (h === boundary - 3) return time(boundary + 1);
    if (h === boundary + 2) return time(boundary - 1);
    return time(h);
  });
  assert.deepEqual(priceRange(view, '1d'), { first: boundary + 3, last });
  const gap = headers(22, h => time(h) + (h === 22 ? 86400 : 0));
  assert.deepEqual(priceRange(gap, '1d'), { first: 22, last: 22 });
  const short = headers(4, h => time(h) + (h > 1 ? 86400 : 0));
  assert.deepEqual(priceRange(short, '1d'), { first: 2, last: 4 });
});
