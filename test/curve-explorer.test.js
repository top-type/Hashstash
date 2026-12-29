import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeAddress } from '../web/lib/hashstash.js';
import { explorerQuery, explorerBlock } from '../web/curve/explorer.js';
import { CURVE_NETWORK } from '../web/curve/network.js';
import { accountPage, transactionPage } from '../web/curve/records.js';

const miner = encodeAddress('42'.repeat(20));
const hash = 'ab'.repeat(32);

test('Explorer resolves canonical addresses, transaction IDs and heights including genesis', () => {
  assert.deepEqual(explorerQuery(' 000 ', 7), ['block', '0']);
  assert.deepEqual(explorerQuery('7', 7), ['block', '7']);
  assert.deepEqual(explorerQuery(hash.toUpperCase(), 7), ['id', hash]);
  assert.deepEqual(explorerQuery('0'.repeat(64), 7), ['id', '0'.repeat(64)]);
  assert.deepEqual(explorerQuery(miner.toUpperCase(), 7), ['account', miner]);
  for (const input of ['8', '', '-1', '1.5', '2e0', '0xff', '#/tx/' + hash, hash + '?', miner + '/1',
    miner.slice(0, 5).toUpperCase() + miner.slice(5), miner.slice(0, -1)]) {
    assert.throws(() => explorerQuery(input, 7));
  }
});

const header = new Uint8Array(80);
const data = new DataView(header.buffer);
data.setUint32(0, 60, true);
data.setUint32(68, 1800000000, true);
data.setUint32(72, 0x1d00ffff, true);
const view = {
  tip: { height: 1, hash },
  chain: { headerAt(h) { assert.equal(h, 1); return header; }, hashAt: h => h ? hash : CURVE_NETWORK.chainId },
};
const summary = { hash, height: 1, miner, fees: '23', transactions: 2, reward: '9', time: 0, difficulty: 888 };

test('Explorer derives time, work and difficulty independently of the node summary', () => {
  const b = explorerBlock(view, 1, summary);
  assert.equal(b.time, 1800000000);
  assert.equal(b.blockTime, 60);
  assert.equal(b.difficulty, 1);
  assert.equal(b.work, 4295032833n);
  assert.equal(b.fees, '23');
  assert.equal(b.miner, miner);
  assert.equal(b.transactions, 2);
  const genesis = explorerBlock(view, 0);
  assert.equal(genesis.hash, CURVE_NETWORK.chainId);
  assert.equal(genesis.work, 0n);
  assert.equal(genesis.time, CURVE_NETWORK.genesisTime);
  for (const h of [-1, 0.5, 2, null]) assert.throws(() => explorerBlock(view, h));
});

test('Explorer falls back to headers for stale forks, malformed rows or unavailable metadata', () => {
  const headerOnly = explorerBlock(view, 1);
  assert.equal(headerOnly.miner, undefined);
  for (const invalid of [{ hash: '00'.repeat(32) }, { height: 0 }, { miner: 'bad' }, { transactions: -1 },
    { fees: 0.1 }, { fees: '-1' }, { fees: '1'.repeat(40) }, { miner: [miner] }, { transactions: 1.5 }]) {
    assert.deepEqual(explorerBlock(view, 1, { ...summary, ...invalid }), headerOnly);
  }
});

test('An unavailable history cannot hide the proven balance, and a failed receipt cannot confirm a tx', async () => {
  let retries = 0;
  const ui = { el: (tag, _, ...content) => ({ tag, content, append: node => content.push(node) }), line: (k, v) => [k, v], facts: rows => rows,
    link: path => path, retry: () => retries++ };
  const wallet = { ...view, async api(path) {
    if (path === 'account/' + miner) return { exists: true, born: 1, nonce: 0, hashes: 10n ** 18n,
      stash: 0n, backing: [], locked: [] };
    throw new Error('Unverified');
  } };
  const nodes = await accountPage(wallet, miner, ui);
  assert.equal(retries, 1);
  assert.match(JSON.stringify(nodes), /1 EH/);
  assert.match(JSON.stringify(nodes), /could not be verified/);
  await assert.rejects(transactionPage(wallet, hash, ui), /Unverified/);
});
