// The state commitment: the sparse Merkle tree itself, and what goes into it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scaled } from '../test-support/scaled.js';
import { State, processBlock, audit } from '../src/consensus.js';
import {
  smtUpdate,
  smtBuild,
  smtProve,
  smtRootFromProof,
  hashOf,
  EMPTY_HASH,
  keyPath,
  accountKey,
  accountLeaf,
  referenceRoot,
  encodeTotals,
  decodeTotals,
} from '../src/statetree.js';
import { signTx, decodeTx } from '../src/tx.js';
import { keyFromSeed, seedFromPassphrase } from '../src/keys.js';
import { bitsToTarget } from '../src/pow.js';
import { sha256, toHex } from '../src/util.js';

// Small deterministic generator so failures are reproducible.
function generator(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const leafFor = (name, value) => ({ path: sha256(Buffer.from(name)), valueHash: sha256(Buffer.from(String(value))) });
const setAll = (leaves) => leaves.reduce((tree, l) => smtUpdate(tree, l.path, l.valueHash), null);

test('an empty tree, one leaf, and two leaves have the hashes the definition gives', () => {
  assert.equal(toHex(hashOf(null)), '00'.repeat(32));
  const a = leafFor('a', 1);
  const one = smtUpdate(null, a.path, a.valueHash);
  // A tree with a single leaf is that leaf: SHA-256(0x00 || path || value hash).
  assert.equal(toHex(hashOf(one)), toHex(sha256(Buffer.concat([Buffer.from([0]), a.path, a.valueHash]))));
  assert.equal(toHex(hashOf(smtUpdate(one, a.path, null))), toHex(EMPTY_HASH));
  // Setting the same value again changes nothing, and returns the very same tree.
  assert.equal(smtUpdate(one, a.path, a.valueHash), one);
  assert.equal(smtUpdate(one, leafFor('missing', 0).path, null), one);
});

test('the tree depends only on its contents, however it was built', () => {
  const rand = generator(7);
  for (const count of [0, 1, 2, 3, 5, 8, 17, 64, 200]) {
    const leaves = Array.from({ length: count }, (_, i) => leafFor(`key ${count}/${i}`, i));
    const reference = toHex(hashOf(smtBuild(leaves)));
    // Inserted in order, in reverse, and shuffled.
    assert.equal(toHex(hashOf(setAll(leaves))), reference, `${count} in order`);
    assert.equal(toHex(hashOf(setAll([...leaves].reverse()))), reference, `${count} reversed`);
    const shuffled = [...leaves].sort(() => rand() - 0.5);
    assert.equal(toHex(hashOf(setAll(shuffled))), reference, `${count} shuffled`);
    // With extra leaves added and removed again along the way.
    const extras = Array.from({ length: 30 }, (_, i) => leafFor(`extra ${count}/${i}`, i));
    let tree = setAll([...extras, ...shuffled]);
    for (const e of extras) tree = smtUpdate(tree, e.path, null);
    assert.equal(toHex(hashOf(tree)), reference, `${count} after removals`);
    // With every value set to something else first.
    tree = setAll(leaves.map((l) => ({ path: l.path, valueHash: sha256(l.valueHash) })));
    for (const l of leaves) tree = smtUpdate(tree, l.path, l.valueHash);
    assert.equal(toHex(hashOf(tree)), reference, `${count} after overwrites`);
  }
});

test('leaves that share a long run of leading bits still build and collapse correctly', () => {
  // Three hand-made paths: two agree on their first 200 bits, the third parts at bit 9.
  const base = Buffer.alloc(32, 0xaa);
  const twin = Buffer.from(base);
  twin[25] ^= 0x80; // bit 200
  const far = Buffer.from(base);
  far[1] ^= 0x40; // bit 9
  const v = (n) => sha256(Buffer.from([n]));
  const leaves = [
    { path: base, valueHash: v(1) },
    { path: twin, valueHash: v(2) },
    { path: far, valueHash: v(3) },
  ];
  const tree = setAll(leaves);
  assert.equal(toHex(hashOf(tree)), toHex(hashOf(smtBuild(leaves))));
  assert.equal(smtProve(tree, base).siblings.length, 201);
  // Removing the twin lets the remaining leaf move all the way back up.
  const without = smtUpdate(tree, twin, null);
  assert.equal(toHex(hashOf(without)), toHex(hashOf(smtBuild([leaves[0], leaves[2]]))));
  assert.equal(smtProve(without, base).siblings.length, 10);
  assert.throws(() => smtBuild([leaves[0], { path: Buffer.from(base), valueHash: v(9) }]), /share a key path/);
});

test('proofs show what a leaf holds, or that it is not there, and nothing else', () => {
  const rand = generator(99);
  for (const count of [1, 2, 9, 120]) {
    const leaves = Array.from({ length: count }, (_, i) => leafFor(`member ${count}/${i}`, i));
    const tree = setAll(leaves);
    const root = toHex(hashOf(tree));
    for (const leaf of leaves) {
      const proof = smtProve(tree, leaf.path);
      assert.ok(proof.terminal.path.equals(leaf.path));
      assert.ok(proof.terminal.valueHash.equals(leaf.valueHash));
      assert.equal(toHex(smtRootFromProof(leaf.path, proof)), root);
      // A different value, a damaged sibling, or a missing level does not lead to the root.
      const wrongValue = { ...proof, terminal: { ...proof.terminal, valueHash: sha256(leaf.valueHash) } };
      assert.notEqual(toHex(smtRootFromProof(leaf.path, wrongValue)), root);
      if (proof.siblings.length > 0) {
        const at = Math.floor(rand() * proof.siblings.length);
        const damaged = { ...proof, siblings: proof.siblings.map((s, i) => (i === at ? sha256(s) : s)) };
        assert.notEqual(toHex(smtRootFromProof(leaf.path, damaged)), root);
        const shorter = { ...proof, siblings: proof.siblings.slice(1) };
        assert.notEqual(toHex(smtRootFromProof(leaf.path, shorter)), root);
      }
    }
    // Keys that are not in the tree: the walk ends on an empty spot or on someone else's leaf.
    for (let i = 0; i < 40; i++) {
      const absent = leafFor(`stranger ${count}/${i}`, 0);
      const proof = smtProve(tree, absent.path);
      assert.ok(proof.terminal === null || !proof.terminal.path.equals(absent.path));
      assert.equal(toHex(smtRootFromProof(absent.path, proof)), root);
      // Claiming the stranger is there with some value does not verify.
      const claim = { siblings: proof.siblings, terminal: { path: absent.path, valueHash: absent.valueHash } };
      assert.notEqual(toHex(smtRootFromProof(absent.path, claim)), root);
    }
    // A leaf from another branch cannot be passed off as the end of this walk.
    if (count > 2) {
      const [x, y] = leaves;
      const px = smtProve(tree, x.path);
      if (px.siblings.length > 0 && (y.path[0] >> 7) !== (x.path[0] >> 7)) {
        assert.throws(() => smtRootFromProof(x.path, { siblings: px.siblings, terminal: y }), /another branch/);
      }
    }
  }
});

test('the state root depends on every balance, nonce and total, and not on the order accounts were created', () => {
  const ids = ['aa', 'bb', 'cc', 'dd'].map((b) => b.repeat(20));
  const fill = (order) => {
    const s = new State();
    for (const i of order) s.setAccount(ids[i], { hashes: BigInt(100 + i), stash: BigInt(7 * i), nonce: i });
    s.minted = 406n;
    s.stashSupply = 42n;
    return s;
  };
  const a = fill([0, 1, 2, 3]);
  const b = fill([3, 1, 0, 2]);
  const root = toHex(a.root());
  assert.equal(toHex(b.root()), root);
  assert.equal(toHex(a.clone().root()), root);
  assert.equal(toHex(referenceRoot(a)), root);

  const changed = (mutate) => {
    const s = a.clone();
    mutate(s);
    s.changed.add('g'); // totals are refreshed at the end of every block
    assert.equal(toHex(s.root()), toHex(referenceRoot(s)));
    return toHex(s.root());
  };
  const variants = [
    changed((s) => s.credit(ids[1], 'hashes', 1n)),
    changed((s) => s.credit(ids[1], 'stash', 1n)),
    changed((s) => s.setAccount(ids[2], { ...s.account(ids[2]), nonce: 9 })),
    changed((s) => s.setAccount('ee'.repeat(20), { hashes: 1n, stash: 0n, nonce: 0 })),
    changed((s) => s.setAccount(ids[3], { hashes: 0n, stash: 0n, nonce: 0 })), // account emptied and removed
    changed((s) => (s.minted += 1n)),
    changed((s) => (s.burned += 1n)),
    changed((s) => (s.stashSupply += 1n)),
    changed((s) => (s.pendingStash += 1n)),
    changed((s) => (s.height += 1)),
    changed((s) => (s.nextProposalId += 1)),
    changed((s) => (s.rentTotal += 1n)), // every balance is one lower, though no account leaf changed
    changed((s) => (s.buyback += 1n)),
    changed((s) => (s.steps = { ...s.steps, rent: { up: 1, halve: 0 } })),
    changed((s) => (s.steps = { ...s.steps, window: { up: 0, halve: 1 } })),
    changed((s) => (s.steps = { ...s.steps, miners: { up: 1, halve: 1 } })),
    changed((s) => (s.steps = { ...s.steps, stash: { up: 0, halve: 1 } })),
    changed((s) => (s.steps = { ...s.steps, blocktime: { up: 1, halve: 0 } })),
    changed((s) => (s.steps = { ...s.steps, blocksize: { up: 0, halve: 1 } })),
    changed((s) => {
      // The same account, created in a later block.
      const record = s.accounts.get(ids[0]);
      s.accounts.set(ids[0], { ...record, born: record.born + 1 });
      s.changed.add(`a${ids[0]}`);
    }),
  ];
  assert.equal(new Set([root, ...variants]).size, variants.length + 1, 'every change gives a different root');
  assert.equal(toHex(a.root()), root, 'working on a copy leaves the original alone');
});

test('an account proof verifies the true balances, and absence for an account that holds nothing', () => {
  const s = new State();
  const ids = Array.from({ length: 23 }, (_, i) => toHex(sha256(Buffer.from(`account ${i}`)).subarray(0, 20)));
  ids.forEach((id, i) => s.setAccount(id, { hashes: BigInt(1000 * i + 5), stash: BigInt(i), nonce: i % 4 }));
  const root = toHex(s.root());
  for (const id of ids) {
    const record = s.accounts.get(id); // what the ledger stores: level, stash, nonce, birth block
    const leaf = accountLeaf(id, record);
    const proof = smtProve(s.tree, leaf.path);
    assert.equal(toHex(smtRootFromProof(leaf.path, proof)), root);
    assert.equal(toHex(proof.terminal.valueHash), toHex(leaf.valueHash));
    for (const lie of [{ ...record, level: record.level + 1n }, { ...record, stash: record.stash + 1n }, { ...record, nonce: record.nonce + 1 }, { ...record, born: record.born + 1 }]) {
      assert.notEqual(toHex(accountLeaf(id, lie).valueHash), toHex(leaf.valueHash));
    }
  }
  const stranger = 'ff'.repeat(20);
  const spot = accountLeaf(stranger, null);
  assert.equal(spot.valueHash, null);
  const proof = smtProve(s.tree, spot.path);
  assert.ok(proof.terminal === null || !proof.terminal.path.equals(spot.path));
  assert.equal(toHex(smtRootFromProof(spot.path, proof)), root);
  assert.equal(toHex(keyPath(accountKey(stranger))), toHex(spot.path));
});

test('proposals, backing, orders and the leading outcome are all part of the state root', () => {
  const params = scaled({ leadPeriod: 2, stabilityWindow: 3, rentDivisor: 0, minFee: 0n, stashPerSecond: 12n });
  const chainId = sha256(Buffer.from('tree-test'));
  const target = bitsToTarget(0x1f00ffff);
  const key = (name) => keyFromSeed(seedFromPassphrase(`seed:${name}`));
  const id = (name) => toHex(key(name).id);
  let state = new State();
  const seen = new Set([toHex(state.root())]);
  const step = (what, txs = [], miner = 'alice') => {
    const next = state.clone();
    const signed = txs.map(([name, fields]) => {
      const account = next.account(id(name));
      return decodeTx(signTx({ fee: 0n, nonce: account.nonce, born: account.born, ...fields }, key(name), chainId));
    });
    processBlock(next, { height: state.height + 1, minerId: id(miner), target, txs: signed }, { params, chainId });
    audit(next); // includes: the incrementally updated tree equals one built from scratch
    state = next;
    const root = toHex(state.root());
    assert.ok(!seen.has(root), `the root must change when ${what}`);
    seen.add(root);
  };
  step('a block is mined'); // Alice has hashes and no stash
  step('hashes move', [['alice', { type: 'transfer', to: id('bob'), amount: 5000n }]]);
  step('a proposal enters the competition', [['alice', { type: 'propose', raise: 1000n, mint: 500n, burn: 1000n, payments: [], backing: 300n }]]);
  const proposalKey = state.candidates.get(1).key;
  step('someone backs it', [['bob', { type: 'back', proposal: 1, key: proposalKey, amount: 200n }]], 'carol');
  step('it is taken under consideration', [], 'carol'); // it has led for two blocks
  assert.equal(state.active.id, 1);
  assert.equal(state.active.baseMint, 300n);
  const altered = state.clone();
  altered.active = { ...altered.active, baseMint: 301n };
  assert.notDeepEqual(referenceRoot(altered), state.root());
  step('a bid arrives', [['bob', { type: 'bid', proposal: 1, key: proposalKey, auction: 'mint', stash: 10n }]], 'carol');
  assert.equal(state.active.leader, 'none'); // The buyback bids for 250 of the scheduled 300
  step('a bid changes what is leading', [['alice', { type: 'bid', proposal: 1, key: proposalKey, auction: 'nonmint', stash: 100n }]], 'carol');
  assert.equal(state.active.leader, 'nonmint');
  step('the clock advances', [], 'carol');
  step('another block passes', [], 'carol');
  assert.equal(state.active.id, 1);
  step('the proposal is rejected and the scheduled sale settles', [], 'carol');
  assert.equal(state.stashSupply, state.account(id('alice')).stash);
  assert.ok(state.stashSupply > 0n);
  assert.equal(state.active, null);
});

test('the ledger totals read back exactly, so a proof can turn an account\'s level into a balance', () => {
  const s = new State();
  Object.assign(s, {
    height: 77,
    clock: 4500,
    minted: 10n ** 30n,
    burned: 12345n,
    stashSupply: 7n ** 20n,
    pendingStash: 1n << 140n,
    nextProposalId: 9,
    lead: { id: 4, since: 70, at: 4120 },
    rentTotal: (1n << 90n) + 5n,
    buyback: 999n,
    steps: {
      rent: { up: 0, halve: 3 },
      fee: { up: 2, halve: 0 },
      backing: { up: 0, halve: 0 },
      lead: { up: 1, halve: 2 },
      window: { up: 7, halve: 0 },
      miners: { up: 0, halve: 2 },
      stash: { up: 3, halve: 4 },
      blocktime: { up: 4_000_000_000, halve: 1 },
      blocksize: { up: 0, halve: 65_536 },
    },
  });
  const bytes = encodeTotals(s);
  assert.deepEqual(decodeTotals(bytes), {
    height: 77,
    clock: 4500,
    minted: 10n ** 30n,
    burned: 12345n,
    stashSupply: 7n ** 20n,
    pendingStash: 1n << 140n,
    nextProposalId: 9,
    lead: { id: 4, since: 70, at: 4120 },
    rentTotal: (1n << 90n) + 5n,
    buyback: 999n,
    steps: {
      rent: { up: 0, halve: 3 },
      fee: { up: 2, halve: 0 },
      backing: { up: 0, halve: 0 },
      lead: { up: 1, halve: 2 },
      window: { up: 7, halve: 0 },
      miners: { up: 0, halve: 2 },
      stash: { up: 3, halve: 4 },
      blocktime: { up: 4_000_000_000, halve: 1 },
      blocksize: { up: 0, halve: 65_536 },
    },
  });
  assert.equal(decodeTotals(encodeTotals(new State())).lead, null);
  assert.throws(() => decodeTotals(bytes.subarray(0, bytes.length - 1)), /cut short/);
  assert.throws(() => decodeTotals(Buffer.concat([bytes, Buffer.from([0])])), /trailing data/);

  // An account holding 500 hashes when the total stands at 1000 has level 1500; rent moves the total, not the level.
  const t = new State();
  t.rentTotal = 1000n;
  t.setAccount('ab'.repeat(20), { hashes: 500n, stash: 0n, nonce: 0 });
  assert.equal(t.accounts.get('ab'.repeat(20)).level, 1500n);
  t.rentTotal += 40n;
  assert.equal(t.account('ab'.repeat(20)).hashes, 460n);
  assert.equal(t.accounts.get('ab'.repeat(20)).level - decodeTotals(encodeTotals(t)).rentTotal, 460n);
});
