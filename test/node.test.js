// A whole node driven the way a person would: through the command line and the HTTP API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { execFile } from 'node:child_process';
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
import { solve } from '../src/mining.js';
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

/** Starts a node in a temporary directory and hands the test helpers to drive it. */
async function withNode(params, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-node-'));
  const dataDir = path.join(dir, 'data');
  const start = () => startNode({ params, dataDir, apiPort: 0, stratumPort: 0, p2pPort: 0 });
  const h = { node: await start(), clock: params.genesisTime + 500 };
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
    h.clock += 60;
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

test('wallets, transfers and a full governance round through the CLI and API', async () => {
  await withNode(scaled(BASE), async (h) => {
    const { cli, fails, mine, get } = h;
    const address = await h.wallets('alice', 'bob', 'carol');
    assert.match(await fails('alice', 'wallet', 'new'), /refusing to overwrite/);

    h.age(); // heights 1 to 10
    mine(address.alice);
    mine(address.alice); // height 12: each block credited her 256 hashes and 256 stash
    let out = await cli('alice', 'balance');
    assert.match(out, row('hashes', EH(512)));
    assert.match(out, row('stash', STASH(512)));
    assert.match(await cli('alice', 'status'), new RegExp(`next block\\s+difficulty \\S+ reward ${esc(EH(256))} and ${esc(STASH(256))}`));
    assert.match(await cli('alice', 'status'), row('stash', `${STASH(12 * 256)} in existence`));
    assert.equal((await get('/status')).nextBlock.stash, '256');
    assert.equal((await get('/block/12')).stash, '256');

    assert.match(await cli('alice', 'send', address.carol, eh(300)), said(`sent ${EH(300)}`));
    assert.match(await fails('alice', 'send', address.bob, eh(12), '--asset', 'stash'), /stash cannot be sent/);
    assert.match(await cli('alice', 'send', address.bob, eh(12), '--fee', eh(2)), said(`sent ${EH(12)}`));
    assert.equal((await get('/mempool')).length, 2);
    mine(); // height 13
    assert.match(await cli('carol', 'balance'), row('hashes', EH(300)));
    assert.match(await cli('alice', 'balance', address.bob), row('hashes', EH(12)));
    out = await cli('alice', 'balance');
    assert.match(out, row('hashes', EH(198)));
    assert.match(out, row('stash', STASH(512)));

    // --- The competition: enter a proposal and back it.
    const terms = ['--raise', eh(200), '--price', '2', '--pay', `${address.bob}:${eh(150)}`, '--burn', eh(50)];
    assert.match(await fails('alice', 'propose', ...terms), said(`--backing N (at least ${EH(1)} right now)`));
    assert.match(await fails('alice', 'propose', '--raise', eh(200), '--price', '2', '--pay', `${address.bob}:${eh(150)}`, '--backing', eh(20)), /whole raise/);
    out = await cli('alice', 'propose', ...terms, '--backing', eh(20));
    assert.match(out, said(`raise ${EH(200)} by minting ${STASH(100)}, backed with ${EH(20)}`));
    assert.match(await fails('carol', 'back', '1', '--hashes', eh(5)), /no such proposal/); // not mined yet
    mine(); // height 14: proposal 1 is in the running and leads
    out = await cli('alice', 'proposals');
    assert.match(out, /nothing is under consideration/);
    assert.match(out, /proposal 1: competing/);
    assert.match(out, /at 2 hashes per stash/);
    assert.match(out, said(`backed with ${EH(20)}, leading since block 14, for 0 seconds`));
    assert.match(out, /the leader is taken up after leading for 1 minute, once nothing else is under consideration/);
    // The periods are lengths of time, and the node says how long each is and how much of it has passed.
    let governance = (await get('/status')).governance;
    assert.deepEqual([governance.leadPeriod, governance.leadSeconds, governance.stabilityWindow, governance.windowSeconds, governance.longestGap], [1, 60, 2, 120, 600]);
    assert.deepEqual(governance.leader, { proposal: 1, backing: '20', since: 14, ledFor: 0 });
    assert.match(await cli('alice', 'status'), said(`proposal 1 leads with ${EH(20)} since block 14, for 0 seconds`));
    out = await cli('alice', 'balance');
    assert.match(out, row('hashes', EH(178)));
    assert.match(out, said(`backing proposal 1: ${EH(20)}`));
    assert.match(await fails('carol', 'bid', '1', 'mint', '--stash', eh(1)), /still competing for consideration/);
    assert.match(await cli('carol', 'back', '1', '--hashes', eh(30)), said(`backed proposal 1 with ${EH(30)} more`));

    mine(); // height 15: it has led for one block time, so it is taken under consideration: 50 of backing, and what is in the buyback
    out = await cli('alice', 'proposals');
    assert.match(out, /proposal 1: under consideration/);
    // A 2-hash transaction fee was split earlier: 1 to the miner, 1 to the buyback, which now bids for this proposal.
    assert.match(out, said(`buyback ${EH(51)} (${EH(1)} of it collected before this proposal): bids for ${STASH(25)} in both auctions; what it buys is burned, and so is what it does not spend`));
    assert.match(out, /non-mint is leading since block 15, for 0 seconds; locks in after 2 minutes more unless it flips/); // the buyback bids, nobody offers
    let leading = await get('/proposal/1');
    assert.deepEqual([leading.leader, leading.leaderSince, leading.heldFor, leading.locksInAfter], ['nonmint', 15, 0, 120]);
    assert.match(out, /no proposals are competing/);
    assert.match(await fails('carol', 'back', '1', '--hashes', eh(1)), /under consideration; this needs a proposal that is competing/);

    // --- The two auctions.
    assert.match(await cli('carol', 'bid', '1', 'mint', '--hashes', eh(200)), said(`bid for ${STASH(100)}`));
    assert.match(await cli('alice', 'offer', '1', 'nonmint', '--stash', eh(30)), said(`offered ${STASH(30)}`));
    assert.match(await fails('bob', 'bid', '1', 'mint', '--stash', eh(50)), /not enough hashes/);
    mine(); // height 16: holders offer more into non-mint than is bid there, so mint leads
    out = await cli('alice', 'proposal', '1');
    assert.match(out, /mint is leading since block 16, for 0 seconds; locks in after 2 minutes more unless it flips/);
    assert.match(out, row('mint auction', `${STASH(125)} bid for ${STASH(100)} on sale`));
    assert.match(out, row('non-mint auction', `${STASH(25)} bid for ${STASH(30)} offered: not filled`));
    assert.match(out, row(`backer ${address.alice}`, EH(20)));
    assert.match(out, row(`backer ${address.carol}`, EH(30)));
    assert.match(out, new RegExp(`bid\\s+mint\\s+${address.carol}\\s+${esc(STASH(100))}`));
    assert.match(out, new RegExp(`offer\\s+nonmint\\s+${address.alice}\\s+${esc(STASH(30))}`));
    out = await cli('carol', 'balance');
    assert.match(out, row('hashes', EH(70)));
    assert.match(out, said(`locked in proposal 1: ${EH(200)}, ${STASH(0)}`));
    mine(); // height 17: a block time has passed
    assert.match(await cli('alice', 'proposal', '1'), /mint is leading since block 16, for 1 minute; locks in after 1 minute more unless it flips/);
    leading = await get('/proposal/1');
    assert.deepEqual([leading.leader, leading.leaderSince, leading.heldFor, leading.locksInAfter], ['mint', 16, 60, 60]);
    mine(); // height 18: mint has led for two block times, and locks in

    // Bids for 125 stash (carol 100, the buyback 25) with 100 fresh on sale: carol gets 80,
    // the buyback's 20 are burned. The raise of 200 is paid 160 by carol and 40 by the buyback.
    const proposal = await get('/proposal/1');
    assert.equal(proposal.status, 'minted');
    assert.equal(proposal.result.stashMinted, '100');
    assert.equal(proposal.result.stashBurned, '20');
    assert.equal(proposal.result.buybackSpent, '40');
    assert.equal(proposal.result.buybackBurned, '11'); // everything the buyback did not spend, the hash collected before included
    assert.deepEqual(proposal.result.allocations, [{ address: address.carol, stash: '80' }]);
    const carol = await get(`/account/${address.carol}`);
    assert.deepEqual({ hashes: carol.hashes, stash: carol.stash, locked: carol.locked }, { hashes: '110', stash: '80', locked: [] });
    assert.equal((await get(`/account/${address.bob}`)).hashes, '162'); // his 12, and 150 paid by the instruction
    const alice = await get(`/account/${address.alice}`);
    assert.deepEqual({ hashes: alice.hashes, stash: alice.stash }, { hashes: '178', stash: '512' });
    let status = await get('/status');
    assert.equal(status.height, 18);
    assert.equal(status.hashes.burned, '61'); // 50 by the instruction, 11 of unused fee
    assert.equal(status.stash.supply, '4688'); // 256 for each of the 18 blocks, + 100 minted - 20 burned
    assert.equal(status.hashes.minted, String(18 * 256));
    assert.deepEqual(status.minimums, { fee: '0', backing: '1' });
    assert.match(await fails('carol', 'bid', '1', 'mint', '--stash', eh(1)), /closed \(minted\)/);
    out = await cli('alice', 'status');
    assert.match(out, /governance\s+nothing under consideration, 0 competing/);
    out = await cli('alice', 'proposals', '--all');
    assert.match(out, /proposal 1: minted/);
    assert.match(out, said(`${STASH(100)} sold, ${STASH(100)} minted, ${STASH(20)} bought by the buyback and burned`));

    // --- The next round: two proposals compete, the better-backed one is taken up, the other is refunded.
    await cli('bob', 'propose', '--raise', eh(20), '--price', '1', '--burn', eh(20), '--backing', eh(10));
    mine(); // height 19: proposal 2 leads
    await cli('carol', 'propose', '--raise', eh(20), '--price', '1', '--burn', eh(20), '--backing', eh(40));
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

    // Restarting the node from its data directory restores everything, history included.
    const before = digest(h.node.chain.state);
    await h.restart();
    assert.equal(h.node.chain.tip.height, 21);
    assert.equal(digest(h.node.chain.state), before);
    assert.match(await cli('carol', 'balance'), row('stash', STASH(80)));
    out = await cli('alice', 'proposals', '--all');
    assert.match(out, /proposal 3: under consideration/);
    assert.match(out, /proposal 1: minted/);
    status = await get('/status');
    assert.equal(status.governance.underConsideration, 3);

    await assert.rejects(run(process.execPath, [CLI, 'status', '--api', 'http://127.0.0.1:1'], { timeout: 20000 }), /cannot reach a node/);
  });
});

test('the command line refuses what it cannot make sense of, and checks for itself what a node tells it', async () => {
  // Reward is 256 hashes: at least 4 per transaction.
  await withNode(scaled({ ...BASE, minFee: 4n }), async (h) => {
    const { cli, fails, mine, get } = h;
    const address = await h.wallets('alice', 'bob');
    mine(address.alice);
    mine(address.alice); // 512 hashes

    // --- What was typed. A word or an option that would be left out of what gets signed is refused.
    assert.match(await fails('alice', 'send', address.bob, eh(1), '000'), /"000" is one word too many for "send"/);
    assert.match(await fails('alice', 'send', address.bob, '0,5'), /invalid amount: 0,5/);
    assert.match(await fails('alice', 'send', address.bob, '1.5M'), /invalid amount: 1\.5M/);
    assert.match(await fails('alice', 'send', address.bob, eh(5), '--memo', 'ab'.repeat(32)), /"send" has no option --memo/);
    assert.match(await fails('alice', 'send', address.bob, eh(5), '--fee', eh(4), '--fee', eh(400)), /--fee is given more than once/);
    assert.match(await fails('alice', 'bid', '1', 'mint', '--stash', eh(5), '--hashes', eh(9)), /not both/);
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
    fs.writeFileSync(h.wallet('alice'), JSON.stringify({ ...file, address: address.bob }));
    assert.match(await fails('alice', 'send', address.bob, eh(5)), /does not agree with itself/);
    assert.match(await fails('alice', 'address'), /does not agree with itself/);
    fs.writeFileSync(h.wallet('alice'), JSON.stringify({ ...file, publicKey: '00'.repeat(32) }));
    assert.match(await fails('alice', 'address'), /states another public key/);
    fs.writeFileSync(h.wallet('alice'), '{"seed":"abcd"}');
    assert.match(await fails('alice', 'address'), /is not a wallet file/);
    fs.writeFileSync(h.wallet('alice'), JSON.stringify(file));
    assert.equal((await cli('alice', 'address')).trim(), address.alice);

    // --- A node that claims a minimum fee big enough to empty the account. The command
    // line works the minimum out for itself: 4, and it pays that as with any node.
    let liar = await lyingNode(h.api(), { '/status': (s) => ({ ...s, minimums: { ...s.minimums, fee: '250' } }) });
    try {
      assert.match(await h.cliAt(liar.url, 'alice', 'send', address.bob, eh(100)), said(`fee ${EH(4)}`));
    } finally {
      await liar.close();
    }
    mine();
    assert.equal((await get(`/account/${address.alice}`)).hashes, String(512 - 100 - 4));
    assert.equal((await get(`/account/${address.bob}`)).hashes, '100');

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
      assert.match(await h.cliAt(liar.url, 'alice', 'send', address.bob, eh(1), '--fee', eh(4)), said(`sent ${EH(1)}`));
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
    for (const bad of ['/blocks?limit=abc', '/blocks?limit=-1', '/blocks?limit=1e3', '/blocks?before=0x10', '/proposals?status=all&before=1e308', '/proposals?limit=', '/proposals?status=open&before=abc', '/proposals?status=competing&before=-1']) assert.equal(await ask(bad), 400, bad);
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
  // Reward is 256 hashes: at least 4 per transaction, and 32 of backing for a new proposal.
  await withNode(scaled({ ...BASE, minFee: 4n, minBackingDivisor: 8 }), async (h) => {
    const { cli, fails, mine, get } = h;
    const address = await h.wallets('alice', 'bob');
    h.age();
    mine(address.alice);
    mine(address.alice); // 512 hashes
    assert.match(await cli('alice', 'status'), row('minimums', `fee ${EH(4)} per transaction, backing ${EH(32)} for a new proposal`));

    let out = await cli('alice', 'send', address.bob, eh(100));
    assert.match(out, said(`fee ${EH(4)}`)); // the minimum
    mine();
    assert.equal((await get(`/account/${address.alice}`)).hashes, String(512 - 100 - 4));

    assert.match(await fails('alice', 'send', address.bob, eh(1), '--fee', eh(3)), said(`fee is below the minimum of ${EH(4)}`));
    assert.match(await cli('alice', 'send', address.bob, eh(1), '--fee', eh(4)), said(`fee ${EH(4)}`));

    const terms = ['propose', '--raise', eh(50), '--price', '1', '--burn', eh(50)];
    assert.match(await fails('alice', ...terms), said(`--backing N (at least ${EH(32)} right now)`));
    assert.match(await fails('alice', ...terms, '--backing', eh(31)), said(`backed with at least ${EH(32)}`));
    out = await cli('alice', ...terms, '--backing', eh(40));
    assert.match(out, said(`fee ${EH(4)}`));
    assert.match(out, said(`backed with ${EH(40)}`));
    mine();
    out = await cli('alice', 'balance');
    assert.match(out, said(`backing proposal 1: ${EH(40)}`));
    assert.equal((await get(`/account/${address.alice}`)).hashes, String(512 - 100 - 4 - 1 - 4 - 40 - 4));
    mine(); // taken under consideration
    assert.equal((await get('/proposal/1')).status, 'open');
    assert.match(await cli('bob', 'bid', '1', 'mint', '--stash', eh(10)), said(`fee ${EH(4)}`));

    // Paying into the buyback: the whole amount goes there, with a memo if you want one.
    const memo = 'ab'.repeat(32);
    const buybackBefore = BigInt((await get('/status')).buyback);
    out = await cli('alice', 'buyback', eh(50), '--memo', memo);
    assert.match(out, new RegExp(`paid ${esc(EH(50))} into the buyback, with memo (ab){32}`));
    mine(); // this block carries bob's bid as well
    assert.equal(BigInt((await get('/status')).buyback), buybackBefore + 50n + 2n + 2n); // the 50, and half of each of the two fees
    const paid = (await get('/block/latest')).txs.find((tx) => tx.type === 'buyback');
    assert.deepEqual({ amount: paid.amount, memo: paid.memo, from: paid.from }, { amount: '50', memo, from: address.alice });
    assert.match(await cli('alice', 'block'), said(`buyback from ${address.alice}: ${EH(50)} into the buyback, memo ${memo}`));
    // Without a memo, and with one of the wrong size.
    assert.match(await cli('alice', 'buyback', eh(5)), said(`paid ${EH(5)} into the buyback\n`));
    mine();
    assert.equal((await get('/block/latest')).txs[0].memo, null);
    assert.match(await fails('alice', 'buyback', eh(5), '--memo', 'abcd'), /exactly 32 bytes/);
    assert.match(await fails('alice', 'buyback'), /usage: buyback AMOUNT/);
  });
});

test('rent, the buyback and a parameter step through the CLI and API', async () => {
  // Reward is 256 hashes: rent is 4 per account per block, and the minimum fee is 2.
  await withNode(scaled({ ...BASE, rentDivisor: 64, minFee: 2n }), async (h) => {
    const { cli, fails, mine, get } = h;
    const address = await h.wallets('alice', 'bob');
    h.age(); // heights 1 to 10. The pool's account is there from block 1 and pays rent like any other.
    mine(address.alice);
    mine(address.alice); // height 12. alice paid 4 for this block and holds 508 hashes and 512 stash.
    let out = await cli('alice', 'balance');
    assert.match(out, row('hashes', EH(508)));
    assert.match(out, row('rent', `${EH(4)} per block: covered for 127 more blocks at this rate, then the account stays for its stash and owes its rent`));
    out = await cli('alice', 'status');
    assert.match(out, row('rent', `${EH(4)} per account per block, 2 account(s)`)); // the pool that mined the first ten blocks, and alice
    assert.match(out, /fee split\s+miners 1 : 1 buyback \(50% \/ 50% of every transaction fee\)/);
    assert.match(out, row('buyback', `${EH(48)} of fees and rent`)); // the pool's rent for blocks 2 to 12, and alice's for block 12
    assert.doesNotMatch(out, /changed/);

    // An address that holds nothing has no account to send from. And stash cannot be sent at all.
    assert.match(await fails('bob', 'send', address.alice, eh(1)), /holds nothing on this chain/);
    assert.match(await fails('alice', 'send', address.bob, eh(10), '--asset', 'stash'), /stash cannot be sent/);
    assert.match(await cli('alice', 'send', address.bob, eh(11)), said(`sent ${EH(11)}`));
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
    // and the stash a block credits its miner.
    const terms = ['propose', '--raise', eh(100), '--price', '1', '--burn', eh(100), '--backing', eh(20)];
    assert.match(await fails('alice', ...terms, '--up', 'speed'), /--up takes one of: rent, fee, backing, lead, window, miners, stash, blocktime, blocksize/);
    assert.match(await fails('alice', ...terms, '--up', 'rent', '--halve', 'rent'), /can change "rent" only once/);
    out = await cli('alice', ...terms, '--halve', 'rent', '--up', 'window', '--up', 'miners', '--halve', 'stash');
    assert.match(out, /if its mint locks in it will also: raise the stability window by half, raise the miners' part of fees by half, halve the rent, halve the miners' stash per block/);
    mine(); // 17: it competes and leads
    assert.match(await cli('alice', 'proposals'), said(`instruction: burn ${EH(100)}; raise the stability window by half; raise the miners' part of fees by half; halve the rent; halve the miners' stash per block`));
    const buybackBefore = BigInt((await get('/status')).buyback);
    assert.ok(buybackBefore > 0n);
    mine(); // 18: taken up, and the buyback with it
    const open = await get('/proposal/1');
    assert.equal(open.status, 'open');
    assert.ok(BigInt(open.collected) > buybackBefore); // everything in the buyback, this block's rent included
    assert.equal(BigInt(open.buyback), 20n + BigInt(open.collected)); // the backing has joined what was collected
    assert.equal(open.buybackBidsFor, open.buyback); // at 1 hash per stash
    assert.equal((await get('/status')).buyback, '0');
    assert.match(await cli('alice', 'proposal', '1'), said(`buyback ${EH(open.buyback)} (${EH(open.collected)} of it collected before this proposal): bids for ${STASH(open.buybackBidsFor)} in both auctions`));

    // Holders offer more into non-mint than the buyback bids for there, and the mint is covered.
    await cli('alice', 'offer', '1', 'nonmint', '--stash', eh(BigInt(open.buybackBidsFor) + 1n));
    await cli('alice', 'bid', '1', 'mint', '--stash', eh(100));
    mine(); // 19: mint leads
    assert.match(await cli('alice', 'proposal', '1'), /mint is leading since block 19, for 0 seconds; locks in after 2 minutes more unless it flips/);
    mine();
    mine(); // 21: the mint locks in, and the steps with it
    const done = await get('/proposal/1');
    assert.equal(done.status, 'minted');
    assert.deepEqual(done.result.steps, [
      { param: 'window', direction: 'up', applied: true },
      { param: 'miners', direction: 'up', applied: true },
      { param: 'rent', direction: 'halve', applied: true },
      { param: 'stash', direction: 'halve', applied: true },
    ]);
    // Every hash of the buyback either bought stash, which was burned, or was burned itself. Nothing was left for the next one.
    assert.ok(BigInt(done.result.buybackSpent) > 0n && BigInt(done.result.stashBurned) > 0n);
    assert.equal(BigInt(done.result.buybackSpent) + BigInt(done.result.buybackBurned), BigInt(open.buyback));
    const status = await get('/status');
    assert.equal(status.rent.perBlock, '2');
    assert.equal(status.governance.stabilityWindow, 3);
    const none = { up: 0, halve: 0 };
    assert.deepEqual(status.steps, { rent: { up: 0, halve: 1 }, fee: none, backing: none, lead: none, window: { up: 1, halve: 0 }, miners: { up: 1, halve: 0 }, stash: { up: 0, halve: 1 }, blocktime: none, blocksize: none });
    assert.equal(status.nextBlock.blockTime, 60);
    assert.equal(status.nextBlock.maxBytes, 100000);
    // The block the step locked in at still credited the whole 256; the next one credits half.
    assert.equal((await get('/block/21')).stash, '256');
    assert.equal(status.nextBlock.stash, '128');
    assert.equal(status.nextBlock.reward, '256');
    assert.deepEqual(status.feeSplit, { miners: '3', buyback: '2' });
    out = await cli('alice', 'status');
    assert.match(out, row('rent', `${EH(2)} per account per block`));
    assert.match(out, /lead period 1 minute, stability window 3 minutes \(1 and 3 block times\)\n\s+both are counted while blocks come: a stop of any length counts as 10 minutes/);
    assert.match(out, /blocks\s+one every 60 seconds is the aim; each may have up to 100000 \(100k\) bytes/);
    assert.match(out, /fee split\s+miners 3 : 2 buyback \(60% \/ 40% of every transaction fee\)/);
    assert.match(out, /changed\s+rent x0\.5, stability window x1\.5, miners' part of fees x1\.5, miners' stash per block x0\.5 \(by proposals/);
    out = await cli('alice', 'proposal', '1');
    assert.match(out, /raise the stability window by half: done/);
    assert.match(out, /raise the miners' part of fees by half: done/);
    assert.match(out, /halve the rent: done/);
    assert.match(out, /halve the miners' stash per block: done/);

    // From here on three fifths of a fee go to whoever mines the block: 3 of the 6 alice pays.
    const buybackNow = BigInt(status.buyback);
    assert.match(await cli('alice', 'send', address.bob, eh(50), '--fee', eh(6)), said(`fee ${EH(6)}`));
    mine(address.bob); // 22
    assert.equal((await get('/block/22')).fees, '3');
    assert.equal((await get('/block/22')).stash, '128');
    assert.equal((await get(`/account/${address.bob}`)).stash, '128');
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
    assert.match(await fails('alice', 'send', address.bob, eh(1)), said(`not enough hashes: the account owes ${EH(5)} of rent`));
    // Bob sends her 40. Five of them pay what she owes by then, and the rest are hers.
    await cli('bob', 'send', address.alice, eh(40));
    mine(); // 27
    owing = await get(`/account/${address.alice}`);
    assert.deepEqual({ hashes: owing.hashes, owed: owing.rentOwed, stash: owing.stash }, { hashes: '35', owed: '0', stash: alice.stash });
    assert.equal((await get('/status')).rent.owing, 0);

    // Forced liquidation. Alice runs out of hashes again, and owes rent when bob's proposal is taken up.
    await cli('alice', 'send', address.bob, eh(28), '--fee', eh(2)); // 35 - 2 of rent - 28 - 2 leaves 3
    mine(); // 28: 3 left
    mine(); // 29: 1 left
    mine(); // 30: she is 1 short
    await cli('bob', 'propose', '--raise', eh(100), '--price', '1', '--burn', eh(100), '--backing', eh(20));
    mine(); // 31: she owes 3. The proposal competes and leads.
    mine(); // 32: she owes 5. The proposal is taken up, and 5 of her stash, at 1 hash each, are offered to cover it.
    const second = (await get('/status')).governance.underConsideration;
    let sale = await get(`/proposal/${second}`);
    assert.equal(sale.nonmintAuction.offeredByHolders, '5');
    assert.equal(sale.mintAuction.offeredByHolders, '5');
    assert.equal(sale.leader, 'nonmint'); // the fee covers them
    owing = await get(`/account/${address.alice}`);
    assert.equal(owing.rentOwed, '5');
    assert.equal(BigInt(owing.stash), BigInt(alice.stash) - 5n);
    assert.deepEqual(owing.locked.map((l) => [l.proposal, l.stash, l.offers.mint, l.offers.nonmint]), [[second, '5', '5', '5']]);
    assert.match(await cli('alice', 'balance'), said(`locked in proposal ${second}: ${EH(0)}, ${STASH(5)}`));
    for (let i = 0; i < 4; i++) mine(); // 36. Non-mint locked in at 35, under the window of 3 block times: the fee bought her 5 stash and burned it.
    sale = await get(`/proposal/${second}`);
    assert.equal(sale.status, 'rejected');
    assert.equal(sale.result.stashBurned, '5');
    // The 5 hashes paid what she owed when the proposal was taken up. Four blocks at 2 each have passed since.
    owing = await get(`/account/${address.alice}`);
    assert.deepEqual({ hashes: owing.hashes, owed: owing.rentOwed, stash: owing.stash }, { hashes: '0', owed: '8', stash: String(BigInt(alice.stash) - 5n) });

    // And all of it survives a restart.
    const before = digest(h.node.chain.state);
    await h.restart();
    assert.equal(digest(h.node.chain.state), before);
    assert.equal((await get('/status')).rent.perBlock, '2');
  });
});

test('the command line pays the minimum fee unasked, also after a proposal has raised it, but not one that has run away', async () => {
  // The minimum fee is as much as a whole block reward here: 256 hashes a transaction.
  const params = scaled({ ...BASE, minFee: 256n });
  // Up to ten times what the chain started with is paid without a word. Beyond that the
  // command line names the fee and waits to be told.
  assert.equal(unaskedFee(2560n, params), 2560n);
  assert.throws(() => unaskedFee(2561n, params), new RegExp(`works out at ${esc(EH(2561))}, more than ten times what the chain started with[\\s\\S]*--fee ${esc(eh(2561))}`));
  await withNode(params, async (h) => {
    const { cli, fails, mine, get } = h;
    const address = await h.wallets('alice', 'bob');
    for (let i = 0; i < 40; i++) mine(address.alice); // 10,240 hashes and as much stash
    // However large against the block reward, the command line pays it unasked.
    assert.match(await cli('alice', 'send', address.bob, eh(1)), said(`fee ${EH(256)}`));
    mine();

    // A proposal that raises the minimum fee by half is entered, taken up, and wins its mint.
    const memo = Buffer.from('raise the fee'.padEnd(32, '\0')).toString('hex');
    assert.match(await fails('alice', 'propose', '--raise', eh(10), '--price', '1', '--burn', eh(10), '--backing', eh(20), '--memo', 'abcd'), /--memo takes exactly 32 bytes/);
    assert.match(await cli('alice', 'propose', '--raise', eh(10), '--price', '1', '--burn', eh(10), '--backing', eh(20), '--up', 'fee', '--memo', memo), new RegExp(`with memo ${memo}`));
    mine(); // it leads
    mine(); // and is taken up
    const p = await get('/proposal/1');
    assert.equal(p.status, 'open');
    // The memo is with the proposal wherever it is shown, and in the block that carried it.
    assert.equal(p.memo, memo);
    assert.match(await cli('alice', 'proposal', '1'), new RegExp(`memo ${memo}`));
    assert.equal((await get(`/block/${p.created}`)).txs.find((tx) => tx.type === 'propose').memo, memo);
    // Its fee covers the mint by itself. Alice offers more into non-mint than the fee bids for there, so mint leads.
    await cli('alice', 'offer', '1', 'nonmint', '--stash', eh(BigInt(p.buybackBidsFor) + 1n));
    mine();
    mine();
    mine();
    assert.equal((await get('/proposal/1')).status, 'minted');
    assert.equal((await get('/status')).minimums.fee, '384'); // half as much again: an amount has no ceiling of its own

    // The command line works the new minimum out from the latest block, and pays it.
    assert.match(await cli('alice', 'send', address.bob, eh(1)), said(`fee ${EH(384)}`));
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
    const totals = { height, clock: 0, minted: 0n, burned: 0n, stashSupply: 0n, nextProposalId: 1, lead: null, rentTotal: 0n, buyback: 0n, steps: Object.fromEntries(STEP_PARAMS.map((name) => [name, steps[name] ?? none])) };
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
