// Real blocks with real (easy) proof of work: validation, difficulty, mempool, storage.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scaled } from '../test-support/scaled.js';
import { eh, said } from '../test-support/amounts.js';
import { Chain, BlockError, BLOCK_VERSION } from '../src/chain.js';
import { mineBlock, solve } from '../src/mining.js';
import { parseBlock, serializeBlock, listedBytes, BLOCK_OVERHEAD_BYTES, MIN_BLOCK_BYTES } from '../src/block.js';
import { parseCoinbase } from '../src/coinbase.js';
import { smtRootFromProof, accountLeaf, referenceRoot, totalsPath, decodeTotals } from '../src/statetree.js';
import { bitsToTarget, targetToBits, work, difficulty, displayHash, hashHeader, meetsTarget, parentLink, parseHeader, headerBlockTime, DIFF1_TARGET } from '../src/pow.js';
import { getParams } from '../src/params.js';
import { audit, digest, TxError } from '../src/consensus.js';
import { signTx, decodeTx, txSize, MIN_TX_BYTES } from '../src/tx.js';
import { keyFromSeed, seedFromPassphrase } from '../src/keys.js';
import { sha256, sha256d, toHex } from '../src/util.js';

const PARAMS = scaled({
  initialBits: 0x2000ffff, // 256 expected hashes per block
  targetSpacing: 60,
  asertHalflife: 600,
  leadPeriod: 0, // a proposal is taken under consideration in the block that creates it
  stabilityWindow: 2,
  rentDivisor: 0, // no rent and no minimum fee, unless a test is about them
  minFee: 0n,
});
// Out of the 256-hash reward: 16 hashes of rent per account per block. (A minimum fee is so
// much a byte, and at a hash a byte one transfer would cost this whole reward: the tests
// about it run on bigger blocks.)
const RENTED = scaled({ ...PARAMS, rentDivisor: 16 });
const key = (name) => keyFromSeed(seedFromPassphrase(`seed:${name}`));
const id = (name) => toHex(key(name).id);

function setup({ params = PARAMS, ...options } = {}) {
  const t = { now: params.genesisTime + 1000 };
  const chain = new Chain({ params, clock: () => t.now, ...options });
  if (chain.tip.height > 0) t.now = chain.tip.time;
  const mine = (name = 'miner', step = params.targetSpacing) => {
    t.now += step;
    const out = chain.addBlock(mineBlock(chain, { minerId: key(name).id, time: t.now }));
    audit(chain.state);
    return out;
  };
  const send = (name, fields) => {
    const account = chain.pendingState().account(id(name));
    return chain.addTx(signTx({ fee: 0n, nonce: account.nonce, born: account.born, ...fields }, key(name), chain.chainId));
  };
  return { chain, mine, send, t };
}

/** Expects addBlock to fail with the given code and to leave the chain untouched. */
function rejects(chain, raw, code) {
  const before = { tip: toHex(chain.tip.hash), state: digest(chain.state) };
  assert.throws(
    () => chain.addBlock(raw),
    (e) => e instanceof BlockError && e.code === code,
    `expected ${code}`,
  );
  assert.equal(toHex(chain.tip.hash), before.tip);
  assert.equal(digest(chain.state), before.state);
}

test('blocks extend the chain and mint their expected hashes', () => {
  const { chain, mine } = setup();
  for (let i = 0; i < 6; i++) {
    const out = mine('alice');
    assert.equal(out.reward, 256n);
    assert.equal(out.stash, 0n);
    assert.equal(out.height, i + 1);
    // The first block sets the clock. Every second counted since then adds one unit.
    assert.equal(chain.state.pendingStash, [0n, 600n, 600n, 660n, 660n, 720n][i]);
  }
  assert.equal(chain.tip.height, 6);
  assert.equal(chain.state.minted, 6n * 256n);
  assert.equal(chain.state.account(id('alice')).hashes, 6n * 256n);
  assert.equal(chain.state.account(id('alice')).stash, 0n);
  assert.equal(chain.state.stashSupply, 0n);
  assert.equal(chain.state.pendingStash, BigInt(chain.state.clock));
  assert.equal(chain.blockSummary(3).stash, 0n);
  assert.equal(chain.blockSummary(0).stash, 0n);
  assert.equal(chain.stashReward(), 0n);
  // Blocks arriving exactly on schedule leave the difficulty where it started.
  assert.equal(chain.nextBits(), PARAMS.initialBits);
});

test('a block names the one before it by the lower 192 bits of its hash, the genesis block included', () => {
  const { chain, mine, t } = setup();
  const minerId = key('miner').id;
  const named = (height) => parseHeader(parseBlock(chain.rawBlock(height)).headerBytes).prevHash;
  // Block 1 builds on the genesis block, whose hash nobody mined.
  mine();
  assert.equal(toHex(named(1)), toHex(parentLink(chain.chainId)));
  assert.notEqual(toHex(named(1)), toHex(chain.chainId));
  mine();
  mine();
  for (let height = 1; height <= 3; height++) {
    assert.equal(toHex(named(height)), toHex(parentLink(chain.index[height - 1].hash)));
    assert.ok(named(height).subarray(24).equals(Buffer.alloc(8)), 'the top 64 bits are zero');
  }

  // The job for the next block names the tip the same way.
  const x = chain.template();
  assert.equal(toHex(x.parent), toHex(chain.tip.hash));
  assert.equal(toHex(x.prevHash), toHex(parentLink(chain.tip.hash)));
  // A header that carries the tip's whole hash names a block nobody knows.
  assert.notEqual(toHex(chain.tip.hash), toHex(parentLink(chain.tip.hash)));
  const whole = solve({ version: x.version, prevHash: chain.tip.hash, bits: x.bits, time: t.now + 60, height: x.height, minerId, stateRoot: x.stateRootFor(minerId) });
  const wholeBlock = serializeBlock(whole.header, whole.coinbase, []);
  rejects(chain, wholeBlock, 'stale');
  assert.throws(
    () => chain.receive(wholeBlock),
    (e) => e instanceof BlockError && e.code === 'orphan',
  );

  // Two blocks that the next header would name the same way cannot both be built on: the first stays.
  const good = solve({ version: x.version, prevHash: x.prevHash, bits: x.bits, time: t.now + 60, height: x.height, minerId, stateRoot: x.stateRootFor(minerId) });
  const goodBlock = serializeBlock(good.header, good.coinbase, []);
  const link = toHex(good.hash).slice(0, 48); // those 192 bits as text: what a node keeps the blocks it knows under
  chain.entries.byLink.set(link, chain.tip); // as if a block with the same lower 192 bits were already known
  assert.throws(
    () => chain.receive(goodBlock),
    (e) => e instanceof BlockError && e.code === 'link-taken',
  );
  chain.entries.byLink.delete(link);
  assert.equal(chain.receive(goodBlock).status, 'tip');
  assert.equal(chain.tip.height, 4);
  audit(chain.state);

  // The blocks a node knows are kept under those 192 bits, and found by the whole hash: a
  // hash that has only those bits in common with a block's is not that block's.
  const tip = toHex(chain.tip.hash);
  const near = `${tip.slice(0, 48)}${tip.endsWith('f') ? '0' : 'f'}${tip.slice(49)}`;
  assert.equal(chain.entries.get(tip), chain.tip);
  assert.equal(chain.heightOnChain(tip), 4);
  assert.equal(chain.entries.get(near), undefined);
  assert.equal(chain.entries.has(near), false);
  assert.equal(chain.blockByHash(near), null);
  assert.equal(chain.heightOnChain(near), undefined);
  assert.equal(chain.heightOfDisplayHash(Buffer.from(near, 'hex').reverse().toString('hex')), undefined);
  assert.equal(chain.heightOfDisplayHash(Buffer.from(tip, 'hex').reverse().toString('hex')), 4);
});

test('every header states the block time it was mined for, and the ledger decides what that must be', () => {
  // A block a minute to begin with here. A proposal halves that; from the block after it locks in, headers must say 30.
  const { chain, mine, send, t } = setup({ params: scaled({ ...PARAMS, minBackingDivisor: 0 }) });
  const minerId = key('miner').id;
  const stated = (height) => headerBlockTime(parseBlock(chain.rawBlock(height)).header.version);
  mine('alice');
  mine('alice');
  assert.equal(chain.blockTime(), 60);
  assert.equal(chain.template().version, BLOCK_VERSION | 60);
  assert.equal(stated(1), 60);
  assert.equal(chain.blockSummary(2).blockTime, 60);

  // A header that states no block time, or another one than the ledger's, is refused.
  let x = chain.template();
  const build = (version) => {
    const s = solve({ version, prevHash: x.prevHash, bits: x.bits, time: t.now + 60, height: x.height, minerId, stateRoot: x.stateRootFor(minerId) });
    return serializeBlock(s.header, s.coinbase, []);
  };
  rejects(chain, build(BLOCK_VERSION), 'bad-block-time');
  rejects(chain, build(BLOCK_VERSION | 30), 'bad-block-time');
  rejects(chain, build(BLOCK_VERSION | 61), 'bad-block-time');
  // The bits miners roll are not part of it.
  t.now += 60;
  assert.equal(chain.addBlock(build((BLOCK_VERSION | 60 | 0x1fffe000) >>> 0)).status, 'tip');

  // Blocks exactly a minute apart leave the difficulty where it began.
  for (let i = 0; i < 3; i++) mine('alice');
  assert.equal(chain.nextBits(), PARAMS.initialBits);

  // A proposal that halves the block time: taken up, minted, locked in.
  send('alice', { type: 'propose', raise: 10n, mint: 100n, burn: 10n, payments: [], steps: [{ param: 'blocktime', direction: 'halve' }], backing: 20n });
  mine(); // taken up at once (no lead period here); backing covers only part of the scheduled sale
  const { key: proposalKey, id: number, baseMint, mint } = chain.state.active;
  send('alice', { type: 'bid', proposal: number, key: proposalKey, auction: 'mint', stash: baseMint + mint });
  mine(); // Pass covers the scheduled and extra stash, Fail is short
  assert.equal(chain.proposal(number).leader, 'mint');
  while (chain.state.active) {
    assert.equal(chain.template().version & 0x1fff, 60); // still a minute until it locks in
    mine();
  }
  assert.equal(chain.proposal(number).status, 'minted');
  const lockedAt = chain.tip.height;
  assert.equal(stated(lockedAt), 60); // the block it locked in at was still mined for a minute
  assert.equal(chain.blockTime(), 30);
  x = chain.template();
  assert.equal(x.version, BLOCK_VERSION | 30);
  rejects(chain, build(BLOCK_VERSION | 60), 'bad-block-time');

  // From here the plan is a block every 30 seconds. Blocks that come at that pace leave
  // the difficulty alone (under the old plan they would have been early, and raised it);
  // blocks 15 seconds apart are early now, and raise it.
  const bitsBefore = chain.nextBits();
  for (let i = 0; i < 4; i++) mine('alice', 30);
  assert.equal(stated(chain.tip.height), 30);
  assert.equal(chain.nextBits(), bitsBefore);
  for (let i = 0; i < 4; i++) mine('alice', 15);
  assert.ok(bitsToTarget(chain.nextBits()) < bitsToTarget(bitsBefore));
  audit(chain.state);

  // A second chain given the same blocks agrees, checking each stated block time itself.
  const other = new Chain({ params: chain.params, clock: () => t.now });
  for (let h = 1; h <= chain.tip.height; h++) other.receive(chain.rawBlock(h));
  assert.equal(toHex(other.tip.hash), toHex(chain.tip.hash));
  assert.equal(other.nextBits(), chain.nextBits());
  assert.equal(digest(other.state), digest(chain.state));
});

test('a block may be as big as the block size governance has set, and no bigger', () => {
  // The smallest block size there is.
  const { chain, mine, t } = setup({ params: scaled({ ...PARAMS, maxBlockBytes: MIN_BLOCK_BYTES }) });
  mine('alice');
  mine('alice');
  assert.equal(chain.blockBytes(), 676);
  assert.equal(chain.blockBytes(), MIN_BLOCK_BYTES);
  // Forty plain transfers are waiting: 241 bytes each, almost 10,000 bytes of them.
  const txs = [];
  for (let nonce = 0; nonce < 40; nonce++) {
    const raw = signTx({ type: 'transfer', to: id('bob'), amount: 1n, fee: 0n, nonce, born: 1 }, key('alice'), chain.chainId);
    txs.push(raw);
    chain.addTx(raw);
  }
  // The block the node builds stays inside the limit and takes the rest later.
  const x = chain.template();
  // What a block has room for after its header and coinbase, in transfers and the byte that counts each one's length.
  assert.equal(x.txs.length, Math.floor((MIN_BLOCK_BYTES - BLOCK_OVERHEAD_BYTES) / listedBytes(241)));
  assert.equal(x.txs.length, 1);
  const minerId = key('miner').id;
  // One built by hand with all forty is over it, and refused.
  const all = solve({ version: x.version, prevHash: x.prevHash, bits: x.bits, time: t.now + 60, height: x.height, minerId, stateRoot: chain.stateRootAfter(txs, minerId), txids: txs.map((tx) => sha256d(tx)) });
  const tooBig = serializeBlock(all.header, all.coinbase, txs);
  assert.ok(tooBig.length > MIN_BLOCK_BYTES);
  rejects(chain, tooBig, 'too-large');
  const out = mine('alice');
  assert.ok(chain.rawBlock(out.height).length <= MIN_BLOCK_BYTES);
  assert.equal(chain.blockSummary(out.height).transactions, x.txs.length);
  for (let i = 1; i < txs.length; i++) mine('alice');
  assert.equal(chain.mempool.length, 0);
  assert.equal(chain.state.account(id('bob')).hashes, 40n);
});

test('the hashes ever mined always equal the total work in the chain', () => {
  const { chain, mine } = setup();
  let totalWork = 0n;
  for (let i = 0; i < 40; i++) {
    const out = mine('alice', i < 25 ? 1 : 200); // a burst of fast blocks, then slow ones
    const entry = chain.index[out.height];
    assert.equal(out.reward, work(bitsToTarget(entry.bits)));
    totalWork += out.reward;
  }
  assert.equal(chain.state.minted, totalWork);
  assert.equal(chain.state.account(id('alice')).hashes, totalWork);
});

test('blocks that arrive too fast raise the difficulty, and the reward rises with it', () => {
  const { chain, mine } = setup();
  const rewards = [];
  for (let i = 0; i < 30; i++) rewards.push(mine('alice', 1).reward);
  assert.equal(rewards[0], 256n);
  assert.equal(rewards[1], 256n);
  assert.ok(rewards[29] > 4n * 256n, `reward after a burst was ${rewards[29]}`);
  for (let i = 1; i < rewards.length; i++) assert.ok(rewards[i] >= rewards[i - 1]);
  // Then a long quiet stretch: difficulty comes back down, but never below the starting level.
  let last;
  for (let i = 0; i < 6; i++) last = mine('alice', 3000).reward;
  assert.equal(last, 256n);
  assert.equal(chain.nextBits(), PARAMS.initialBits);
});

test('the chain can start harder than the easiest block: slow blocks bring the difficulty down to the easiest and no further', () => {
  // Block 1 takes 256 expected hashes, the easiest block 2.
  const params = scaled({ ...PARAMS, initialBits: 0x2000ffff, easiestBits: 0x207fffff });
  const { chain, mine } = setup({ params });
  assert.equal(chain.nextBits(), 0x2000ffff);
  assert.equal(mine('alice').reward, 256n);
  assert.equal(mine('alice').reward, 256n); // on schedule: where it started
  // Fast blocks: harder than it started.
  let reward;
  for (let i = 0; i < 12; i++) reward = mine('alice', 1).reward;
  assert.ok(reward > 256n, `reward after a burst was ${reward}`);
  // Then nothing for a long time: easier than it started, down to the easiest block, and there it stops.
  const rewards = [];
  for (let i = 0; i < 5; i++) rewards.push(mine('alice', 3000).reward);
  // A block's difficulty is set by the time of the block before it, so the wait shows from the second one on.
  assert.ok(rewards[1] < 256n && rewards[1] > 2n, `second slow block paid ${rewards[1]}`);
  assert.equal(rewards.at(-1), work(bitsToTarget(0x207fffff)));
  assert.equal(rewards.at(-1), 2n);
  assert.equal(chain.nextBits(), 0x207fffff);
  assert.equal(chain.state.minted, chain.state.account(id('alice')).hashes);

  // The first block can be as easy as the easiest, never easier.
  assert.throws(() => scaled({ initialBits: 0x207fffff, easiestBits: 0x2000ffff }), /must not be easier/);
});

test('the launch timestamp and message match the header of Bitcoin block 980877', () => {
  const header = Buffer.from('00a00320b3716aedd5788da2f5fb6c4876aa1f94275af10e0237010000000000000000001469934a19b4c8acaa3e765514f4f218db3e712afbf8a8691820ff6b8c6df8e3c45f276b09170217e57e2ac6', 'hex');
  const params = getParams();
  assert.equal(params.genesisTime, parseHeader(header).time);
  assert.ok(params.genesisMessage.includes(`Bitcoin block 980877, ${displayHash(hashHeader(header))}.`));
});

test('a block a minute: the network starts at 50 EH per day, and can fall to Bitcoin difficulty 1', () => {
  const params = getParams();
  const first = bitsToTarget(params.initialBits);
  assert.equal(params.targetSpacing, 60);
  assert.equal(params.initialBits, targetToBits((1n << 256n) / (50n * 10n ** 18n / 1440n) - 1n));
  assert.equal(bitsToTarget(params.easiestBits), DIFF1_TARGET);
  const chain = new Chain({ params });
  assert.equal(displayHash(chain.chainId), '78399ee3d304e5aaa3d006613de154945c98ea635d696b4e5bbc505e934507a7');
  assert.equal(chain.nextBits(), params.initialBits);
  assert.equal(chain.next.reward, work(first)); // what block 1 pays: one hash for each it is expected to take
  assert.equal(chain.next.reward, 34_722_261_719_285_059n);
  assert.deepEqual(chain.minimums(), { feePerByte: 5_000_000_000_000n, backing: chain.next.reward });
  assert.equal(chain.blockBytes(), 16_384);
  assert.equal(chain.longestTx(), 15_981);
  assert.equal(params.asertHalflife, 6 * 3600);
  assert.equal(params.leadPeriod * params.targetSpacing, 6 * 3600);
  assert.equal(params.stabilityWindow * params.targetSpacing, 24 * 3600);
  assert.deepEqual(params.feeSplit, { miners: 1, buyback: 1 });
  assert.equal(params.rentDivisor, 2 ** 36);
  assert.equal(params.byteRentHeight, 1);
  assert.equal(chain.rentPerByte(), true);
  assert.equal(chain.stashReward(), 0n);
  assert.ok(Math.abs(difficulty(first) - 8_084_283) < 1, String(difficulty(first)));
  chain.close();
});

test('invalid blocks are rejected and change nothing', () => {
  const { chain, mine, t } = setup();
  mine('alice');
  mine('alice');
  const minerId = key('alice').id;
  const tpl = () => chain.template();

  // Not on the tip.
  const good = mineBlock(chain, { minerId, time: t.now + 60 });
  chain.addBlock(good);
  t.now += 60;
  rejects(chain, good, 'stale');

  // Wrong difficulty bits (claims an easier target).
  {
    const x = tpl();
    const s = solve({ version: x.version, prevHash: x.prevHash, bits: 0x207fffff, time: t.now + 60, height: x.height, minerId, stateRoot: x.stateRootFor(minerId) });
    rejects(chain, serializeBlock(s.header, s.coinbase, []), 'bad-bits');
  }
  // Proof of work that does not meet the target.
  {
    const x = tpl();
    const s = solve({ version: x.version, prevHash: x.prevHash, bits: x.bits, time: t.now + 60, height: x.height, minerId, stateRoot: x.stateRootFor(minerId) });
    const header = Buffer.from(s.header);
    for (let nonce = 0; ; nonce++) {
      header.writeUInt32LE(nonce, 76);
      if (!meetsTarget(hashHeader(header), x.target)) break;
    }
    rejects(chain, serializeBlock(header, s.coinbase, []), 'high-hash');
  }
  // Timestamp not after the median of recent blocks, and too far in the future.
  {
    const x = tpl();
    const old = solve({ version: x.version, prevHash: x.prevHash, bits: x.bits, time: chain.medianTimePast(), height: x.height, minerId, stateRoot: x.stateRootFor(minerId) });
    rejects(chain, serializeBlock(old.header, old.coinbase, []), 'time-too-old');
    const future = solve({ version: x.version, prevHash: x.prevHash, bits: x.bits, time: t.now + PARAMS.maxFutureTime + 1, height: x.height, minerId, stateRoot: x.stateRootFor(minerId) });
    rejects(chain, serializeBlock(future.header, future.coinbase, []), 'time-too-new');
  }
  // Coinbase that states the wrong height.
  {
    const x = tpl();
    const s = solve({ version: x.version, prevHash: x.prevHash, bits: x.bits, time: t.now + 60, height: x.height + 1, minerId, stateRoot: x.stateRootFor(minerId) });
    rejects(chain, serializeBlock(s.header, s.coinbase, []), 'bad-coinbase');
  }
  // Coinbase that commits to some other ledger state.
  {
    const x = tpl();
    const s = solve({ version: x.version, prevHash: x.prevHash, bits: x.bits, time: t.now + 60, height: x.height, minerId, stateRoot: sha256(Buffer.from('another state')) });
    rejects(chain, serializeBlock(s.header, s.coinbase, []), 'bad-state-root');
  }
  // Transactions that do not match the merkle root, are invalid, or repeat.
  {
    const transfer = (amount, nonce) =>
      signTx({ type: 'transfer', to: id('bob'), amount, fee: 0n, nonce, born: 1 }, key('alice'), chain.chainId);
    const fine = transfer(5n, 0);
    const tooMuch = transfer(10n ** 9n, 0);
    const x = tpl();
    const base = { version: x.version, prevHash: x.prevHash, bits: x.bits, time: t.now + 60, height: x.height, minerId, stateRoot: x.stateRootFor(minerId) };

    const empty = solve(base);
    rejects(chain, serializeBlock(empty.header, empty.coinbase, [fine]), 'bad-merkle');

    const broke = solve({ ...base, txids: [sha256d(tooMuch)] });
    rejects(chain, serializeBlock(broke.header, broke.coinbase, [tooMuch]), 'bad-tx');

    const twice = solve({ ...base, txids: [sha256d(fine), sha256d(fine)] });
    rejects(chain, serializeBlock(twice.header, twice.coinbase, [fine, fine]), 'bad-tx');

    // Bytes that are no transaction: long enough to be one, they are read and refused as one.
    const garbage = Buffer.alloc(300, 'not a transaction ');
    const junk = solve({ ...base, txids: [sha256d(garbage)] });
    rejects(chain, serializeBlock(junk.header, junk.coinbase, [garbage]), 'bad-tx');
    // Shorter than any transaction can be, the block is not even well formed. (A block
    // could otherwise list millions of empty transactions for a node to walk through.)
    const stub = Buffer.from('not a transaction');
    const short = solve({ ...base, txids: [sha256d(stub)] });
    rejects(chain, serializeBlock(short.header, short.coinbase, [stub]), 'malformed');
    const none = solve({ ...base, txids: [sha256d(Buffer.alloc(0))] });
    rejects(chain, serializeBlock(none.header, none.coinbase, [Buffer.alloc(0)]), 'malformed');

    rejects(chain, Buffer.from('short'), 'malformed');

    // And the same transaction in a well-formed block is accepted.
    // A block built outside the node has to work out its own state root.
    const ok = solve({ ...base, txids: [sha256d(fine)], stateRoot: chain.stateRootAfter([fine], minerId) });
    chain.addBlock(serializeBlock(ok.header, ok.coinbase, [fine]));
    assert.equal(chain.state.account(id('bob')).hashes, 5n);
  }
});

test('the mempool feeds blocks, splits their fees between the miner and the buyback, and drops what stops being valid', () => {
  const { chain, mine, send } = setup();
  mine('alice');
  mine('alice');
  const first = send('alice', { type: 'transfer', to: id('bob'), amount: 100n, fee: 4n });
  send('alice', { type: 'transfer', to: id('carol'), amount: 50n, fee: 1n });
  assert.equal(chain.mempool.length, 2);
  // The node refuses what cannot be valid on top of what is already waiting.
  assert.throws(() => send('alice', { type: 'transfer', to: id('bob'), amount: 10n ** 6n }), TxError);
  assert.throws(() => chain.addTx(chain.mempool[0].raw), /already waiting/);
  assert.throws(
    () => chain.addTx(signTx({ type: 'transfer', to: id('bob'), amount: 1n, fee: 0n, nonce: 7, born: 1 }, key('alice'), chain.chainId)),
    /nonce must be 2/,
  );
  assert.throws(() => chain.addTx(Buffer.from('junk')), /malformed/);

  const template = chain.template();
  assert.equal(template.txs.length, 2);
  assert.equal(template.fees, 2n); // the miner's half of the 4-hash fee; the 1-hash fee is too small to split
  mine('dave');
  assert.equal(chain.mempool.length, 0);
  assert.equal(chain.state.account(id('bob')).hashes, 100n);
  assert.equal(chain.state.account(id('carol')).hashes, 50n);
  assert.equal(chain.state.account(id('dave')).hashes, 256n + 2n);
  assert.equal(chain.state.buyback, 3n);
  assert.equal(chain.state.account(id('alice')).hashes, 512n - 155n);
  assert.equal(chain.blockSummary(3).transactions, 2);
  assert.equal(parseBlock(chain.rawBlock(3)).txs.length, 2);
  assert.equal(toHex(decodeTx(parseBlock(chain.rawBlock(3)).txs[0]).id), first);
});

test('a proposal runs to a mint through real blocks', () => {
  const { chain, mine, send } = setup();
  mine('alice');
  mine('alice');
  mine('bob'); // height 3
  assert.equal(chain.state.stashSupply, 0n);
  mine('carol');
  mine('carol'); // carol has 512 hashes
  send('alice', { type: 'propose', raise: 300n, mint: 3000n, burn: 100n, payments: [{ to: id('dave'), amount: 200n }], backing: 2n });
  mine(); // Height 6. At 1 hash per 10 stash, the buyback covers 20 of the 3720 for sale.
  assert.equal(chain.state.active.id, 1);
  const { key } = chain.proposal(1);
  send('carol', { type: 'bid', proposal: 1, key, auction: 'mint', stash: 3700n });
  send('bob', { type: 'bid', proposal: 1, key, auction: 'nonmint', stash: 20n });
  mine(); // height 7: mint leads
  assert.equal(chain.proposal(1).leader, 'mint');
  // It has to lead for the stability window: two block times, 120 seconds on the ledger's
  // clock. The clock goes by the median date of the last eleven blocks, and on a chain as
  // short as this one that median moves on only with every other block: 60 seconds with
  // block 8, none with block 9, 60 with block 10.
  mine();
  mine();
  assert.equal(chain.proposal(1).status, 'open');
  mine(); // height 10
  const p = chain.proposal(1);
  assert.equal(chain.state.active, null); // a decided proposal leaves the ledger state and becomes history
  assert.equal(p.status, 'minted');
  assert.deepEqual(chain.state.account(id('carol')), { hashes: 512n - 370n, stash: 3700n, nonce: 1, born: 4 });
  assert.equal(chain.state.account(id('dave')).hashes, 200n);
  assert.equal(p.baseMint, 720n);
  assert.equal(p.result.baseBurned, 72n);
  assert.equal(p.result.stashBurned, 20n);
  assert.equal(chain.state.burned, 100n + 72n);
  assert.equal(chain.state.stashSupply, 3700n);
});

test('ten days of scheduled stash sell in full on Fail at the price set by the proposal', () => {
  const hour = 3600;
  const params = scaled({ ...PARAMS, targetSpacing: hour, stashPerDay: getParams().stashPerDay });
  const { chain, t, mine, send } = setup({ params });
  t.now = params.genesisTime;
  // With hourly blocks the median of the previous eleven reaches hour 240 at block 246.
  for (let i = 0; i < 245; i++) mine('alice');
  const perHash = 10n ** 18n; // 1 stash per hash on this small chain
  send('alice', { type: 'propose', raise: 1n, mint: perHash, burn: 1n, payments: [], backing: 1n });
  mine('alice');
  const p = chain.state.active;
  assert.equal(chain.state.clock, 10 * 86_400);
  assert.equal(eh(p.baseMint), '10000');
  assert.equal(chain.state.pendingStash, 0n);
  assert.equal(chain.state.stashSupply, 0n);
  // The backing covers the first stash and the bidder buys the rest.
  send('alice', { type: 'bid', proposal: p.id, key: p.key, auction: 'nonmint', stash: p.baseMint - perHash });
  mine('alice');
  mine('alice');
  mine('alice');
  const closed = chain.proposal(p.id);
  assert.equal(closed.status, 'rejected');
  assert.equal(closed.result.baseMinted, p.baseMint);
  assert.equal(closed.result.baseBurned, 10_000n);
  assert.equal(eh(chain.state.account(id('alice')).stash), '9999');
  assert.equal(eh(chain.state.pendingStash), '125'); // three more hours
});

/** A chain whose blocks are dated as the test says. `at(date)` mines one and returns the seconds it added to the clock of governance. */
function dated(options) {
  const { chain, t } = setup(options);
  const at = (date) => {
    const before = chain.state.clock;
    chain.addBlock(mineBlock(chain, { minerId: key('miner').id, time: date }));
    audit(chain.state);
    return chain.state.clock - before;
  };
  /** Mines `count` blocks, `step` seconds apart, dated by the clock on the wall. */
  const run = (count, step = PARAMS.targetSpacing) => Array.from({ length: count }, () => at((t.now += step)));
  return { chain, t, at, run };
}

test('the clock the periods are counted on goes by the median date of the last eleven blocks', () => {
  const { chain, run } = dated();
  // A block a minute, the first one 1060 seconds after the date of the genesis block.
  //   Block 1 adds nothing: the clock reads the blocks before a block, and there is one.
  //   Block 2 adds the time between the genesis block and block 1, which counts as a stop: ten block times.
  //   Up to block 11 the median is over the blocks there are, and moves on with every other one.
  //   From block 12 it moves on with every block, by the minute between two blocks.
  assert.deepEqual(run(20), [0, 600, 0, 60, 0, 60, 0, 60, 0, 60, 0, 60, 60, 60, 60, 60, 60, 60, 60, 60]);
  assert.equal(chain.state.clock, 1380);

  // Mining stands still for three days, and then blocks come four seconds apart. The median
  // date is the date of the sixth-newest block. So the first six blocks count the last six
  // minutes before the stop, the seventh counts the stop, as ten block times, and from
  // then on a block counts the four seconds it took.
  assert.deepEqual([...run(1, 3 * 86_400), ...run(12, 4)], [60, 60, 60, 60, 60, 60, 600, 4, 4, 4, 4, 4, 4]);
});

test('after mining has stood still, the blocks that are owed do not carry a proposal through its stability window', () => {
  // A stability window of 30 block times: half an hour.
  const { chain, mine, send } = setup({ params: scaled({ ...PARAMS, stabilityWindow: 30 }) });
  mine('alice');
  mine('bob');
  mine('carol');
  mine('carol');
  for (let i = 0; i < 16; i++) mine(); // height 20
  send('alice', { type: 'propose', raise: 300n, mint: 3000n, burn: 100n, payments: [{ to: id('dave'), amount: 200n }], backing: 2n });
  mine(); // 21: taken up
  const proposal = chain.proposal(1);
  send('carol', { type: 'bid', proposal: 1, key: proposal.key, auction: 'mint', stash: proposal.baseMint + proposal.mint });
  send('bob', { type: 'bid', proposal: 1, key: proposal.key, auction: 'nonmint', stash: 20n });
  mine(); // 22: mint leads
  assert.equal(chain.proposal(1).leader, 'mint');
  const since = chain.state.clock;

  // Mining stops for three days. When it is back the difficulty is as low as it goes and
  // blocks come four seconds apart: forty of them here, blocks 23 to 62.
  mine('miner', 3 * 86_400);
  for (let i = 0; i < 39; i++) mine('miner', 4);
  // Counted in blocks, the window of 30 would be over. On the clock it is 18 minutes and 12
  // seconds: the six minutes before the stop that the median date had still to cover, ten
  // for the stop, and four seconds for each of the 33 blocks since.
  assert.equal(chain.proposal(1).status, 'open');
  assert.equal(chain.state.clock - since, 6 * 60 + 600 + 33 * 4);

  // It locks in when the clock has counted the half hour, and not a block sooner.
  while (chain.state.clock - since < 1800 - 4) mine('miner', 4);
  assert.equal(chain.proposal(1).status, 'open');
  mine('miner', 4);
  assert.equal(chain.state.clock - since, 1800);
  assert.equal(chain.proposal(1).status, 'minted');
});

test('dates set ahead only borrow time on the clock, a few blocks dated wrongly hardly move it, and holding it back costs difficulty', () => {
  const AHEAD = PARAMS.maxFutureTime; // how far ahead of the clock on the wall a block may be dated: two hours
  /** How far the clock of governance has run ahead of the clock on the wall since block 20. */
  const started = ({ chain, t, run }) => {
    run(20);
    const from = { clock: chain.state.clock, now: t.now };
    return () => chain.state.clock - from.clock - (t.now - from.now);
  };
  /** A date as an honest miner sets it: the clock on the wall, and later than the median as every date must be. */
  const honest = ({ chain, t }) => Math.max(t.now, chain.medianTimePast() + 1);

  // One miner finds every block and dates each as far ahead as gets it the most: eleven
  // minutes after the last one, up to the two hours a date may be ahead.
  const a = dated();
  const gained = started(a);
  let date = a.t.now;
  let most = 0;
  for (let i = 0; i < 40; i++) {
    a.t.now += 60;
    date = Math.min(date + 660, a.t.now + AHEAD);
    assert.ok(a.at(date) <= 600, 'no block adds more than ten block times');
    most = Math.max(most, gained());
  }
  assert.equal(most, 6480); // the clock got 108 minutes ahead: never more than the two hours
  assert.ok(most <= AHEAD);
  // Honest dates again. The median date is ahead of the clock on the wall, so the clock of
  // governance all but stands still until that has caught up: the time was borrowed.
  for (let i = 0; i < 140; i++) {
    a.t.now += 60;
    a.at(honest(a));
  }
  assert.ok(gained() <= 0, `ahead by ${gained()} seconds in the end`);

  // A miner who finds every fourth block and dates it two hours ahead, or as early as a
  // date may be. The median of eleven is not moved by three of them: after 200 blocks the
  // clock is within two block times of where it would be.
  for (const wrong of [({ t }) => t.now + AHEAD, ({ chain }) => chain.medianTimePast() + 1]) {
    const b = dated();
    const off = started(b);
    for (let i = 0; i < 200; i++) {
      b.t.now += 60;
      b.at(i % 4 === 0 ? wrong(b) : honest(b));
    }
    assert.ok(Math.abs(off()) <= 2 * 60, `off by ${off()} seconds`);
  }

  // A miner who finds every block can hold the clock back, by dating each a second after
  // the median. The difficulty goes by the same dates: it takes them for blocks that come
  // far too fast, and here it has risen more than thirtyfold after an hour of this.
  const c = dated();
  const behind = started(c);
  const before = work(bitsToTarget(c.chain.nextBits()));
  for (let i = 0; i < 60; i++) {
    c.t.now += 60;
    c.at(c.chain.medianTimePast() + 1);
  }
  assert.ok(behind() < -3400, `behind by ${-behind()} seconds`); // the clock counted about a minute of the hour
  assert.ok(work(bitsToTarget(c.chain.nextBits())) > 32n * before);
});

test('the chain reloads from disk into exactly the same state', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-test-'));
  try {
    const a = setup({ dataDir: dir });
    a.mine('alice');
    a.mine('alice');
    a.mine('bob');
    a.send('alice', { type: 'transfer', to: id('dave'), amount: 12n, fee: 2n });
    a.send('alice', { type: 'propose', raise: 300n, mint: 100n, burn: 300n, payments: [], backing: 2n });
    a.mine('carol', 7);
    a.send('bob', { type: 'bid', proposal: 1, key: a.chain.proposal(1).key, auction: 'mint', stash: 30n });
    a.mine('carol', 300);
    const expected = { height: a.chain.tip.height, hash: toHex(a.chain.tip.hash), state: digest(a.chain.state), bits: a.chain.nextBits(), block4: toHex(a.chain.rawBlock(4)) };
    a.chain.close();

    const b = new Chain({ params: PARAMS, dataDir: dir });
    assert.equal(b.tip.height, expected.height);
    assert.equal(toHex(b.tip.hash), expected.hash);
    assert.equal(digest(b.state), expected.state);
    assert.equal(b.nextBits(), expected.bits);
    assert.equal(toHex(b.rawBlock(4)), expected.block4);
    assert.equal(b.proposal(1).status, 'open');
    b.close();

    // A write cut off mid-block (for example by a crash) is ignored and trimmed away.
    const file = path.join(dir, 'blocks.dat');
    const size = fs.statSync(file).size;
    fs.appendFileSync(file, Buffer.concat([Buffer.from('BHB1'), Buffer.from([0x40, 0x00, 0x00, 0x00, 1, 2, 3])]));
    const c = setup({ dataDir: dir });
    assert.equal(c.chain.tip.height, expected.height);
    assert.equal(fs.statSync(file).size, size);
    c.mine('alice');
    assert.equal(c.chain.tip.height, expected.height + 1);
    c.chain.close();

    const d = new Chain({ params: PARAMS, dataDir: dir });
    assert.equal(d.tip.height, expected.height + 1);
    d.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a stored block that breaks a rule when it is run is named by its place in the block file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-test-'));
  try {
    const a = setup({ dataDir: dir });
    for (let i = 0; i < 3; i++) a.mine('alice');
    // Another block 3 beside the chain's: kept, as the fourth record of the file.
    const b = setup();
    for (let h = 1; h <= 2; h++) b.chain.receive(a.chain.rawBlock(h));
    b.t.now = a.chain.index[2].time;
    b.mine('bob');
    assert.equal(a.chain.receive(b.chain.rawBlock(3)).status, 'side');
    // A block 4 with proof of work whose coinbase commits to a ledger it does not produce.
    const x = a.chain.template();
    const bad = solve({ version: x.version, prevHash: x.prevHash, bits: x.bits, time: a.t.now + 60, height: x.height, minerId: key('alice').id, stateRoot: Buffer.alloc(32, 7) });
    const badBlock = serializeBlock(bad.header, bad.coinbase, []);
    assert.throws(
      () => a.chain.receive(badBlock),
      (e) => e instanceof BlockError && e.code === 'bad-state-root',
    );
    a.chain.close();
    // A node never stores such a block. Put into the file as one is stored, it is the fifth
    // record there and would be the chain's fourth block.
    const head = Buffer.alloc(12);
    Buffer.from('BHB1').copy(head, 0);
    head.writeUInt32LE(badBlock.length, 4);
    sha256d(badBlock).copy(head, 8, 0, 4);
    fs.appendFileSync(path.join(dir, 'blocks.dat'), Buffer.concat([head, badBlock]));
    assert.throws(() => new Chain({ params: PARAMS, dataDir: dir }), /stored block 5 in .* is invalid: coinbase does not commit to the ledger state this block produces/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a damaged block file stops the node instead of silently losing blocks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-test-'));
  try {
    const a = setup({ dataDir: dir });
    for (let i = 0; i < 10; i++) a.mine('alice');
    const entries = a.chain.index.slice();
    const tip = toHex(a.chain.tip.hash);
    a.chain.close();
    const file = path.join(dir, 'blocks.dat');
    const pristine = fs.readFileSync(file);
    const damage = (mutate) => {
      const copy = Buffer.from(pristine);
      mutate(copy);
      fs.writeFileSync(file, copy);
    };
    const open = () => new Chain({ params: PARAMS, dataDir: dir });

    // One byte flipped inside block 3, with seven good blocks after it.
    damage((b) => {
      b[entries[3].offset + 5] ^= 0xff;
    });
    assert.throws(open, /damaged at byte \d+ \(checksum mismatch\)/);
    assert.equal(fs.statSync(file).size, pristine.length);

    // The length field of block 3 corrupted, in both directions.
    for (const length of [0x00ffffff, 3, entries[3].length + 50]) {
      damage((b) => b.writeUInt32LE(length, entries[3].offset - 8));
      assert.throws(open, /damaged/);
      assert.equal(fs.statSync(file).size, pristine.length, 'a damaged file must be left untouched');
    }

    // A block that passes its checksum but breaks the rules is reported, not skipped.
    damage((b) => {
      const start = entries[10].offset - 12;
      b.copy(b, start, entries[9].offset - 12, entries[9].offset + entries[9].length); // block 9 stored twice
    });
    assert.throws(open, /stored block 10 .* is invalid/);

    // What a crash can leave behind is trimmed away: zeros, or half a record at the end.
    fs.writeFileSync(file, Buffer.concat([pristine, Buffer.alloc(4096)]));
    let c = open();
    assert.equal(c.tip.height, 10);
    c.close();
    assert.equal(fs.statSync(file).size, pristine.length);

    fs.writeFileSync(file, pristine.subarray(0, pristine.length - 7));
    c = open();
    assert.equal(c.tip.height, 9);
    c.close();
    assert.equal(fs.statSync(file).size, entries[10].offset - 12);

    fs.writeFileSync(file, pristine);
    c = open();
    assert.equal(toHex(c.tip.hash), tip);
    c.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ambiguous record boundaries and checksum errors leave the entire block file untouched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-recovery-'));
  try {
    const { chain, mine } = setup({ dataDir: dir });
    for (let i = 0; i < 4; i++) mine('alice');
    const third = chain.index[3];
    const last = chain.index[4];
    chain.close();
    const file = path.join(dir, 'blocks.dat');
    const whole = fs.readFileSync(file);
    const refuses = (bytes, offset, reason) => {
      fs.writeFileSync(file, bytes);
      assert.throws(() => new Chain({ params: PARAMS, dataDir: dir }), (error) => {
        assert.match(error.message, new RegExp(`damaged at byte ${offset}\\b`));
        assert.match(error.message, reason);
        return true;
      });
      assert.deepEqual(fs.readFileSync(file), bytes);
    };

    // One bit in block 3's coinbase length points into the record for block 4.
    const internal = Buffer.from(whole);
    internal[third.offset + 81] ^= 1;
    assert.ok(internal.subarray(last.offset - 12).equals(whole.subarray(last.offset - 12)));
    refuses(internal, third.offset - 12, /checksum mismatch.*intact blocks/);

    // Neither a complete record with a bad checksum nor a complete block whose
    // record claims more bytes than the file holds is a partial write.
    const checksum = Buffer.from(whole);
    checksum[last.offset - 1] ^= 1;
    refuses(checksum, last.offset - 12, /checksum mismatch/);
    const tooLong = Buffer.from(whole);
    tooLong.writeUInt32LE(last.length + 1, last.offset - 8);
    refuses(tooLong, last.offset - 12, /incomplete record/);
    refuses(tooLong.subarray(0, -1), last.offset - 12, /incomplete record/);
    const impossible = Buffer.from(whole.subarray(0, last.offset - 3));
    impossible.writeUInt32LE(0xffffffff, last.offset - 8);
    refuses(impossible, last.offset - 12, /incomplete record/);
    refuses(Buffer.concat([whole, Buffer.from('bad')]), whole.length, /damaged/);

    // The same cut with consistent lengths is recoverable.
    fs.writeFileSync(file, whole.subarray(0, -1));
    const recovered = new Chain({ params: PARAMS, dataDir: dir });
    assert.equal(recovered.tip.height, 3);
    recovered.close();
    assert.deepEqual(fs.readFileSync(file), whole.subarray(0, last.offset - 12));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the minimum fee does not move with difficulty: a waiting transaction that pays it stays good when blocks come faster', () => {
  // Blocks of 65,537 hashes here, and a minimum fee of 2 hashes a byte.
  const params = scaled({ initialBits: 0x1f00ffff, targetSpacing: 60, asertHalflife: 600, minFee: 2n, minBackingDivisor: 4, rentDivisor: 0 });
  assert.equal(new Chain({ params }).minimums().backing, 16384n); // a quarter of the reward
  const { chain, mine, t } = setup({ params });
  mine('alice');
  mine('alice');
  assert.equal(chain.minimums().feePerByte, 2n); // an amount of its own, not a part of the reward
  const transfer = (fee, nonce) => signTx({ type: 'transfer', to: id('bob'), amount: 10n, fee, nonce, born: 1 }, key('alice'), chain.chainId);
  assert.equal(transfer(0n, 0).length, 241);
  assert.throws(() => chain.addTx(transfer(481n, 0)), said(`fee is below the minimum of ${eh(482)} EH for a transaction of 241 bytes, at ${eh(2)} EH a byte`));
  chain.addTx(transfer(482n, 0));
  assert.equal(chain.mempool.length, 1);

  // A block arrives a second after the last one and does not include the transaction.
  const x = chain.template();
  t.now += 1;
  const s = solve({ version: x.version, prevHash: x.prevHash, bits: x.bits, time: t.now, height: x.height, minerId: key('carol').id, stateRoot: chain.stateRootAfter([], key('carol').id) });
  chain.addBlock(serializeBlock(s.header, s.coinbase, []));
  assert.ok(chain.next.reward > 65537n);
  assert.ok(chain.minimums().backing > 16384n); // the backing is a part of the reward, and rose with it
  assert.equal(chain.minimums().feePerByte, 2n); // the fee did not
  assert.equal(chain.mempool.length, 1);
  assert.equal(chain.pendingState().account(id('alice')).nonce, 1);
});

test('each block commits to the state it produces, and balances can be proven from the tip', () => {
  const { chain, mine, send } = setup();
  const roots = [toHex(chain.stateRoot)]; // roots[h] = root of the state after block h
  mine('alice');
  roots.push(toHex(chain.stateRoot));
  mine('alice');
  roots.push(toHex(chain.stateRoot));
  send('alice', { type: 'transfer', to: id('bob'), amount: 100n });
  mine('carol'); // height 3: bob holds 100
  roots.push(toHex(chain.stateRoot));
  assert.equal(new Set(roots).size, roots.length);
  for (let h = 1; h <= chain.tip.height; h++) {
    assert.equal(toHex(parseCoinbase(parseBlock(chain.rawBlock(h)).coinbase).stateRoot), roots[h], `block ${h}`);
  }
  // The root depends on who mines the block: each miner's reward lands in a different account.
  const template = chain.template();
  assert.notEqual(toHex(template.stateRootFor(key('alice').id)), toHex(template.stateRootFor(key('dave').id)));
  assert.equal(toHex(template.stateRootFor(key('dave').id)), toHex(chain.stateRootAfter([], key('dave').id)));

  // Bob's 100 hashes, proven against the tip block.
  const proof = chain.balanceProof(id('bob'));
  assert.equal(proof.asOfBlock, 3);
  assert.equal(proof.commitment.block, 3);
  assert.equal(proof.exists, true);
  assert.equal(proof.account.hashes, 100n);
  assert.equal(toHex(proof.stateRoot), roots[3]);
  assert.equal(toHex(parseCoinbase(proof.commitment.coinbase).stateRoot), roots[3]);
  // He was sent the hashes and mined nothing, so he holds no stash. No rent has been charged, so the level is the balance.
  assert.deepEqual(proof.record, { level: 100n, stash: 0n, nonce: 0, born: 3 });
  // Alice mined two blocks and sent 100 hashes. Neither action creates stash.
  assert.deepEqual(chain.balanceProof(id('alice')).record, { level: 412n, stash: 0n, nonce: 1, born: 1 });
  const leaf = accountLeaf(id('bob'), proof.record);
  assert.equal(toHex(smtRootFromProof(leaf.path, proof)), roots[3]);
  assert.equal(toHex(proof.terminal.valueHash), toHex(leaf.valueHash));
  assert.notEqual(toHex(accountLeaf(id('bob'), { ...proof.record, level: 101n }).valueHash), toHex(leaf.valueHash));
  // The ledger totals come with their own proof to the same root.
  const totals = { siblings: proof.totals.siblings, terminal: { path: totalsPath(), valueHash: sha256(proof.totals.value) } };
  assert.equal(toHex(smtRootFromProof(totalsPath(), totals)), roots[3]);
  assert.equal(decodeTotals(proof.totals.value).height, 3);

  // Someone who holds nothing: the same root proves the absence.
  const none = chain.balanceProof(id('nobody'));
  assert.equal(none.exists, false);
  const spot = accountLeaf(id('nobody'), null);
  assert.equal(toHex(smtRootFromProof(spot.path, none)), roots[3]);
  assert.ok(none.terminal === null || !none.terminal.path.equals(spot.path));

  assert.equal(new Chain({ params: PARAMS }).balanceProof(id('bob')), null); // no block yet
});

test('the state tree is updated in place of being rebuilt, and old versions stay intact', () => {
  const { chain, mine, send } = setup();
  mine('alice');
  mine('alice');
  mine('alice');
  const before = chain.state;
  const treeBefore = before.tree;
  const rootBefore = toHex(before.root());
  send('alice', { type: 'transfer', to: id('bob'), amount: 5n });
  mine('carol');
  // The new state has a new tree; the previous state still answers with its own root.
  assert.notEqual(toHex(chain.stateRoot), rootBefore);
  assert.equal(before.tree, treeBefore);
  assert.equal(toHex(before.root()), rootBefore);
  assert.equal(toHex(referenceRoot(before)), rootBefore);
  assert.equal(toHex(referenceRoot(chain.state)), toHex(chain.stateRoot));
  // A block that touches nothing but the miner and the totals reuses the rest of the tree.
  const kept = chain.state.tree;
  mine('carol');
  const nodes = (node, into = new Set()) => {
    if (!node) return into;
    into.add(node);
    if (!node.leaf) {
      nodes(node.left, into);
      nodes(node.right, into);
    }
    return into;
  };
  const old = nodes(kept);
  const fresh = nodes(chain.state.tree);
  const reused = [...fresh].filter((node) => old.has(node));
  // Alice's and bob's accounts were not touched: their leaves are the very same objects in both trees.
  assert.ok(reused.filter((node) => node.leaf).length >= 2, 'the new tree should hold the untouched leaves of the old one');
  // Only the way down to what changed was made anew: the miner's leaf, the totals, and the nodes above them.
  assert.ok(fresh.size - reused.length <= 2 + 2 * 4, `${fresh.size - reused.length} of ${fresh.size} nodes were made anew`);
  assert.notEqual(chain.state.tree, kept);
});

test('rent through real blocks: the mempool, the block template and every miner\'s state root agree on who is gone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-test-'));
  try {
    const { chain, mine, send, t } = setup({ params: RENTED, dataDir: dir });
    assert.equal(chain.rent(), 16n);
    assert.equal(chain.minimums().feePerByte, 0n); // no minimum fee here: what is paid is what the sender chose
    mine('alice');
    mine('dave');
    assert.equal(chain.state.account(id('alice')).hashes, 256n - 16n);
    // Dave buys scheduled stash in a rejecting market. Only Alice and Dave have
    // accounts so far. His stash will keep his account alive when rent runs out.
    send('alice', { type: 'propose', raise: 10n, mint: 100n, burn: 10n, backing: 1n, payments: [] });
    mine('alice');
    send('dave', { type: 'bid', proposal: 1, key: chain.state.active.key, auction: 'nonmint', stash: chain.state.active.baseMint });
    while (chain.state.active) mine('alice');
    assert.equal(chain.proposal(1).status, 'rejected');
    const dave = chain.state.account(id('dave'));
    assert.ok(dave.stash > 0n);
    const initialBuyback = chain.state.buyback;
    send('dave', { type: 'transfer', to: id('alice'), amount: dave.hashes - 16n - 4n - 40n, fee: 4n });
    mine('bob');
    assert.deepEqual(chain.state.account(id('dave')), { hashes: 40n, stash: dave.stash, nonce: 2, born: 2 });
    assert.equal(chain.state.buyback, initialBuyback + 16n * 2n + 2n);
    send('alice', { type: 'transfer', to: id('erin'), amount: 20n, fee: 4n });
    mine('bob'); // Dave has 24 left and Erin has 20 hashes but no stash.
    assert.deepEqual(chain.state.account(id('erin')), { hashes: 20n, stash: 0n, nonce: 0, born: chain.tip.height });

    // dave signs a transaction that is fine for the next block: 8 hashes left after the rent, 5 needed...
    send('dave', { type: 'transfer', to: id('alice'), amount: 1n, fee: 4n });
    assert.equal(chain.mempool.length, 1);
    // ...but the block arrives from elsewhere without it.
    const x = chain.template();
    t.now += 60;
    const outsider = key('carol').id;
    const s = solve({ version: x.version, prevHash: x.prevHash, bits: x.bits, time: t.now, height: x.height, minerId: outsider, stateRoot: chain.stateRootAfter([], outsider) });
    chain.addBlock(serializeBlock(s.header, s.coinbase, []));
    audit(chain.state);
    assert.equal(chain.state.account(id('dave')).hashes, 8n);
    assert.equal(chain.state.account(id('erin')).hashes, 4n);
    // At the next height neither can pay the rent of 16. Dave holds stash, so he stays, with no
    // hashes and owing the 8 he is short: his transaction can no longer be paid for. Erin
    // holds no stash and will be gone.
    assert.equal(chain.mempool.length, 0);
    assert.deepEqual(chain.pendingState().account(id('dave')), { hashes: 0n, stash: dave.stash, nonce: 2, born: 2 });
    assert.equal(chain.pendingState().owed(id('dave')), 8n);
    assert.equal(chain.pendingState().accounts.has(id('erin')), false);
    assert.throws(() => send('dave', { type: 'transfer', to: id('alice'), amount: 1n, fee: 4n }), said(`not enough hashes: the account owes ${eh(8)} EH of rent`));
    assert.throws(() => send('erin', { type: 'transfer', to: id('alice'), amount: 1n, fee: 4n }), /cannot pay the next block's rent, so it will be gone/); // erin still shows a balance in the block before

    // A miner's root is the state all miners share plus that miner's reward. It has to be
    // right for an account that exists, one that does not, one deleted in this very
    // block, and one that is out of hashes, kept for its stash, and owes rent (the part
    // of the reward that pays what it owes moves the buyback as well).
    const template = chain.template();
    for (const who of ['alice', 'frank', 'erin', 'dave']) {
      assert.equal(toHex(template.stateRootFor(key(who).id)), toHex(chain.stateRootAfter([], key(who).id)), who);
    }
    const supply = chain.state.stashSupply;
    const buyback = chain.state.buyback;
    const out = mine('dave');
    assert.deepEqual(out.rent, { perAccount: 16n, collected: 8n + 4n + 16n * 3n, deleted: 1 });
    // The same account as before, never deleted. The reward first pays the 8 he owed; the stash is his whole.
    assert.deepEqual(chain.state.account(id('dave')), { hashes: 256n - 8n, stash: dave.stash, nonce: 2, born: 2 });
    assert.equal(chain.state.owed(id('dave')), 0n);
    assert.equal(chain.state.buyback, buyback + out.rent.collected + 8n);
    assert.equal(chain.state.accounts.has(id('erin')), false);
    assert.equal(chain.state.stashSupply, supply); // the block reward left his stash untouched
    assert.equal(chain.blockSummary(out.height).accountsDeleted, 1);
    assert.equal(chain.blockSummary(out.height).rent, 16n);

    // All of it comes back from disk: levels, the rent total, the buyback.
    const expected = { state: digest(chain.state), root: toHex(chain.stateRoot), buyback: chain.state.buyback, total: chain.state.rentTotal };
    assert.equal(expected.total, BigInt(out.height) * 16n);
    chain.close();
    const again = new Chain({ params: RENTED, dataDir: dir });
    assert.equal(digest(again.state), expected.state);
    assert.equal(toHex(again.stateRoot), expected.root);
    assert.equal(again.state.buyback, expected.buyback);
    audit(again.state);
    again.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bytes in a transaction that read like a stored block do not get a cut-off block file refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-test-'));
  try {
    const a = setup({ dataDir: dir });
    for (let i = 0; i < 5; i++) a.mine('alice');
    // A memo that reads like the start of a record in the block file: the marker, a
    // length of zero, and the checksum of nothing.
    const memo = Buffer.concat([Buffer.from('BHB1'), Buffer.alloc(4), sha256d(Buffer.alloc(0)).subarray(0, 4), Buffer.alloc(20)]).toString('hex');
    a.send('alice', { type: 'buyback', amount: 1n, memo });
    a.mine('alice'); // block 6 carries it
    assert.equal(a.chain.blockSummary(6).transactions, 1);
    a.chain.close();
    const file = path.join(dir, 'blocks.dat');
    const whole = fs.readFileSync(file);
    assert.ok(whole.includes(Buffer.from(memo, 'hex')));
    // A crash while block 6 was being written leaves its record cut short. That is trimmed
    // away as always: the memo inside it is not an intact block after the damage.
    fs.writeFileSync(file, whole.subarray(0, whole.length - 5));
    const c = new Chain({ params: PARAMS, dataDir: dir });
    assert.equal(c.tip.height, 5);
    c.close();
    // Real damage with real blocks after it still stops the node.
    const damaged = Buffer.from(whole);
    damaged[a.chain.index[3].offset + 5] ^= 0xff;
    fs.writeFileSync(file, damaged);
    assert.throws(() => new Chain({ params: PARAMS, dataDir: dir }), /damaged at byte \d+ \(checksum mismatch\) and has intact blocks after that point/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the queue can restore and build a full template with more than 5,000 transactions', (t) => {
  const size = BLOCK_OVERHEAD_BYTES + 5001 * listedBytes(MIN_TX_BYTES);
  const params = scaled({ ...PARAMS, maxBlockBytes: size, byteRentHeight: 1 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-queue-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { chain, mine } = setup({ params, dataDir: dir });
  t.after(() => chain.close());
  mine('alice');
  assert.equal(chain.waitingCount(), 5001);
  assert.equal(chain.waitingRoom(), 16 * 1024 * 1024);
  const alice = key('alice');
  const clear = (nonce) => signTx({ type: 'setmemo', nonce, born: 1, fee: 0n, memo: null }, alice, chain.chainId);
  // Persist 5,000 in one batch, append one more after restart.
  const record = Buffer.alloc(5000 * (4 + MIN_TX_BYTES));
  for (let n = 0, at = 0; n < 5000; n++, at += 4 + MIN_TX_BYTES) {
    record.writeUInt32LE(MIN_TX_BYTES, at);
    clear(n).copy(record, at + 4);
  }
  fs.writeFileSync(chain.pendingFile, record);
  chain.close();
  const second = setup({ params, dataDir: dir }).chain;
  t.after(() => second.close());
  second.addTx(clear(5000));
  assert.throws(() => second.addTx(clear(5001)), /too many waiting/);
  assert.equal(second.template().txs.length, 5001);
  second.close();
  const restored = setup({ params, dataDir: dir }).chain;
  assert.equal(restored.mempool.length, 5001);
  assert.equal(restored.mempoolBytes, 5001 * MIN_TX_BYTES);
  restored.close();
});

test('queue byte budget scales past 32 MiB while disk lengths need a checked parent', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-large-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const params = scaled({ ...PARAMS, maxBlockBytes: 40 * 1024 * 1024 });
  const { chain, mine } = setup({ params, dataDir: dir });
  t.after(() => chain.close());
  assert.equal(chain.waitingRoom(), params.maxBlockBytes - 405);
  assert.equal(chain.waitingCount(), Math.floor((params.maxBlockBytes - BLOCK_OVERHEAD_BYTES) / listedBytes(MIN_TX_BYTES)));
  mine('alice');
  const raw = mineBlock(chain, { minerId: key('alice').id, time: chain.tip.time + 60 });
  const pos = chain.fileEnd;
  const header = Buffer.alloc(12);
  header.write('BHB1');
  header.writeUInt32LE(0xffffffff, 4);
  fs.writeSync(chain.fd, header, 0, 12, pos);
  fs.writeSync(chain.fd, raw, 0, 80, pos + 12);
  // An untrusted length cannot cause a multi-gigabyte read, even if the file
  // is reported as that long.
  assert.equal(chain.readRecord(chain.fd, pos, pos + 12 + 0xffffffff), 'impossible record length');
  chain.close();
  assert.throws(() => setup({ params, dataDir: dir }), /incomplete record/);
  assert.equal(fs.statSync(path.join(dir, 'blocks.dat')).size, pos + 92);
});

test('after a switch of branches the waiting transactions are still no more than the node keeps', () => {
  const a = setup();
  const b = setup();
  for (let i = 0; i < 22; i++) {
    a.mine('alice');
    b.chain.receive(a.chain.rawBlock(a.chain.tip.height));
  }
  b.t.now = a.t.now;
  const transfer = () => a.send('alice', { type: 'transfer', to: id('bob'), amount: 1n });
  // 300 transfers go into a's block 23. Then 5000 more wait, the queue budget for this block size.
  for (let i = 0; i < 300; i++) transfer();
  a.mine('alice');
  assert.equal(a.chain.blockSummary(23).transactions, 300);
  for (let i = 0; i < 5000; i++) transfer();
  assert.equal(a.chain.mempool.length, 5000);
  assert.throws(transfer, (e) => e instanceof TxError && /too many waiting transactions/.test(e.message));

  // Another branch overtakes block 23. Its 300 transfers wait again, at the front, and
  // the newest of what was waiting gives way.
  b.mine('carol');
  b.mine('carol');
  a.chain.receive(b.chain.rawBlock(23));
  a.chain.receive(b.chain.rawBlock(24));
  assert.equal(toHex(a.chain.tip.hash), toHex(b.chain.tip.hash));
  assert.equal(a.chain.mempool.length, 5000);
  assert.deepEqual([a.chain.mempool[0].tx.nonce, a.chain.mempool[4999].tx.nonce], [0, 4999]);
  assert.equal(a.chain.pendingState().account(id('alice')).nonce, 5000);
  audit(a.chain.state);
});

test('a block is judged by its header before its body is read, and a body cannot list more than it has room for', () => {
  const { chain, mine } = setup();
  for (let i = 0; i < 3; i++) mine('alice');
  const code = (raw) => {
    try {
      return chain.receive(raw).status;
    } catch (e) {
      if (!(e instanceof BlockError)) throw e;
      return e.code;
    }
  };
  // Eight megabytes of "transactions" of no bytes each, behind a header this node has
  // never heard of. The header settles it: the eight million entries are not walked through.
  const flood = Buffer.alloc(80 + 9 + 8 * 1024 * 1024);
  flood.fill(0x11, 0, 80);
  flood[80] = 0xfe; // a count of 8,388,608 follows, in four bytes
  flood.writeUInt32LE(8 * 1024 * 1024, 81);
  flood[85] = 0; // the "coinbase", and after it nothing but zeros
  let started = process.hrtime.bigint();
  assert.equal(code(flood), 'orphan');
  assert.ok(process.hrtime.bigint() - started < 50_000_000n, 'refused on its header, without reading the body');

  // The same body behind a real header that has no block yet. It is refused before the
  // walk as well: it lists more transactions than its bytes could hold.
  const other = setup();
  for (let h = 1; h <= 3; h++) other.chain.receive(chain.rawBlock(h));
  other.t.now = chain.tip.time;
  other.mine('bob');
  const real = other.chain.rawBlock(4);
  real.copy(flood, 0, 0, 80);
  started = process.hrtime.bigint();
  assert.equal(code(flood), 'malformed');
  assert.ok(process.hrtime.bigint() - started < 50_000_000n, 'refused on its count');
  assert.equal(chain.entries.get(toHex(hashHeader(real.subarray(0, 80)))).status, 'header'); // the block itself is not blamed
  assert.equal(code(real), 'tip'); // and it is taken when it comes
  assert.equal(code(real), 'known');
  assert.equal(code(Buffer.concat([real, Buffer.alloc(1)])), 'known'); // known by its header: the rest is not read again
});

test('no transaction is shorter than the shortest one a block will take', () => {
  const chainId = sha256(Buffer.from('any chain'));
  const head = { fee: 0n, nonce: 0, born: 0 };
  const proposal = '00'.repeat(32);
  const smallest = {
    setmemo: { type: 'setmemo', memo: null },
    buyback: { type: 'buyback', amount: 1n, memo: null },
    transfer: { type: 'transfer', to: id('bob'), amount: 1n },
    back: { type: 'back', proposal: 1, key: proposal, amount: 1n },
    bid: { type: 'bid', proposal: 1, key: proposal, auction: 'mint', stash: 1n },
    offer: { type: 'offer', proposal: 1, key: proposal, auction: 'mint', stash: 1n },
    propose: { type: 'propose', raise: 1n, mint: 1n, burn: 1n, backing: 1n, payments: [], steps: [] },
  };
  const sizes = Object.fromEntries(Object.entries(smallest).map(([type, fields]) => [type, signTx({ ...head, ...fields }, key('alice'), chainId).length]));
  assert.equal(sizes.setmemo, MIN_TX_BYTES);
  for (const [type, size] of Object.entries(sizes)) assert.ok(size >= MIN_TX_BYTES, `${type}: ${size}`);
  // A public key is 57 bytes and a signature 114: 171 of every transaction's bytes.
  assert.deepEqual(sizes, { setmemo: 205, buyback: 221, transfer: 241, back: 257, bid: 258, offer: 258, propose: 271 });
  // What is worked out before signing is what the signed transaction comes to.
  for (const [type, fields] of Object.entries(smallest)) assert.equal(txSize(fields), sizes[type], type);
  // A one-step proposal to grow the block always fits. Recipient counts
  // beyond 252 use a three-byte CompactSize in the signed message.
  const grow = { ...smallest.propose, steps: [{ param: 'blocksize', direction: 'up' }] };
  assert.equal(BLOCK_OVERHEAD_BYTES + listedBytes(txSize(grow)), MIN_BLOCK_BYTES);
  const steps = ['rent', 'fee', 'backing', 'lead', 'window', 'miners', 'stash', 'blocktime', 'blocksize', 'candidates'].map((param) => ({ param, direction: 'up' }));
  for (const count of [32, 252, 253, 256]) {
    const payments = Array(count).fill({ to: id('bob'), amount: 1n });
    const fields = { ...smallest.propose, payments, steps };
    assert.equal(txSize(fields), sizes.propose + steps.length * 2 + count * 36 + (count >= 253 ? 2 : 0));
    const signed = signTx({ ...head, ...fields }, key('alice'), chainId);
    assert.equal(signed.length, txSize(fields));
    assert.equal(decodeTx(signed).payments.length, count);
  }
});

test('an account memo fits up to the block limit, survives a fresh peer replay, and clears with a signed empty payload', () => {
  const params = scaled({ ...PARAMS, byteRentHeight: 1 });
  const { chain, mine, send, t } = setup({ params });
  mine('alice');
  const memo = 'ab'.repeat(chain.longestTx() - 209); // a 5-byte length above 65,535 bytes
  assert.equal(txSize({ type: 'setmemo', memo }), chain.longestTx());
  assert.throws(() => send('alice', { type: 'setmemo', memo: memo + '00' }), /a block has room for/);
  send('alice', { type: 'setmemo', memo });
  assert.equal(chain.pendingState().account(id('alice')).memo, memo);
  mine('alice');
  const peer = new Chain({ params, clock: () => t.now });
  peer.addBlock(chain.rawBlock(1));
  peer.addBlock(chain.rawBlock(2));
  assert.deepEqual(peer.stateRoot, chain.stateRoot);
  assert.equal(peer.state.account(id('alice')).memo, memo);
  send('alice', { type: 'setmemo', memo: null });
  mine('alice');
  peer.addBlock(chain.rawBlock(3));
  assert.deepEqual(peer.stateRoot, chain.stateRoot);
  assert.equal(peer.state.account(id('alice')).memo, null);
  audit(peer.state);
  peer.close();
  chain.close();
});

test('a transaction can be as long as a block has room for, and one no block has room for any more stops waiting', () => {
  const { chain, mine, send } = setup();
  for (let i = 0; i < 3; i++) mine('alice');
  for (let i = 0; i < 3; i++) mine('bob');
  // A block may have 100,000 bytes. 400 of them are kept for its header and coinbase, and
  // five count the length of a transaction this long: 99,595 are left for the transaction.
  assert.equal(chain.blockBytes(), 100000);
  assert.equal(chain.longestTx(), 99595);
  const long = (memoBytes) => ({ type: 'transfer', to: id('carol'), amount: 1n, memo: 'ab'.repeat(memoBytes) });
  assert.equal(txSize(long(99350)), 99595);
  assert.throws(() => send('alice', long(99351)), (e) => e instanceof TxError && /^the transaction is 99596 bytes, and a block has room for one of 99595 at most$/.test(e.message));
  send('alice', long(99350));
  let out = mine();
  assert.equal(chain.blockSummary(out.height).transactions, 1);
  assert.ok(chain.rawBlock(out.height).length <= 100000);
  // The memo is in the block, every byte of it, and nowhere in the ledger.
  assert.equal(decodeTx(parseBlock(chain.rawBlock(out.height)).txs[0]).memo, 'ab'.repeat(99350));
  assert.equal(chain.state.account(id('carol')).hashes, 1n);

  // Six transactions of 60,243 bytes wait: a block has room for one of them at a time.
  assert.equal(txSize(long(60000)), 60243);
  for (let i = 0; i < 6; i++) send('alice', long(60000));
  // Meanwhile a proposal that halves the block size is entered, taken up, and wins its mint.
  send('bob', { type: 'propose', raise: 10n, mint: 100n, burn: 10n, payments: [], steps: [{ param: 'blocksize', direction: 'halve' }], backing: 20n });
  out = mine(); // taken up at once (no lead period here)
  assert.equal(chain.blockSummary(out.height).transactions, 2); // the proposal, and the first of the six
  const { key: proposalKey, id: number, baseMint, mint } = chain.state.active;
  send('bob', { type: 'bid', proposal: number, key: proposalKey, auction: 'mint', stash: baseMint + mint });
  mine(); // Pass covers the scheduled and extra stash, Fail is short
  assert.equal(chain.proposal(number).leader, 'mint');
  while (chain.state.active) {
    assert.equal(chain.blockBytes(), 100000); // until it locks in
    assert.ok(chain.mempool.length > 0);
    mine();
  }
  assert.equal(chain.proposal(number).status, 'minted');
  assert.equal(chain.blockBytes(), 50000);
  assert.equal(chain.longestTx(), 49597); // of 49,600 left, three count the length of a transaction this long
  // Each block took one of the six. What is left is longer than any block from here on
  // has room for, and is not kept waiting for a block that cannot come.
  const mined = chain.state.account(id('alice')).nonce - 1;
  assert.ok(mined >= 2 && mined < 6, `${mined} of the six were mined`);
  assert.equal(chain.state.account(id('carol')).hashes, BigInt(1 + mined));
  assert.equal(chain.mempool.length, 0);
  assert.equal(chain.pendingState().account(id('alice')).nonce, 1 + mined);
  assert.throws(() => send('alice', long(60000)), (e) => e instanceof TxError && /the transaction is 60243 bytes, and a block has room for one of 49597 at most/.test(e.message));
  // The longest that fits now: 49,597 bytes, with a memo of 49,354.
  assert.equal(txSize(long(49354)), 49597);
  assert.throws(() => send('alice', long(49355)), (e) => e instanceof TxError && /the transaction is 49598 bytes, and a block has room for one of 49597 at most/.test(e.message));
  send('alice', long(49354));
  out = mine();
  assert.equal(chain.blockSummary(out.height).transactions, 1);
  assert.ok(chain.rawBlock(out.height).length <= 50000);
  audit(chain.state);

  // A second node given the same blocks agrees about all of it.
  const other = new Chain({ params: chain.params, clock: () => chain.tip.time });
  for (let h = 1; h <= chain.tip.height; h++) other.receive(chain.rawBlock(h));
  assert.equal(toHex(other.tip.hash), toHex(chain.tip.hash));
  assert.equal(digest(other.state), digest(chain.state));
  assert.equal(other.longestTx(), 49597);
});

test('the waiting transactions are bounded in bytes as well as in number, also after a switch of branches', () => {
  const a = setup();
  const b = setup();
  for (let i = 0; i < 12; i++) {
    a.mine('alice');
    b.chain.receive(a.chain.rawBlock(a.chain.tip.height));
  }
  b.t.now = a.t.now;
  // Transactions as long as a block has room for: 99,595 bytes each.
  const memo = 'cd'.repeat(99350);
  const long = () => a.send('alice', { type: 'transfer', to: id('bob'), amount: 1n, memo });
  long();
  a.mine('alice');
  assert.equal(a.chain.blockSummary(13).transactions, 1);
  // A node keeps 16 MiB of them waiting: 168 of these, and not one more.
  for (let i = 0; i < 168; i++) long();
  const waiting = () => a.chain.mempool.reduce((sum, entry) => sum + entry.raw.length, 0);
  assert.equal(waiting(), 168 * 99595);
  assert.throws(long, (e) => e instanceof TxError && /too many bytes of waiting transactions/.test(e.message));
  assert.equal(a.chain.mempool.length, 168);
  // A short one still has room.
  a.send('alice', { type: 'transfer', to: id('bob'), amount: 1n });
  assert.equal(waiting(), 168 * 99595 + 241);

  // Another branch overtakes block 13. Its long transaction waits again, at the front, and
  // the newest of what was waiting gives way: what is kept is 16 MiB at most here too.
  b.mine('carol');
  b.mine('carol');
  a.chain.receive(b.chain.rawBlock(13));
  a.chain.receive(b.chain.rawBlock(14));
  assert.equal(toHex(a.chain.tip.hash), toHex(b.chain.tip.hash));
  assert.equal(a.chain.mempool.length, 168);
  assert.equal(waiting(), 168 * 99595);
  assert.ok(waiting() <= 16 * 1024 * 1024);
  assert.deepEqual([a.chain.mempool[0].tx.nonce, a.chain.mempool[167].tx.nonce], [0, 167]);
  assert.equal(a.chain.pendingState().account(id('alice')).nonce, 168);
  // Blocks take them one at a time, in order.
  a.mine('dave');
  assert.equal(a.chain.blockSummary(15).transactions, 1);
  assert.equal(a.chain.mempool.length, 167);
  assert.equal(a.chain.state.account(id('alice')).nonce, 1);
  audit(a.chain.state);
});

test('what fits in a block can wait for one: where a block has room for more than 16 MiB, a node keeps a block\'s worth waiting', (t) => {
  // A little over the former 32 MiB limit, to exercise a larger body and its disk record.
  const MIB16 = 16 * 1024 * 1024;
  const maxBlockBytes = 2 * MIB16 + 1024;
  const params = scaled({ ...PARAMS, maxBlockBytes });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-large-block-'));
  const { chain, mine, send } = setup({ params, dataDir });
  t.after(() => {
    chain.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  for (let i = 0; i < 4; i++) mine('alice');
  assert.equal(chain.blockBytes(), maxBlockBytes);
  assert.equal(chain.longestTx(), maxBlockBytes - 405);
  const long = (bytes) => {
    const fields = { type: 'transfer', to: id('bob'), amount: 1n, memo: 'ab'.repeat(bytes - 245) }; // 241 bytes without a memo, and four more to count one this long
    assert.equal(txSize(fields), bytes);
    return fields;
  };
  const waiting = () => chain.mempool.reduce((sum, entry) => sum + entry.raw.length, 0);

  // One byte more than 16 MiB: a block has room for it, so it is not turned away for being more than the node keeps.
  send('alice', long(MIB16 + 1));
  assert.equal(chain.mempool.length, 1);
  // What waits is still bounded: by one block's worth. Another slightly larger one would be too much, a short one is not.
  assert.throws(() => send('alice', long(MIB16 + 1024)), (e) => e instanceof TxError && /too many bytes of waiting transactions/.test(e.message));
  send('alice', { type: 'transfer', to: id('bob'), amount: 1n });
  assert.equal(waiting(), MIB16 + 1 + 241);
  let out = mine();
  assert.equal(chain.blockSummary(out.height).transactions, 2);
  assert.equal(chain.mempool.length, 0);

  // The longest transaction a block has room for waits too, and is mined.
  send('alice', long(chain.longestTx()));
  assert.equal(waiting(), maxBlockBytes - 405);
  assert.throws(() => send('alice', { type: 'transfer', to: id('bob'), amount: 1n }), (e) => e instanceof TxError && /too many bytes of waiting transactions/.test(e.message));
  out = mine();
  assert.equal(chain.blockSummary(out.height).transactions, 1);
  const block = chain.rawBlock(out.height).length;
  assert.ok(block > maxBlockBytes - 405 && block <= maxBlockBytes, `${block} bytes`);
  assert.equal(chain.state.account(id('bob')).hashes, 3n);
  audit(chain.state);
  chain.close();
  const restored = setup({ params, dataDir }).chain;
  assert.equal(restored.tip.hex, chain.tip.hex);
  assert.equal(restored.state.account(id('bob')).hashes, 3n);
  restored.close();
});

test('a waiting transaction that no block has room for any more takes no room from those waiting behind it', () => {
  // A block may have 32 MiB here, so one transaction of more than 16 MiB can wait (see the test before this one).
  const MIB16 = 16 * 1024 * 1024;
  const params = scaled({ ...PARAMS, maxBlockBytes: 2 * MIB16 });
  const a = setup({ params });
  const b = setup({ params });
  // The blocks are b's. What waits on a, b never hears of, so it goes on waiting there.
  const mine = (name) => {
    const out = b.mine(name);
    a.t.now = b.t.now;
    a.chain.receive(b.chain.rawBlock(out.height));
    assert.equal(toHex(a.chain.tip.hash), toHex(b.chain.tip.hash));
    return out;
  };
  for (const name of ['alice', 'alice', 'bob', 'bob', 'bob', 'carol']) mine(name);
  const sizes = () => a.chain.mempool.map((entry) => entry.raw.length);
  a.send('alice', { type: 'transfer', to: id('dave'), amount: 1n, memo: 'ab'.repeat(MIB16 + 1 - 245) });
  for (let i = 0; i < 5; i++) a.send('carol', { type: 'transfer', to: id('dave'), amount: 1n });
  assert.deepEqual(sizes(), [MIB16 + 1, 241, 241, 241, 241, 241]);

  // On b a proposal that halves the block size is entered, taken up, and wins its mint.
  b.send('bob', { type: 'propose', raise: 10n, mint: 100n, burn: 10n, payments: [], steps: [{ param: 'blocksize', direction: 'halve' }], backing: 20n });
  mine();
  const { key: proposalKey, id: number, baseMint, mint } = b.chain.state.active;
  b.send('bob', { type: 'bid', proposal: number, key: proposalKey, auction: 'mint', stash: baseMint + mint });
  mine();
  while (b.chain.state.active) {
    assert.equal(a.chain.blockBytes(), 2 * MIB16); // until it locks in
    assert.deepEqual(sizes(), [MIB16 + 1, 241, 241, 241, 241, 241]);
    mine();
  }
  assert.equal(a.chain.proposal(number).status, 'minted');
  assert.equal(a.chain.blockBytes(), MIB16);
  assert.equal(a.chain.longestTx(), MIB16 - 405);
  // No block has room for the long one from here on, so it stops waiting. The five behind it
  // are as good as they were, and the next block takes them.
  assert.deepEqual(sizes(), [241, 241, 241, 241, 241]);
  assert.equal(a.chain.pendingState().account(id('carol')).nonce, 5);
  const out = a.mine('erin');
  assert.equal(a.chain.blockSummary(out.height).transactions, 5);
  assert.equal(a.chain.mempool.length, 0);
  assert.equal(a.chain.state.account(id('dave')).hashes, 5n);
  audit(a.chain.state);
});

test('what a node keeps of every block, and of every waiting transaction, is in memory of its own', () => {
  // Node hands out small Buffers as pieces of one shared piece of memory, 64 KB at a time,
  // and a piece that is kept keeps all of it. What a node keeps for as long as it knows a
  // block, and what it hands out of one, would each hold on to tens of thousands of bytes.
  // And 5,000 waiting transactions would hold on to many times the 16 MiB they may add up to.
  const own = (kept, what) => assert.equal(kept.buffer.byteLength, kept.length, `${what} is ${kept.length} bytes of a piece of ${kept.buffer.byteLength}`);
  const ofBlocks = (chain, names) => {
    for (const entry of chain.index.slice(1)) for (const name of names) own(entry[name], `the ${name} of block ${entry.height}`);
  };
  const a = setup();
  for (let i = 0; i < 5; i++) a.mine('alice');
  a.send('alice', { type: 'transfer', to: id('bob'), amount: 1n });
  a.send('alice', { type: 'transfer', to: id('bob'), amount: 1n, memo: 'ab'.repeat(3000) });
  assert.equal(a.chain.mempool.length, 2);
  for (const waiting of a.chain.mempool) {
    own(waiting.raw, 'a waiting transaction');
    for (const name of ['publicKey', 'signature', 'id']) own(waiting.tx[name], `the ${name} of a waiting transaction`);
  }
  a.mine('alice');
  assert.equal(a.chain.tip.height, 6);
  ofBlocks(a.chain, ['hash', 'raw']); // with no data folder the blocks themselves are kept, and a header is the start of its block

  // The same of blocks that come from another node, of one that waits for the block before it, and of a header alone.
  const b = setup();
  const [last, ...rest] = [6, 1, 2, 3, 4, 5].map((h) => a.chain.rawBlock(h));
  for (const raw of rest) b.chain.receive(raw);
  const header = b.chain.addHeader(last.subarray(0, 80));
  for (const name of ['hash', 'header']) own(header[name], `the ${name} of a block known by its header`);
  const c = setup();
  c.chain.receive(a.chain.rawBlock(1));
  c.chain.addHeader(a.chain.rawBlock(2).subarray(0, 80));
  assert.equal(c.chain.receive(a.chain.rawBlock(3)).status, 'held');
  own(c.chain.entries.get(toHex(a.chain.index[3].hash)).body, 'a block held until the one before it comes');
  b.chain.receive(last);
  assert.equal(toHex(b.chain.tip.hash), toHex(a.chain.tip.hash));
  ofBlocks(b.chain, ['hash', 'raw']);

  // And of blocks in the block file, also after a start: a header is read from there when it is asked for.
  const headers = (chain) => {
    for (const entry of chain.index.slice(1)) own(chain.headerOf(entry), `the header of block ${entry.height}`);
  };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-own-'));
  try {
    const d = setup({ dataDir });
    for (let h = 1; h <= 6; h++) d.chain.receive(a.chain.rawBlock(h));
    ofBlocks(d.chain, ['hash']);
    headers(d.chain);
    d.chain.close();
    const again = setup({ dataDir });
    assert.equal(again.chain.tip.height, 6);
    ofBlocks(again.chain, ['hash']);
    headers(again.chain);
    again.chain.close();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a node keeps the memo of the newest 500 closed proposals; an older one is still in its block', () => {
  const { chain, mine, send } = setup();
  for (let i = 0; i < 4; i++) mine('alice');
  const words = (text) => Buffer.from(text, 'utf8').toString('hex');
  let entered = 0;
  const enter = (memo = null) => {
    entered += 1;
    send('alice', { type: 'propose', raise: 1n, mint: 1n, burn: 1n, payments: [], steps: [], backing: 1n, memo: memo ?? words(`proposal ${entered}`) });
  };
  // The first proposal, with a memo of 3,000 bytes. It is taken up at once, and non-mint locks in.
  const first = words('evidence '.repeat(333) + 'end');
  entered += 1;
  const payments = Array.from({ length: 300 }, (_, n) => ({ to: id(`payee${n}`), amount: 1n }));
  send('alice', { type: 'propose', raise: 300n, mint: 1n, burn: 0n, payments, steps: [], backing: 1n, memo: first });
  const createdAt = mine('alice').height;
  assert.equal(chain.state.active.id, 1);
  assert.equal(chain.proposal(1).memo, first);
  // Ten compete at a time. Each time one is taken up the other nine are dropped, and it is decided two
  // blocks later. No new proposal is taken meanwhile: the block after that takes the next ten.
  let kept = true;
  while (chain.closed.size <= 505) {
    while (!chain.pendingState().active && chain.pendingState().candidates.size < 10) enter();
    mine('alice');
    // As long as no more than 500 have closed after it, the first one has its memo.
    const record = chain.proposal(1);
    if (chain.closed.size <= 500) assert.equal(record.memo, first, `${chain.closed.size} closed`);
    else {
      assert.deepEqual([record.memo, record.trimmed], [null, true], `${chain.closed.size} closed`);
      kept = false;
    }
  }
  assert.equal(kept, false);
  assert.ok(entered > 505);
  assert.equal(chain.proposal(1, { summary: true }).paymentCount, payments.length);
  assert.deepEqual(chain.proposal(1).payments, payments);
  assert.deepEqual(chain.closed.get(1).payments, []);
  // It is the oldest ones that give theirs up: the 500 that closed last have theirs.
  const closed = [...chain.closed.values()];
  assert.deepEqual(closed.slice(0, closed.length - 500).map((p) => p.memo), Array(closed.length - 500).fill(null));
  for (const p of closed.slice(-500)) assert.equal(p.memo, words(`proposal ${p.id}`), `proposal ${p.id}`);
  // The block that carried the first proposal still has its memo, every byte.
  const carried = parseBlock(chain.rawBlock(createdAt)).txs.map((raw) => decodeTx(raw)).find((tx) => tx.type === 'propose');
  assert.equal(carried.memo, first);
  // None of this is in the ledger: a node that holds every memo and one that holds none agree on the state.
  const other = new Chain({ params: chain.params, clock: () => chain.tip.time });
  for (let h = 1; h <= chain.tip.height; h++) other.receive(chain.rawBlock(h));
  assert.equal(digest(other.state), digest(chain.state));
  audit(chain.state);
});
