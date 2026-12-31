import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiServer } from '../src/api.js';
import { Chain } from '../src/chain.js';
import { keyFromSeed } from '../src/keys.js';
import { mineBlock } from '../src/mining.js';
import { displayHash } from '../src/pow.js';
import { signTx } from '../src/tx.js';
import { toHex } from '../src/util.js';
import { scaled } from '../test-support/scaled.js';
import { createPriceSampler } from '../web/curve/price-samples.js';
import { LightWallet } from '../web/lib/light.js';
import { TipChanged } from '../web/lib/stateproof.js';

// Use a real light wallet and the same proof pages as the node's public API.
// The transport permits replacing individual responses without opening a port.
function fixture(t) {
  const params = scaled({ initialBits: 0x2000ffff, curveLead: 10, minFee: 0n });
  const miner = keyFromSeed(Buffer.alloc(57, 9));
  const chain = new Chain({ params });
  t.after(() => chain.close());
  const api = new ApiServer({ chain });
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
  return { chain, wallet, block, requests };
}

const buy = { type: 'swap', side: 'buy', market: 'spot', amount: 100n, minOut: 1n, expiry: 50 };

test('verified price history skips genesis, keeps empty blocks and distinguishes conditional prices', async t => {
  const { wallet, chain, block, requests } = fixture(t);
  const read = createPriceSampler();
  assert.deepEqual(await read(await wallet.sync(), 60), []);
  block();
  block(buy);
  const { reserve, supply } = chain.state.curve.spot;
  const price = Number(reserve) * 1e6 / (Number(supply) * chain.state.curve.ratio);
  block({ type: 'propose', raise: 7n, burn: 7n, payments: [], backing: 4n, policy: {} });
  for (let i = 0; !chain.state.curve.round?.escrow && i < 10; i++) block();
  block();
  const view = await wallet.sync();
  const series = await read(view, 60);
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
  assert.deepEqual(await read(view, 1440), series);
  block();
  assert.deepEqual((await read(await wallet.sync(), 60)).slice(0, -1), series);
  assert.deepEqual(requests, [series.slice(0, -1).map(p => p.height)]);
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
    await assert.rejects(read(view, 60), /Invalid price history|different block|Invalid state proof/);
  }
  view.peers.push(good);
  assert.ok((await read(view, 60))[1].spot > 0);
  assert.deepEqual(requests, Array.from({ length: 5 }, () => [1, 2]));
});

test('reject a view that becomes stale during a read and never reuse prices by height alone', async t => {
  const a = fixture(t), b = fixture(t);
  for (const f of [a, b]) { f.block(); f.block(f === a ? buy : undefined); f.block(); }
  const read = createPriceSampler(), view = await a.wallet.sync();
  const peer = view.peers[0];
  const gate = Promise.withResolvers();
  view.peers = [{ request: async path => { await gate.promise; return peer.request(path); } }];
  const pending = read(view, 60);
  a.block();
  const next = await a.wallet.sync();
  gate.resolve();
  await assert.rejects(pending, TipChanged);
  await assert.rejects(read(view, 60), TipChanged);
  assert.ok((await read(next, 60))[1].spot > 0);
  assert.equal((await read(await b.wallet.sync(), 60))[1].spot, null);
});

test('wide ranges sample at most 120 earlier blocks aligned to absolute heights', async () => {
  const read = createPriceSampler();
  const calls = [];
  const view = {
    tip: { height: 1501 }, requireCurrent() {}, chain: { hashAt: h => String(h) },
    peers: [{ request(path) { calls.push(path); throw new Error('No archive'); } }],
  };
  for (const length of [360, 1440]) {
    await assert.rejects(read(view, length), /No archive/);
    const heights = calls.pop().split('=')[1].split(',').map(Number);
    assert.deepEqual(heights, Array.from({ length: 120 }, (_, i) => 1500 - (119 - i) * length / 120));
  }
  for (const length of [0, 1.5, 1441]) await assert.rejects(read(view, length), /Invalid history length/);
});
