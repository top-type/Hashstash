import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeAddress } from '../web/lib/hashstash.js';
import { explorerQuery, explorerBlock } from '../web/curve/explorer.js';
import { CURVE_NETWORK } from '../web/curve/network.js';
import { accountPage, historyWindow, transactionPage } from '../web/curve/records.js';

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

function historyPage(ids, nextPage = null, origin = 'archive') {
  const items = ids.map(id => ({ id, status: id < 0 ? 'pending' : 'confirmed' }));
  return { origin, items, nextPage };
}

test('a refreshed history replaces pending rows and retains an expanded confirmed tail', async () => {
  const old = { ...historyPage([-1, 4, 3, 2, 1]), expanded: true, next: null };
  const fresh = historyPage([-2, 5, 4], () => assert.fail('should not reload verified pages'));
  const window = await historyWindow(fresh, old);
  assert.deepEqual(window.items.map(item => item.id), [-2, 5, 4, 3, 2, 1]);
  assert.equal(window.next, null);
  for (const previous of [null, { ...old, expanded: false }]) {
    const reset = await historyWindow(fresh, previous);
    assert.deepEqual(reset.items, fresh.items);
    assert.equal(reset.next, fresh.nextPage);
  }
});

test('loading more after a new tip uses fresh cursors, skips overlap and retries on the same page', async () => {
  const old = { ...historyPage([5, 4, 3, 2]), expanded: true, next: () => assert.fail('stale cursor') };
  let reads = 0;
  const fresh = historyPage([6, 5], async () => {
    reads++;
    return historyPage([4, 3], async () => {
      if (++reads === 2) throw new Error('timeout');
      return historyPage([2, 1]);
    });
  });
  const window = await historyWindow(fresh, old);
  assert.deepEqual(window.items.map(item => item.id), [6, 5, 4, 3, 2]);
  assert.equal(reads, 0);
  await assert.rejects(window.next(), /timeout/);
  assert.deepEqual((await window.next()).items, historyPage([1]).items);
  assert.equal(reads, 3);
});

test('an entire new page can precede the overlap and a changed source can find even older rows', async () => {
  const old = { ...historyPage([4, 3, 2, 1]), expanded: true, next: null };
  const fresh = historyPage([7, 6], async () =>
    historyPage([5, 4], async () => historyPage([3, 2], async () => historyPage([1, 0]))), 'other');
  const window = await historyWindow(fresh, old);
  assert.deepEqual(window.items.map(item => item.id), [7, 6, 5, 4, 3, 2, 1]);
  assert.deepEqual((await window.next()).items, historyPage([0]).items);
});
