// A whole node driven the way a person would: through the command line and the HTTP API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { scaled } from '../test-support/scaled.js';
import { eh, esc, said } from '../test-support/amounts.js';
import { startNode } from '../src/node.js';
import { mineBlock } from '../src/mining.js';
import { decodeAddress, encodeAddress } from '../src/keys.js';
import { verifyBalanceProof } from '../src/proof.js';
import { audit, digest } from '../src/consensus.js';
import { unaskedFee } from '../src/commands.js';
import { sha256, toHex } from '../src/util.js';
import { hashHeader, meetsTarget, bitsToTarget } from '../src/pow.js';

const run = promisify(execFile);
// The command line takes and prints hashes in exahashes (EH), and stash in stash at the same scale.
// These chains run on a few hundred hashes, so eh(300) types 300 hashes that way, and
// EH(300) and STASH(300) are how the command line prints as much.
const EH = (hashes) => `${eh(hashes)} EH`;
const STASH = (stash) => `${eh(stash)} stash`;
/** A line of output: its label, some space, and this text. */
const row = (label, text) => new RegExp(`${esc(label)}\\s+${esc(text)}`);
// The command line as it is, given the small numbers of the chain a test runs (see test-support/cli.js).
const CLI = fileURLToPath(new URL('../test-support/cli.js', import.meta.url));

/**
 * A node that passes every request on to a real one and changes some of the answers.
 * `lies` maps the start of a path to what is done to the real answer.
 */
async function lyingNode(real, lies) {
  const server = http.createServer(async (req, res) => {
    const sent = [];
    for await (const chunk of req) sent.push(chunk);
    const answer = await fetch(real + req.url, req.method === 'POST' ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: Buffer.concat(sent) } : undefined);
    let body = await answer.json();
    for (const [start, change] of Object.entries(lies)) if (req.url.startsWith(start)) body = await change(body);
    res.writeHead(answer.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}
const BASE = {
  initialBits: 0x2000ffff, // 256 hashes per block
  targetSpacing: 60,
  asertHalflife: 600,
  curveLead: 60, curveWindow: 180,
  minFee: 0n,
};
// Even the 205-byte transaction to clear an account memo costs more than a block of
// 256 hashes pays its miner at two hashes per byte. Fee tests use 65,537-hash blocks.
const PAYING = { ...BASE, initialBits: 0x1f00ffff };
const REWARD = 65537;
const hexOf = (words) => Buffer.from(words, 'utf8').toString('hex');
/** So many bytes that are no words, the same every time. */
const noise = (bytes, name) => createHash('shake256', { outputLength: bytes }).update(name).digest();

/** Starts a node in a temporary directory and hands the test helpers to drive it. */
async function withNode(params, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-node-'));
  const dataDir = path.join(dir, 'data');
  const start = () => startNode({ params, dataDir, apiPort: 0, stratumPort: 0, p2pPort: 0 });
  // First block two intervals after genesis, then one interval per block.
  // From height 11 onwards the median clock has advanced (height - 5) intervals.
  const h = { node: await start(), clock: params.genesisTime + params.targetSpacing, dir };
  h.api = () => `http://127.0.0.1:${h.node.api.port}`;
  const env = { ...process.env, HASHSTASH_TEST_PARAMS: JSON.stringify(params, (name, value) => (typeof value === 'bigint' ? `${value}n` : value)) };
  h.wallet = (who) => path.join(dir, `${who}.json`);
  /** Runs a command against the node at `api`, which need not be this test's own. */
  h.cliAt = async (api, who, ...args) => {
    const { stdout } = await run(process.execPath, [CLI, ...args, '--api', api, '--wallet', h.wallet(who)], { timeout: 20000, env });
    return stdout;
  };
  h.cli = (who, ...args) => h.cliAt(h.api(), who, ...args);
  h.failsAt = async (api, who, ...args) => {
    try {
      await h.cliAt(api, who, ...args);
    } catch (e) {
      assert.equal(e.code, 1);
      return e.stderr;
    }
    throw new Error(`expected "${args.join(' ')}" to fail`);
  };
  h.fails = (who, ...args) => h.failsAt(h.api(), who, ...args);
  /** Mines one block, exactly on schedule, paying the given address (or an outside pool). */
  h.mine = (minerAddress) => {
    h.clock += params.targetSpacing;
    const minerId = minerAddress ? decodeAddress(params.hrp, minerAddress) : sha256(Buffer.from('pool')).subarray(0, 20);
    h.node.chain.addBlock(mineBlock(h.node.chain, { minerId, time: h.clock }));
    audit(h.node.chain.state);
  };
  /**
   * Mines the chain's first ten blocks, to an outside pool. The lead period and the
   * decision window are counted by the median date of the last eleven blocks, and on a
   * chain shorter than that the median moves on only with every other block. On a chain
   * this old it moves on with each block, so a block on schedule counts as one block time.
   */
  h.age = () => {
    for (let i = 0; i < 10; i++) h.mine();
  };
  h.get = async (pathname) => (await fetch(h.api() + pathname)).json();
  h.restart = async () => {
    await h.node.close();
    h.node = await start();
  };
  h.wallets = async (...names) => {
    const address = {};
    for (const who of names) {
      assert.match(await h.cli(who, 'wallet', 'new'), /wallet created/);
      address[who] = (await h.cli(who, 'address')).trim();
      assert.match(address[who], /^hash1[a-z0-9]{38}$/);
    }
    return address;
  };
  try {
    await body(h);
  } finally {
    await h.node.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a peer can advertise a public mining endpoint without changing its local Stratum listener', async () => {
  const options = { apiPort: 0, stratumPort: 0, p2pPort: 0 };
  for (const publicStratum of ['144.202.10.107:3333', '[2606:4700:4700::1111]:10000']) {
    const node = await startNode({ ...options, publicStratum });
    try {
      const { mining } = await (await fetch(`http://127.0.0.1:${node.api.port}/api/status`)).json();
      assert.deepEqual(mining, { publicStratum, stratumPort: node.stratum.port, localOnly: true, miners: 0, hashrate: 0 });
    } finally {
      await node.close();
    }
  }
  for (const publicStratum of [
    '', '127.0.0.1:3333', '[::1]:3333', '10.0.0.1:3333', '0.0.0.0:3333', '144.202.10.107',
    '144.202.10.107:0', '144.202.10.107:65536', 'user@144.202.10.107:3333', '144.202.10.107:3333/path',
  ]) {
    await assert.rejects(startNode({ ...options, publicStratum }), /HASHSTASH_PUBLIC_STRATUM/);
  }
});

test('wallets, transfers and a full governance round through the CLI and API', async () => {
  await withNode(scaled({ ...BASE, targetSpacing: 4, curveLead: 4, curveWindow: 12 }), async (h) => {
    const { cli, fails, mine, get } = h;
    const address = await h.wallets('alice', 'bob', 'carol');
    assert.match(await fails('alice', 'wallet', 'new'), /refusing to overwrite/);

    h.age(); // heights 1 to 10
    mine(address.alice);
    mine(address.alice); // height 12: each block credited her 256 hashes
    let out = await cli('alice', 'balance');
    assert.match(out, row('hashes', EH(512)));
    assert.match(out, row('stash', STASH(0)));
    out = await cli('alice', 'status');
    assert.match(out, new RegExp(`next block\\s+difficulty \\S+ reward ${esc(EH(256))}\\n`));
    const initial = await get('/status');
    assert.equal(initial.mining.localOnly, true);
    assert.equal('publicStratum' in initial.mining, false);
    assert.match(out, row('chain', initial.chainId));
    assert.equal((await get('/block/12')).stash, '0');

    assert.match(await cli('alice', 'send', address.carol, eh(300)), said(`sent ${EH(300)}`));
    assert.match(await fails('alice', 'send', address.bob, eh(12), '--asset', 'stash'), /stash cannot be sent/);
    assert.match(await cli('alice', 'send', address.bob, eh(12), '--fee', eh(2)), said(`sent ${EH(12)}`));
    assert.equal((await get('/mempool')).length, 2);
    mine(); // height 13
    assert.match(await cli('carol', 'balance'), row('hashes', EH(300)));
    assert.match(await cli('alice', 'balance', address.bob), row('hashes', EH(12)));
    out = await cli('alice', 'balance');
    assert.match(out, row('hashes', EH(198)));
    assert.match(out, row('stash', STASH(0)));

    const limits = ['--min-out', eh(1), '--expiry', '100'];
    await cli('carol', 'buy', eh(100), ...limits);
    const terms = ['--pay', `${address.bob}:${eh(2)}`];
    assert.match(await fails('alice', 'propose', ...terms), said(`--backing N (at least ${EH(1)} right now)`));
    assert.match(await fails('alice', 'propose', '--raise', eh(5), ...terms, '--backing', eh(20)), /whole raise/);
    await cli('alice', 'propose', ...terms, '--backing', eh(20));
    mine();
    assert.match(await cli('alice', 'proposals'), /proposal 1: competing/);
    await cli('alice', 'back', '1', '--hashes', eh(5));
    mine();
    assert.equal((await get('/proposal/1')).backing, '25');
    const previous = await get(`/account/${address.carol}`);
    await cli('carol', 'buy', eh(100), ...limits, '--market', 'pass', '--proposal', '1');
    mine();
    const during = await get(`/account/${address.carol}`);
    assert.equal(during.stash, previous.stash);
    assert.equal(during.locked[0].failHashes, '100');
    mine();
    assert.equal((await get(`/account/${address.bob}`)).hashes, '12');
    mine();
    const approved = await get('/proposal/1');
    assert.equal(approved.status, 'approved');
    assert.equal(approved.result.paidByInstruction, '2');
    const stake = BigInt(previous.stash) + BigInt(during.locked[0].passStash);
    const reasons = noise(300, 'reason');
    await cli('alice', 'propose', '--burn', eh(1), '--backing', eh(10), '--memo', reasons.toString('hex'));
    await cli('carol', 'propose', '--burn', eh(1), '--backing', eh(30));
    mine();
    mine();
    mine();

    // --- Balance proofs: checked against the latest block instead of trusting the node.
    out = await cli('carol', 'proof');
    assert.match(out, /as of\s+block 21\b/);
    assert.match(out, row('hashes', EH(70)));
    assert.match(out, row('stash', STASH(stake)));
    // It says what it checked, how much work stands behind it, and what it could not check.
    assert.match(out, /checked here: block 21 \([0-9a-f]{64}\) commits to these balances, and its header carries proof of work/);
    assert.match(out, new RegExp(`of difficulty \\S+: about ${esc(EH(256))} of work`));
    assert.match(out, /not checked:  that this block is on the chain with the most work/);
    const proof = await get(`/proof/${address.carol}`);
    const proven = verifyBalanceProof(proof, h.node.params);
    assert.deepEqual([proven.exists, proven.asOfBlock, proven.hashes, proven.stash, proven.committedInBlock], [true, 21, 70n, stake, 21]);
    assert.equal(proven.work, 256n); // the work of the one header all of it hangs on
    // A proof is about the address it names. Asked about another address, it does not pass.
    assert.equal(verifyBalanceProof(proof, h.node.params, address.carol).hashes, 70n);
    assert.throws(() => verifyBalanceProof(proof, h.node.params, address.alice), /another address than the one asked about/);
    // Amounts and counts are read the way the node writes them, and no other way.
    const respelled = [{ hashes: 70 }, { hashes: '0x46' }, { hashes: ' 70' }, { hashes: '070' }, { stash: '8e1' }, { nonce: String(proof.account.nonce) }, { nonce: proof.account.nonce + 0.5 }, { born: null }, { born: '1' }, { level: null }];
    for (const account of respelled) {
      assert.throws(() => verifyBalanceProof({ ...proof, account: { ...proof.account, ...account } }, h.node.params), /is not an amount written in digits|is not a whole number/, JSON.stringify(account));
    }
    assert.throws(() => verifyBalanceProof({ ...proof, exists: 'yes' }, h.node.params), /does not say whether the account exists/);
    assert.throws(() => verifyBalanceProof({ ...proof, totals: undefined }, h.node.params), /incomplete/);
    assert.throws(() => verifyBalanceProof(null, h.node.params), /incomplete/);
    // The header names its own target. One that asks for less work than any block of the
    // chain can have proves nothing, however well the rest fits together.
    assert.throws(() => verifyBalanceProof(proof, { ...h.node.params, easiestBits: 0x1f00ffff }), /less proof of work than any block of this chain/);
    const forged = { ...proof, account: { ...proof.account, hashes: '71' } };
    assert.throws(() => verifyBalanceProof(forged, h.node.params), /balances do not match the state root/);
    const otherRoot = { ...proof, stateRoot: '11'.repeat(32) };
    assert.throws(() => verifyBalanceProof(otherRoot, h.node.params), /do not lead to the state root/);
    const otherSibling = { ...proof, siblings: proof.siblings.map((hash, i) => (i === 0 ? '33'.repeat(32) : hash)) };
    assert.throws(() => verifyBalanceProof(otherSibling, h.node.params), /the proof does not lead to the state root/);
    const denied = { ...proof, exists: false, account: { hashes: '0', stash: '0', nonce: 0 } };
    assert.throws(() => verifyBalanceProof(denied, h.node.params), /the account exists/);
    // Another header. These test blocks are easy enough that one header in 256 is a valid
    // proof of work by luck, so take one that is not.
    let otherHeader;
    for (let version = 1; !otherHeader; version++) {
      const header = proof.commitment.header.replace(/^......../, version.toString(16).padStart(8, '0'));
      const bytes = Buffer.from(header, 'hex');
      if (!meetsTarget(hashHeader(bytes), bitsToTarget(bytes.readUInt32LE(72)))) otherHeader = { ...proof, commitment: { ...proof.commitment, header } };
    }
    assert.throws(() => verifyBalanceProof(otherHeader, h.node.params), /proof of work/);
    const otherCoinbase = { ...proof, commitment: { ...proof.commitment, coinbaseBranch: ['22'.repeat(32)] } };
    assert.throws(() => verifyBalanceProof(otherCoinbase, h.node.params), /not part of that block/);
    // An address that holds nothing: the node proves the absence, and it verifies too.
    const stranger = encodeAddress('hash', Buffer.alloc(20, 9));
    const absent = await get(`/proof/${stranger}`);
    assert.equal(absent.exists, false);
    const nothing = verifyBalanceProof(absent, h.node.params);
    assert.deepEqual([nothing.exists, nothing.hashes, nothing.stash], [false, 0n, 0n]);
    const invented = { hashes: '5', stash: '0', nonce: 0, born: 1, level: '5', memo: null };
    assert.throws(() => verifyBalanceProof({ ...absent, exists: true, account: invented }, h.node.params), /different account|do not match/);
    // The ledger totals are part of the proof.
    const lastByte = proof.totals.value.endsWith('00') ? '01' : '00';
    const otherTotals = { ...proof, totals: { ...proof.totals, value: proof.totals.value.slice(0, -2) + lastByte } };
    assert.throws(() => verifyBalanceProof(otherTotals, h.node.params), /ledger totals do not lead to the state root/);
    assert.match(await cli('carol', 'proof', stranger), /the proof shows this account holds nothing/);
    assert.equal((await fetch(`${h.api()}/proof/nonsense`)).status, 400);
    const status = await get('/status');
    assert.equal(status.stateRoot, proof.stateRoot);
    assert.match(await cli('alice', 'block'), /state root  [0-9a-f]{64}/);

    assert.match(await cli('alice', 'block', '13'), /tx [0-9a-f]{16}\.\.\. transfer from hash1/);
    assert.match(await cli('alice', 'block'), /block 21 /);
    assert.match(await cli('alice', 'miners'), /no miners connected/);

    // The proposal list is paged and filtered.
    assert.deepEqual((await get('/proposals')).map((p) => [p.id, p.status]), [[3, 'open'], [2, 'dropped'], [1, 'approved']]);
    assert.deepEqual((await get('/proposals?status=open')).map((p) => p.id), [3]);
    assert.equal((await get('/proposals?status=competing')).length, 0);
    assert.deepEqual((await get('/proposals?status=closed&limit=1')).map((p) => p.id), [2]);
    assert.deepEqual((await get('/proposals?before=2')).map((p) => p.id), [1]);
    assert.equal((await fetch(`${h.api()}/proposals?status=weird`)).status, 400);
    // Where proposals are listed, a long memo is given by its start and its length. Asked
    // for by number, a proposal has all of it.
    const listed = (await get('/proposals')).find((p) => p.id === 2);
    assert.deepEqual([listed.memoBytes, listed.memo], [300, reasons.toString('hex').slice(0, 512)]);
    const whole = await get('/proposal/2');
    assert.deepEqual([whole.memoBytes, whole.memo], [300, reasons.toString('hex')]);
    assert.deepEqual([(await get('/proposal/3')).memo, (await get('/proposal/3')).memoBytes], [null, 0]);
    assert.match(await cli('alice', 'proposals', '--all'), said(`  memo ${reasons.toString('hex').slice(0, 128)}... (300 bytes)\n`));
    assert.match(await cli('alice', 'proposal', '2'), said(`  memo ${reasons.toString('hex').slice(0, 128)}... (300 bytes)\n`));

    // Error handling at the edges.
    assert.match(await fails('alice', 'send', 'hash1qqqq', eh(5)), /error:/);
    assert.match(await fails('alice', 'send', address.bob, eh(999999999)), /not enough hashes/);
    assert.match(await fails('alice', 'frobnicate'), /unknown command/);
    assert.equal((await fetch(`${h.api()}/block/999`)).status, 404);
    assert.equal((await fetch(`${h.api()}/account/nonsense`)).status, 400);
    assert.equal((await fetch(`${h.api()}/nope`)).status, 404);
    assert.equal((await fetch(`${h.api()}/proposal/99999999999999999999`)).status, 404);
    const junk = await fetch(`${h.api()}/tx`, { method: 'POST', body: JSON.stringify({ hex: 'zz' }) });
    assert.equal(junk.status, 400);
    const byHash = await get(`/block/${(await get('/block/4')).hash}`);
    assert.equal(byHash.height, 4);
    // A request line that is not a valid path gets a plain 400, not a crash.
    const reply = await new Promise((resolve, reject) => {
      const socket = net.connect({ port: h.node.api.port, host: '127.0.0.1' });
      let data = '';
      socket.on('data', (d) => (data += d));
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
      socket.end('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    });
    assert.match(reply, /^HTTP\/1\.1 400 /);

    // --- A memo as long as a block has room for, from a file. A block may have 100,000
    // bytes: 400 of them are its own, and five count the length of a transaction this long.
    const longest = noise(99595 - 241 - 4, 'as long as it gets');
    fs.writeFileSync(path.join(h.dir, 'longest'), longest);
    fs.writeFileSync(path.join(h.dir, 'longer'), Buffer.concat([longest, Buffer.from([1])]));
    assert.match(await fails('alice', 'send', address.bob, eh(1), '--memo-file', path.join(h.dir, 'longer')), /the transaction is 99596 bytes, and a block has room for one of 99595 at most/);
    out = await cli('alice', 'send', address.bob, eh(1), '--memo-file', path.join(h.dir, 'longest'));
    assert.match(out, said(`memo ${longest.toString('hex').slice(0, 128)}... (99350 bytes)\nsent ${EH(1)}`));
    // Listed among the waiting, it is given by its start and its length.
    assert.deepEqual((await get('/mempool')).map((tx) => [tx.size, tx.memoBytes, tx.memo]), [[99595, 99350, longest.toString('hex').slice(0, 512)]]);
    mine(); // height 22: a block as full as a block gets
    assert.ok(h.node.chain.rawBlock(22).length > 99595 && h.node.chain.rawBlock(22).length <= 100000);
    assert.deepEqual((await get('/block/22')).txs.map((tx) => [tx.size, tx.memoBytes, tx.memo]), [[99595, 99350, longest.toString('hex')]]); // the block has it whole
    assert.match(await cli('alice', 'block'), said(`transfer from ${address.alice}: ${EH(1)} to ${address.bob}, fee 0 EH, memo ${longest.toString('hex').slice(0, 128)}... (99350 bytes)\n`));
    assert.equal((await get(`/account/${address.bob}`)).hashes, '15');

    // Restarting the node from its data directory restores everything, history included.
    const before = digest(h.node.chain.state);
    await h.restart();
    assert.equal(h.node.chain.tip.height, 22);
    assert.equal(digest(h.node.chain.state), before);
    assert.equal((await get('/block/22')).txs[0].memo, longest.toString('hex'));
    assert.match(await cli('carol', 'balance'), row('stash', STASH(stake)));
    out = await cli('alice', 'proposals', '--all');
    assert.match(out, /proposal 3: under consideration/);
    assert.match(out, /proposal 1: approved/);
    await assert.rejects(run(process.execPath, [CLI, 'status', '--api', 'http://127.0.0.1:1'], { timeout: 20000 }), /cannot reach a node/);
  });
});

test('the command line refuses what it cannot make sense of, and checks for itself what a node tells it', async () => {
  // At least 4 hashes for each byte of a transaction: 964 for the 241 bytes of a transfer.
  await withNode(scaled({ ...PAYING, minFee: 4n }), async (h) => {
    const { cli, fails, mine, get } = h;
    const address = await h.wallets('alice', 'bob');
    mine(address.alice);
    mine(address.alice); // 131,074 hashes

    // --- What was typed. A word or an option that would be left out of what gets signed is refused.
    assert.match(await fails('alice', 'send', address.bob, eh(1), '000'), /"000" is one word too many for "send"/);
    assert.match(await fails('alice', 'send', address.bob, '0,5'), /invalid amount: 0,5/);
    assert.match(await fails('alice', 'send', address.bob, '1.5M'), /invalid amount: 1\.5M/);
    assert.match(await fails('alice', 'balance', '--memo', 'ab'.repeat(32)), /"balance" has no option --memo/);
    assert.match(await fails('alice', 'send', address.bob, eh(5), '--fee', eh(4), '--fee', eh(400)), /--fee is given more than once/);
    // A memo is given once, one way, and spelled as what it is.
    assert.match(await fails('alice', 'send', address.bob, eh(5), '--memo', 'ab', '--memo', 'cd'), /--memo is given more than once/);
    assert.match(await fails('alice', 'send', address.bob, eh(5), '--memo', 'ab', '--memo-text', 'words'), /give the memo one way: as hex with --memo, as words with --memo-text, or as a file with --memo-file/);
    assert.match(await fails('alice', 'send', address.bob, eh(5), '--memo-text', 'words', '--memo-file', h.wallet('bob')), /give the memo one way/);
    for (const hex of ['abc', 'xyz', '0xab', 'ab cd', '']) {
      assert.match(await fails('alice', 'send', address.bob, eh(5), '--memo', hex), /--memo takes hex: two characters, 0-9 or a-f, for every byte\. For words, use --memo-text/, hex);
    }
    assert.match(await fails('alice', 'send', address.bob, eh(5), '--memo-text', ''), /--memo-text takes the words of the memo/);
    assert.match(await fails('alice', 'send', address.bob, eh(5), '--memo-file', path.join(h.dir, 'nothing-here')), /--memo-file: cannot read .*nothing-here/);
    fs.writeFileSync(path.join(h.dir, 'blank'), '');
    assert.match(await fails('alice', 'send', address.bob, eh(5), '--memo-file', path.join(h.dir, 'blank')), /--memo-file: .*blank is empty/);
    for (const word of ['unknown', 'constructor']) {
      assert.match(await fails('alice', 'buy', eh(5), '--min-out', eh(1), '--expiry', '20', '--market', word), /use --market/);
    }
    assert.match(await fails('alice', 'toString'), /unknown command "toString"/);
    // A typed word that is no address or block number is not passed on to the node as part of a path.
    assert.match(await fails('alice', 'balance', '../status'), /address/);
    assert.match(await fails('alice', 'proof', '../status'), /address/);
    assert.match(await fails('alice', 'block', '../status'), /usage: block/);
    // A share difficulty that is no number would start a node no miner gets work from.
    assert.match(await fails('alice', 'node', '--start-difficulty', 'abc'), /--start-difficulty takes a number greater than zero/);
    assert.match(await fails('alice', 'node', '--start-difficulty', '0'), /--start-difficulty takes a number greater than zero/);
    assert.equal((await get('/mempool')).length, 0); // none of it reached the node

    // --- The wallet file states its address next to the key. One that does not match its key is not used.
    const file = JSON.parse(fs.readFileSync(h.wallet('alice'), 'utf8'));
    assert.deepEqual([file.seed.length / 2, file.publicKey.length / 2, file.address], [57, 57, address.alice]); // an Ed448 key: 57 bytes of seed, 57 of public key
    fs.writeFileSync(h.wallet('alice'), JSON.stringify({ ...file, address: address.bob }));
    assert.match(await fails('alice', 'send', address.bob, eh(5)), /does not agree with itself/);
    assert.match(await fails('alice', 'address'), /does not agree with itself/);
    fs.writeFileSync(h.wallet('alice'), JSON.stringify({ ...file, publicKey: '00'.repeat(57) }));
    assert.match(await fails('alice', 'address'), /states another public key/);
    fs.writeFileSync(h.wallet('alice'), '{"seed":"abcd"}');
    assert.match(await fails('alice', 'address'), /is not a wallet file/);
    // A seed of 32 bytes, as wallet files held before the keys changed, is no key here.
    fs.writeFileSync(h.wallet('alice'), JSON.stringify({ seed: '11'.repeat(32) }));
    assert.match(await fails('alice', 'address'), /is not a wallet file: it should hold a key seed of 57 bytes/);
    fs.writeFileSync(h.wallet('alice'), JSON.stringify(file));
    assert.equal((await cli('alice', 'address')).trim(), address.alice);

    // --- A node that claims a minimum fee big enough to empty the account. The command
    // line works the minimum out for itself: 4 a byte, and it pays that as with any node.
    let liar = await lyingNode(h.api(), { '/status': (s) => ({ ...s, minimums: { ...s.minimums, feePerByte: '500' } }) });
    try {
      assert.match(await h.cliAt(liar.url, 'alice', 'send', address.bob, eh(5000)), said(`fee ${EH(964)} for 241 bytes`));
    } finally {
      await liar.close();
    }
    mine();
    assert.equal((await get(`/account/${address.alice}`)).hashes, String(2 * REWARD - 5000 - 964));
    assert.equal((await get(`/account/${address.bob}`)).hashes, '5000');

    // --- A node on another chain is given nothing: a signature is for this program's chain.
    liar = await lyingNode(h.api(), { '/status': (s) => ({ ...s, chainId: '11'.repeat(32) }) });
    try {
      assert.match(await h.failsAt(liar.url, 'alice', 'send', address.bob, eh(1)), /is on another chain than this program[\s\S]*Nothing was signed/);
    } finally {
      await liar.close();
    }

    // --- Asked about one proposal, a node that answers about another gets no signature.
    await cli('alice', 'buy', eh(500), '--min-out', eh(1), '--expiry', '20');
    await cli('alice', 'propose', '--burn', eh(20), '--backing', eh(10));
    await cli('bob', 'propose', '--burn', eh(30), '--backing', eh(5));
    mine(); // proposals 1 and 2, both competing
    assert.deepEqual((await get('/proposals?status=competing&limit=1')).map((p) => p.id), [1]);
    assert.deepEqual((await get('/proposals?status=competing&offset=1&limit=1')).map((p) => p.id), [2]);
    assert.deepEqual(await get('/proposals?status=competing&offset=2'), []);
    liar = await lyingNode(h.api(), { '/proposal/1': () => get('/proposal/2') });
    try {
      assert.match(await h.failsAt(liar.url, 'alice', 'back', '1', '--hashes', eh(5)), /answered about another one[\s\S]*Nothing was signed/);
    } finally {
      await liar.close();
    }

    // --- Asked to prove one address, a node that proves another is not believed.
    liar = await lyingNode(h.api(), { [`/proof/${address.alice}`]: () => get(`/proof/${address.bob}`) });
    try {
      assert.match(await h.failsAt(liar.url, 'alice', 'proof'), /the proof is for another address than the one asked about/);
      assert.match(await h.failsAt(liar.url, 'alice', 'send', address.bob, eh(1)), /another address/); // no fee is worked out from it either
      // An explicit network fee still requires a valid proof for storage charges.
      assert.match(await h.failsAt(liar.url, 'alice', 'send', address.bob, eh(1), '--fee', eh(964)), /another address/);
    } finally {
      await liar.close();
    }

    // --- Text from a node is printed as text: nothing in it moves the cursor or starts a line.
    liar = await lyingNode(h.api(), { '/status': (s) => ({ ...s, tip: `abc\u001b[2J\r\nheight      999\u202e` }) });
    try {
      const out = await h.cliAt(liar.url, 'alice', 'status');
      assert.match(out, /tip {9}abc\?\[2J\?\?height {6}999\?\n/);
      assert.ok(!/[\u001b\r\u202e]/.test(out));
    } finally {
      await liar.close();
    }

    // --- The API answers to one spelling of each path. A rule in front of it (the site
    // keeps the list of miners on the server) cannot be passed with a spelling that only
    // the node would understand.
    const ask = (pathname) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: h.node.api.port, path: pathname }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on('error', reject);
    });
    assert.equal(await ask('/api/miners'), 200);
    // Who is mining and who is connected is told to a request addressed to this machine,
    // and to no other: not one a proxy passed on, not one sent to a name pointed here.
    const asHost = (pathname, host) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: h.node.api.port, path: pathname, headers: { host } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on('error', reject);
    });
    for (const route of ['/miners', '/peers', '/api/miners', '/api/peers']) {
      assert.equal(await asHost(route, `localhost:${h.node.api.port}`), 200, route);
      assert.equal(await asHost(route, '144.202.10.107'), 404, route);
      assert.equal(await asHost(route, 'example.com:8442'), 404, route);
    }
    assert.equal(await asHost('/api/status', 'example.com'), 200); // the chain itself is public
    // Numbers in a query are numbers or the request is refused; a route that takes
    // nothing after its name has nothing after its name.
    for (const good of ['/blocks', '/blocks?limit=2', '/blocks?limit=2&before=3', '/proposals?status=all&limit=1&before=2']) assert.equal(await ask(good), 200, good);
    for (const bad of ['/blocks?limit=abc', '/blocks?limit=-1', '/blocks?limit=1e3', '/blocks?before=0x10', '/proposals?status=all&before=1e308', '/proposals?limit=', '/proposals?status=open&before=abc', '/proposals?status=competing&before=-1', '/proposals?status=competing&offset=-1']) assert.equal(await ask(bad), 400, bad);
    for (const extra of ['/status/extra', '/blocks/1', '/mempool/x', '/api/peers/1']) assert.equal(await ask(extra), 404, extra);
    // A block is written out once and kept, and it is the same answer every time.
    const blockText = async () => (await fetch(`${h.api()}/block/3`)).text();
    const first = await blockText();
    assert.equal(JSON.parse(first).height, 3);
    assert.equal(await blockText(), first);
    assert.equal((await get('/block/latest')).height, h.node.chain.tip.height);
    // The waiting list is made again when it changes.
    const waiting = (await get('/mempool')).length;
    await cli('alice', 'send', address.bob, eh(1));
    assert.equal((await get('/mempool')).length, waiting + 1);
    assert.equal((await get('/mempool')).length, waiting + 1);
    mine();
    assert.equal((await get('/mempool')).length, 0);
    assert.equal((await get('/block/latest')).txs.length, waiting + 1);
    assert.equal(await ask('/api/status?x=1'), 200);
    assert.equal(await ask('/api/'), 200); // the bare API answers with the status
    for (const spelling of ['/api/\\miners', '/api\\miners', '/\\api/miners', '/api//miners', '//api/miners', '/api/miners/', '/api/./miners', '/api/x/../miners', '/api/miners/..', '/miners/']) {
      assert.equal(await ask(spelling), 404, spelling);
    }
  });
});

test('with minimums switched on, the CLI pays the fee without being asked and reports the backing needed', async () => {
  // Reward is 65,537 hashes: at least 4 for each byte of a transaction, and 8,192 of backing for a new proposal.
  await withNode(scaled({ ...PAYING, minFee: 4n, curveBacking: 125000, curveHalfLife: 0xffffffff }), async (h) => {
    const { cli, fails, mine, get } = h;
    const address = await h.wallets('alice', 'bob');
    h.age();
    for (let i = 0; i < 4; i++) mine(address.alice); // 262,148 hashes
    assert.match(await cli('alice', 'status'), row('minimums', `fee ${EH(4)} for each byte of a transaction, backing ${EH(8192)} for a new proposal`));
    assert.deepEqual((await get('/status')).minimums, { feePerByte: '4', backing: '8192' });

    // A transfer is 241 bytes, so the least it pays is 964.
    let out = await cli('alice', 'send', address.bob, eh(5000));
    assert.match(out, said(`fee ${EH(964)} for 241 bytes`)); // the minimum
    mine();
    assert.equal((await get(`/account/${address.alice}`)).hashes, String(4 * REWARD - 5000 - 964));

    assert.match(await fails('alice', 'send', address.bob, eh(1), '--fee', eh(963)), said(`fee is below the minimum of ${EH(964)} for a transaction of 241 bytes, at ${EH(4)} a byte`));
    assert.match(await cli('alice', 'send', address.bob, eh(1), '--fee', eh(964)), said(`fee ${EH(964)} for 241 bytes`));

    await cli('alice', 'buy', eh(500), '--min-out', eh(1), '--expiry', '100');
    const terms = ['propose', '--burn', eh(50)];
    assert.match(await fails('alice', ...terms), said(`--backing N (at least ${EH(8192)} right now)`));
    assert.match(await fails('alice', ...terms, '--backing', eh(8191)), said(`backed with at least ${EH(8192)}`));
    out = await cli('alice', ...terms, '--backing', eh(9000), '--memo-text', 'burn fifty');
    assert.match(out, said(`fee ${EH(4 * 250)} for 250 bytes`));
    assert.match(out, said(`backed with ${EH(9000)}`));
    mine();
    out = await cli('alice', 'balance');
    assert.match(out, said(`backing proposal 1: ${EH(9000)}`));
    assert.equal((await get(`/account/${address.alice}`)).hashes, String(4 * REWARD - 5000 - 964 - 1 - 964 - 9000 - 4 * 250 - 500 - 4 * 247));
    mine(); // taken under consideration
    let proposal = await get('/proposal/1');
    assert.deepEqual([proposal.status, proposal.memo, proposal.memoBytes], ['open', hexOf('burn fifty'), 10]);
    assert.match(await cli('alice', 'proposal', '1'), said('  memo "burn fifty"\n'));
    out = await cli('bob', 'buy', eh(10), '--market', 'pass', '--proposal', '1', '--min-out', eh(1), '--expiry', '100', '--memo', 'c0ffee');
    assert.match(out, said(`fee ${EH(4 * 286)} for 286 bytes`));

    // Paying into the buyback: the whole amount goes there, with a memo if you want one.
    const memo = 'ab'.repeat(32);
    const buybackBefore = BigInt((await get('/status')).buyback);
    out = await cli('alice', 'buyback', eh(50), '--memo', memo);
    assert.match(out, said(`fee ${EH(4 * 253)} for 253 bytes`));
    assert.match(out, new RegExp(`paid ${esc(EH(50))} into the buyback, with memo (ab){32}`));
    mine(); // this block carries bob's trade as well
    assert.equal(BigInt((await get('/status')).buyback), buybackBefore + 50n + 572n + 506n); // the 50, and half of each of the two fees
    const paid = (await get('/block/latest')).txs.find((tx) => tx.type === 'buyback');
    assert.deepEqual({ amount: paid.amount, memo: paid.memo, memoBytes: paid.memoBytes, size: paid.size, fee: paid.fee, from: paid.from }, { amount: '50', memo, memoBytes: 32, size: 253, fee: '1012', from: address.alice });
    out = await cli('alice', 'block');
    assert.match(out, said(`buyback from ${address.alice}: ${EH(50)} into the buyback, fee ${EH(1012)}, memo ${memo}`));
    assert.match(out, /swap from hash1.*pass buy.*memo c0ffee/);
    // Without a memo a payment into the buyback is 221 bytes.
    out = await cli('alice', 'buyback', eh(5));
    assert.match(out, said(`fee ${EH(4 * 221)} for 221 bytes`));
    assert.match(out, said(`paid ${EH(5)} into the buyback\n`));
    mine();
    assert.deepEqual([(await get('/block/latest')).txs[0].memo, (await get('/block/latest')).txs[0].memoBytes], [null, 0]);
    assert.match(await fails('alice', 'buyback'), /usage: buyback AMOUNT/);

    // --- A memo of any length: words, bytes, or a file. Each of its bytes pays the fee like any other byte.
    out = await cli('alice', 'send', address.bob, eh(1), '--memo-text', 'dues for March');
    assert.match(out, said(`fee ${EH(4 * 255)} for 255 bytes`));
    assert.match(out, said('memo "dues for March"\n'));
    const evidence = noise(20000, 'evidence');
    fs.writeFileSync(path.join(h.dir, 'evidence'), evidence);
    out = await cli('alice', 'send', address.bob, eh(1), '--memo-file', path.join(h.dir, 'evidence'));
    assert.match(out, said(`fee ${EH(4 * 20243)} for 20243 bytes`)); // 241, the 20,000 of the memo, and two more to count a memo this long
    assert.match(out, said(`memo ${evidence.toString('hex').slice(0, 128)}... (20000 bytes)\n`));
    // Where transactions are listed, a long memo is given by its start and its length.
    assert.deepEqual((await get('/mempool')).map((tx) => [tx.size, tx.memoBytes, tx.memo.length / 2]), [[255, 14, 14], [20243, 20000, 256]]);
    mine();
    // The block has all of it, and the fee paid for all of it.
    assert.deepEqual((await get('/block/latest')).txs.map((tx) => [tx.size, tx.fee, tx.memoBytes, tx.memo]), [[255, '1020', 14, hexOf('dues for March')], [20243, '80972', 20000, evidence.toString('hex')]]);
    out = await cli('alice', 'block');
    assert.match(out, said(`transfer from ${address.alice}: ${EH(1)} to ${address.bob}, fee ${EH(1020)}, memo "dues for March"\n`));
    assert.match(out, said(`transfer from ${address.alice}: ${EH(1)} to ${address.bob}, fee ${EH(80972)}, memo ${evidence.toString('hex').slice(0, 128)}... (20000 bytes)\n`));
    // A fee that pays for the transaction without its memo does not pay for it with one.
    assert.match(await fails('alice', 'send', address.bob, eh(1), '--memo-text', 'x', '--fee', eh(964)), said(`fee is below the minimum of ${EH(968)} for a transaction of 242 bytes, at ${EH(4)} a byte`));
    // One that no block has room for is refused whatever it pays, and the answer says how much room there is.
    fs.writeFileSync(path.join(h.dir, 'too-long'), noise(100000, 'too long'));
    assert.match(await fails('alice', 'send', address.bob, eh(1), '--memo-file', path.join(h.dir, 'too-long'), '--fee', eh(1)), /the transaction is 100245 bytes, and a block has room for one of 99595 at most/);
  });
});

test('setmemo requires an explicit update or clear and the CLI reads the public memo and storage fee', async () => {
  await withNode(scaled({ ...PAYING, minFee: 1n, curveStorage: 2n }), async (h) => {
    const { cli, fails, mine, get } = h;
    const { alice } = await h.wallets('alice');
    mine(alice);
    mine();
    assert.match(await fails('alice', 'setmemo'), /usage: setmemo/);
    assert.match(await fails('alice', 'setmemo', '--clear=false'), /usage: setmemo/);
    assert.match(await fails('alice', 'setmemo', '--clear', '--memo', 'ff'), /usage: setmemo/);
    assert.match(await fails('alice', 'setmemo', '--memo-text='), /takes the words/);
    assert.deepEqual(await get('/mempool'), []);

    const words = 'public café';
    const size = 205 + 16 + Buffer.byteLength(words);
    const out = await cli('alice', 'setmemo', '--memo-text', words);
    assert.match(out, said(`fee ${EH(size)} for ${size} bytes`));
    assert.match(out, said(`storage ${EH(2 * Buffer.byteLength(words))} for 12 new bytes`));
    mine();
    const a = await get(`/account/${alice}`);
    assert.equal(a.memo, hexOf(words));
    for (const command of ['balance', 'proof']) {
      const printed = await cli('alice', command);
      assert.match(printed, row('memo', `"${words}"`));
      assert.match(printed, row('size', `${a.size} bytes`));
    }
    assert.match(await cli('alice', 'status'), /2 hashes per new account byte/);
    assert.match(await cli('alice', 'block'), /storage /);

    const file = path.join(h.dir, 'account-memo');
    const binary = Buffer.alloc(512, 0xff);
    fs.writeFileSync(file, binary);
    await cli('alice', 'setmemo', '--memo-file', file);
    mine();
    assert.equal((await get(`/account/${alice}`)).memo, binary.toString('hex'));
    fs.writeFileSync(file, Buffer.alloc(100000));
    assert.match(await fails('alice', 'setmemo', '--memo-file', file), /a block has room for/);
    assert.match(await cli('alice', 'setmemo', '--clear'), said(`fee ${EH(205)} for 205 bytes`));
    mine();
    assert.equal((await get(`/account/${alice}`)).memo, null);
    assert.match(await cli('alice', 'block'), /account memo cleared/);
  });
});

test('automatic fees retry a changing tip but refuse a stale proof or inconsistent account', async () => {
  await withNode(scaled(BASE), async (h) => {
    const { alice } = await h.wallets('alice');
    h.mine(alice);
    const old = await h.get(`/proof/${alice}`);
    h.mine();
    for (const changes of [
      { '/proof/': () => old },
      { '/status': (s) => ({ ...s, tip: '00'.repeat(32) }) },
      { '/account/': (a) => ({ ...a, born: a.born + 1 }) },
    ]) {
      const different = await lyingNode(h.api(), changes);
      try {
        assert.match(await h.failsAt(different.url, 'alice', 'buyback', eh(1)), /do not agree.*Nothing was signed/);
      } finally {
        await different.close();
      }
    }
    assert.equal((await h.get('/mempool')).length, 0);
    let requests = 0;
    const moving = await lyingNode(h.api(), { '/proof/': (p) => (++requests === 1 ? old : p) });
    try {
      await h.cliAt(moving.url, 'alice', 'buyback', eh(1));
      assert.equal(requests, 2);
      assert.equal((await h.get('/mempool')).length, 1);
    } finally {
      await moving.close();
    }
  });
});

test('the command line pays the minimum fee unasked, also after a proposal has raised it, but not one that has run away', async () => {
  // The minimum fee is 300 hashes a byte here: 72,300 for a transfer, more than a block pays its miner.
  const params = scaled({ ...PAYING, targetSpacing: 10, minFee: 300n, curveLead: 10, curveWindow: 30 });
  // Up to ten times the rate the chain started with is paid without a word. Beyond that the
  // command line names the fee and waits to be told.
  assert.equal(unaskedFee(3000n, 241, params), 723000n);
  assert.equal(unaskedFee(3000n, 20243, params), 60729000n); // the rate is what is bounded, not the length
  assert.throws(() => unaskedFee(3001n, 241, params), new RegExp(`works out at ${esc(EH(3001))} a byte, more than ten times what the chain started with[\\s\\S]*--fee ${esc(eh(3001 * 241))}`));
  await withNode(params, async (h) => {
    const { cli, mine, get } = h;
    const address = await h.wallets('alice', 'bob');
    for (let i = 0; i < 12; i++) mine(address.alice); // 786,444 hashes
    // However large against the block reward, the command line pays it unasked.
    assert.match(await cli('alice', 'send', address.bob, eh(1)), said(`fee ${EH(72300)} for 241 bytes`));
    mine();

    await cli('alice', 'buy', eh(10000), '--min-out', eh(1), '--expiry', '100');
    const memo = hexOf('raise the fee');
    const out = await cli('alice', 'propose', '--backing', eh(20), '--tx-fee', '450', '--memo-text', 'raise the fee');
    assert.match(out, said(`fee ${EH(300 * 269)} for 269 bytes`));
    mine(); // it leads
    mine(); // and is taken up
    const p = await get('/proposal/1');
    assert.equal(p.status, 'open');
    // The memo is with the proposal wherever it is shown, and in the block that carried it.
    assert.deepEqual([p.memo, p.memoBytes], [memo, 13]);
    assert.match(await cli('alice', 'proposal', '1'), said('memo "raise the fee"\n'));
    assert.match(await cli('alice', 'proposals'), said('memo "raise the fee"\n'));
    assert.equal((await get(`/block/${p.created}`)).txs.find((tx) => tx.type === 'propose').memo, memo);
    const swap = await cli('alice', 'buy', eh(100010), '--market', 'pass', '--proposal', '1', '--min-out', eh(1), '--expiry', '100');
    assert.match(swap, said(`fee ${EH(300 * 283)} for 283 bytes`));
    mine();
    mine();
    mine();
    assert.equal((await get('/proposal/1')).status, 'approved');
    assert.equal((await get('/status')).minimums.feePerByte, '450'); // half as much again: an amount has no ceiling of its own
    assert.match(await cli('alice', 'status'), row('minimums', `fee ${EH(450)} for each byte of a transaction`));

    // The command line works the new minimum out from the latest block, and pays it.
    assert.match(await cli('alice', 'send', address.bob, eh(1)), said(`fee ${EH(450 * 241)} for 241 bytes`));
    mine();
    assert.equal((await get(`/account/${address.bob}`)).hashes, '2');
  });
});

test('a second node is not started on a data folder that a running node is using', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-folder-'));
  const params = scaled({ initialBits: 0x2000ffff });
  const options = { params, dataDir: dir, apiPort: 0, stratumPort: 0, p2pPort: 0 };
  const first = await startNode(options);
  try {
    // Two nodes would append to the same block file and write over each other's records.
    await assert.rejects(startNode(options), /another node is already using/);
    first.chain.addBlock(mineBlock(first.chain, { minerId: Buffer.alloc(20, 1), time: first.chain.tip.time + 60 }));
  } finally {
    await first.close();
  }
  // Once the first has stopped, the folder is free again, and its block is there.
  const again = await startNode(options);
  try {
    assert.equal(again.chain.tip.height, 1);
  } finally {
    await again.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a junction or symbolic link to a locked data folder cannot start a second writer', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-alias-'));
  const dataDir = path.join(dir, 'data');
  const alias = path.join(dir, 'alias');
  const options = { params: scaled(BASE), apiPort: 0, stratumPort: 0, p2pPort: 0 };
  let first;
  let second;
  try {
    first = await startNode({ ...options, dataDir });
    fs.symlinkSync(dataDir, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(async () => {
      second = await startNode({ ...options, dataDir: alias });
    }, { code: 'FOLDER_IN_USE' });
  } finally {
    await second?.close();
    await first?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a lock setup error prevents opening any chain files', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-lock-'));
  try {
    const failure = Object.assign(new Error('cannot create lock socket'), { code: 'EACCES' });
    t.mock.method(net.Server.prototype, 'listen', function () {
      process.nextTick(() => this.emit('error', failure));
      return this;
    });
    await assert.rejects(startNode({ dataDir, apiPort: 0, stratumPort: 0, p2pPort: 0 }), { code: 'EACCES' });
    assert.deepEqual(fs.readdirSync(dataDir), []);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Unix locks respect existing files and legacy listeners, and only Linux recovers stale sockets', { skip: process.platform === 'win32' }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-lock-'));
  const name = path.join(dataDir, 'in-use.sock');
  const nodes = [];
  const tryStart = async () => {
    nodes.push(await startNode({ dataDir, apiPort: 0, stratumPort: 0, p2pPort: 0 }));
  };
  try {
    fs.writeFileSync(name, 'keep');
    await assert.rejects(tryStart, { code: 'FOLDER_IN_USE' });
    assert.equal(fs.readFileSync(name, 'utf8'), 'keep');
    assert.deepEqual(fs.readdirSync(dataDir), ['in-use.sock']);

    fs.unlinkSync(name);
    const legacy = net.createServer((socket) => socket.destroy());
    await new Promise((resolve, reject) => legacy.once('error', reject).listen(name, resolve));
    try {
      const live = fs.lstatSync(name);
      await assert.rejects(tryStart, { code: 'FOLDER_IN_USE' });
      assert.equal(fs.lstatSync(name).ino, live.ino);
    } finally {
      await new Promise((resolve) => legacy.close(resolve));
    }

    // Leave a genuine socket behind by exiting without closing the listener.
    await run(process.execPath, ['-e', "require('node:net').createServer().listen(process.argv[1], () => process.exit(0))", name]);
    const stale = fs.lstatSync(name);
    assert.ok(stale.isSocket());
    if (process.platform === 'linux') {
      const attempts = await Promise.allSettled([tryStart(), tryStart()]);
      assert.equal(nodes.length, 1);
      assert.equal(attempts.find((r) => r.status === 'rejected').reason.code, 'FOLDER_IN_USE');
      await assert.rejects(tryStart, { code: 'FOLDER_IN_USE' });
    } else {
      await assert.rejects(tryStart, { code: 'FOLDER_IN_USE' });
      assert.equal(fs.lstatSync(name).ino, stale.ino);
      assert.deepEqual(fs.readdirSync(dataDir), ['in-use.sock']);
    }
  } finally {
    for (const node of nodes) await node.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('miner and peer details require a direct local request on a loopback listener', async (t) => {
  await withNode(scaled(BASE), async (h) => {
    const api = h.node.api;
    const request = (name, remoteAddress) => api.route({ method: 'GET', headers: { host: 'localhost' }, socket: { remoteAddress } }, [name]);
    for (const name of ['miners', 'peers']) {
      for (const addr of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.deepEqual(await request(name, addr), []);
      for (const addr of ['192.0.2.1', '2001:db8::1', '::ffff:192.0.2.1', undefined]) {
        await assert.rejects(request(name, addr), { status: 404 });
      }
      for (const header of ['Forwarded', 'Via', 'X-Real-IP', 'X-Forwarded-For', 'X-Forwarded-Host']) {
        const res = await fetch(`${h.api()}/api/${name}`, { headers: { [header]: '127.0.0.1' } });
        assert.equal(res.status, 404, header);
        assert.deepEqual(await res.json(), { error: 'not found' });
      }
    }
    // Exercise wildcard and network bindings without opening a public port.
    let address;
    t.mock.method(api.server, 'address', () => ({ address }));
    for (address of ['0.0.0.0', '::', '192.0.2.2']) {
      for (const name of ['miners', 'peers']) await assert.rejects(request(name, '127.0.0.1'), { status: 404 });
      assert.equal((await h.get('/api/status')).height, 0);
    }
  });
});
