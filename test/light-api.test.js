// HTTP wire tests, with the same tiny local fixtures as the full node tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiServer } from '../src/api.js';
import { Chain } from '../src/chain.js';
import { parseCoinbase } from '../src/coinbase.js';
import { encodeAddress, keyFromSeed } from '../src/keys.js';
import { rootFromBranch } from '../src/merkle.js';
import { mineBlock } from '../src/mining.js';
import { displayHash, hashHeader, parseHeader } from '../src/pow.js';
import { keyPath, leafOf, smtRootFromProof } from '../src/statetree.js';
import { signTx } from '../src/tx.js';
import { fromHex, sha256, sha256d, toHex } from '../src/util.js';
import { scaled } from '../test-support/scaled.js';

const params = scaled({ initialBits: 0x2000ffff, curveLead: 10, curveWindow: 100, minFee: 0n });
const alice = keyFromSeed(Buffer.alloc(57, 4));
const bob = keyFromSeed(Buffer.alloc(57, 5));
const address = (key) => encodeAddress(params.hrp, key.id);
const id = toHex(alice.id);
const step = (chain, key = alice) => {
  const raw = mineBlock(chain, { minerId: key.id, time: chain.tip.time + params.targetSpacing });
  chain.addBlock(raw);
  return raw;
};
const sign = (chain, fields) => {
  const { born, nonce } = chain.pendingState().account(id);
  return signTx({ fee: 0n, born, nonce, ...fields }, alice, chain.chainId);
};

async function fixture(t) {
  const chain = new Chain({ params });
  const api = new ApiServer({ chain });
  const port = await api.listen();
  t.after(async () => {
    await api.close();
    chain.close();
  });
  const request = (path, init) => fetch(`http://127.0.0.1:${port}${path}`, init);
  const json = async (path) => {
    const res = await request('/api/' + path);
    assert.equal(res.status, 200, path);
    return res.json();
  };
  return { chain, request, json };
}

test('header pages include genesis only on request and never include unused buffer space', async (t) => {
  const { chain, request, json } = await fixture(t);
  const chainId = displayHash(chain.chainId);
  assert.deepEqual(await json('headers'), { height: 0, tip: chainId, chainId, from: 1, headers: '' });
  assert.equal((await json('headers?from=0')).headers, toHex(chain.headers));
  assert.equal((await request('/stateproof?keys=g')).status, 404);
  for (let i = 0; i < 5; i++) step(chain);
  const rows = chain.index.map((e) => toHex(chain.headerOf(e)));
  assert.equal((await json('headers?from=1&limit=2')).headers, rows.slice(1, 3).join(''));
  assert.equal((await json('headers?from=3&limit=9000')).headers, rows.slice(3).join(''));
  assert.equal((await json('headers?from=6')).headers, '');
  assert.equal((await json('headers?from=999999999999999')).headers, '');
  assert.equal((await request('/headers?from=-1')).status, 400);
  assert.equal((await request('/api/headers?limit=2.5')).status, 400);
});

test('state proof pages cover all leaf types and share one authenticated block', async (t) => {
  const { chain, json, request } = await fixture(t);
  step(chain);
  chain.addTx(sign(chain, { type: 'swap', market: 'spot', side: 'buy', amount: 100n, minOut: 1n, expiry: 50 }));
  step(chain);
  const proposal = sign(chain, {
    type: 'propose', raise: 7n, burn: 5n,
    payments: [{ to: toHex(bob.id), amount: 2n }], policy: { candidates: 11 },
    backing: 4n, memo: 'ab'.repeat(510),
  });
  const txid = chain.addTx(proposal);
  step(chain);
  const names = ['g', 'p', 'c1', 'c2', 'a' + id, 'b1:' + id, 'o' + id, 'a' + toHex(bob.id)];
  const reads = t.mock.method(chain, 'rawBlock');
  const bytes = (hex) => fromHex(hex, 32);
  async function check() {
    const { blockHash, asOfBlock, stateRoot, commitment, leaves, candidateIds } = await json('stateproof?keys=' + names.join(','));
    assert.deepEqual(Object.keys(leaves), names);
    assert.equal(asOfBlock, chain.tip.height);
    assert.equal(blockHash, displayHash(chain.tip.hash));
    assert.equal(stateRoot, toHex(chain.state.root()));
    const header = fromHex(commitment.header, 80);
    const coinbase = fromHex(commitment.coinbase);
    assert.equal(displayHash(hashHeader(header)), blockHash);
    assert.deepEqual(parseHeader(header).merkleRoot, rootFromBranch(sha256d(coinbase), commitment.coinbaseBranch.map(bytes)));
    assert.equal(toHex(parseCoinbase(coinbase).stateRoot), stateRoot);
    for (const [name, { value, terminal, siblings }] of Object.entries(leaves)) {
      const leaf = leafOf(chain.state, name);
      const path = keyPath(leaf.key);
      assert.equal(value, leaf.value ? toHex(leaf.value) : null);
      if (value === null) assert.notEqual(terminal?.path, toHex(path));
      else assert.deepEqual(terminal, { path: toHex(path), valueHash: toHex(sha256(leaf.value)) });
      const proof = { terminal: terminal && { path: bytes(terminal.path), valueHash: bytes(terminal.valueHash) }, siblings: siblings.map(bytes) };
      assert.equal(toHex(smtRootFromProof(path, proof)), stateRoot);
    }
    return { leaves, candidateIds };
  }
  const competition = await check();
  assert.equal(competition.candidateIds, undefined, 'no unsigned proposal list');
  assert.equal(competition.leaves.c1.proposalHex, toHex(proposal));
  assert.ok(competition.leaves['b1:' + id].value);
  const firstReads = reads.mock.callCount();
  await check();
  assert.equal(reads.mock.callCount(), firstReads, 'the same tip and proposal need no new block reads');
  for (let i = 0; !chain.state.active && i < 10; i++) step(chain);
  assert.ok(chain.state.active);
  chain.addTx(sign(chain, { type: 'swap', proposal: 1, key: txid, market: 'pass', side: 'buy', amount: 5n, minOut: 1n, expiry: 50 }));
  step(chain);
  const trading = await check();
  assert.equal(trading.candidateIds, undefined);
  assert.equal(trading.leaves.p.proposalHex, toHex(proposal));
  assert.ok(trading.leaves['o' + id].value);
  assert.equal(trading.leaves['b1:' + id].value, null);
  assert.equal((await json('stateproof?keys=o' + id)).candidateIds, undefined);
  const tooMany = Array.from({ length: 51 }, (_, i) => 'c' + (i + 1)).join(',');
  for (const keys of ['', 'g,g', 'g&keys=p', 'c0', 'c01', 'c4294967296', 'c1junk', 'b1:', 'a0', 'o', 'p,', 'unknown', tooMany]) {
    assert.equal((await request('/api/stateproof?keys=' + keys)).status, 400, keys);
  }
});

test('signed outgoing transactions and recent receipts track the active branch', async (t) => {
  const { chain, json, request } = await fixture(t);
  const fork = new Chain({ params });
  t.after(() => fork.close());
  fork.receive(step(chain));
  const pending = () => json('pending/' + address(alice));
  assert.deepEqual(await pending(), { transactions: [] });
  const first = sign(chain, { type: 'transfer', to: toHex(bob.id), amount: 10n });
  const one = chain.addTx(first);
  assert.deepEqual(await pending(), { transactions: [toHex(first)] });
  const second = sign(chain, { type: 'buyback', amount: 1n });
  const two = chain.addTx(second);
  assert.deepEqual(await pending(), { transactions: [toHex(first), toHex(second)] });
  assert.deepEqual(await json('pending/' + address(bob)), { transactions: [] });
  assert.equal((await request('/api/inclusion/' + one)).status, 404);
  step(chain);
  assert.deepEqual(await pending(), { transactions: [] });
  for (const [hash, raw, i] of [[one, first, 1], [two, second, 2]]) {
    const receipt = await json('inclusion/' + hash);
    assert.equal(receipt.txHex, toHex(raw));
    assert.equal(receipt.index, i);
    assert.equal(receipt.height, 2);
    assert.equal(receipt.header, toHex(chain.headerOf(chain.tip)));
    assert.equal(receipt.blockHash, displayHash(chain.tip.hash));
    let node = sha256d(raw);
    let index = i;
    for (const sibling of receipt.branch) {
      const other = fromHex(sibling, 32);
      node = sha256d(Buffer.concat(index % 2 ? [other, node] : [node, other]));
      index = Math.floor(index / 2);
    }
    assert.deepEqual(node, parseHeader(fromHex(receipt.header)).merkleRoot);
  }
  const old = await json('stateproof?keys=g');
  chain.receive(step(fork, bob));
  chain.receive(step(fork, bob));
  assert.equal(chain.tip.hex, fork.tip.hex);
  assert.notEqual((await json('stateproof?keys=g')).blockHash, old.blockHash);
  assert.equal((await json('headers?from=2')).headers, toHex(fork.headerRange(2, 2)));
  assert.equal((await request('/api/inclusion/' + one)).status, 404);
  assert.deepEqual(await pending(), { transactions: [toHex(first), toHex(second)] });
  assert.equal((await request('/api/inclusions?ids=' + one + ',' + two)).status, 404);
});

test('interleaved receipt pages read each recent block once and reject incomplete batches', async (t) => {
  const { chain, request, json } = await fixture(t);
  step(chain);
  const batches = [];
  for (let i = 0; i < 2; i++) {
    batches.push(Array.from({ length: 10 }, () => chain.addTx(sign(chain, { type: 'buyback', amount: 1n }))));
    step(chain);
  }
  // As on the activity view, discover the IDs and then request their proofs.
  assert.equal((await json('activity/' + address(alice))).items.length, 20);
  const ids = batches[0].flatMap((id, i) => [id, batches[1][i]]);
  const reads = t.mock.method(chain, 'rawBlock');
  const { receipts } = await json('inclusions?ids=' + ids.join(','));
  assert.equal(reads.mock.callCount(), 2);
  assert.equal(Object.keys(receipts).length, ids.length);
  for (const [i, id] of ids.entries()) {
    assert.equal(receipts[id].height, 2 + i % 2);
    assert.equal(receipts[id].index, Math.floor(i / 2) + 1);
    assert.equal(toHex(sha256d(fromHex(receipts[id].txHex))), id);
  }
  assert.deepEqual(await json('inclusion/' + ids[0]), receipts[ids[0]]);
  assert.deepEqual((await json('inclusions?ids=' + ids.reverse().join(','))).receipts, receipts);
  assert.equal(reads.mock.callCount(), 2);
  const missing = '00'.repeat(32);
  assert.equal((await request('/inclusions?ids=' + ids[0] + ',' + missing)).status, 404);
  for (const invalid of ['', 'abc', ids[0] + ',' + ids[0], ids[0] + '&ids=' + ids[1], [...ids, missing].join(',')]) {
    assert.equal((await request('/api/inclusions?ids=' + invalid)).status, 400);
  }
});

test('standalone and hosted wallets can read public data and relay signed bytes without exposing local endpoints', async (t) => {
  const { chain, request } = await fixture(t);
  step(chain);
  for (const origin of ['null', 'https://hashstash.org', 'https://45.76.33.157']) {
    for (const path of ['/headers', '/api/stateproof?keys=g', '/api/pending/' + address(alice)]) {
      const res = await request(path, { headers: { origin } });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal(res.headers.get('access-control-allow-credentials'), null);
      await res.text();
    }
    const headers = { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' };
    const preflight = await request('/api/tx', { method: 'OPTIONS', headers });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-methods'), 'POST');
    assert.match(preflight.headers.get('access-control-allow-headers'), /content-type/i);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
    for (const path of ['/peers', '/api/peers', '/miners', '/api/miners']) {
      for (const method of ['OPTIONS', 'GET']) {
        const res = await request(path, { method, headers });
        assert.equal(res.headers.get('access-control-allow-origin'), null);
        await res.text();
      }
    }
  }
  const raw = sign(chain, { type: 'buyback', amount: 2n });
  const tx = await request('/api/tx', {
    method: 'POST', headers: { origin: 'null', 'content-type': 'application/json' }, body: JSON.stringify({ hex: toHex(raw) }),
  });
  assert.equal(tx.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual(await tx.json(), { id: toHex(sha256d(raw)) });
  const page = await request('/');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes('connect-src ' + new URL(page.url).origin));
  assert.ok(!html.includes('connect-src https:'));
});
