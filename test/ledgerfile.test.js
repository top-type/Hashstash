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
import { audit, digest } from '../src/consensus.js';
import { signTx } from '../src/tx.js';
import { keyFromSeed } from '../src/keys.js';
import { sha256, toHex } from '../src/util.js';
import { LEDGER_EVERY, ledgerHeights, ledgerText, ledgerFromText, toPlain, fromPlain } from '../src/ledgerfile.js';

// 256 hashes a block, rent of 4 per account per block, a fee of 2. A proposal is taken up
// after leading for 3 block times and its outcome has to hold for 40, so that proposals
// stay open long enough to be in a ledger that is written to disk.
const PARAMS = scaled({ initialBits: 0x2000ffff, targetSpacing: 60, asertHalflife: 600, leadPeriod: 3, stabilityWindow: 40, rentDivisor: 64, minFee: 2n });
const FAR = () => PARAMS.genesisTime + 100_000_000; // no block is "from the future"
const key = (name) => keyFromSeed(sha256(Buffer.from(`seed:${name}`)));
const id = (name) => toHex(key(name).id);

const open = (dataDir, lines = []) => new Chain({ params: PARAMS, clock: FAR, dataDir, log: (line) => lines.push(line) });
function mine(chain, name) {
  const raw = mineBlock(chain, { minerId: key(name).id, time: chain.tip.time + 60 });
  chain.addBlock(raw);
  return raw;
}
function send(chain, name, fields) {
  const account = chain.pendingState().account(id(name));
  return chain.addTx(signTx({ fee: chain.minimums().fee, nonce: account.nonce, born: account.born, ...fields }, key(name), chain.chainId));
}

/**
 * Mines the next block of a busy chain. Four people take turns mining, and at some
 * heights people do things, so that the ledger holds every kind of thing it can hold:
 *   13-17    proposal 1 is entered with a memo, beats a rival, and gets orders in both markets
 *   20       an account the rent deletes two blocks later, and one that is left owing rent
 *   57       proposal 1's mint locks in, and halves the rent
 *   100-107  proposal 3 is taken up, with stash of the account that owes put on sale and
 *            orders from others; two more proposals compete behind it, one of them leading
 *   143      proposal 3 is rejected and the next is taken up in the same block
 */
function step(chain) {
  const h = chain.tip.height + 1;
  const keyOf = (n) => chain.proposal(n).key;
  const active = chain.state.active;
  if (h === 13) send(chain, 'alice', { type: 'propose', raise: 300n, mint: 100n, burn: 300n, payments: [], steps: [{ param: 'rent', direction: 'halve' }], backing: 20n, memo: 'ab'.repeat(32) });
  if (h === 14) {
    send(chain, 'bob', { type: 'propose', raise: 60n, mint: 30n, burn: 20n, payments: [{ to: id('erin'), amount: 40n }], steps: [], backing: 10n });
    send(chain, 'carol', { type: 'back', proposal: 1, key: keyOf(1), amount: 30n });
  }
  if (h === 17) {
    send(chain, 'carol', { type: 'bid', proposal: 1, key: active.key, auction: 'mint', stash: 100n });
    send(chain, 'alice', { type: 'offer', proposal: 1, key: active.key, auction: 'nonmint', stash: active.buybackStash + 1n });
  }
  if (h === 20) {
    send(chain, 'alice', { type: 'transfer', to: id('erin'), amount: 11n });
    // Owen keeps 3 hashes: not enough for the next block's rent. He holds stash, so his account stays and owes.
    const owen = chain.state.account(id('owen'));
    send(chain, 'owen', { type: 'transfer', to: id('dave'), amount: owen.hashes - chain.rent() - chain.minimums().fee - 3n });
  }
  if (h === 100) {
    send(chain, 'carol', { type: 'propose', raise: 40n, mint: 20n, burn: 40n, payments: [], steps: [], backing: 25n });
    send(chain, 'dave', { type: 'propose', raise: 30n, mint: 30n, burn: 30n, payments: [], steps: [], backing: 5n });
  }
  if (h === 101) send(chain, 'alice', { type: 'back', proposal: 4, key: keyOf(4), amount: 6n });
  if (h === 104) {
    send(chain, 'carol', { type: 'bid', proposal: 3, key: active.key, auction: 'nonmint', stash: 5n });
    send(chain, 'alice', { type: 'offer', proposal: 3, key: active.key, auction: 'mint', stash: 7n });
  }
  if (h === 106) send(chain, 'dave', { type: 'propose', raise: 20n, mint: 20n, burn: 20n, payments: [], steps: [], backing: 8n });
  if (h === 107) {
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

test('a ledger written as text reads back as the same ledger, whatever it holds', () => {
  const chain = open(null);
  // At these heights the ledger holds, between them: accounts with and without stash, one
  // that owes rent, a rent that a proposal has halved, proposals competing with several
  // backers and one of them leading, and a proposal under consideration with orders in
  // both markets and stash on sale to cover rent owed.
  const seen = { owing: false, halved: false, competing: false, leading: false, open: false, forced: false };
  const written = new Map();
  for (const height of [12, 15, 18, 22, 60, 102, 105, 128, 144, 150]) {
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
    assert.equal(b.blockSummary(20).transactions, 2);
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
      [/it is in format 0, and this node writes format 1/, (name) => fs.writeFileSync(name, fs.readFileSync(name, 'utf8').replace(/^hashstash ledger 1 /, 'hashstash ledger 0 '))],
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
    assert.match(linesOf(dir)[0], /^hashstash outcomes 1 [0-9a-f]{64}$/);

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
      fs.writeFileSync(log(copy), fs.readFileSync(log(copy), 'utf8').replace(/^hashstash outcomes 1 ../, 'hashstash outcomes 1 00'));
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
    fs.writeFileSync(path.join(dir, 'outcomes.log'), 'hashstash outcomes 1 00\n12345678 {"hash":"aa"}\n');
    const a = open(dir);
    assert.deepEqual(ledgersIn(dir), []);
    assert.equal(fs.readFileSync(path.join(dir, 'outcomes.log'), 'utf8'), `hashstash outcomes 1 ${toHex(a.chainId)}\n`);
    until(a, 70);
    const before = picture(a);
    a.close();
    const { result: b, ran } = watching(() => open(dir));
    assert.deepEqual(ran, [65, 66, 67, 68, 69, 70]);
    assert.deepEqual(picture(b), before);
    b.close();
  });
});
