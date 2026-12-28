import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HeaderChain, MAINNET } from '../web/lib/headers.js';
import { Chain } from '../src/chain.js';
import { getPublicParams } from '../src/params.js';
import { bitsToTarget, hashHeader, meetsTarget, difficulty, displayHash, parentLink, serializeHeader, work } from '../src/pow.js';
import { scaled } from '../test-support/scaled.js';

// Deterministic headers only, with tiny targets for the local test chain. The
// node verifies the same bytes and supplies all expected difficulty and work.
const network = scaled({ initialBits: 0x2100ffff, asertHalflife: 12 });
const clock = () => network.genesisTime + 1_000_000;
const params = { ...network, chainId: displayHash(new Chain({ params: network }).chainId) };
const client = (cache = false) => new HeaderChain({ params, clock, cache });

function setNonce(header, valid) {
  const target = bitsToTarget(header.readUInt32LE(72));
  for (let nonce = 0; nonce < 1000; nonce++) {
    header.writeUInt32LE(nonce, 76);
    if (meetsTarget(hashHeader(header), target) === valid) return;
  }
  assert.fail('No matching test nonce');
}

function fixture(length, { gap = 5, spacing = () => 5, mark = () => 42 } = {}) {
  const node = new Chain({ params: network, clock });
  const entries = [node.genesis];
  for (let i = 1; i <= length; i++) {
    const prev = entries.at(-1);
    const bytes = serializeHeader({
      version: 0x20000000 | spacing(i),
      prevHash: parentLink(prev.hash),
      merkleRoot: Buffer.alloc(32, mark(i)),
      time: prev.time + gap,
      bits: node.bitsAfter(prev),
      nonce: 0,
    });
    setNonce(bytes, true);
    entries.push(node.addHeader(bytes));
  }
  const peer = (height = length) => ({
    chainId: params.chainId, height, tip: displayHash(entries[height].hash), calls: [],
    async request(path) {
      const [, first, count] = /^headers\?from=(\d+)&limit=(\d+)$/.exec(path);
      const from = Number(first);
      const limit = Number(count);
      assert.ok(from >= 1 && limit <= 2000);
      this.calls.push([from, limit]);
      const headers = entries.slice(from, from + limit).map((e) => e.header.toString('hex')).join('');
      return { from, height, chainId: params.chainId, tip: this.tip, headers };
    },
  });
  return { node, entries, peer };
}

test('light wallet pins the launch chain and checks no invented block at genesis', async () => {
  const PARAMS = getPublicParams();
  const node = new Chain({ params: PARAMS });
  const chainId = displayHash(node.chainId);
  assert.deepEqual(MAINNET, Object.fromEntries(Object.keys(MAINNET).map((k) => [k, k === 'chainId' ? chainId : PARAMS[k]])));
  const wallet = new HeaderChain({ cache: false });
  const tip = await wallet.sync([{ chainId, height: 0, tip: chainId }]);
  assert.equal(tip.hash, chainId);
  assert.equal(tip.header, null);
  assert.equal(tip.work, 0n);
  assert.equal(tip.nextBits, node.nextBits());
  assert.equal(tip.reward, node.next.reward);
  assert.equal(tip.difficulty, difficulty(node.next.target));
  await assert.rejects(wallet.sync([fixture(0).peer()]), /network/);
  await assert.rejects(wallet.sync([{ chainId, height: 0, tip: '0'.repeat(64) }]), /tip/);
});

test('incremental browser header checks match the node across variable timing and block spacing', async () => {
  for (const { node, entries, peer } of [
    fixture(12, { gap: 6, spacing: (i) => i % 2 ? 6 : 5 }),
    fixture(9, { gap: 2 }),
  ]) {
    const verifier = client();
    for (const [height, entry] of entries.entries()) {
      const p = peer(height);
      const tip = await verifier.sync([p]);
      const target = bitsToTarget(node.bitsAfter(entry));
      assert.equal(tip.hash, displayHash(entry.hash));
      assert.equal(tip.work, entry.work);
      assert.equal(tip.nextBits, node.bitsAfter(entry));
      assert.equal(tip.reward, work(target));
      assert.equal(tip.elapsed, node.elapsedBefore(entry));
      assert.equal(tip.blockTime, entry.blockTime);
      assert.equal(tip.blockWork, height ? work(bitsToTarget(entry.bits)) : 0n);
      assert.equal(tip.header, height ? entry.header.toString('hex') : null);
      assert.deepEqual(p.calls, height ? [[height, 1]] : []);
    }
    assert.equal(verifier.hashAt(0), params.chainId);
    assert.equal(verifier.hashAt(2), displayHash(entries[2].hash));
    assert.equal(verifier.hashAt(entries.length), null);
    assert.equal(verifier.hashAt(-1), null);
  }
});

test('the verified work selects a shorter fork and a stale node cannot roll it back', async () => {
  const wallet = client();
  const longer = fixture(12).peer();
  const shorter = fixture(9, { gap: 2 }).peer();
  const offline = { ...shorter, request: () => { throw new Error('offline'); } };
  const tip = await wallet.sync([offline, longer, shorter, { ...shorter }]);
  assert.equal(tip.hash, shorter.tip);
  assert.equal(tip.peers.length, 2);
  assert.equal(tip.peers[0], shorter);
  await assert.rejects(wallet.sync([longer]), /selected chain tip/);
  assert.equal(wallet.hashAt(9), shorter.tip);
  assert.equal((await wallet.sync([shorter, longer])).hash, shorter.tip);
});

test('wallet and full node keep the first branch at the half-block boundary', async () => {
  const original = fixture(9, { gap: 2 });
  const fork = fixture(8, { gap: 2, spacing: (i) => i === 7 ? 9 : 5 });
  const current = original.peer(8);
  const rival = fork.peer();
  const extension = original.peer(9);
  // Both tips share six headers. The fork leads 12 to 11 but its one unit
  // of extra work is exactly half of the lighter last block (two vs three).
  const a = original.entries[8];
  const b = fork.entries[8];
  assert.deepEqual([a.work, b.work, a.work - a.prev.work, b.work - b.prev.work], [11n, 12n, 2n, 3n]);
  assert.equal(original.node.displaces(b, a), false);
  assert.equal(original.node.displaces(original.entries[9], b), true);

  const wallet = client();
  const tip = await wallet.sync([current, rival]);
  assert.equal(tip.hash, current.tip);
  assert.deepEqual(tip.peers, [current]);
  assert.equal((await wallet.sync([rival, current])).hash, current.tip);
  await assert.rejects(wallet.sync([rival]), /selected chain tip/);
  assert.equal(wallet.hashAt(8), current.tip);
  assert.equal((await wallet.sync([rival, extension])).hash, extension.tip);

  const other = client();
  assert.equal((await other.sync([rival, current])).hash, rival.tip);
  assert.equal((await other.sync([extension])).hash, extension.tip);
});

test('the lighter last block sets the margin on either side of a wallet reorg', async () => {
  const easy = fixture(13);
  const hard = fixture(8, { gap: 2, spacing: (i) => i === 7 ? 9 : 5 });
  const wallet = client();
  await wallet.sync([easy.peer(11)]);
  // A one-unit lead clears half an easy block but falls short of half a hard block.
  assert.equal(easy.node.displaces(hard.entries[8], easy.entries[11]), true);
  assert.equal((await wallet.sync([hard.peer()])).hash, hard.peer().tip);
  assert.equal(easy.node.displaces(easy.entries[13], hard.entries[8]), true);
  assert.equal((await wallet.sync([easy.peer()])).hash, easy.peer().tip);
});

test('invalid replies leave the last verified chain intact', async () => {
  const wallet = client();
  const { peer } = fixture(9, { gap: 2 });
  const base = peer(8);
  await wallet.sync([base]);
  const edits = [
    [(h) => { h[28] = 1; }, /parent/],
    [(h) => h.writeUInt32LE(0, 0), /block time/],
    [(h) => h.writeUInt32LE(network.initialBits, 72), /difficulty/],
    [(h) => h.writeUInt32LE(network.genesisTime + 8, 68), /timestamp/],
    [(h) => h.writeUInt32LE(clock() + network.maxFutureTime + 1, 68), /timestamp/],
    [(h) => setNonce(h, false), /proof of work/],
  ];
  for (const [edit, refusal] of edits) {
    const p = peer();
    const request = async (path) => {
      const page = await p.request(path);
      const bytes = Buffer.from(page.headers, 'hex');
      edit(bytes.subarray(-80));
      return { ...page, headers: bytes.toString('hex') };
    };
    await assert.rejects(wallet.sync([{ ...p, request }]), refusal);
    assert.equal(wallet.hashAt(8), base.tip);
    assert.equal(wallet.hashAt(9), null);
  }
  await assert.rejects(wallet.sync([{ ...peer(), tip: '0'.repeat(64) }]), /advertised tip/);
  await assert.rejects(wallet.sync([{ ...peer(), request: () => ({ chainId: params.chainId, from: 9, headers: '' }) }]), /Incomplete/);
  assert.equal((await wallet.sync([peer()])).height, 9);
});

test('only changed pages are cached, forks retain their prefix, and cached bytes are rechecked', async () => {
  const saved = [];
  const changes = [];
  const cache = {
    async read(i) { return saved[i]?.slice(); },
    async replace(from, pages) {
      changes.push(from);
      saved.splice(from, Infinity, ...pages.slice(from).map((p) => p.bytes.slice()));
    },
  };
  const old = fixture(2002);
  const wallet = client(cache);
  const first = old.peer(2001);
  await wallet.sync([first]);
  assert.deepEqual(first.calls, [[1, 2000], [2001, 1]]);
  await wallet.sync([old.peer()]);
  const restored = client(cache);
  const same = old.peer();
  assert.equal((await restored.sync([same])).hash, same.tip);
  assert.deepEqual(same.calls, []);
  const fork = fixture(2003, { mark: (i) => i > 2000 ? 43 : 42 }).peer();
  assert.equal((await restored.sync([fork])).hash, fork.tip);
  assert.equal(restored.hashAt(2000), wallet.hashAt(2000));
  assert.notEqual(restored.hashAt(2001), wallet.hashAt(2001));
  assert.deepEqual(changes, [0, 1, 1]);
  saved[1][4] ^= 1;
  const fresh = client(cache);
  const recovery = old.peer();
  assert.equal((await fresh.sync([recovery])).hash, recovery.tip);
  assert.deepEqual(recovery.calls, [[2001, 2]]);
  assert.equal((await client(cache).sync([recovery])).hash, recovery.tip);
  assert.deepEqual(recovery.calls, [[2001, 2]]); // the damaged page was replaced
  const blocked = client({ read: () => { throw new Error('private browsing'); } });
  assert.equal((await blocked.sync([old.peer(1)])).height, 1);
});
