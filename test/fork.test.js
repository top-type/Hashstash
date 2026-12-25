// Competing branches: side blocks, reorganisations, old forks, and what a restart keeps.
// No network here: blocks are handed from one chain to another directly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scaled } from '../test-support/scaled.js';
import { Chain, BlockError, builtOn } from '../src/chain.js';
import { ApiServer } from '../src/api.js';
import { mineBlock, solve } from '../src/mining.js';
import { serializeBlock, parseBlock } from '../src/block.js';
import { hashHeader, parentLink } from '../src/pow.js';
import { audit, digest } from '../src/consensus.js';
import { signTx } from '../src/tx.js';
import { keyFromSeed, seedFromPassphrase } from '../src/keys.js';
import { sha256, sha256d, toHex, leToBigInt } from '../src/util.js';

// 256 expected hashes per block. Rent is 4 hashes per account per block and every
// transaction here pays a fee of 2, so every branch moves the buyback and the rent total as
// well as balances. (There is no minimum fee: it is so much a byte, and at a hash a byte a
// transfer would cost this whole reward.)
const PARAMS = scaled({
  initialBits: 0x2000ffff,
  targetSpacing: 60,
  asertHalflife: 600,
  leadPeriod: 1,
  stabilityWindow: 2,
  rentDivisor: 64,
  minFee: 0n,
});
const FAR = () => PARAMS.genesisTime + 10_000_000; // a clock far enough ahead that no block is "from the future"
const key = (name) => keyFromSeed(seedFromPassphrase(`seed:${name}`));
const id = (name) => toHex(key(name).id);
const blockHash = (raw) => toHex(hashHeader(raw.subarray(0, 80)));
const newChain = (options = {}) => new Chain({ params: PARAMS, clock: FAR, ...options });

/** Mines the next block of `chain`, exactly on schedule, and returns it. */
function mine(chain, name) {
  const raw = mineBlock(chain, { minerId: key(name).id, time: chain.tip.time + 60 });
  chain.addBlock(raw);
  audit(chain.state);
  return raw;
}

function send(chain, name, fields) {
  const account = chain.pendingState().account(id(name));
  return chain.addTx(signTx({ fee: 2n, nonce: account.nonce, born: account.born, ...fields }, key(name), chain.chainId));
}

const history = (chain) => [...chain.closed.values()].map((p) => `${p.id}:${p.status}:${p.resolved}:${p.proposer}`).join(',');

test('a block on another branch is checked and kept, and the branch with more work becomes the chain', () => {
  const a = newChain();
  const b = newChain();
  for (let i = 0; i < 5; i++) assert.equal(b.receive(mine(a, 'alice')).status, 'tip');
  assert.equal(toHex(b.tip.hash), toHex(a.tip.hash));

  // They part ways: one more block on a, with a transfer in it, and two on b.
  send(a, 'alice', { type: 'transfer', to: id('bob'), amount: 50n });
  const a6 = mine(a, 'alice');
  const b6 = mine(b, 'carol');
  const b7 = mine(b, 'carol');
  assert.equal(a.state.account(id('bob')).hashes, 50n);
  const reorgs = [];
  a.on('reorg', (r) => reorgs.push([r.fork, r.dropped, r.added]));

  // b6 has the same work as a6. It is checked and kept, and a stays where it is: first seen wins a tie.
  assert.equal(a.receive(b6).status, 'side');
  assert.equal(toHex(a.tip.hash), blockHash(a6));
  assert.equal(a.receive(b6).status, 'known');
  // b7 gives that branch more work, and a switches to it.
  assert.equal(a.receive(b7).status, 'tip');
  assert.deepEqual(reorgs, [[5, 1, 2]]);
  assert.equal(toHex(a.tip.hash), toHex(b.tip.hash));
  assert.equal(a.tip.height, 7);
  assert.equal(digest(a.state), digest(b.state));
  assert.equal(toHex(a.stateRoot), toHex(b.stateRoot));
  audit(a.state);
  assert.equal(toHex(a.rawBlock(6)), toHex(b6));
  assert.equal(a.blockSummary(6).miner, id('carol'));
  assert.equal(a.heightOnChain(blockHash(a6)), undefined);
  assert.equal(a.heightOnChain(blockHash(b6)), 6);

  // The transfer that was in a6 never happened on this branch. It waits for a block again, and gets one.
  assert.equal(a.state.account(id('bob')).hashes, 0n);
  assert.equal(a.mempool.length, 1);
  const a8 = mine(a, 'alice');
  assert.equal(a.state.account(id('bob')).hashes, 50n);
  assert.equal(a.mempool.length, 0);
  assert.equal(b.receive(a8).status, 'tip');
  assert.equal(digest(a.state), digest(b.state));

  // The other way round, b takes a6 as a block of a lighter branch and stays.
  assert.equal(b.receive(a6).status, 'side');
  assert.equal(b.tip.height, 8);
  assert.equal(digest(a.state), digest(b.state));
});

test('a reorganisation replaces everything the dropped blocks decided, proposal history included', () => {
  const a = newChain();
  const b = newChain();
  // Eleven blocks first. From here on the median date
  // of the last eleven blocks, which the periods are counted by, moves on with every block.
  for (let i = 0; i < 11; i++) b.receive(mine(a, i < 2 ? 'alice' : 'bob'));

  // On a the buyback cannot cover the scheduled issuance in either auction.
  send(a, 'alice', { type: 'propose', raise: 100n, mint: 100n, burn: 100n, payments: [], steps: [], backing: 20n });
  for (let i = 0; i < 4; i++) mine(a, 'alice'); // 12: it leads. 13: taken up. 15: decided.
  assert.equal(a.proposal(1).status, 'unfilled');
  const carried = a.proposal(1).result.buybackCarried;
  assert.equal(carried, a.proposal(1).buyback);
  assert.equal(a.state.pendingStash, BigInt(a.state.clock));
  assert.equal(a.proposal(1).proposer, id('alice'));

  // On b, a different proposal runs, on a branch that ends up longer.
  send(b, 'bob', { type: 'propose', raise: 60n, mint: 30n, burn: 60n, payments: [], steps: [], backing: 30n });
  const branch = [];
  for (let i = 0; i < 6; i++) branch.push(mine(b, 'carol')); // heights 12 to 17
  assert.equal(b.proposal(1).proposer, id('bob'));
  assert.notEqual(history(a), history(b));

  for (const raw of branch) a.receive(raw);
  assert.equal(toHex(a.tip.hash), toHex(b.tip.hash));
  assert.equal(digest(a.state), digest(b.state));
  audit(a.state);
  // Proposal 1 is now bob's, with what happened to it on this branch.
  assert.equal(history(a), history(b));
  assert.equal(a.proposal(1).proposer, id('bob'));
  assert.notEqual(a.proposal(1).result.buybackCarried, carried);
  assert.equal(a.proposal(1).result.buybackCarried, b.proposal(1).result.buybackCarried);
  assert.equal(a.state.buyback, b.state.buyback);
  assert.equal(a.state.rentTotal, b.state.rentTotal);

  // Alice's proposal is not lost: her transaction waits again and becomes proposal 2 here.
  assert.equal(a.mempool.length, 1);
  b.receive(mine(a, 'alice'));
  assert.equal(a.state.proposal(2).proposer, id('alice'));
  assert.equal(digest(a.state), digest(b.state));
});

test('a branch that forked long ago is only fetched and replayed once it has shown more work', () => {
  const a = newChain();
  const b = newChain();
  for (let i = 0; i < 3; i++) b.receive(mine(a, 'alice'));
  for (let i = 0; i < 25; i++) mine(a, 'alice'); // a is at 28
  const branch = [];
  for (let i = 0; i < 30; i++) branch.push(mine(b, 'carol')); // b's blocks 4 to 33

  // b's block 4 builds on block 3, whose ledger a no longer has at hand. With less work
  // behind it than a's own chain, it is not worth replaying for: only its header is kept.
  assert.equal(a.receive(branch[0]).status, 'header');
  // The blocks after it wait. Up to height 28 the branch has no more work than a's chain: nothing to fetch.
  for (const raw of branch.slice(1, 25)) assert.equal(a.receive(raw).status, 'held');
  assert.deepEqual(a.missingBodies(16), []);
  assert.equal(a.tip.height, 28);
  assert.equal(toHex(a.bestHeader.hash), toHex(a.tip.hash));

  // One more header puts the branch ahead. Now its first block is wanted.
  assert.equal(a.receive(branch[25]).status, 'held');
  assert.equal(a.bestHeader.height, 29);
  assert.deepEqual(a.missingBodies(16).map((entry) => entry.height), [4]);
  for (const raw of branch.slice(26)) a.receive(raw);
  assert.equal(a.tip.height, 28); // still: nothing of the branch has been run

  // It arrives again. This time a rebuilds the ledger after block 3, runs block 4, and
  // everything that was waiting follows.
  a.receive(branch[0]);
  assert.equal(a.tip.height, 33);
  assert.equal(toHex(a.tip.hash), toHex(b.tip.hash));
  assert.equal(digest(a.state), digest(b.state));
  audit(a.state);
  assert.equal(a.held, 0);
  assert.deepEqual(a.missingBodies(16), []);
  for (let h = 1; h <= 33; h++) assert.equal(toHex(a.rawBlock(h)), toHex(b.rawBlock(h)), `block ${h}`);
});

test('the block file keeps the blocks of other branches, and a restart comes back on the branch with the most work', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-fork-'));
  try {
    let a = newChain({ dataDir: dir });
    const b = newChain();
    const c = newChain(); // follows a's first branch
    for (let i = 0; i < 5; i++) {
      const raw = mine(a, 'alice');
      b.receive(raw);
      c.receive(raw);
    }
    send(a, 'alice', { type: 'transfer', to: id('bob'), amount: 50n });
    const a6 = mine(a, 'alice');
    c.receive(a6);
    const b6 = mine(b, 'carol');
    const b7 = mine(b, 'carol');
    a.receive(b6);
    a.receive(b7);
    assert.equal(toHex(a.tip.hash), toHex(b.tip.hash));
    assert.equal(a.stored, 8); // five shared blocks, a6, b6, b7
    const expected = { tip: toHex(a.tip.hash), state: digest(a.state), root: toHex(a.stateRoot) };
    a.close();

    a = newChain({ dataDir: dir });
    assert.equal(toHex(a.tip.hash), expected.tip);
    assert.equal(a.tip.height, 7);
    assert.equal(digest(a.state), expected.state);
    assert.equal(toHex(a.stateRoot), expected.root);
    audit(a.state);
    assert.equal(a.stored, 8);
    assert.equal(a.entries.get(blockHash(a6)).status, 'valid'); // still known, though not on the chain

    // The first branch grows past the other one. a6 is on disk; its ledger is rebuilt when it is needed.
    const c7 = mine(c, 'dave');
    const c8 = mine(c, 'dave');
    assert.equal(a.receive(c7).status, 'header'); // same work as a's tip: not worth a replay yet
    assert.equal(a.receive(c8).status, 'held');
    assert.deepEqual(a.missingBodies(16).map((entry) => entry.height), [7]);
    a.receive(c7);
    assert.equal(a.tip.height, 8);
    assert.equal(toHex(a.tip.hash), toHex(c.tip.hash));
    assert.equal(digest(a.state), digest(c.state));
    assert.equal(a.state.account(id('bob')).hashes, 50n - 2n * 4n); // the transfer of a6 is back, less two blocks of rent
    audit(a.state);
    a.close();

    // And once more from disk: ten blocks stored, the chain is the eight-block branch.
    a = newChain({ dataDir: dir });
    assert.equal(a.stored, 10);
    assert.equal(toHex(a.tip.hash), toHex(c.tip.hash));
    assert.equal(digest(a.state), digest(c.state));
    a.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The network's own block spacing and half-life, where dating a block early moves the
// next block's difficulty by about a hundredth.
const AS_ON_THE_NETWORK = scaled({ initialBits: 0x2000ffff, targetSpacing: 60, asertHalflife: 6 * 3600 });
const FAR_AHEAD = () => AS_ON_THE_NETWORK.genesisTime + 10_000_000;

/**
 * Three chains with twelve blocks in common. One then gets two blocks dated on schedule,
 * another two blocks dated as early as a block may be: its second block is harder for
 * that, so its two weigh a little more than the other two.
 */
function twoBranchesOfTheSameLength(watcherOptions = {}) {
  const make = (options = {}) => new Chain({ params: AS_ON_THE_NETWORK, clock: FAR_AHEAD, ...options });
  const [honest, early, watcher] = [make(), make(), make(watcherOptions)];
  const onSchedule = (chain) => {
    const raw = mineBlock(chain, { minerId: key('alice').id, time: chain.tip.time + 60 });
    chain.addBlock(raw);
    return raw;
  };
  const datedEarly = () => {
    const raw = mineBlock(early, { minerId: key('mallory').id, time: early.medianTimePast() + 1 });
    early.addBlock(raw);
    return raw;
  };
  for (let i = 0; i < 12; i++) {
    const raw = onSchedule(honest);
    early.receive(raw);
    watcher.receive(raw);
  }
  const blocks = { h1: onSchedule(honest), h2: onSchedule(honest), e1: datedEarly(), e2: datedEarly() };
  assert.equal(early.tip.height, honest.tip.height);
  assert.ok(early.tip.work > honest.tip.work); // by about a hundredth of a block
  assert.ok(early.tip.time < honest.tip.time);
  return { honest, early, watcher, datedEarly, ...blocks };
}

test('a branch of the same length does not take over by dating its blocks early, and one block more does', () => {
  const { watcher, datedEarly, h1, h2, e1, e2 } = twoBranchesOfTheSameLength();
  assert.equal(watcher.receive(h1).status, 'tip');
  assert.equal(watcher.receive(h2).status, 'tip');
  assert.equal(watcher.receive(e1).status, 'side');
  const api = new ApiServer({ chain: watcher });
  watcher.addHeader(e2.subarray(0, 80));
  assert.equal(api.status().sync.behind, true);
  assert.equal(watcher.receive(e2).status, 'side'); // more work, but not by half a block
  assert.equal(api.status().sync.behind, false);
  assert.equal(toHex(watcher.tip.hash), blockHash(h2));
  const e3 = datedEarly();
  assert.equal(watcher.receive(e3).status, 'tip'); // a block more than the chain has
  assert.equal(toHex(watcher.tip.hash), blockHash(e3));

  // Seen the other way round, the early pair is the chain and the pair dated on schedule does not take over either.
  const other = twoBranchesOfTheSameLength();
  other.watcher.receive(other.e1);
  other.watcher.receive(other.e2);
  assert.equal(other.watcher.receive(other.h1).status, 'side');
  assert.equal(other.watcher.receive(other.h2).status, 'side');
  assert.equal(toHex(other.watcher.tip.hash), blockHash(other.e2));
});

test('a restart comes back on the branch the node was on, though a stored branch of the same length weighs a little more', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-fork-'));
  try {
    const { watcher, h1, h2, e1, e2 } = twoBranchesOfTheSameLength({ dataDir: dir });
    for (const raw of [h1, h2, e1, e2]) watcher.receive(raw);
    assert.equal(toHex(watcher.tip.hash), blockHash(h2));
    assert.equal(watcher.stored, 16);
    watcher.close();

    const again = new Chain({ params: AS_ON_THE_NETWORK, clock: FAR_AHEAD, dataDir: dir });
    assert.equal(again.stored, 16);
    assert.equal(toHex(again.tip.hash), blockHash(h2));
    assert.equal(again.entries.get(blockHash(e2)).status, 'valid'); // kept, and still not the chain
    again.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('after mining has stood still, a node on one of two first blocks follows the other branch as soon as it is a block longer', () => {
  // The first block after a long stop is as hard as the blocks before it, and the next
  // ones are far easier. Half of such a hard block is dozens of easy ones: measured by
  // that, a node would stay on its own first block while the other branch grew and grew.
  const params = scaled({ initialBits: 0x2000ffff, easiestBits: 0x207fffff, targetSpacing: 60, asertHalflife: 6 * 3600 });
  const t = { now: params.genesisTime + 60 };
  const make = () => new Chain({ params, clock: () => t.now });
  const [watcher, miners, lone] = [make(), make(), make()];
  const mineOn = (chain, name) => {
    const raw = mineBlock(chain, { minerId: key(name).id, time: t.now });
    chain.addBlock(raw);
    return raw;
  };
  for (let i = 0; i < 12; i++) {
    t.now += 60;
    const raw = mineOn(miners, 'alice');
    watcher.receive(raw);
    lone.receive(raw);
  }
  t.now += 36 * 3600; // a day and a half without a block
  const x13 = mineOn(lone, 'bob');
  t.now += 1;
  const y13 = mineOn(miners, 'carol');
  const hard = lone.tip.work - lone.tip.prev.work;
  assert.equal(watcher.receive(x13).status, 'tip');
  assert.equal(watcher.receive(y13).status, 'side'); // as much work as its own: first seen stays
  t.now += 60;
  const y14 = mineOn(miners, 'carol');
  assert.ok((miners.tip.work - miners.tip.prev.work) * 16n < hard); // block 14 is far easier than block 13
  assert.equal(watcher.receive(y14).status, 'tip'); // one block more, easy as it is
  assert.equal(toHex(watcher.tip.hash), blockHash(y14));
});

test('a block record spelled inside a transaction does not keep a cut-off block file from starting', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-fork-'));
  try {
    const a = newChain({ dataDir: dir });
    for (let i = 0; i < 5; i++) mine(a, 'alice');
    // The payments of a proposal are 36 bytes each that their sender chooses. Four of them
    // spell a whole record of the block file: its marker, a length, a checksum, and a
    // block made of block 1's own header and an empty coinbase.
    const made = Buffer.concat([a.headerOf(a.index[1]), Buffer.from([1, 0])]);
    const head = Buffer.alloc(12);
    Buffer.from('BHB1').copy(head, 0);
    head.writeUInt32LE(made.length, 4);
    sha256d(made).copy(head, 8, 0, 4);
    const record = Buffer.concat([head, made]);
    const stream = Buffer.alloc(4 * 36, 0x11);
    record.copy(stream, 30);
    stream.fill(0, 128);
    stream[128] = 1;
    const payments = [];
    let raise = 0n;
    for (let i = 0; i < 4; i++) {
      const amount = leToBigInt(stream.subarray(i * 36 + 20, i * 36 + 36));
      payments.push({ to: toHex(stream.subarray(i * 36, i * 36 + 20)), amount });
      raise += amount;
    }
    send(a, 'alice', { type: 'propose', raise, mint: 1n, burn: 0n, payments, steps: [], backing: 5n });
    const before = toHex(a.tip.hash);
    mine(a, 'alice'); // block 6 carries it, and is a block like any other
    const last = a.index[6];
    assert.ok(a.rawOf(last).includes(record));
    a.close();

    // A node that stops while writing block 6 leaves the file cut somewhere inside that
    // record. Wherever the cut falls, also behind the made-up record, the unfinished
    // block is dropped and the node starts on block 5.
    const file = path.join(dir, 'blocks.dat');
    const whole = fs.readFileSync(file);
    const start = last.offset - 12;
    const where = whole.subarray(last.offset).indexOf(record) + last.offset;
    const cuts = new Set([start + 1, start + 12, where, where + record.length, where + record.length + 1, whole.length - 1]);
    for (let cut = start + 5; cut < whole.length; cut += 23) cuts.add(cut);
    for (const cut of cuts) {
      fs.writeFileSync(file, whole.subarray(0, cut));
      const again = newChain({ dataDir: dir });
      assert.equal(toHex(again.tip.hash), before, `cut at ${cut}`);
      assert.equal(fs.statSync(file).size, start, `cut at ${cut}`);
      again.close();
    }
    // Damage in the middle of the file is still not trimmed away: with block 3's record
    // broken and whole blocks after it, the node says so and does not start.
    const broken = Buffer.from(whole);
    broken[a.index[3].offset + 81] ^= 0xff;
    fs.writeFileSync(file, broken);
    assert.throws(() => newChain({ dataDir: dir }), /is damaged at byte \d+ .* and has intact blocks after that point/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a block that breaks the rules is refused for good, but a tampered copy does not spoil the real one', () => {
  const a = newChain();
  const b = newChain();
  for (let i = 0; i < 4; i++) b.receive(mine(a, 'alice'));
  const before = { tip: toHex(a.tip.hash), state: digest(a.state) };
  const code = (action) => {
    try {
      action();
    } catch (e) {
      if (e instanceof BlockError) return e.code;
      throw e;
    }
    return 'accepted';
  };
  const miner = key('carol').id;
  const base = { version: a.template().version, prevHash: parentLink(a.tip.hash), bits: a.nextBits(), time: a.tip.time + 60, height: a.tip.height + 1, minerId: miner };

  // A block with real proof of work that commits to the wrong ledger state.
  const wrong = solve({ ...base, stateRoot: sha256(Buffer.from('not the state')) });
  const bad = serializeBlock(wrong.header, wrong.coinbase, []);
  assert.equal(code(() => a.receive(bad)), 'bad-state-root');
  assert.equal(code(() => a.receive(bad)), 'invalid'); // remembered
  assert.equal(a.entries.get(blockHash(bad)).status, 'invalid');
  // Nothing can be built on it either.
  const badEntry = a.entries.get(blockHash(bad));
  const child = solve({ version: base.version, prevHash: parentLink(badEntry.hash), bits: a.bitsAfter(badEntry), time: badEntry.time + 60, height: badEntry.height + 1, minerId: miner, stateRoot: sha256(Buffer.from('x')) });
  assert.equal(code(() => a.receive(serializeBlock(child.header, child.coinbase, []))), 'invalid');
  assert.equal(code(() => a.addHeader(child.header)), 'invalid');
  // A block whose parent nobody has heard of.
  const lost = solve({ ...base, prevHash: sha256(Buffer.from('nowhere')), stateRoot: sha256(Buffer.from('x')) });
  assert.equal(code(() => a.receive(serializeBlock(lost.header, lost.coinbase, []))), 'orphan');
  assert.deepEqual({ tip: toHex(a.tip.hash), state: digest(a.state) }, before);

  // A real block with two transactions, mined on b.
  send(b, 'alice', { type: 'transfer', to: id('bob'), amount: 5n });
  send(b, 'alice', { type: 'transfer', to: id('bob'), amount: 6n });
  const real = mine(b, 'carol');
  const { headerBytes, coinbase, txs } = parseBlock(real);
  assert.equal(txs.length, 2);
  // Repeating the last transaction gives the same merkle root. The copy is refused, and
  // so is one with a transaction swapped out, but neither says anything about the block itself.
  const repeated = serializeBlock(headerBytes, coinbase, [txs[0], txs[1], txs[1]]);
  assert.equal(code(() => a.receive(repeated)), 'bad-tx');
  const swapped = serializeBlock(headerBytes, coinbase, [txs[1], txs[0]]);
  assert.equal(code(() => a.receive(swapped)), 'bad-merkle');
  assert.equal(a.entries.get(blockHash(real)).status, 'header');
  assert.equal(a.receive(real).status, 'tip');
  assert.equal(digest(a.state), digest(b.state));
});

test('a tampered copy of a block does not turn a node against the real block', () => {
  // A merkle root does not tell a transaction from a node inside the tree. Two ids side
  // by side, 64 bytes, passed off as one entry give the root of the two real entries.
  const honest = newChain();
  const victim = newChain();
  for (let i = 0; i < 4; i++) victim.receive(mine(honest, 'alice'));
  const badMerkle = (e) => e instanceof BlockError && e.code === 'bad-merkle';

  // Block 5 is a coinbase and one transfer: a single 64-byte "coinbase" has its root.
  send(honest, 'alice', { type: 'transfer', to: id('bob'), amount: 5n });
  const b5 = mine(honest, 'carol');
  let p = parseBlock(b5);
  assert.equal(p.txs.length, 1);
  assert.throws(() => victim.receive(serializeBlock(p.headerBytes, Buffer.concat([sha256d(p.coinbase), sha256d(p.txs[0])]), [])), badMerkle);
  assert.equal(victim.entries.get(blockHash(b5)).status, 'header'); // the block is not blamed for the copy
  assert.equal(victim.receive(b5).status, 'tip');

  // Block 6 has three entries. The tree pairs the last with itself, so two 64-byte entries have its root.
  for (let i = 0; i < 2; i++) send(honest, 'alice', { type: 'transfer', to: id('bob'), amount: BigInt(6 + i) });
  const b6 = mine(honest, 'carol');
  p = parseBlock(b6);
  const ids = [sha256d(p.coinbase), ...p.txs.map((tx) => sha256d(tx))];
  assert.equal(ids.length, 3);
  // The second of them stands where a transaction would, and no transaction is that short: not a well-formed block at all.
  assert.throws(() => victim.receive(serializeBlock(p.headerBytes, Buffer.concat([ids[0], ids[1]]), [Buffer.concat([ids[2], ids[2]])])), (e) => e instanceof BlockError && e.code === 'malformed');
  assert.equal(victim.entries.get(blockHash(b6)).status, 'header');
  assert.equal(victim.receive(b6).status, 'tip');

  // The same while a block is only waiting for the one before it: the copy does not
  // take the real body's place, and the real one is checked when its turn comes.
  const b7 = mine(honest, 'carol');
  send(honest, 'alice', { type: 'transfer', to: id('bob'), amount: 9n });
  const b8 = mine(honest, 'carol');
  p = parseBlock(b8);
  victim.addHeader(b7.subarray(0, 80));
  victim.addHeader(b8.subarray(0, 80));
  assert.throws(() => victim.receive(serializeBlock(p.headerBytes, Buffer.concat([sha256d(p.coinbase), sha256d(p.txs[0])]), [])), badMerkle);
  assert.equal(victim.held, 0);
  assert.equal(victim.receive(b8).status, 'held');
  assert.equal(victim.receive(b7).status, 'tip');
  assert.equal(victim.tip.height, 8);
  assert.equal(toHex(victim.tip.hash), toHex(honest.tip.hash));
  assert.equal(digest(victim.state), digest(honest.state));
});

test('a block of a branch far behind the chain is not run or stored until that branch has the most work', () => {
  const a = newChain();
  const near = newChain();
  const far = newChain();
  for (let i = 0; i < 20; i++) {
    const raw = mine(a, 'alice');
    if (i < 18) near.receive(raw);
  }

  // A branch that starts at the very first block. The ledger before it is always at
  // hand (it is the empty one), so running it would cost nothing but the running. It is
  // still not run: only its header is kept, and what builds on it waits.
  const branch = [mine(far, 'carol'), mine(far, 'carol')];
  assert.equal(a.receive(branch[0]).status, 'header');
  assert.equal(a.entries.get(blockHash(branch[0])).status, 'header');
  assert.equal(a.receive(branch[1]).status, 'held');
  assert.equal(a.tip.height, 20);

  // A branch close behind is checked and kept at once, as before: here one that parted two blocks ago.
  const fork = mine(near, 'bob'); // its own block 19
  assert.equal(a.receive(fork).status, 'side');

  // The far branch grows until it has more work than a's chain. Then it is taken in, from its first block.
  while (far.tip.height < 22) branch.push(mine(far, 'carol'));
  for (const raw of branch.slice(2)) assert.equal(a.receive(raw).status, 'held');
  assert.equal(a.tip.height, 20);
  assert.deepEqual(a.missingBodies(16).map((entry) => entry.height), [1]);
  a.receive(branch[0]);
  assert.equal(a.tip.height, 22);
  assert.equal(toHex(a.tip.hash), toHex(far.tip.hash));
  assert.equal(digest(a.state), digest(far.state));
  audit(a.state);
  assert.equal(a.held, 0);
  assert.equal(a.holding.size, 0);
});

test('a body waiting for a block that never comes is let go once its branch has fallen behind', () => {
  const a = newChain();
  const b = newChain();
  for (let i = 0; i < 5; i++) b.receive(mine(a, 'alice'));
  const b6 = mine(b, 'carol');
  const b7 = mine(b, 'carol');
  a.addHeader(b6.subarray(0, 80)); // a hears of block 6 and never gets it
  assert.equal(a.receive(b7).status, 'held');
  assert.equal(a.held, b7.length);
  for (let i = 0; i < 20; i++) mine(a, 'alice'); // a's own chain moves on to 25
  assert.equal(a.held, b7.length); // nothing has needed the room yet
  a.letGo();
  assert.equal(a.held, 0);
  assert.equal(a.holding.size, 0);
  assert.equal(a.entries.get(blockHash(b7)).body, null);
  // A body that is still of use stays: one waiting on a branch close behind.
  const c = newChain();
  for (let h = 1; h <= 24; h++) c.receive(a.rawBlock(h));
  const c25 = mine(c, 'bob');
  const c26 = mine(c, 'bob');
  a.addHeader(c25.subarray(0, 80));
  assert.equal(a.receive(c26).status, 'held');
  a.letGo();
  assert.equal(a.held, c26.length);
  assert.equal(a.receive(c25).status, 'side'); // same work as a's own block 25, which was first
  assert.equal(toHex(a.tip.hash), toHex(c.tip.hash)); // and block 26 followed it in
  assert.equal(a.held, 0);
});

test('headers that came to nothing are forgotten, the lightest branches first, and the tree stays whole', () => {
  // A node that keeps 40 loose headers: ones without a block that are not on the way to the header with the most work.
  const a = newChain({ maxLooseHeaders: 40 });
  const ahead = newChain();
  const side = newChain();
  for (let i = 0; i < 30; i++) {
    const raw = mine(a, 'alice');
    ahead.receive(raw);
    if (i < 20) side.receive(raw);
  }
  // Three headers of blocks that build on a's tip: the header chain with the most work.
  const next = [mine(ahead, 'bob'), mine(ahead, 'bob'), mine(ahead, 'bob')];
  for (const raw of next) a.addHeader(raw.subarray(0, 80));
  assert.equal(a.bestHeader.height, 33);
  // Five headers of a branch that parted at block 20: behind, but with real work behind it.
  const branch = [];
  for (let i = 0; i < 5; i++) branch.push(mine(side, 'carol'));
  for (const raw of branch) a.addHeader(raw.subarray(0, 80));

  // And three hundred headers that each start a chain of their own at the first block.
  const junk = [];
  let refused = 0;
  for (let i = 0; i < 300; i++) {
    const header = mine(newChain(), `nobody ${i}`).subarray(0, 80);
    junk.push(toHex(hashHeader(header)));
    try {
      a.addHeader(header);
    } catch (e) {
      assert.ok(e instanceof BlockError && e.code === 'low-work', e.message);
      refused += 1;
    }
  }
  const kept = junk.filter((hex) => a.entries.has(hex)).length;
  assert.ok(kept <= 45, `${kept} of the 300 are kept`); // forty, and the eighth more that may come in between two looks
  assert.ok(kept >= 20, `${kept} of the 300 are kept`);
  assert.ok(refused > 0); // some went the moment they came
  // What has work behind it is all still there.
  for (const raw of [...next, ...branch]) assert.equal(a.entries.get(blockHash(raw)).status, 'header');
  assert.equal(a.bestHeader.height, 33);
  assert.equal(a.tip.height, 30);
  // The tree is whole: every block and header kept is found by its hash and builds on one that
  // is kept, which knows it is built on; and nothing is built on by a header that is gone.
  let counted = 0;
  for (const entry of a.entries.values()) {
    counted += 1;
    assert.equal(a.entries.get(entry.hex), entry);
    for (const child of builtOn(entry)) {
      assert.equal(child.prev, entry);
      assert.equal(a.entries.get(child.hex), child);
    }
    if (entry === a.genesis) continue;
    assert.equal(a.entries.get(entry.prev.hex), entry.prev);
    assert.ok(builtOn(entry.prev).includes(entry));
  }
  assert.equal(counted, a.entries.size);

  // A forgotten header is nothing the node holds against anyone: shown again, with its block, it is looked at afresh.
  const gone = junk.find((hex) => !a.entries.has(hex));
  assert.ok(gone);
  // And the node goes on as before: the branch with work behind it is taken in block by block, and the chain grows.
  assert.equal(a.receive(branch[0]).status, 'side');
  for (const raw of next) assert.equal(a.receive(raw).status, 'tip');
  assert.equal(a.tip.height, 33);
  audit(a.state);
});
