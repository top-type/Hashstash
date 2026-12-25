// What a node writes down beside its blocks (the ledger after some of them, and what each
// block did), and how it starts and switches branches from that instead of running the
// chain from its first block.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scaled } from '../test-support/scaled.js';
import { Chain } from '../src/chain.js';
import { mineBlock } from '../src/mining.js';
import { parseBlock } from '../src/block.js';
import { hashHeader } from '../src/pow.js';
import { audit, digest } from '../src/consensus.js';
import { signTx } from '../src/tx.js';
import { encodeAddress, keyFromSeed, seedFromPassphrase } from '../src/keys.js';
import { ApiServer } from '../src/api.js';
import { verifyBalanceProof } from '../src/proof.js';
import { accountKey, accountValue } from '../src/statetree.js';
import { sha256, toHex } from '../src/util.js';
import { LEDGER_EVERY, ledgerHeights, ledgerText, ledgerFromText, toPlain, fromPlain, openOutcomes } from '../src/ledgerfile.js';

// 256 hashes a block, rent of 4 per account per block, and every transaction pays a fee of 2
// (no minimum: that is so much a byte, too much for blocks this small). A proposal is taken up
// after leading for 3 block times and its outcome has to hold for 40, so that proposals
// stay open long enough to be in a ledger that is written to disk.
const PARAMS = scaled({ initialBits: 0x2000ffff, targetSpacing: 60, asertHalflife: 600, leadPeriod: 3, stabilityWindow: 40, rentDivisor: 64, minFee: 0n });
const FEE = 2n;
const FAR = () => PARAMS.genesisTime + 100_000_000; // no block is "from the future"
const key = (name) => keyFromSeed(seedFromPassphrase(`seed:${name}`));
const id = (name) => toHex(key(name).id);

const open = (dataDir, lines = []) => new Chain({ params: PARAMS, clock: FAR, dataDir, log: (line) => lines.push(line) });
function mine(chain, name) {
  const raw = mineBlock(chain, { minerId: key(name).id, time: chain.tip.time + 60 });
  chain.addBlock(raw);
  return raw;
}
function send(chain, name, fields) {
  const account = chain.pendingState().account(id(name));
  return chain.addTx(signTx({ fee: FEE, nonce: account.nonce, born: account.born, ...fields }, key(name), chain.chainId));
}

/**
 * Mines the next block of a busy chain. Four people take turns mining, and at some
 * heights people do things, so that the ledger holds every kind of thing it can hold:
 *   13-17    proposal 1 is entered with a memo, beats a rival, and gets orders in both markets
 *   20       an account the rent deletes two blocks later
 *   57       proposal 1's mint locks in, halves the rent and expands the competition
 *   58       Owen keeps his new stash but runs short of rent
 *   100-104  proposal 3 beats a rival and is taken up, with stash of the account that owes
 *            put on sale and orders from others
 *   143      proposal 3 is rejected
 *   144-147  the block after takes proposals again: two compete, and the one that leads is taken up
 */
function step(chain) {
  const h = chain.tip.height + 1;
  const keyOf = (n) => chain.proposal(n).key;
  const active = chain.state.active;
  if (h === 13) send(chain, 'alice', {
    type: 'propose', raise: 300n, mint: 300n, burn: 300n, payments: [],
    steps: [{ param: 'rent', direction: 'halve' }, { param: 'candidates', direction: 'up' }],
    backing: 20n, memo: 'ab'.repeat(32),
  });
  if (h === 14) {
    send(chain, 'bob', { type: 'propose', raise: 60n, mint: 30n, burn: 20n, payments: [{ to: id('erin'), amount: 40n }], steps: [], backing: 10n });
    send(chain, 'carol', { type: 'back', proposal: 1, key: keyOf(1), amount: 30n });
  }
  if (h === 17) {
    send(chain, 'carol', { type: 'bid', proposal: 1, key: active.key, auction: 'mint', stash: 450n });
    send(chain, 'alice', { type: 'bid', proposal: 1, key: active.key, auction: 'mint', stash: 440n });
    send(chain, 'owen', { type: 'bid', proposal: 1, key: active.key, auction: 'mint', stash: 10n });
    send(chain, 'bob', { type: 'bid', proposal: 1, key: active.key, auction: 'nonmint', stash: 1n });
  }
  if (h === 20) {
    send(chain, 'alice', { type: 'transfer', to: id('erin'), amount: 11n });
  }
  if (h === 58) {
    // Owen bought stash in the first mint. His account stays once he runs out.
    const owen = chain.state.account(id('owen'));
    send(chain, 'owen', { type: 'transfer', to: id('dave'), amount: owen.hashes - chain.rent() - FEE - 1n });
  }
  if (h === 100) {
    send(chain, 'carol', { type: 'propose', raise: 40n, mint: 320n, burn: 40n, payments: [], steps: [], backing: 25n });
    send(chain, 'dave', { type: 'propose', raise: 30n, mint: 30n, burn: 30n, payments: [], steps: [], backing: 5n });
  }
  if (h === 101) send(chain, 'alice', { type: 'back', proposal: 4, key: keyOf(4), amount: 6n });
  if (h === 104) {
    send(chain, 'carol', { type: 'bid', proposal: 3, key: active.key, auction: 'nonmint', stash: 5n });
    send(chain, 'alice', { type: 'offer', proposal: 3, key: active.key, auction: 'mint', stash: 7n });
  }
  if (h === 144) send(chain, 'dave', { type: 'propose', raise: 20n, mint: 20n, burn: 20n, payments: [], steps: [], backing: 8n });
  if (h === 145) {
    send(chain, 'carol', { type: 'back', proposal: 5, key: keyOf(5), amount: 3n });
    send(chain, 'alice', { type: 'propose', raise: 10n, mint: 10n, burn: 10n, payments: [], steps: [], backing: 9n });
  }
  return mine(chain, h === 5 ? 'owen' : ['alice', 'bob', 'carol', 'dave'][h % 4]);
}
const until = (chain, height) => {
  const blocks = [];
  while (chain.tip.height < height) blocks.push(step(chain));
  return blocks;
};

/** A value as text, amounts and maps included, to compare two of them. */
const text = (value) => JSON.stringify(value, (name, inner) => (typeof inner === 'bigint' ? `${inner}n` : inner instanceof Map ? [...inner] : inner));

/** Everything a node holds about its chain that a person or another node can ask it for. */
const picture = (chain) => ({
  tip: `${chain.tip.height} ${toHex(chain.tip.hash)}`,
  ledger: digest(chain.state),
  root: toHex(chain.stateRoot),
  accountsInOrder: [...chain.state.accounts.keys()].join(' '),
  nextBits: chain.nextBits(),
  blocks: text(chain.index.map((entry) => chain.blockSummary(entry.height))),
  decidedIn: text(chain.index.map((entry) => entry.decided ?? [])),
  history: text([...chain.closed]),
  recent: chain.recentClosed.join(' '),
});

/** Runs `body` and says which blocks were run meanwhile, by height. */
function watching(body) {
  const real = Chain.prototype.run;
  const ran = [];
  Chain.prototype.run = function run(base, entry, block) {
    ran.push(entry.height);
    return real.call(this, base, entry, block);
  };
  try {
    return { result: body(), ran };
  } finally {
    Chain.prototype.run = real;
  }
}

const ledgersIn = (dir) => fs.readdirSync(dir).filter((name) => name.startsWith('ledger-')).map((name) => Number(name.split('-')[1])).sort((a, b) => a - b);
const inFolder = (body) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-ledger-'));
  try {
    return body(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
/** A copy of a data folder as it is at this moment. */
const copyOf = (dir, body) =>
  inFolder((copy) => {
    fs.cpSync(dir, copy, { recursive: true });
    return body(copy);
  });

test('a data directory from the previous genesis is rejected without changing its contents', () => {
  inFolder((dir) => {
    const prior = new Chain({ params: scaled({
      ...PARAMS,
      genesisTime: 1798068980,
      genesisMessage: 'hashstash: hashes to spend, stash to hold. Not before Bitcoin block 981360, 0000000000000000000013fa47420b123dd099268e7867eafbecd0bd0e36ecea. Governed capacity v6',
    }), dataDir: dir, clock: FAR });
    mine(prior, 'alice');
    prior.close();

    const files = () => fs.readdirSync(dir).sort().map((name) => [name, fs.readFileSync(path.join(dir, name))]);
    const before = files();
    assert.throws(() => open(dir), /stored block 1 .*another network.*--data/);
    assert.deepEqual(files(), before);
  });
});

test('the ledgers kept on disk thin out with age, and one is always near enough before any block', () => {
  assert.equal(LEDGER_EVERY, 64);
  assert.deepEqual([...ledgerHeights(63)], []);
  assert.deepEqual([...ledgerHeights(150)].sort((a, b) => a - b), [64, 128]);
  // Of the multiples of 64 the two newest (960, 896), of 128 (896, 768), of 256 (768, 512), of 512 (512).
  assert.deepEqual([...ledgerHeights(1000)].sort((a, b) => a - b), [512, 768, 896, 960]);
  // A year of blocks, one a minute: 14 ledgers. Many of the heights are the newest of several doublings at once.
  assert.equal(ledgerHeights(525_600).size, 14);

  for (const tip of [64, 65, 127, 128, 129, 1000, 4095, 4096, 4097, 10_000, 65_536, 100_003]) {
    const kept = [...ledgerHeights(tip)].sort((a, b) => a - b);
    assert.ok(kept.every((h) => h > 0 && h <= tip && h % 64 === 0), `tip ${tip}`);
    assert.ok(kept.length <= 2 * Math.ceil(Math.log2(tip / 64) + 1), `tip ${tip}: ${kept.length} ledgers`);
    // For every block: the ledger nearest before it (the empty ledger before block 1, if none)
    // is less than three times as far from it as the block is from the tip, or less than 128 blocks.
    let nearest = 0;
    let next = 0;
    for (let block = 1; block <= tip; block++) {
      while (next < kept.length && kept[next] <= block) nearest = kept[next++];
      const toRun = block - nearest;
      const behind = tip - block;
      assert.ok(toRun < Math.max(128, 3 * behind), `tip ${tip}, block ${block}: ${toRun} blocks to run`);
    }
  }
});

test('amounts and maps are written as text and read back as they were, in the same order', () => {
  const value = { n: 2n ** 200n, zero: 0n, count: 7, text: 'open', none: null, list: [1n, 'a', [2]], map: new Map([[3, { who: 'x', amounts: new Map([['b', 1n], ['a', 2n]]) }]]) };
  const back = fromPlain(JSON.parse(JSON.stringify(toPlain(value))));
  assert.deepEqual(back, value);
  assert.deepEqual([...back.map.get(3).amounts.keys()], ['b', 'a']);
  assert.throws(() => toPlain({ x: 1.5 }), /whole number/);
  assert.throws(() => toPlain({ x: new Set() }), /only plain records/);
  assert.throws(() => toPlain({ '#': 'x' }), /read back as an amount or a map/);
  assert.throws(() => fromPlain({ '#': '-1' }), /not written in digits/);
  assert.throws(() => fromPlain({ '#': '007' }), /not written in digits/);
});

test('account memos and byte rent survive a restart, including debt carried across activation', () => {
  inFolder((dataDir) => {
    const params = scaled({ ...PARAMS, byteRentHeight: LEDGER_EVERY });
    const start = () => new Chain({ params, dataDir, clock: FAR });
    const chain = start();
    const api = new ApiServer({ chain });
    const proof = (name) => {
      const value = api.proof(encodeAddress(params.hrp, key(name).id));
      return JSON.parse(JSON.stringify(value, (_, x) => typeof x === 'bigint' ? x.toString() : x));
    };
    until(chain, LEDGER_EVERY - 1);
    assert.ok(chain.state.owed(id('owen')) > 0n);
    const old = proof('alice');
    assert.equal(verifyBalanceProof(old, params).memo, null);
    assert.throws(() => verifyBalanceProof({ ...old, account: { ...old.account, memo: 'ff' } }, params), /memo/);

    const memo = '00ff'.repeat(140);
    send(chain, 'alice', { type: 'setmemo', memo });
    mine(chain, 'alice'); // activation, and a snapshot on disk
    mine(chain, 'bob'); // advance rent without rewriting Alice's checkpoint
    const alice = chain.state.accounts.get(id('alice'));
    const size = accountKey(id('alice')).length + accountValue(alice).length;
    assert.ok(alice.rentAt < chain.state.rentTotal);
    assert.ok(chain.state.accounts.get(id('owen')).level < 0n);
    const shown = proof('alice');
    const checked = verifyBalanceProof(shown, params);
    assert.equal(checked.memo, memo);
    assert.equal(checked.size, size);
    assert.equal(checked.hashes, alice.level - (chain.state.rentTotal - alice.rentAt) * BigInt(size));
    assert.equal(verifyBalanceProof(proof('owen'), params).rentOwed, chain.state.owed(id('owen')));
    const absent = proof('unknown');
    assert.equal(verifyBalanceProof(absent, params).size, 0);
    assert.throws(() => verifyBalanceProof({ ...absent, account: { ...absent.account, memo } }, params), /memo/);
    assert.throws(() => verifyBalanceProof(shown, { ...params, byteRentHeight: null }), /wrong rent rules/);
    const changes = [
      { memo: 'ff' + memo.slice(2) }, // same length and rent, different bytes
      { memo: null }, { memo: 'F' }, { memo: '' }, { memo: undefined },
      { rentAt: undefined }, { rentAt: String(chain.state.rentTotal + 1n) }, { level: '-0' },
    ];
    for (const change of changes) {
      assert.throws(() => verifyBalanceProof({ ...shown, account: { ...shown.account, ...change } }, params));
    }

    const body = ledgerText(chain.state);
    for (const [column, value] of [[1, '-0'], [5, String(chain.state.rentTotal + 1n)], [6, 'ff0'], [6, 'AA'], [6, '']]) {
      const parsed = JSON.parse(body);
      parsed.accounts.find(([who]) => who === id('alice'))[column] = value;
      assert.throws(() => ledgerFromText(JSON.stringify(parsed)));
    }
    const before = picture(chain);
    chain.close();
    const { ran, result: restored } = watching(start);
    try {
      assert.deepEqual(ran, [LEDGER_EVERY + 1]);
      assert.deepEqual(picture(restored), before);
      assert.equal(restored.state.accounts.get(id('alice')).memo, memo);
      audit(restored.state);
    } finally {
      restored.close();
    }
  });
});

test('a ledger written as text reads back as the same ledger, whatever it holds', () => {
  const chain = open(null);
  // At these heights the ledger holds, between them: accounts with and without stash, one
  // that owes rent, a rent that a proposal has halved, proposals competing with several
  // backers and one of them leading, and a proposal under consideration with orders in
  // both markets and stash on sale to cover rent owed.
  const seen = { owing: false, halved: false, competing: false, leading: false, open: false, forced: false };
  const written = new Map();
  for (const height of [12, 15, 18, 22, 60, 102, 105, 128, 143, 146, 150]) {
    until(chain, height);
    const state = chain.state;
    written.set(height, ledgerText(state));
    const back = ledgerFromText(ledgerText(state));
    assert.equal(digest(back), digest(state), `block ${height}`);
    assert.ok(back.root().equals(state.root()), `block ${height}: the state root`);
    assert.deepEqual([...back.accounts.keys()], [...state.accounts.keys()]);
    assert.equal(back.outOfHashes, state.outOfHashes);
    audit(back);
    seen.owing ||= state.outOfHashes > 0;
    seen.halved ||= state.steps.rent.halve === 1;
    seen.competing ||= [...state.candidates.values()].some((c) => c.backing.size > 1);
    seen.leading ||= state.lead !== null;
    seen.open ||= state.active !== null && state.active.bids.nonmint.size > 0 && state.active.offers.mint.size > 0;
    seen.forced ||= state.active !== null && state.active.locks.has(id('owen'));
    if (height === 15) assert.equal(back.candidates.get(1).memo, 'ab'.repeat(32));
    if (height === 60) assert.deepEqual(back.steps.candidates, { up: 1, halve: 0 });
  }
  assert.deepEqual(seen, { owing: true, halved: true, competing: true, leading: true, open: true, forced: true });

  // And it goes on as the ledger it was written from did. The chain's own next blocks are
  // run on each one read back: accounts run out of rent, proposals are taken up, decided
  // and dropped, stash is sold to cover rent owed. A block is refused unless the ledger it
  // leaves has the state root the block commits to, so every one of these is compared.
  until(chain, 200);
  for (const [height, text] of written) {
    let state = ledgerFromText(text);
    for (let h = height + 1; h <= Math.min(height + 60, 200); h++) state = chain.run(state, chain.index[h], parseBlock(chain.rawBlock(h))).state;
    audit(state);
  }
  // Text that is no ledger is refused, not guessed at.
  const text = ledgerText(chain.state);
  assert.throws(() => ledgerFromText('{}'), /not a ledger/);
  assert.throws(() => ledgerFromText(text.replace(/"minted":"\d+"/, '"minted":"1e3"')), /not written in digits/);
  assert.throws(() => ledgerFromText(text.slice(0, -10)));
});

test('a node starts from the newest ledger on disk and runs only the blocks after it', () => {
  inFolder((dir) => {
    const a = open(dir);
    until(a, 150);
    assert.deepEqual(ledgersIn(dir), [64, 128]);
    const before = picture(a);
    assert.match(before.history, /"status":"minted"/); // proposal 1, decided long before the ledger that is read
    assert.match(before.history, /"status":"rejected"/); // proposal 3, decided after it
    a.close();

    // A node without these files runs every block. That is what the others are measured against.
    const whole = copyOf(dir, (copy) => {
      for (const name of fs.readdirSync(copy)) if (name !== 'blocks.dat') fs.rmSync(path.join(copy, name));
      const { result: chain, ran } = watching(() => open(copy));
      assert.deepEqual(ran, Array.from({ length: 150 }, (_, i) => i + 1));
      const all = picture(chain);
      // Having run them, it has written both down again.
      assert.deepEqual(ledgersIn(copy), [64, 128]);
      chain.close();
      return all;
    });
    assert.deepEqual(whole, before);

    const lines = [];
    const { result: b, ran } = watching(() => open(dir, lines));
    assert.deepEqual(ran, Array.from({ length: 22 }, (_, i) => 129 + i)); // blocks 129 to 150
    assert.deepEqual(lines, ['the ledger of block 128 was read from disk; 22 block(s) after it are run']);
    assert.deepEqual(picture(b), before);
    audit(b.state);
    assert.equal(b.blockSummary(20).transactions, 1);
    assert.equal(b.blockSummary(58).transactions, 1);
    assert.equal(b.proposal(1).baseMint, 600n);
    assert.equal(b.proposal(1).result.baseBurned, 600n);
    assert.equal(b.proposal(3).result.baseMinted, 5220n);
    assert.equal(b.blockSummary(23).accountsDeleted, 1);
    assert.equal(b.proposal(1).memo, 'ab'.repeat(32));

    // It goes on as the node that never stopped would: the same blocks give the same ledger.
    const c = open(null);
    for (let h = 1; h <= 150; h++) c.receive(b.rawBlock(h));
    for (const raw of until(b, 200)) assert.equal(c.receive(raw).status, 'tip');
    assert.deepEqual(picture(b), picture(c));
    // The ledger of block 192 is on disk now, and the one of block 64 has made way.
    assert.deepEqual(ledgersIn(dir), [128, 192]);
    b.close();

    // Started at a block whose ledger is on disk, it runs nothing at all.
    inFolder((other) => {
      const d = open(other);
      until(d, 128);
      const at128 = picture(d);
      d.close();
      const again = watching(() => open(other));
      assert.deepEqual(again.ran, []);
      assert.deepEqual(picture(again.result), at128);
      step(again.result);
      assert.equal(again.result.tip.height, 129);
      again.result.close();
    });
  });
});

// Simulate a temporary filesystem error only for the files under test.
function withoutRemoval(files, action) {
  const remove = fs.rmSync;
  try {
    fs.rmSync = (file, ...args) => {
      if (files.includes(file)) throw Object.assign(new Error('simulated cleanup failure'), { code: 'EACCES' });
      return remove(file, ...args);
    };
    return action();
  } finally {
    fs.rmSync = remove;
  }
}

test('failed ledger pruning leaves the tip, mempool and notifications in sync and is retried', () => {
  inFolder((dir) => {
    const lines = [];
    const chain = open(dir, lines);
    try {
      until(chain, 191);
      const obsolete = chain.ledgers.get(chain.index[64].hex).file;
      const nonce = chain.state.account(id('alice')).nonce;
      send(chain, 'alice', { type: 'buyback', amount: 1n });
      const tips = [];
      chain.on('tip', ({ entry }) => tips.push(entry.height));
      withoutRemoval([obsolete], () => step(chain));
      assert.equal(chain.tip.height, 192);
      assert.equal(chain.state.account(id('alice')).nonce, nonce + 1);
      assert.equal(chain.mempool.length, 0);
      assert.equal(chain.pendingState().height, 193);
      assert.deepEqual(tips, [192]);
      assert.ok(fs.existsSync(obsolete));
      assert.ok(lines.some((line) => /could not remove .*ledger-64-.*simulated cleanup failure/.test(line)));

      step(chain);
      assert.deepEqual(tips, [192, 193]);
      assert.deepEqual(ledgersIn(dir), [128, 192]);
      audit(chain.state);
    } finally {
      chain.close();
    }
  });
});

test('cleanup retries skip a ledger rebuilt during recovery', () => {
  inFolder((dir) => {
    const first = open(dir);
    until(first, 65);
    const ledger = first.ledgers.get(first.index[64].hex).file;
    const before = picture(first);
    first.close();
    const original = fs.readFileSync(ledger);
    const orphan = path.join(dir, 'ledger-128-0123456789abcdef.json');
    const leftovers = [orphan, `${orphan}.tmp`];
    for (const file of [ledger, ...leftovers]) fs.writeFileSync(file, 'incomplete');
    const chain = withoutRemoval([ledger, ...leftovers], () => open(dir));
    try {
      assert.deepEqual(picture(chain), before);
      assert.deepEqual(fs.readFileSync(ledger), original);
      assert.ok(leftovers.every((file) => fs.existsSync(file)));
      step(chain);
      assert.deepEqual(ledgersIn(dir), [64]);
      assert.deepEqual(fs.readFileSync(ledger), original);
    } finally {
      chain.close();
    }
  });
});

test('a ledger on disk that is damaged, or is not what its block commits to, is not used', () => {
  inFolder((dir) => {
    const a = open(dir);
    until(a, 150);
    const before = picture(a);
    a.close();
    const file = (height) => path.join(dir, fs.readdirSync(dir).find((name) => name.startsWith(`ledger-${height}-`)));

    // One byte of the newest ledger is changed. The node takes the one before it.
    copyOf(dir, (copy) => {
      const name = path.join(copy, path.basename(file(128)));
      const bytes = fs.readFileSync(name);
      bytes[bytes.length - 20] ^= 1;
      fs.writeFileSync(name, bytes);
      const lines = [];
      const { result: chain, ran } = watching(() => open(copy, lines));
      assert.equal(ran[0], 65);
      assert.equal(ran.length, 86);
      assert.match(lines[0], /^the ledger of block 128 on disk is not used: it is damaged: the checksum does not fit$/);
      assert.deepEqual(picture(chain), before);
      // Run again, block 128 has its ledger on disk again.
      assert.deepEqual(ledgersIn(copy), [64, 128]);
      chain.close();
    });

    // A ledger in which somebody holds more than they do, with a checksum that fits it. It
    // does not have the state root block 128 commits to.
    copyOf(dir, (copy) => {
      const name = path.join(copy, path.basename(file(128)));
      const [head, body] = fs.readFileSync(name, 'utf8').split('\n');
      const ledger = JSON.parse(body);
      const rich = ledger.accounts.find(([account]) => account === id('carol'));
      rich[2] = String(BigInt(rich[2]) + 1_000_000n); // her stash
      ledger.stashSupply = String(BigInt(ledger.stashSupply) + 1_000_000n);
      const forged = JSON.stringify(ledger);
      fs.writeFileSync(name, `${head.split(' ').slice(0, 6).join(' ')} ${toHex(sha256(Buffer.from(forged)))}\n${forged}`);
      const lines = [];
      const { result: chain, ran } = watching(() => open(copy, lines));
      assert.equal(ran[0], 65);
      assert.match(lines[0], /^the ledger of block 128 on disk is not used: it does not have the state root its block commits to$/);
      assert.deepEqual(picture(chain), before);
      chain.close();
    });

    // The ledger of another block under this block's name, one in another format, and one cut short.
    for (const [why, spoil] of [
      [/it is the ledger of another block/, (name) => fs.copyFileSync(file(64), name)],
      [/it is in format 0, and this node writes format 2/, (name) => fs.writeFileSync(name, fs.readFileSync(name, 'utf8').replace(/^hashstash ledger 2 /, 'hashstash ledger 0 '))],
      [/it is damaged/, (name) => fs.writeFileSync(name, fs.readFileSync(name).subarray(0, 400))],
    ]) {
      copyOf(dir, (copy) => {
        spoil(path.join(copy, path.basename(file(128))));
        const lines = [];
        const { result: chain, ran } = watching(() => open(copy, lines));
        assert.equal(ran[0], 65, String(why));
        assert.match(lines[0], why);
        assert.deepEqual(picture(chain), before);
        chain.close();
      });
    }

    // With no ledger that can be used, every block is run.
    copyOf(dir, (copy) => {
      for (const height of [64, 128]) fs.writeFileSync(path.join(copy, path.basename(file(height))), 'nothing of use');
      const { result: chain, ran } = watching(() => open(copy));
      assert.equal(ran.length, 150);
      assert.deepEqual(picture(chain), before);
      chain.close();
    });
  });
});

test('where it is not written down what a block did, the blocks are run from the ledger before it', () => {
  inFolder((dir) => {
    const a = open(dir);
    until(a, 150);
    const before = picture(a);
    a.close();
    const log = (folder) => path.join(folder, 'outcomes.log');
    const linesOf = (folder) => fs.readFileSync(log(folder), 'utf8').split('\n').filter(Boolean);
    assert.equal(linesOf(dir).length, 151); // the first line names the chain, then one for each block
    assert.match(linesOf(dir)[0], /^hashstash outcomes 2 [0-9a-f]{64}$/);

    // The file is gone: every block is run, and the file is written again.
    copyOf(dir, (copy) => {
      fs.rmSync(log(copy));
      const first = watching(() => open(copy));
      assert.equal(first.ran.length, 150);
      assert.deepEqual(picture(first.result), before);
      first.result.close();
      assert.deepEqual(linesOf(copy).slice(1).sort(), linesOf(dir).slice(1).sort());
      const second = watching(() => open(copy));
      assert.equal(second.ran.length, 22);
      assert.deepEqual(picture(second.result), before);
      second.result.close();
    });

    // The node stopped while it wrote the last line. That block is among those run anyway.
    copyOf(dir, (copy) => {
      const text = fs.readFileSync(log(copy), 'utf8');
      fs.writeFileSync(log(copy), text.slice(0, -40));
      const { result: chain, ran } = watching(() => open(copy));
      assert.equal(ran.length, 22);
      assert.deepEqual(picture(chain), before);
      chain.close();
      assert.deepEqual(linesOf(copy), linesOf(dir)); // the half line was cut away and the whole one written
    });

    // The line of block 100 is missing: the ledger of block 128 stands on a block nobody
    // wrote down, so the one of block 64 is used. The file is whole again afterwards.
    copyOf(dir, (copy) => {
      const lines = linesOf(copy);
      fs.writeFileSync(log(copy), `${[...lines.slice(0, 100), ...lines.slice(101)].join('\n')}\n`);
      const first = watching(() => open(copy));
      assert.equal(first.ran[0], 65);
      assert.deepEqual(picture(first.result), before);
      first.result.close();
      assert.equal(linesOf(copy).length, 151);
      const second = watching(() => open(copy));
      assert.equal(second.ran.length, 22);
      second.result.close();
    });

    // A line that was changed stops the reading there, and so does a file of another chain.
    copyOf(dir, (copy) => {
      const lines = linesOf(copy);
      lines[80] = lines[80].replace(/"deleted":0/, '"deleted":5');
      fs.writeFileSync(log(copy), `${lines.join('\n')}\n`);
      const { result: chain, ran } = watching(() => open(copy));
      assert.equal(ran[0], 65);
      assert.deepEqual(picture(chain), before);
      chain.close();
    });
    copyOf(dir, (copy) => {
      fs.writeFileSync(log(copy), fs.readFileSync(log(copy), 'utf8').replace(/^hashstash outcomes 2 ../, 'hashstash outcomes 2 00'));
      const { result: chain, ran } = watching(() => open(copy));
      assert.equal(ran.length, 150);
      assert.deepEqual(picture(chain), before);
      chain.close();
    });
  });
});

test('a switch to a branch that parted long ago starts from the ledger before the fork', () => {
  inFolder((dir) => {
    const a = open(dir);
    const b = open(null);
    for (const raw of until(a, 200)) b.receive(raw);
    until(a, 300);
    assert.deepEqual(ledgersIn(dir), [128, 192, 256]);
    const branch = [];
    for (let i = 0; i < 120; i++) branch.push(mine(b, 'zed')); // b's blocks 201 to 320

    // The branch parted 100 blocks back. Its first block is not worth running until the
    // branch has shown more work; the blocks after it wait.
    assert.equal(a.receive(branch[0]).status, 'header');
    for (const raw of branch.slice(1)) assert.equal(a.receive(raw).status, 'held');
    assert.equal(a.tip.height, 300);
    // Now it has. The ledger after block 200 is rebuilt from the one of block 192 on disk,
    // twice (once to check the branch's blocks, once to make them the chain), and no block
    // before 193 is run.
    const { ran } = watching(() => a.receive(branch[0]));
    assert.equal(a.tip.height, 320);
    assert.equal(toHex(a.tip.hash), toHex(b.tip.hash));
    assert.equal(Math.min(...ran), 193);
    assert.equal(ran.filter((h) => h <= 200).length, 16);
    assert.equal(digest(a.state), digest(b.state));
    assert.deepEqual(picture(a), picture(b));
    audit(a.state);
    // The ledgers of the blocks the chain has left are gone from disk. What is there belongs to the chain.
    assert.deepEqual(ledgersIn(dir), [128, 320]);
    for (const name of fs.readdirSync(dir).filter((n) => n.startsWith('ledger-'))) {
      const [, height, start] = name.replace('.json', '').split('-');
      assert.equal(a.index[Number(height)].hex.slice(0, 16), start);
    }
    a.close();

    // And a start afterwards comes back on that branch, from its newest ledger.
    const { result: again, ran: onStart } = watching(() => open(dir));
    assert.deepEqual(onStart, []);
    assert.deepEqual(picture(again), picture(b));
    again.close();
  });
});

test('stopping and starting again and again changes nothing', () => {
  inFolder((dir) => {
    const never = open(null); // the node that never stops
    let chain = open(dir);
    // Stops after 1, 3, 6, 10, ... blocks more, so that the starts fall on every kind of
    // moment: right at a ledger on disk, just after one, in the middle of a proposal.
    for (let stretch = 1; chain.tip.height < 210; stretch += 1) {
      for (const raw of until(chain, Math.min(chain.tip.height + stretch, 210))) never.receive(raw);
      chain.close();
      const { result, ran } = watching(() => open(dir));
      chain = result;
      const height = chain.tip.height;
      assert.equal(ran.length, height < 64 ? height : height % 64, `started at block ${height}`);
      assert.deepEqual(picture(chain), picture(never), `started at block ${height}`);
    }
    audit(chain.state);
    assert.deepEqual(ledgersIn(dir), [128, 192]);
    chain.close();
  });
});

test('a data folder without blocks starts over: what was written down for another chain is cleared', () => {
  inFolder((dir) => {
    fs.writeFileSync(path.join(dir, 'ledger-64-0123456789abcdef.json'), 'left over');
    fs.writeFileSync(path.join(dir, 'ledger-64-0123456789abcdef.json.tmp'), 'cut off');
    fs.writeFileSync(path.join(dir, 'outcomes.log'), 'hashstash outcomes 2 00\n12345678 {"hash":"aa"}\n');
    const a = open(dir);
    assert.deepEqual(ledgersIn(dir), []);
    assert.equal(fs.readFileSync(path.join(dir, 'outcomes.log'), 'utf8'), `hashstash outcomes 2 ${toHex(a.chainId)}\n`);
    until(a, 70);
    const before = picture(a);
    a.close();
    const { result: b, ran } = watching(() => open(dir));
    assert.deepEqual(ran, [65, 66, 67, 68, 69, 70]);
    assert.deepEqual(picture(b), before);
    b.close();
  });
});

test('of what each block did, a running node holds only where it is written', () => {
  inFolder((dir) => {
    const a = open(dir);
    until(a, 150);
    a.close();
    // The file as it is read at a start: for each block's line, where it begins and how long it is.
    const file = fs.readFileSync(path.join(dir, 'outcomes.log'));
    const opened = openOutcomes(dir, { chainId: toHex(a.chainId) });
    assert.equal(opened.lines.size, 150);
    for (const [hex, where] of opened.lines) {
      const [from, length] = where;
      assert.equal(JSON.parse(file.subarray(from, from + length).toString('utf8')).hash, hex);
      assert.equal(opened.read(where).hash, hex);
    }
    opened.close();

    // A started node has handed each block its place and kept nothing else of the file. A
    // line holds whole proposals, memos and all: what the lines say is read when it is asked for.
    const b = open(dir);
    assert.equal(b.outcomeLog.lines.size, 0);
    for (const entry of b.index.slice(1)) {
      const did = b.outcomeLog.read(entry.logged);
      assert.equal(did.hash, entry.hex, `block ${entry.height}`);
      assert.deepEqual(did.resolved.map((record) => record.id), entry.decided, `block ${entry.height}`);
    }
    assert.equal(b.outcomeLog.read(b.index[57].logged).resolved[0].memo, 'ab'.repeat(32)); // proposal 1 closed in block 57, with its memo
    // So has a block that comes while it runs.
    step(b);
    assert.equal(b.outcomeLog.read(b.tip.logged).hash, b.tip.hex);
    assert.equal(b.outcomeLog.lines.size, 0);
    b.close();
  });
});

/** How many reads from disk `action` makes. */
function readsDuring(action) {
  const real = fs.readSync;
  let reads = 0;
  fs.readSync = (...args) => {
    reads += 1;
    return real(...args);
  };
  try {
    action();
  } finally {
    fs.readSync = real;
  }
  return reads;
}

test('of a block in the block file a running node keeps its header, in one piece with all the others, and no other bytes', () => {
  inFolder((dir) => {
    const a = open(dir);
    const blocks = until(a, 150);
    // A node that keeps nothing on disk has all of it in memory: what it says is what any node says.
    const m = open(null);
    for (const raw of blocks) assert.equal(m.receive(raw).status, 'tip');
    const told = (chain) => ({
      summaries: text(chain.index.map((entry) => chain.blockSummary(entry.height))),
      headers: chain.index.map((entry) => toHex(chain.headerOf(entry))).join(' '),
      asked: toHex(chain.headersAfter([chain.index[10].hash], 50)),
      found: chain.index.map((entry) => chain.heightOnChain(entry.hex)).join(' '),
    });
    const light = (chain) => {
      for (const entry of chain.index.slice(1)) {
        const what = `block ${entry.height}`;
        for (const name of ['header', 'raw', 'body', 'did']) assert.equal(entry[name], null, `the ${name} of ${what}`);
        assert.notEqual(entry.logged, null, what);
        // And one empty list for all the blocks that closed no proposal.
        if (entry.decided.length === 0) assert.equal(entry.decided, chain.index[1].decided, what);
      }
    };
    light(a);
    for (const entry of m.index.slice(1)) {
      assert.notEqual(entry.did, null, `block ${entry.height}`); // nowhere to read it from, so it stays
      assert.equal(entry.header, null, `block ${entry.height}`); // the block is kept, and begins with it
    }
    const whole = told(m);
    assert.deepEqual(told(a), whole);
    // A header is the first 80 bytes of its block, and the block's hash is the hash of those.
    for (const entry of a.index.slice(1)) {
      const header = a.headerOf(entry);
      assert.equal(toHex(header), toHex(blocks[entry.height - 1].subarray(0, 80)));
      assert.equal(toHex(hashHeader(header)), entry.hex);
      assert.equal(toHex(entry.hash), entry.hex);
    }
    assert.equal(whole.asked.length, 2 * 80 * 50);
    assert.equal(whole.asked.slice(0, 160), toHex(blocks[10].subarray(0, 80))); // after block 10 comes block 11
    assert.equal(whole.found, a.index.map((entry) => entry.height).join(' '));
    // The headers of the chain are kept end to end, 80 bytes a block. What another node asks
    // for is a cut of that: all of them from the start, the last few, none past the end.
    const piece = (chain) => toHex(chain.headers.subarray(0, 80 * chain.index.length));
    assert.equal(piece(a), blocks.reduce((all, raw) => all + toHex(raw.subarray(0, 80)), toHex(a.headerOf(a.genesis))));
    assert.equal(toHex(a.headersAfter([a.genesis.hash], 2000)), piece(a).slice(160));
    assert.equal(toHex(a.headersAfter([a.index[148].hash], 2000)), piece(a).slice(-320));
    assert.equal(a.headersAfter([a.tip.hash], 2000).length, 0);
    assert.equal(toHex(a.headersAfter([sha256(Buffer.from('unknown')), a.index[100].hash], 7)), piece(a).slice(160 * 101, 160 * 108)); // the first hash it knows
    assert.equal(toHex(a.headersAfter([sha256(Buffer.from('unknown'))], 3)), piece(a).slice(160, 160 * 4)); // none it knows: from the start
    // Nothing is read from the block file for an answer, however long it is.
    assert.equal(readsDuring(() => a.headersAfter([a.genesis.hash], 2000)), 0);
    assert.equal(readsDuring(() => a.headersAfter([a.index[10].hash], 50)), 0);
    assert.equal(readsDuring(() => a.headerOf(a.index[75])), 0);
    assert.equal(readsDuring(() => a.rawBlock(75)), 1); // the block itself is

    // The same after a stop and a start, and of a block that comes then.
    a.close();
    const b = open(dir);
    light(b);
    assert.deepEqual(told(b), whole);
    assert.equal(piece(b), piece(m));
    assert.equal(readsDuring(() => b.headersAfter([b.genesis.hash], 2000)), 0);
    const next = step(b);
    assert.equal(m.receive(next).status, 'tip');
    light(b);
    assert.deepEqual(told(b), told(m));
    assert.equal(piece(b), piece(m));
    b.close();
  });
});

test('the piece that holds the headers follows the chain: through more blocks than it had room for, and through a switch of branches', () => {
  const a = open(null);
  const b = open(null);
  const mine = (chain, name, time = chain.tip.time + 60) => {
    const raw = mineBlock(chain, { minerId: key(name).id, time });
    assert.equal(chain.receive(raw).status, 'tip');
    return raw;
  };
  const piece = (chain) => toHex(chain.headers.subarray(0, 80 * chain.index.length));
  const whole = (chain) => chain.index.map((entry) => toHex(entry.height === 0 ? chain.genesis.header : chain.rawBlock(entry.height).subarray(0, 80))).join('');
  assert.equal(a.headers.length, 80); // room for the genesis block's header, to begin with
  // Both have the same three blocks. Then each goes its own way: a for five blocks, b for
  // seventy, by which time the piece has been full and made larger several times over.
  for (let i = 0; i < 3; i++) b.receive(mine(a, 'alice'));
  const own = [];
  for (let i = 0; i < 5; i++) own.push(mine(a, 'alice'));
  const other = [];
  for (let i = 0; i < 70; i++) {
    other.push(mine(b, 'bob'));
    assert.ok(b.headers.length >= 80 * b.index.length);
  }
  assert.equal(b.headers.length, 80 * 128); // 74 headers: twice as much room each time it was full
  assert.equal(piece(b), whole(b));
  assert.equal(piece(a), whole(a));
  // a switches to b's branch: its own five leave the chain, and their headers the piece.
  for (const raw of other) a.receive(raw);
  assert.equal(toHex(a.tip.hash), toHex(b.tip.hash));
  assert.equal(piece(a), piece(b));
  assert.equal(piece(a), whole(a));
  for (const raw of own) assert.equal(a.heightOnChain(toHex(hashHeader(raw.subarray(0, 80)))), undefined);
  assert.equal(toHex(a.headersAfter([hashHeader(own[4].subarray(0, 80)), a.index[3].hash], 2)), piece(b).slice(160 * 4, 160 * 6)); // asked from a block that left the chain, and from one that stayed
  assert.equal(toHex(a.headerOf(a.entries.get(toHex(hashHeader(own[2].subarray(0, 80)))))), toHex(own[2].subarray(0, 80))); // a block off the chain still has its header
});

test('the start of a line says what a block credited and charged, however long the proposals after it are', () => {
  inFolder((dir) => {
    const chainId = 'cd'.repeat(32);
    const hex = (i) => String(i).padStart(64, '0');
    const did = (n) => ({ minerId: 'ab'.repeat(20), reward: 256n * BigInt(n), stash: 3n, fees: BigInt(n), rent: 4n, deleted: n, txCount: 2 * n });
    const cases = [
      ['no proposal', did(1), []],
      ['a proposal with a long memo', did(2), [{ id: 7, memo: 'ab'.repeat(50_000), backing: new Map([['x', 5n]]) }]],
      // Words in a proposal that read like the place in the line where the proposals begin.
      ['a memo that reads like the line itself', did(3), [{ id: 8, memo: 'x,"resolved":[],"reward":"1"' }]],
      // Letters of two bytes, one way and shifted by a byte: the part read first ends in the middle of one.
      ['letters of two bytes', did(4), [{ id: 9, memo: 'é'.repeat(3000) }]],
      ['letters of two bytes, a byte further on', did(5), [{ id: 10, memo: `x${'é'.repeat(3000)}` }]],
      // Amounts so long that what stands before the proposals is longer than the part read first.
      ['amounts of over a thousand digits', { ...did(6), reward: 10n ** 1200n, fees: 10n ** 900n }, [{ id: 11, memo: null }]],
    ];
    const log = openOutcomes(dir, { chainId, fresh: true });
    const where = cases.map(([, d, resolved], i) => log.add(hex(i), d, resolved));
    const check = (opened) => {
      cases.forEach(([what, d, resolved], i) => {
        const { resolved: closed, ...first } = opened.read(where[i]);
        assert.equal(text(closed), text(resolved), what);
        assert.deepEqual(first, { hash: hex(i), ...d }, what);
        assert.deepEqual(opened.summary(where[i]), first, what);
      });
    };
    check(log);
    log.close();
    // And when the file is opened again: every line is found where it was written.
    const again = openOutcomes(dir, { chainId });
    assert.equal(again.lines.size, cases.length);
    cases.forEach((_, i) => assert.deepEqual(again.lines.get(hex(i)), where[i]));
    check(again);
    again.close();
  });
});

test('after a switch of branches the newest 500 closed proposals are whole again: a node says the same of them whichever branches it has seen', () => {
  // A proposal is taken up in the block that enters it, and the nine it beat close in that
  // block. It is decided two blocks later, and the block after that takes the next ten: ten
  // proposals close in every three blocks.
  const params = scaled({ initialBits: 0x2000ffff, targetSpacing: 60, asertHalflife: 600, leadPeriod: 0, stabilityWindow: 2, rentDivisor: 0, minFee: 0n });
  const start = (dataDir) => new Chain({ params, clock: FAR, dataDir });
  const whole = (chain) => [...chain.closed.values()].filter((p) => !p.trimmed).length;
  inFolder((dir) => {
    const a = start(dir);
    for (let i = 0; i < 4; i++) mine(a, 'alice');
    let entered = 0;
    const fill = () => {
      // No new proposal is taken while one is under consideration.
      while (!a.pendingState().active && a.pendingState().candidates.size < 10) {
        entered += 1;
        send(a, 'alice', { type: 'propose', raise: 1n, mint: 1n, burn: 1n, payments: [], steps: [], backing: 1n, memo: Buffer.from(`proposal ${entered}`).toString('hex') });
      }
    };
    // Until well over 500 have closed, and the newest block is one that closed several.
    for (let closedLast = 0; a.closed.size < 520 || closedLast < 5; ) {
      fill();
      const before = a.closed.size;
      mine(a, 'alice');
      closedLast = a.closed.size - before;
    }
    const height = a.tip.height;
    assert.equal(whole(a), 500);
    const older = [...a.closed.values()].filter((p) => p.trimmed);
    assert.ok(older.length >= 20 && older.every((p) => p.memo === null && p.backing.size === 0));

    // Another node has this chain without its last two blocks, and three blocks of its own
    // after that. It never saw the closings that A is about to take back.
    const c = start(null);
    for (let h = 1; h <= height - 2; h++) c.receive(a.rawBlock(h));
    const branch = [mine(c, 'carol'), mine(c, 'carol'), mine(c, 'carol')];
    const takenBack = a.index[height].decided.length + a.index[height - 1].decided.length;
    assert.ok(takenBack >= 5, `${takenBack} closings are taken back`);
    for (const raw of branch) a.receive(raw);
    assert.equal(toHex(a.tip.hash), toHex(c.tip.hash));
    assert.equal(digest(a.state), digest(c.state));

    // With those closings gone, as many older proposals are among the newest 500 again. A
    // has their backers and their memo back, read from what it wrote down beside its blocks.
    assert.equal(whole(a), 500);
    assert.equal(whole(c), 500);
    for (const [number, record] of c.closed) assert.deepEqual(a.closed.get(number), record, `proposal ${number}`);
    assert.deepEqual(picture(a), picture(c));

    // It stays so as blocks come (the proposals of the dropped block wait again, and enter in A's next block) ...
    assert.equal(a.mempool.length, 10);
    for (let i = 0; i < 4; i++) {
      fill();
      c.receive(mine(a, 'alice'));
    }
    assert.equal(c.tip.height, height + 5);
    assert.deepEqual(picture(a), picture(c));
    assert.equal(whole(a), 500);
    // ... and over a stop and a start.
    a.close();
    const again = start(dir);
    assert.deepEqual(picture(again), picture(c));
    again.close();
  });
});

test('after a switch of branches a node remembers the closed proposals any node on that branch does, also those it had forgotten for being too old', () => {
  // As in the test before this one, ten proposals close in every three blocks. These nodes
  // remember 540 closed proposals at most (a node on the network: 100,000), and keep the
  // newest 500 of them whole, as every node does.
  const params = scaled({ initialBits: 0x2000ffff, targetSpacing: 60, asertHalflife: 600, leadPeriod: 0, stabilityWindow: 2, rentDivisor: 0, minFee: 0n });
  const lines = [];
  const start = (dataDir) => new Chain({ params, clock: FAR, dataDir, maxHistory: 540, log: (line) => lines.push(line) });
  const closings = (chain) => chain.index.reduce((sum, entry) => sum + (entry.decided ?? []).length, 0);
  inFolder((dir) => {
    const a = start(dir);
    for (let i = 0; i < 4; i++) mine(a, 'alice');
    let entered = 0;
    const fill = () => {
      while (!a.pendingState().active && a.pendingState().candidates.size < 10) {
        entered += 1;
        send(a, 'alice', { type: 'propose', raise: 1n, mint: 1n, burn: 1n, payments: [], steps: [], backing: 1n, memo: Buffer.from(`proposal ${entered}`).toString('hex') });
      }
    };
    const grow = (enough) => {
      while (closings(a) < enough) {
        fill();
        mine(a, 'alice');
      }
    };
    grow(640);
    const early = a.tip.height; // where a second branch parts, further down
    grow(1300);
    const height = a.tip.height;
    assert.equal(a.closed.size, 540);
    assert.equal(a.forgotten, closings(a) - 540);
    const closedIn = (chain) => [...chain.closed.values()].map((p) => p.resolved);
    assert.deepEqual(closedIn(a), [...closedIn(a)].sort((x, y) => x - y)); // held in the order they closed: the oldest are the ones that went

    // Another node has this chain without its last eight blocks, and nine blocks of its own
    // after that, in which nothing new is proposed: they close far fewer than the eight did.
    const c = start(null);
    for (let h = 1; h <= height - 8; h++) c.receive(a.rawBlock(h));
    const branch = [];
    for (let i = 0; i < 9; i++) branch.push(mine(c, 'carol'));
    const takenBack = a.index.slice(height - 7).reduce((sum, entry) => sum + entry.decided.length, 0);
    const closedInstead = closings(c) - (closings(a) - takenBack);
    assert.ok(takenBack >= 20 && closedInstead > 0 && closedInstead < takenBack - 10, `${takenBack} closings are taken back, ${closedInstead} come in their place`);
    for (const raw of branch) a.receive(raw);
    assert.equal(toHex(a.tip.hash), toHex(c.tip.hash));
    // C never saw the dropped blocks, and remembers the newest 540 its chain closed. A forgot
    // the oldest of those while the dropped blocks closed theirs. It has them back, read from
    // what it wrote down beside its blocks, and they are as old ones are: without their detail.
    assert.equal(c.closed.size, 540);
    assert.equal(a.closed.size, 540);
    assert.deepEqual([...a.closed.keys()], [...c.closed.keys()]);
    assert.equal(a.forgotten, c.forgotten);
    assert.deepEqual(picture(a), picture(c));
    assert.equal([...a.closed.values()].filter((p) => p.trimmed).length, 40);

    // A branch that parted long ago takes back more closings than A remembers at all: every
    // proposal A remembers after it closed before the fork, and A had forgotten each of them.
    const d = start(null);
    for (let h = 1; h <= early; h++) d.receive(a.rawBlock(h));
    const longer = [];
    while (d.tip.height <= a.tip.height) longer.push(mine(d, 'dave'));
    assert.ok(closings(a) - closings(d) > 540);
    // (Its first block is not worth running until the branch has shown more work, and the blocks after it wait.)
    assert.equal(a.receive(longer[0]).status, 'header');
    for (const raw of longer.slice(1)) assert.equal(a.receive(raw).status, 'held');
    a.receive(longer[0]);
    assert.equal(toHex(a.tip.hash), toHex(d.tip.hash));
    assert.equal(d.closed.size, 540);
    assert.equal(a.forgotten, d.forgotten);
    assert.deepEqual(picture(a), picture(d));

    // It stays so as blocks come, and over a stop and a start.
    for (let i = 0; i < 6; i++) {
      fill();
      d.receive(mine(a, 'alice'));
    }
    assert.deepEqual(picture(a), picture(d));
    a.close();
    const again = start(dir);
    assert.deepEqual(picture(again), picture(d));
    assert.equal(again.forgotten, d.forgotten);
    again.close();
    assert.deepEqual(lines.filter((line) => /forgotten|without its detail/.test(line)), []);
  });
});

test('a ledger on disk in which a proposal carries another memo than its transaction did is not used', () => {
  // No rule looks at a memo, so the state root a block commits to does not cover one: a
  // ledger with a changed memo still has the right root. It is held against the blocks instead.
  const words = (text) => Buffer.from(text, 'utf8').toString('hex');
  const forge = (name, change) => {
    const [head, body] = fs.readFileSync(name, 'utf8').split('\n');
    const ledger = JSON.parse(body);
    change(ledger);
    const forged = JSON.stringify(ledger);
    fs.writeFileSync(name, `${head.split(' ').slice(0, 6).join(' ')} ${toHex(sha256(Buffer.from(forged)))}\n${forged}`);
  };
  const refused = (number) => new RegExp(`^the ledger of block \\d+ on disk is not used: proposal ${number} in it does not carry the memo of the transaction that entered it$`);

  // Three proposals compete when the ledger of block 64 is written: two with a memo, one without.
  inFolder((dir) => {
    const a = open(dir);
    const miners = ['alice', 'bob', 'carol', 'dave'];
    while (a.tip.height < 61) mine(a, miners[a.tip.height % 4]);
    const memos = [null, words('what the first one is for'), words('and the second'), null];
    send(a, 'alice', { type: 'propose', raise: 30n, mint: 10n, burn: 30n, payments: [], steps: [], backing: 20n, memo: memos[1] });
    mine(a, 'bob');
    send(a, 'bob', { type: 'propose', raise: 30n, mint: 10n, burn: 30n, payments: [], steps: [], backing: 10n, memo: memos[2] });
    send(a, 'carol', { type: 'propose', raise: 30n, mint: 10n, burn: 30n, payments: [], steps: [], backing: 5n });
    while (a.tip.height < 70) mine(a, miners[a.tip.height % 4]);
    const before = picture(a);
    a.close();
    const name = (folder) => path.join(folder, fs.readdirSync(folder).find((file) => file.startsWith('ledger-64-')));
    forge(name(dir), (ledger) => assert.deepEqual(ledger.candidates.M.map(([number, c]) => [number, c.memo]), [[1, memos[1]], [2, memos[2]], [3, null]])); // nothing changed: what the ledger holds

    // As it was written, the ledger is used.
    copyOf(dir, (copy) => {
      const lines = [];
      const { result: chain, ran } = watching(() => open(copy, lines));
      assert.deepEqual(ran, [65, 66, 67, 68, 69, 70]);
      assert.deepEqual(lines, ['the ledger of block 64 was read from disk; 6 block(s) after it are run']);
      assert.deepEqual(picture(chain), before);
      chain.close();
    });
    // Other words in place of a memo, a memo taken away, and one put where there was none:
    // each with a checksum that fits it. The node runs the blocks instead, and says of
    // every proposal what its transaction said.
    for (const [number, memo] of [[1, words('what somebody else wrote instead')], [1, memos[1].slice(0, -2)], [2, null], [3, words('a memo it never had')], [3, '']]) {
      copyOf(dir, (copy) => {
        forge(name(copy), (ledger) => {
          ledger.candidates.M.find(([n]) => n === number)[1].memo = memo;
        });
        const lines = [];
        const { result: chain, ran } = watching(() => open(copy, lines));
        assert.match(lines[0], refused(number), `proposal ${number} with ${memo}`);
        assert.equal(ran.length, 70);
        assert.deepEqual(picture(chain), before);
        for (const n of [1, 2, 3]) assert.equal(chain.proposal(n).memo, memos[n]);
        assert.deepEqual(ledgersIn(copy), [64]); // written again, from the blocks
        chain.close();
      });
    }
  });

  // The same goes for the proposal under consideration: number 3 of the busy chain, which has no memo.
  inFolder((dir) => {
    const a = open(dir);
    until(a, 150);
    const before = picture(a);
    a.close();
    forge(path.join(dir, fs.readdirSync(dir).find((file) => file.startsWith('ledger-128-'))), (ledger) => {
      assert.deepEqual([ledger.active.id, ledger.active.memo], [3, null]);
      ledger.active.memo = words('a memo it never had');
    });
    const lines = [];
    const { result: chain, ran } = watching(() => open(dir, lines));
    assert.match(lines[0], refused(3));
    assert.equal(ran[0], 65); // from the ledger before it
    assert.deepEqual(picture(chain), before);
    assert.equal(chain.proposal(3).memo, null);
    chain.close();
  });
});
