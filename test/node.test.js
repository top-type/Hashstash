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
import { mineBlock, solve } from '../src/mining.js';
import { decodeAddress, encodeAddress } from '../src/keys.js';
import { verifyBalanceProof } from '../src/proof.js';
import { audit, digest } from '../src/consensus.js';
import { unaskedFee } from '../src/commands.js';
import { sha256, toHex } from '../src/util.js';
import { STEP_PARAMS } from '../src/tx.js';
import { encodeTotals, totalsPath, smtBuild, smtProve, hashOf, keyPath, accountKey } from '../src/statetree.js';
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
  leadPeriod: 1, // the best-backed proposal is taken up after leading for one block
  stabilityWindow: 2,
  rentDivisor: 0, // no rent and no minimum fee, unless a test is about them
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
   * stability window are counted by the median date of the last eleven blocks, and on a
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
  await withNode(scaled({ ...BASE, targetSpacing: 4, stashPerSecond: 1n }), async (h) => {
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
    assert.match(out, row('stash', `${STASH(0)} in existence`));
    assert.match(out, row('schedule', `${STASH(86400)} per day of chain time`));
    assert.match(out, row('pending', `${STASH(28)} for the next proposal taken up`));
    const initial = await get('/status');
    assert.equal(initial.mining.localOnly, true);
    assert.equal('publicStratum' in initial.mining, false);
    assert.match(out, row('chain', initial.chainId));
    assert.deepEqual([initial.nextBlock.stash, initial.stash.supply, initial.stashPerDay, initial.stashPerSecond, initial.pendingStash], ['0', '0', '86400', '1', '28']);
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

    // --- The competition: enter a proposal and back it.
    const terms = ['--raise', eh(200), '--price', '2', '--pay', `${address.bob}:${eh(150)}`, '--burn', eh(50)];
    assert.match(await fails('alice', 'propose', ...terms), said(`--backing N (at least ${EH(1)} right now)`));
    assert.match(await fails('alice', 'propose', '--raise', eh(200), '--price', '2', '--pay', `${address.bob}:${eh(150)}`, '--backing', eh(20)), /whole raise/);
    out = await cli('alice', 'propose', ...terms, '--backing', eh(20));
    assert.match(out, said(`raise ${EH(200)} by minting ${eh(100)} extra stash if it passes, backed with ${EH(20)}`));
    assert.match(await fails('carol', 'back', '1', '--hashes', eh(5)), /no such proposal/); // not mined yet
    mine(); // height 14: proposal 1 is in the running and leads
    out = await cli('alice', 'proposals');
    assert.match(out, /nothing is under consideration/);
    assert.match(out, /proposal 1: competing/);
    assert.match(out, /at 2 EH per stash/);
    assert.match(out, said(`backed with ${EH(20)}, leading since block 14, for 0 seconds`));
    assert.match(out, /competing for consideration \(the leader is taken up after leading for 4 seconds\):/);
    // The periods are lengths of time, and the node says how long each is and how much of it has passed.
    let governance = (await get('/status')).governance;
    assert.deepEqual([governance.leadPeriod, governance.leadSeconds, governance.stabilityWindow, governance.windowSeconds, governance.longestGap], [1, 4, 2, 8, 40]);
    assert.deepEqual(governance.leader, { proposal: 1, backing: '20', since: 14, ledFor: 0 });
    assert.match(await cli('alice', 'status'), said(`proposal 1 leads with ${EH(20)} since block 14, for 0 seconds`));
    out = await cli('alice', 'balance');
    assert.match(out, row('hashes', EH(178)));
    assert.match(out, said(`backing proposal 1: ${EH(20)}`));
    assert.match(await fails('carol', 'bid', '1', 'pass', '--stash', eh(1)), /still competing for consideration/);
    // Any transaction can carry a memo: here bytes, given as hex. The command line says back what it attached.
    out = await cli('carol', 'back', '1', '--hashes', eh(30), '--memo', 'C0FFEE');
    assert.match(out, said(`memo c0ffee\nbacked proposal 1 with ${EH(30)} more`));

    mine(); // height 15: it has led for one block time, so it is taken under consideration: 50 of backing, and what is in the buyback
    assert.deepEqual((await get('/block/15')).txs.map((tx) => [tx.type, tx.memo, tx.memoBytes]), [['back', 'c0ffee', 3]]);
    assert.match(await cli('alice', 'block', '15'), said(`back from ${address.carol}, memo c0ffee\n`));
    out = await cli('alice', 'proposals');
    assert.match(out, /proposal 1: under consideration/);
    // A 2-hash transaction fee was split earlier: 1 to the miner, 1 to the buyback, which now bids for this proposal.
    assert.match(out, said(`buyback ${EH(51)} (${EH(1)} of it collected before this proposal) bids for ${STASH(25)} in both auctions. Purchased stash is burned. Unspent hashes carry forward.`));
    assert.match(out, /neither market is filled since block 15, for 0 seconds/);
    assert.match(out, row('scheduled', `${STASH(40)} in both auctions, proceeds burned`));
    let leading = await get('/proposal/1');
    assert.deepEqual([leading.leader, leading.leaderSince, leading.heldFor, leading.locksInAfter], ['none', 15, 0, 8]);
    assert.deepEqual([leading.baseMint, leading.mint, leading.price], ['40', '100', '2']);
    assert.deepEqual(leading.mintAuction, { freshStash: '140', offeredByHolders: '0', forSale: '140', bids: '25', filled: false });
    assert.deepEqual(leading.nonmintAuction, { freshStash: '40', offeredByHolders: '0', forSale: '40', bids: '25', filled: false });
    assert.equal((await get('/status')).pendingStash, '0');
    // One proposal at a time: until this one is decided no new one is taken, so nothing competes and nothing can be backed.
    assert.match(out, /new proposals are taken once proposal 1 is decided/);
    assert.match(await fails('alice', 'propose', ...terms, '--backing', eh(20)), /proposal 1 is under consideration: new proposals are taken once it is decided/);
    assert.match(await fails('carol', 'back', '1', '--hashes', eh(1)), /under consideration; this needs a proposal that is competing/);

    // --- The two auctions.
    // A quote must agree with the signed proposal before converting an EH budget into stash.
    const badQuote = await lyingNode(h.api(), { '/proposal/1': (p) => p.raise ? { ...p, raise: '100' } : p });
    try {
      assert.match(await h.failsAt(badQuote.url, 'carol', 'bid', '1', 'pass', '--hashes', eh(200)), /signed proposal.*Nothing was signed/);
    } finally {
      await badQuote.close();
    }
    const bought = await cli('carol', 'bid', '1', 'pass', '--hashes', eh(200));
    assert.match(bought, said(`bid for ${STASH(100)}`));
    assert.match(bought, said(`pay up to ${EH(200)} before fees`));
    assert.match(await fails('alice', 'offer', '1', 'fail', '--stash', eh(1)), /not enough stash/);
    out = await cli('alice', 'bid', '1', 'pass', '--stash', eh(50), '--memo-text', 'fifty at most');
    assert.match(out, said(`memo "fifty at most"\nbid for ${STASH(50)}`));
    assert.match(await fails('bob', 'bid', '1', 'pass', '--stash', eh(50)), /not enough hashes/);
    mine(); // height 16: the bids cover pass, but the buyback alone cannot cover fail
    assert.deepEqual((await get('/block/16')).txs.map((tx) => [tx.type, tx.memo, tx.memoBytes]), [['bid', null, 0], ['bid', hexOf('fifty at most'), 13]]);
    assert.match(await cli('alice', 'block', '16'), said(`bid from ${address.alice}, memo "fifty at most"\n`));
    assert.equal((await get('/status')).pendingStash, '4'); // for the next proposal
    out = await cli('alice', 'proposal', '1');
    assert.match(out, /pass is leading since block 16, for 0 seconds; locks in after 8 seconds more unless it flips/);
    assert.match(out, row('pass auction', `${STASH(175)} bid for ${STASH(140)} on sale`));
    assert.match(out, row('fail auction', `${STASH(25)} bid for ${STASH(40)} on sale (${eh(40)} new, 0 from holders): not filled`));
    assert.match(out, row(`backer ${address.alice}`, EH(20)));
    assert.match(out, row(`backer ${address.carol}`, EH(30)));
    assert.match(out, new RegExp(`bid\\s+pass\\s+${address.carol}\\s+${esc(STASH(100))}`));
    assert.match(out, new RegExp(`bid\\s+pass\\s+${address.alice}\\s+${esc(STASH(50))}`));
    out = await cli('carol', 'balance');
    assert.match(out, row('hashes', EH(70)));
    assert.match(out, said(`locked in proposal 1: ${EH(200)}, ${STASH(0)}`));
    mine(); // height 17: a block time has passed
    assert.match(await cli('alice', 'proposal', '1'), /pass is leading since block 16, for 4 seconds; locks in after 4 seconds more unless it flips/);
    leading = await get('/proposal/1');
    assert.deepEqual([leading.leader, leading.leaderSince, leading.heldFor, leading.locksInAfter], ['mint', 16, 4, 4]);
    mine(); // height 18: mint has led for two block times, and locks in

    // 175 bid for 140 fresh. Carol gets 80, Alice 40 and the buyback burns 20.
    // Buyers pay 280 hashes, of which the 80 from scheduled stash are burned.
    const proposal = await get('/proposal/1');
    assert.equal(proposal.status, 'minted');
    assert.deepEqual([proposal.result.stashMinted, proposal.result.baseMinted, proposal.result.baseBurned], ['140', '40', '80']);
    assert.equal(proposal.result.stashBurned, '20');
    assert.equal(proposal.result.buybackSpent, '40');
    assert.equal(proposal.result.buybackCarried, '11'); // includes the hash too small to bid at this price
    assert.deepEqual(Object.fromEntries(proposal.result.allocations.map((a) => [a.address, a.stash])), { [address.alice]: '40', [address.carol]: '80' });
    const carol = await get(`/account/${address.carol}`);
    assert.deepEqual({ hashes: carol.hashes, stash: carol.stash, locked: carol.locked }, { hashes: '110', stash: '80', locked: [] });
    assert.equal((await get(`/account/${address.bob}`)).hashes, '162'); // his 12, and 150 paid by the instruction
    const alice = await get(`/account/${address.alice}`);
    assert.deepEqual({ hashes: alice.hashes, stash: alice.stash }, { hashes: '98', stash: '40' });
    let status = await get('/status');
    assert.equal(status.height, 18);
    assert.equal(status.hashes.burned, '130'); // 50 by instruction, 80 from the schedule
    assert.equal(status.buyback, '11');
    assert.equal(status.stash.supply, '120'); // 140 minted - 20 burned
    assert.equal(status.hashes.minted, String(18 * 256));
    assert.deepEqual(status.minimums, { feePerByte: '0', backing: '1' });
    assert.match(await fails('carol', 'bid', '1', 'pass', '--stash', eh(1)), /closed \(passed\)/);
    out = await cli('alice', 'status');
    assert.match(out, /governance\s+nothing under consideration, 0 competing/);
    out = await cli('alice', 'proposals', '--all');
    assert.match(out, /proposal 1: passed/);
    assert.match(out, said(`${STASH(140)} sold, ${STASH(140)} minted, ${STASH(20)} bought by the buyback and burned`));
    assert.match(out, said(`buyback spent ${EH(40)} and carried ${EH(11)} forward to the next proposal`));
    assert.match(out, said(`of the stash minted, ${eh(40)} was scheduled and its proceeds of ${EH(80)} were burned`));

    // --- The next round: two proposals compete, the better-backed one is taken up, the other is refunded.
    // Bob's carries a memo of 300 bytes, from a file.
    const reasons = noise(300, 'reasons');
    fs.writeFileSync(path.join(h.dir, 'reasons'), reasons);
    out = await cli('bob', 'propose', '--raise', eh(20), '--price', '1', '--burn', eh(20), '--backing', eh(10), '--memo-file', path.join(h.dir, 'reasons'));
    assert.match(out, said(`with memo ${reasons.toString('hex').slice(0, 128)}... (300 bytes)\n`));
    mine(); // height 19: proposal 2 leads
    await cli('carol', 'propose', '--raise', eh(30), '--price', '1', '--burn', eh(30), '--backing', eh(40));
    mine(); // height 20: proposal 3 takes the lead
    assert.match(await cli('alice', 'proposals'), /proposal 3: competing[\s\S]*leading since block 20[\s\S]*proposal 2: competing/);
    assert.equal((await get(`/account/${address.bob}`)).hashes, '152');
    mine(); // height 21
    out = await cli('alice', 'proposals', '--all');
    assert.match(out, /proposal 3: under consideration/);
    assert.match(out, /proposal 2: dropped \(backing returned\)/);
    assert.equal((await get(`/account/${address.bob}`)).hashes, '162');
    assert.match(await cli('alice', 'status'), /governance\s+proposal 3 under consideration, 0 competing/);

    // --- Balance proofs: checked against the latest block instead of trusting the node.
    out = await cli('carol', 'proof');
    assert.match(out, /as of\s+block 21\b/);
    assert.match(out, row('hashes', EH(70))); // 110, less the 40 she put behind proposal 3
    assert.match(out, row('stash', STASH(80)));
    // It says what it checked, how much work stands behind it, and what it could not check.
    assert.match(out, /checked here: block 21 \([0-9a-f]{64}\) commits to these balances, and its header carries proof of work/);
    assert.match(out, new RegExp(`of difficulty \\S+: about ${esc(EH(256))} of work`));
    assert.match(out, /not checked:  that this block is on the chain with the most work/);
    const proof = await get(`/proof/${address.carol}`);
    const proven = verifyBalanceProof(proof, h.node.params);
    assert.deepEqual([proven.exists, proven.asOfBlock, proven.hashes, proven.stash, proven.committedInBlock], [true, 21, 70n, 80n, 21]);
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
    const invented = { hashes: '5', stash: '0', nonce: 0, born: 1, level: '5' };
    assert.throws(() => verifyBalanceProof({ ...absent, exists: true, account: invented }, h.node.params), /different account|do not match/);
    // The ledger totals are part of the proof: they turn the stored level into the balance.
    const lastByte = proof.totals.value.endsWith('00') ? '01' : '00';
    const otherTotals = { ...proof, totals: { ...proof.totals, value: proof.totals.value.slice(0, -2) + lastByte } };
    assert.throws(() => verifyBalanceProof(otherTotals, h.node.params), /ledger totals do not lead to the state root/);
    assert.match(await cli('carol', 'proof', stranger), /the proof shows this account holds nothing/);
    assert.equal((await fetch(`${h.api()}/proof/nonsense`)).status, 400);
    status = await get('/status');
    assert.equal(status.stateRoot, proof.stateRoot);
    assert.match(await cli('alice', 'block'), /state root  [0-9a-f]{64}/);

    assert.match(await cli('alice', 'block', '13'), /tx [0-9a-f]{16}\.\.\. transfer from hash1/);
    assert.match(await cli('alice', 'block'), /block 21 /);
    assert.match(await cli('alice', 'miners'), /no miners connected/);

    // The proposal list is paged and filtered.
    assert.deepEqual((await get('/proposals')).map((p) => [p.id, p.status]), [[3, 'open'], [2, 'dropped'], [1, 'minted']]);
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
    assert.match(await cli('alice', 'block'), said(`transfer from ${address.alice}, memo ${longest.toString('hex').slice(0, 128)}... (99350 bytes)\n`));
    assert.equal((await get(`/account/${address.bob}`)).hashes, '163');

    // Restarting the node from its data directory restores everything, history included.
    const before = digest(h.node.chain.state);
    await h.restart();
    assert.equal(h.node.chain.tip.height, 22);
    assert.equal(digest(h.node.chain.state), before);
    assert.equal((await get('/block/22')).txs[0].memo, longest.toString('hex'));
    assert.match(await cli('carol', 'balance'), row('stash', STASH(80)));
    out = await cli('alice', 'proposals', '--all');
    assert.match(out, /proposal 3: under consideration/);
    assert.match(out, /proposal 1: passed/);
    status = await get('/status');
    assert.equal(status.governance.underConsideration, 3);

    // Carol can sell stash from the first round. With her offer, neither
    // auction fills. All 24 unsold units return alongside four blocks of accrual.
    out = await cli('carol', 'offer', '3', 'fail', '--stash', eh(30), '--memo-text', 'thirty, and not one more');
    assert.match(out, said(`memo "thirty, and not one more"\noffered ${STASH(30)}`));
    mine();
    assert.match(await cli('alice', 'block'), said(`offer from ${address.carol}, memo "thirty, and not one more"\n`));
    const offered = await get('/proposal/3');
    assert.equal(offered.collected, proposal.result.buybackCarried);
    assert.deepEqual(offered.nonmintAuction, { freshStash: '24', offeredByHolders: '30', forSale: '54', bids: '51', filled: false });
    assert.equal(offered.leader, 'none');
    assert.match(await cli('alice', 'proposal', '3'), new RegExp(`offer\\s+fail\\s+${address.carol}\\s+${esc(STASH(30))}`));
    mine();
    mine();
    const closed = await get('/proposal/3');
    assert.deepEqual([closed.status, closed.result.baseMinted, closed.result.baseBurned, closed.result.stashMinted], ['unfilled', '0', '0', '0']);
    assert.deepEqual([closed.result.buybackSpent, closed.result.buybackCarried], ['0', '51']);
    out = await cli('alice', 'proposal', '3');
    assert.match(out, said(`buyback spent ${EH(0)} and carried ${EH(51)} forward to the next proposal`));
    assert.match(out, /No stash minted\. All scheduled stash carried over to the next proposal/);
    assert.equal((await get(`/account/${address.carol}`)).stash, '80');
    status = await get('/status');
    assert.deepEqual([status.stash.supply, status.pendingStash], ['120', '40']);
    assert.deepEqual([status.buyback, status.hashes.burned], ['51', '130']);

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
    assert.match(await fails('alice', 'bid', '1', 'pass', '--stash', eh(5), '--hashes', eh(9)), /not both/);
    // The two markets are typed by the names people read, pass and fail. The mechanism's own names, which the node and its API keep, are not taken, and neither is a word that only looks like one.
    for (const word of ['mint', 'nonmint', 'constructor']) {
      assert.match(await fails('alice', 'bid', '1', word, '--stash', eh(5)), /usage: bid ID pass\|fail/);
      assert.match(await fails('alice', 'offer', '1', word, '--stash', eh(5)), /usage: offer ID pass\|fail/);
    }
    assert.match(await fails('alice', 'toString'), /unknown command "toString"/);
    // A price and an amount to mint say the same thing twice, and one of them would be dropped.
    assert.match(await fails('alice', 'propose', '--raise', eh(20), '--price', '2', '--mint', eh(7), '--burn', eh(20), '--backing', eh(10)), /not both/);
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
    await cli('alice', 'propose', '--raise', eh(20), '--price', '1', '--burn', eh(20), '--backing', eh(10));
    await cli('bob', 'propose', '--raise', eh(30), '--price', '1', '--burn', eh(30), '--backing', eh(5));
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
      assert.match(await h.cliAt(liar.url, 'alice', 'send', address.bob, eh(1), '--fee', eh(964)), said(`sent ${EH(1)}`));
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
  await withNode(scaled({ ...PAYING, minFee: 4n, minBackingDivisor: 8 }), async (h) => {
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

    // A proposal is longer and pays for its length: 271 bytes with nothing to pay out and
    // no parameter to move, and one more for each byte of its memo.
    const terms = ['propose', '--raise', eh(50), '--price', '1', '--burn', eh(50)];
    assert.match(await fails('alice', ...terms), said(`--backing N (at least ${EH(8192)} right now)`));
    assert.match(await fails('alice', ...terms, '--backing', eh(8191)), said(`backed with at least ${EH(8192)}`));
    out = await cli('alice', ...terms, '--backing', eh(9000), '--memo-text', 'burn fifty');
    assert.match(out, said(`fee ${EH(4 * 281)} for 281 bytes`));
    assert.match(out, said(`backed with ${EH(9000)}, with memo "burn fifty"`));
    mine();
    out = await cli('alice', 'balance');
    assert.match(out, said(`backing proposal 1: ${EH(9000)}`));
    assert.equal((await get(`/account/${address.alice}`)).hashes, String(4 * REWARD - 5000 - 964 - 1 - 964 - 9000 - 4 * 281));
    mine(); // taken under consideration
    let proposal = await get('/proposal/1');
    assert.deepEqual([proposal.status, proposal.memo, proposal.memoBytes], ['open', hexOf('burn fifty'), 10]);
    assert.match(await cli('alice', 'proposal', '1'), said('  memo "burn fifty"\n'));
    // A bid is 258 bytes, and this one's memo three more.
    out = await cli('bob', 'bid', '1', 'pass', '--stash', eh(10), '--memo', 'c0ffee');
    assert.match(out, said(`fee ${EH(4 * 261)} for 261 bytes`));
    assert.match(out, said('memo c0ffee\n'));

    // Paying into the buyback: the whole amount goes there, with a memo if you want one.
    const memo = 'ab'.repeat(32);
    const buybackBefore = BigInt((await get('/status')).buyback);
    out = await cli('alice', 'buyback', eh(50), '--memo', memo);
    assert.match(out, said(`fee ${EH(4 * 253)} for 253 bytes`));
    assert.match(out, new RegExp(`paid ${esc(EH(50))} into the buyback, with memo (ab){32}`));
    mine(); // this block carries bob's bid as well
    assert.equal(BigInt((await get('/status')).buyback), buybackBefore + 50n + 522n + 506n); // the 50, and half of each of the two fees
    const paid = (await get('/block/latest')).txs.find((tx) => tx.type === 'buyback');
    assert.deepEqual({ amount: paid.amount, memo: paid.memo, memoBytes: paid.memoBytes, size: paid.size, fee: paid.fee, from: paid.from }, { amount: '50', memo, memoBytes: 32, size: 253, fee: '1012', from: address.alice });
    out = await cli('alice', 'block');
    assert.match(out, said(`buyback from ${address.alice}: ${EH(50)} into the buyback, memo ${memo}`));
    assert.match(out, said(`bid from ${address.bob}, memo c0ffee\n`));
    // Without a memo a payment into the buyback is 221 bytes.
    out = await cli('alice', 'buyback', eh(5));
    assert.match(out, said(`fee ${EH(4 * 221)} for 221 bytes`));
    assert.match(out, said(`paid ${EH(5)} into the buyback\n`));
    mine();
    assert.deepEqual([(await get('/block/latest')).txs[0].memo, (await get('/block/latest')).txs[0].memoBytes], [null, 0]);
    assert.match(await fails('alice', 'buyback'), /usage: buyback AMOUNT/);

    // --- A memo of any length: words, bytes, or a file. Each of its bytes pays the fee like any other byte.
    out = await cli('alice', 'send', address.bob, eh(1), '--memo-text', 'rent for March');
    assert.match(out, said(`fee ${EH(4 * 255)} for 255 bytes`));
    assert.match(out, said('memo "rent for March"\n'));
    const evidence = noise(20000, 'evidence');
    fs.writeFileSync(path.join(h.dir, 'evidence'), evidence);
    out = await cli('alice', 'send', address.bob, eh(1), '--memo-file', path.join(h.dir, 'evidence'));
    assert.match(out, said(`fee ${EH(4 * 20243)} for 20243 bytes`)); // 241, the 20,000 of the memo, and two more to count a memo this long
    assert.match(out, said(`memo ${evidence.toString('hex').slice(0, 128)}... (20000 bytes)\n`));
    // Where transactions are listed, a long memo is given by its start and its length.
    assert.deepEqual((await get('/mempool')).map((tx) => [tx.size, tx.memoBytes, tx.memo.length / 2]), [[255, 14, 14], [20243, 20000, 256]]);
    mine();
    // The block has all of it, and the fee paid for all of it.
    assert.deepEqual((await get('/block/latest')).txs.map((tx) => [tx.size, tx.fee, tx.memoBytes, tx.memo]), [[255, '1020', 14, hexOf('rent for March')], [20243, '80972', 20000, evidence.toString('hex')]]);
    out = await cli('alice', 'block');
    assert.match(out, said(`transfer from ${address.alice}, memo "rent for March"\n`));
    assert.match(out, said(`transfer from ${address.alice}, memo ${evidence.toString('hex').slice(0, 128)}... (20000 bytes)\n`));
    // A fee that pays for the transaction without its memo does not pay for it with one.
    assert.match(await fails('alice', 'send', address.bob, eh(1), '--memo-text', 'x', '--fee', eh(964)), said(`fee is below the minimum of ${EH(968)} for a transaction of 242 bytes, at ${EH(4)} a byte`));
    // One that no block has room for is refused whatever it pays, and the answer says how much room there is.
    fs.writeFileSync(path.join(h.dir, 'too-long'), noise(100000, 'too long'));
    assert.match(await fails('alice', 'send', address.bob, eh(1), '--memo-file', path.join(h.dir, 'too-long'), '--fee', eh(1)), /the transaction is 100245 bytes, and a block has room for one of 99595 at most/);
  });
});

test('setmemo requires an explicit update or clear and the CLI reads the public memo and byte rent', async () => {
  await withNode(scaled({ ...PAYING, byteRentHeight: 3, minFee: 1n, rentDivisor: 65536 }), async (h) => {
    const { cli, fails, mine, get } = h;
    const { alice } = await h.wallets('alice');
    mine(alice);
    assert.match(await fails('alice', 'setmemo', '--memo-text', 'too soon'), /account memos start at block 3/);
    mine();
    assert.match(await fails('alice', 'setmemo'), /usage: setmemo/);
    assert.match(await fails('alice', 'setmemo', '--clear=false'), /usage: setmemo/);
    assert.match(await fails('alice', 'setmemo', '--clear', '--memo', 'ff'), /usage: setmemo/);
    assert.match(await fails('alice', 'setmemo', '--memo-text='), /takes the words/);
    assert.deepEqual(await get('/mempool'), []);

    const words = 'public café';
    const size = 205 + Buffer.byteLength(words);
    const out = await cli('alice', 'setmemo', '--memo-text', words);
    assert.match(out, said(`fee ${EH(size)} for ${size} bytes`));
    mine();
    const a = await get(`/account/${alice}`);
    assert.equal(a.memo, hexOf(words));
    for (const command of ['balance', 'proof']) {
      const printed = await cli('alice', command);
      assert.match(printed, row('memo', `"${words}"`));
      assert.match(printed, row('size', `${a.size} bytes`));
      if (command === 'balance') assert.match(printed, /then the memo expires/);
    }
    assert.match(await cli('alice', 'status'), /EH per byte per block/);
    assert.match(await cli('alice', 'block'), /EH per byte/);
    assert.match(await cli('alice', 'block', '2'), /EH per account/);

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

test('rent, the buyback and a parameter step through the CLI and API', async () => {
  // Reward is 256 hashes: rent is 4 per account per block. No fee has to be paid here, and every transaction pays 2.
  const FEE = ['--fee', eh(2)];
  await withNode(scaled({ ...BASE, targetSpacing: 6, rentDivisor: 64, stashPerSecond: 2n }), async (h) => {
    const { cli, fails, mine, get } = h;
    const address = await h.wallets('alice', 'bob');
    h.age(); // heights 1 to 10. The pool's account is there from block 1 and pays rent like any other.
    mine(address.alice);
    mine(address.alice); // height 12. Alice paid 4 for this block and holds 508 hashes.
    let out = await cli('alice', 'balance');
    assert.match(out, row('hashes', EH(508)));
    assert.match(out, row('rent', `${EH(4)} per block: covered for 127 more blocks at this rate, then the account is deleted`));
    out = await cli('alice', 'status');
    assert.match(out, row('rent', `${EH(4)} per account per block, 2 account(s)`)); // the pool that mined the first ten blocks, and alice
    assert.match(out, /fee split\s+miners 1 : 1 buyback \(50% \/ 50% of every transaction fee\)/);
    assert.match(out, row('buyback', `${EH(48)} available for the next proposal`)); // the pool's rent for blocks 2 to 12, and alice's for block 12
    assert.doesNotMatch(out, /changed/);

    // An address that holds nothing has no account to send from. And stash cannot be sent at all.
    assert.match(await fails('bob', 'send', address.alice, eh(1)), /holds nothing on this chain/);
    assert.match(await fails('alice', 'send', address.bob, eh(10), '--asset', 'stash'), /stash cannot be sent/);
    assert.match(await cli('alice', 'send', address.bob, eh(11), ...FEE), said(`sent ${EH(11)}`));
    mine(); // height 13: bob's account is created with 11 hashes
    const bob = await get(`/account/${address.bob}`);
    assert.deepEqual({ exists: bob.exists, hashes: bob.hashes, born: bob.born, covers: bob.rentCoversBlocks }, { exists: true, hashes: '11', born: 13, covers: '2' });
    assert.match(await cli('bob', 'balance'), /covered for 2 more blocks at this rate, then the account is deleted/);
    mine(); // 14: 7 left
    mine(); // 15: 3 left
    mine(); // 16: 3 does not cover the rent of 4
    const gone = await get(`/account/${address.bob}`);
    assert.deepEqual({ exists: gone.exists, hashes: gone.hashes, born: gone.born }, { exists: false, hashes: '0', born: null });
    assert.match(await cli('alice', 'block'), row('rent', `${EH(4)} per account; 1 account(s) could not pay and were deleted`));
    assert.equal((await get('/block/16')).accountsDeleted, 1);

    // A proposal that also raises the stability window and the miners' part of fees by half, and halves the rent
    // and the scheduled stash per day.
    const terms = ['propose', '--raise', eh(100), '--price', '1', '--burn', eh(100), '--backing', eh(20)];
    assert.match(await fails('alice', ...terms, '--up', 'speed'), /--up takes one of: rent, fee, backing, lead, window, miners, stash, blocktime, blocksize, candidates/);
    assert.match(await fails('alice', ...terms, '--up', 'rent', '--halve', 'rent'), /can change "rent" only once/);
    out = await cli('alice', ...terms, '--halve', 'rent', '--up', 'window', '--up', 'miners', '--halve', 'stash', '--halve', 'candidates', ...FEE);
    assert.match(out, /if it passes it will also: raise the stability window by half, raise the miners' part of fees by half, halve the rent, halve the scheduled stash per day, halve the competing proposal limit/);
    mine(); // 17: it competes and leads
    assert.match(await cli('alice', 'proposals'), said(`instruction: burn ${EH(100)}; raise the stability window by half; raise the miners' part of fees by half; halve the rent; halve the scheduled stash per day; halve the competing proposal limit`));
    const buybackBefore = BigInt((await get('/status')).buyback);
    assert.ok(buybackBefore > 0n);
    mine(); // 18: taken up, and the buyback with it
    const open = await get('/proposal/1');
    assert.equal(open.status, 'open');
    assert.ok(BigInt(open.collected) > buybackBefore); // everything in the buyback, this block's rent included
    assert.equal(BigInt(open.buyback), 20n + BigInt(open.collected)); // the backing has joined what was collected
    assert.equal(open.buybackBidsFor, open.buyback); // at 1 hash per stash
    assert.equal((await get('/status')).buyback, '0');
    assert.match(await cli('alice', 'proposal', '1'), said(`buyback ${EH(open.buyback)} (${EH(open.collected)} of it collected before this proposal) bids for ${STASH(open.buybackBidsFor)} in both auctions`));

    // The buyback falls short of the scheduled sale. Alice buys in pass.
    assert.equal(open.baseMint, '156');
    assert.equal(open.nonmintAuction.filled, false);
    await cli('alice', 'bid', '1', 'pass', '--stash', eh(256), ...FEE);
    mine(); // 19: mint leads
    assert.match(await cli('alice', 'proposal', '1'), /pass is leading since block 19, for 0 seconds; locks in after 12 seconds more unless it flips/);
    mine();
    mine(); // 21: the mint locks in, and the steps with it
    const done = await get('/proposal/1');
    assert.equal(done.status, 'minted');
    assert.deepEqual(done.result.steps, [
      { param: 'window', direction: 'up', applied: true },
      { param: 'miners', direction: 'up', applied: true },
      { param: 'rent', direction: 'halve', applied: true },
      { param: 'stash', direction: 'halve', applied: true },
      { param: 'candidates', direction: 'halve', applied: true },
    ]);
    // The buyback burns the stash it buys and carries forward the remaining hashes.
    assert.ok(BigInt(done.result.buybackSpent) > 0n && BigInt(done.result.stashBurned) > 0n);
    assert.equal(BigInt(done.result.buybackSpent) + BigInt(done.result.buybackCarried), BigInt(open.buyback));
    const status = await get('/status');
    assert.equal(status.rent.perBlock, '2');
    assert.equal(status.governance.stabilityWindow, 3);
    assert.equal(status.governance.maxCandidates, 5);
    const none = { up: 0, halve: 0 };
    assert.deepEqual(status.steps, { rent: { up: 0, halve: 1 }, fee: none, backing: none, lead: none, window: { up: 1, halve: 0 }, miners: { up: 1, halve: 0 }, stash: { up: 0, halve: 1 }, blocktime: none, blocksize: none, candidates: { up: 0, halve: 1 } });
    assert.equal(status.nextBlock.blockTime, 6);
    assert.equal(status.nextBlock.maxBytes, 100000);
    // Three blocks of six seconds accrued at two per second before the cut.
    // The new rate applies to future seconds and leaves all 36 pending.
    assert.deepEqual([done.result.baseMinted, done.result.baseBurned, done.result.stashMinted], ['156', '156', '256']);
    assert.deepEqual([status.stashPerDay, status.stashPerSecond, status.pendingStash], ['86400', '1', '36']);
    assert.equal((await get('/block/21')).stash, '0');
    assert.equal(status.nextBlock.stash, '0');
    assert.equal(status.nextBlock.reward, '256');
    assert.deepEqual(status.feeSplit, { miners: '3', buyback: '2' });
    out = await cli('alice', 'status');
    assert.match(out, row('rent', `${EH(2)} per account per block`));
    assert.match(out, /lead period 6 seconds, stability window 18 seconds \(1 and 3 block times\)\n\s+both are counted while blocks come: a stop of any length counts as 1 minute/);
    assert.match(out, /blocks\s+one every 6 seconds is the aim; each may have up to 100000 \(100k\) bytes/);
    assert.match(out, /fee split\s+miners 3 : 2 buyback \(60% \/ 40% of every transaction fee\)/);
    assert.match(out, /changed\s+rent x0\.5, stability window x1\.5, miners' part of fees x1\.5, scheduled stash per day x0\.5, competing proposal limit x0\.5 \(by proposals/);
    out = await cli('alice', 'proposal', '1');
    assert.match(out, /raise the stability window by half: done/);
    assert.match(out, /raise the miners' part of fees by half: done/);
    assert.match(out, /halve the rent: done/);
    assert.match(out, /halve the scheduled stash per day: done/);

    // From here on three fifths of a fee go to whoever mines the block: 3 of the 6 alice pays.
    const buybackNow = BigInt(status.buyback);
    assert.match(await cli('alice', 'send', address.bob, eh(50), '--fee', eh(6)), said(`fee ${EH(6)}`));
    mine(address.bob); // 22
    assert.equal((await get('/status')).pendingStash, '42'); // the next six seconds at one per second
    assert.equal((await get('/block/22')).fees, '3');
    assert.equal((await get('/block/22')).stash, '0');
    assert.equal((await get(`/account/${address.bob}`)).stash, '0');
    // The buyback got the rest of her fee, and this block's rent from every account that existed when it began.
    assert.equal(BigInt((await get('/status')).buyback), buybackNow + 3n + 2n * BigInt(status.rent.accounts));

    // A balance proof still checks out: the proof carries the level and the rent charged so far.
    out = await cli('alice', 'proof');
    assert.match(out, /checked here: block 22 \([0-9a-f]{64}\) commits to these balances/);
    const proof = await get(`/proof/${address.alice}`);
    const proven = verifyBalanceProof(proof, h.node.params);
    const alice = await get(`/account/${address.alice}`);
    assert.equal(String(proven.hashes), alice.hashes);
    assert.equal(proven.born, 11);
    assert.equal(BigInt(proof.account.level) - BigInt(proof.account.hashes), 21n * 4n + 2n); // rent charged so far: twenty-one blocks at 4, one at 2
    const richer = { ...proof, account: { ...proof.account, hashes: String(BigInt(proof.account.hashes) + 1n) } };
    assert.throws(() => verifyBalanceProof(richer, h.node.params), /balances do not match the state root/);

    // Alice sends away all her hashes but 3. She holds stash, so when the rent passes
    // what she has, her account stays, and what she cannot pay she owes.
    const had = BigInt(alice.hashes);
    await cli('alice', 'send', address.bob, eh(had - 2n - 2n - 3n), '--fee', eh(2)); // block 23 charges 2 first; the fee is 2
    mine(); // 23: 3 left
    mine(); // 24: 1 left
    mine(); // 25: she is 1 short
    mine(); // 26: and owes 3
    let owing = await get(`/account/${address.alice}`);
    assert.deepEqual({ exists: owing.exists, hashes: owing.hashes, owed: owing.rentOwed }, { exists: true, hashes: '0', owed: '3' });
    assert.ok(BigInt(owing.stash) > 0n);
    assert.match(await cli('alice', 'balance'), row('rent', `${EH(2)} per block: out of hashes, so it adds up. The account owes ${EH(3)}`));
    assert.match(await cli('alice', 'status'), /account\(s\), 1 of them out of hashes and owing it/);
    assert.match(await cli('alice', 'proof'), row('owes', `${EH(3)} of rent`));
    assert.equal((await get('/status')).rent.owing, 1);
    // She cannot pay for a transaction. By the next block she will owe 5.
    assert.match(await fails('alice', 'send', address.bob, eh(1), ...FEE), said(`not enough hashes: the account owes ${EH(5)} of rent`));
    // Bob sends her 40. Five of them pay what she owes by then, and the rest are hers.
    await cli('bob', 'send', address.alice, eh(40), ...FEE);
    mine(); // 27
    owing = await get(`/account/${address.alice}`);
    assert.deepEqual({ hashes: owing.hashes, owed: owing.rentOwed, stash: owing.stash }, { hashes: '35', owed: '0', stash: alice.stash });
    assert.equal((await get('/status')).rent.owing, 0);

    // Forced liquidation. Alice runs out of hashes again, and owes rent when bob's proposal is taken up.
    await cli('alice', 'send', address.bob, eh(28), '--fee', eh(2)); // 35 - 2 of rent - 28 - 2 leaves 3
    mine(); // 28: 3 left
    mine(); // 29: 1 left
    mine(); // 30: she is 1 short
    // The buyback must cover the scheduled sale for rent offers to be made.
    await cli('bob', 'buyback', eh(100), ...FEE);
    await cli('bob', 'propose', '--raise', eh(100), '--price', '1', '--burn', eh(100), '--backing', eh(20), ...FEE);
    mine(); // 31: she owes 3. The proposal competes and leads.
    mine(); // 32: she owes 5. The proposal is taken up, and 5 of her stash, at 1 hash each, are offered in the mint auction to cover it.
    const second = (await get('/status')).governance.underConsideration;
    let sale = await get(`/proposal/${second}`);
    assert.equal(sale.mintAuction.offeredByHolders, '5');
    assert.equal(sale.nonmintAuction.offeredByHolders, '0'); // not there: they are sold only if the mint locks in
    assert.deepEqual([sale.baseMint, sale.mintAuction.forSale, sale.nonmintAuction.forSale], ['102', '207', '102']);
    assert.equal(sale.leader, 'nonmint');
    owing = await get(`/account/${address.alice}`);
    assert.equal(owing.rentOwed, '5');
    assert.equal(BigInt(owing.stash), BigInt(alice.stash) - 5n);
    assert.deepEqual(owing.locked.map((l) => [l.proposal, l.stash, l.offers.mint, l.offers.nonmint]), [[second, '5', '5', '0']]);
    out = await cli('alice', 'balance');
    assert.match(out, said(`locked in proposal ${second}: ${EH(0)}, ${STASH(5)}`));
    assert.match(out, said('enough of its stash to cover it is offered in the pass auction, and sold if that proposal passes'));
    // Bob bids for the scheduled sale in fail. Alice's forced offer is only in pass.
    await cli('bob', 'bid', String(second), 'fail', '--stash', eh(102), ...FEE);
    for (let i = 0; i < 4; i++) mine(); // 36, at least three full block times in the lead
    sale = await get(`/proposal/${second}`);
    assert.equal(sale.status, 'rejected');
    assert.deepEqual([sale.result.stashSold, sale.result.stashMinted, sale.result.baseMinted, sale.result.baseBurned], ['102', '102', '102', '102']);
    assert.equal(sale.result.burnedByInstruction, '0');
    assert.ok(BigInt((await get(`/account/${address.bob}`)).stash) > 0n);
    // Her 5 stash came back, and she owes the rent as before. Four blocks at 2 each have passed since.
    owing = await get(`/account/${address.alice}`);
    assert.deepEqual({ hashes: owing.hashes, owed: owing.rentOwed, stash: owing.stash }, { hashes: '0', owed: '13', stash: alice.stash });
    assert.deepEqual(owing.locked, []);

    // And all of it survives a restart.
    const before = digest(h.node.chain.state);
    await h.restart();
    assert.equal(digest(h.node.chain.state), before);
    assert.equal((await get('/status')).rent.perBlock, '2');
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
  const params = scaled({ ...PAYING, targetSpacing: 10, minFee: 300n, stashPerSecond: 1000n });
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

    // A proposal that raises the minimum fee by half is entered, taken up, and wins its mint.
    // It is 271 bytes, two more for its one parameter step, and thirteen for its memo.
    const memo = hexOf('raise the fee');
    const out = await cli('alice', 'propose', '--raise', eh(10), '--price', '1', '--burn', eh(10), '--backing', eh(20), '--up', 'fee', '--memo-text', 'raise the fee');
    assert.match(out, said(`fee ${EH(300 * 286)} for 286 bytes`));
    assert.match(out, said('with memo "raise the fee"'));
    mine(); // it leads
    mine(); // and is taken up
    const p = await get('/proposal/1');
    assert.equal(p.status, 'open');
    // The memo is with the proposal wherever it is shown, and in the block that carried it.
    assert.deepEqual([p.memo, p.memoBytes], [memo, 13]);
    assert.match(await cli('alice', 'proposal', '1'), said('memo "raise the fee"\n'));
    assert.match(await cli('alice', 'proposals'), said('memo "raise the fee"\n'));
    assert.equal((await get(`/block/${p.created}`)).txs.find((tx) => tx.type === 'propose').memo, memo);
    // The scheduled sale exceeds the bid from fees. Alice covers pass.
    assert.equal(p.nonmintAuction.filled, false);
    assert.match(await cli('alice', 'bid', '1', 'pass', '--stash', eh(100010)), said(`fee ${EH(300 * 258)} for 258 bytes`));
    mine();
    mine();
    mine();
    assert.equal((await get('/proposal/1')).status, 'minted');
    assert.equal((await get('/status')).minimums.feePerByte, '450'); // half as much again: an amount has no ceiling of its own
    assert.match(await cli('alice', 'status'), row('minimums', `fee ${EH(450)} for each byte of a transaction`));

    // The command line works the new minimum out from the latest block, and pays it.
    assert.match(await cli('alice', 'send', address.bob, eh(1)), said(`fee ${EH(450 * 241)} for 241 bytes`));
    mine();
    assert.equal((await get(`/account/${address.bob}`)).hashes, '2');
  });
});

test('a proof that counts more parameter steps than the chain has blocks is refused before anything is worked out from it', () => {
  // Anyone can make a ledger up and mine one easy header that commits to it. The fee is
  // computed from the step counts in such a proof, and a count in the billions used to
  // take the command line's memory with it.
  const params = scaled({ initialBits: 0x2000ffff });
  const key = { id: sha256(Buffer.from('somebody')).subarray(0, 20) };
  const address = encodeAddress(params.hrp, key.id);
  const forged = (steps, height = 7) => {
    const none = { up: 0, halve: 0 };
    const totals = { height, clock: 0, minted: 0n, burned: 0n, stashSupply: 0n, pendingStash: 0n, nextProposalId: 1, lead: null, rentTotal: 0n, buyback: 0n, steps: Object.fromEntries(STEP_PARAMS.map((name) => [name, steps[name] ?? none])) };
    const totalsBytes = encodeTotals(totals);
    const tree = smtBuild([{ path: totalsPath(), valueHash: sha256(totalsBytes) }]);
    const mine = smtProve(tree, keyPath(accountKey(toHex(key.id))));
    const theirs = smtProve(tree, totalsPath());
    const solved = solve({ version: 0x20000000 | 60, prevHash: Buffer.alloc(32), bits: params.easiestBits, time: params.genesisTime + 60, height, minerId: Buffer.alloc(20, 1), stateRoot: hashOf(tree) });
    return {
      address,
      asOfBlock: height,
      exists: false,
      account: { hashes: '0', stash: '0', nonce: 0, born: null, level: null },
      stateRoot: toHex(hashOf(tree)),
      siblings: mine.siblings.map(toHex),
      terminal: mine.terminal ? { path: toHex(mine.terminal.path), valueHash: toHex(mine.terminal.valueHash) } : null,
      totals: { value: toHex(totalsBytes), siblings: theirs.siblings.map(toHex) },
      commitment: { block: height, header: toHex(solved.header), coinbase: toHex(solved.coinbase), coinbaseBranch: [] },
    };
  };
  // Counts a chain of seven blocks could have are taken; the proof is sound as far as it goes.
  assert.equal(verifyBalanceProof(forged({ fee: { up: 3, halve: 1 } }), params, address).steps.fee.up, 3);
  assert.throws(() => verifyBalanceProof(forged({ fee: { up: 4294967295, halve: 0 } }), params, address), /more steps of "fee" than the chain has blocks/);
  assert.throws(() => verifyBalanceProof(forged({ rent: { up: 0, halve: 8 } }), params, address), /more steps of "rent" than the chain has blocks/);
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
