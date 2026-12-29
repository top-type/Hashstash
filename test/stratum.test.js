// The Stratum server, exercised over real TCP by a miner client and by raw protocol messages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { getPublicParams } from '../src/params.js';
import { scaled } from '../test-support/scaled.js';
import { BlockError, Chain } from '../src/chain.js';
import { StratumServer, swapWords } from '../src/stratum.js';
import { StratumMiner, parseNotify, headerFromJob } from '../src/miner.js';
import { mineBlock } from '../src/mining.js';
import { parseBlock } from '../src/block.js';
import { parseCoinbase } from '../src/coinbase.js';
import { hashHeader, meetsTarget, difficulty, shareTarget, displayHash, DIFF1_TARGET, work, bitsToTarget, parentLink } from '../src/pow.js';
import { audit } from '../src/consensus.js';
import { signTx } from '../src/tx.js';
import { keyFromSeed, seedFromPassphrase, encodeAddress } from '../src/keys.js';
import { toHex, fromHex } from '../src/util.js';

// 256 hashes a block. No minimum fee: that is so much a byte, and a transfer would cost a whole block here.
const EASY = scaled({ initialBits: 0x2000ffff, targetSpacing: 60, asertHalflife: 600, minFee: 0n });
// Blocks need ~65 thousand hashes, shares only ~64: lets a test tell shares and blocks apart.
const MEDIUM = scaled({ initialBits: 0x1f00ffff, targetSpacing: 60, asertHalflife: 600 });
const LOW_SHARE_DIFFICULTY = Number(DIFF1_TARGET) / 2 ** 250;
const key = (name) => keyFromSeed(seedFromPassphrase(`seed:${name}`));
const address = (name, params = EASY) => encodeAddress(params.hrp, key(name).id);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition, ms = 20000, what = 'condition') {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** Minimal line-based JSON client for poking the server with exact messages. */
function rawClient(port) {
  const socket = net.connect({ port, host: '127.0.0.1' });
  socket.setEncoding('utf8');
  let buffer = '';
  let nextId = 1;
  const waiting = new Map();
  const notes = [];
  const state = { closed: false };
  socket.on('error', () => {});
  socket.on('close', () => {
    state.closed = true;
  });
  socket.on('data', (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      if (message.id !== null && waiting.has(message.id)) {
        waiting.get(message.id)(message);
        waiting.delete(message.id);
      } else notes.push(message);
    }
  });
  return {
    notes,
    state,
    call(method, params) {
      const id = nextId++;
      return new Promise((resolve) => {
        waiting.set(id, resolve);
        socket.write(`${JSON.stringify({ id, method, params })}\n`);
      });
    },
    /** Removes and returns the next notification with this method. */
    async next(method) {
      let found = -1;
      await until(() => (found = notes.findIndex((m) => m.method === method)) >= 0, 5000, method);
      return notes.splice(found, 1)[0];
    },
    /** Subscribes and authorizes; returns the extranonce1 the server assigned. */
    async login(user, password = 'x') {
      const subscribed = await this.call('mining.subscribe', ['test-miner/1.0']);
      const authorized = await this.call('mining.authorize', [user, password]);
      assert.equal(authorized.result, true);
      return fromHex(subscribed.result[1]);
    },
    close() {
      socket.destroy();
    },
  };
}

/** Finds a nonce whose hash is a share but not a block, and one that is not even a share. */
function findNonces(job, extranonce1, extranonce2, target, blockTarget) {
  const header = headerFromJob(job, extranonce1, extranonce2);
  let share = -1;
  let miss = -1;
  for (let nonce = 0; share < 0 || miss < 0; nonce++) {
    header.writeUInt32LE(nonce, 76);
    const hash = hashHeader(header);
    if (meetsTarget(hash, target) && !meetsTarget(hash, blockTarget)) share = share < 0 ? nonce : share;
    else if (!meetsTarget(hash, target)) miss = miss < 0 ? nonce : miss;
  }
  return { share, miss };
}

test('the documented Stratum example job assembles into a difficulty-1 share', () => {
  const job = parseNotify([
    'bf',
    '4d16b6f85af6e2198f44ae2a6de67f78487ae5611b77c6c0440b921e00000000',
    '01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff20020862062f503253482f04b8864e5008',
    '072f736c7573682f000000000100f2052a010000001976a914d23fcdf86f7e756a64a7a9688ef9903327048ed988ac00000000',
    [],
    '00000002',
    '1c2ac4af',
    '504e86b9',
    false,
  ]);
  const header = headerFromJob(job, fromHex('08000002'), fromHex('00000001'), { ntime: fromHex('504e86ed') });
  header.writeUInt32LE(parseInt('b2957c02', 16), 76);
  assert.ok(meetsTarget(hashHeader(header), DIFF1_TARGET), displayHash(hashHeader(header)));
});

test('a Stratum miner mines blocks and is paid at its address', async () => {
  const chain = new Chain({ params: EASY });
  const server = new StratumServer({ chain });
  const port = await server.listen();
  const miner = new StratumMiner({ port, address: address('rig'), worker: 'rig1', batch: 200 });
  const shares = [];
  miner.on('share', (s) => shares.push(s));
  try {
    await miner.connect();
    // Twelve blocks, and the miner hearing back about each: the answer to the last share
    // arrives a moment after the block is in the chain.
    await until(() => chain.tip.height >= 12 && shares.filter((s) => s.accepted).length >= 12, 20000, '12 blocks');
    const summary = server.miningStats(key('rig').id);
    assert.ok(summary.accepted >= chain.tip.height);
    assert.equal(summary.accepted, server.stats.shares);
    assert.ok(summary.hashrate > 0);
  } finally {
    miner.stop();
    await server.close();
  }
  audit(chain.state);
  const account = chain.state.account(toHex(key('rig').id));
  assert.equal(account.hashes, chain.state.minted);
  assert.equal(account.stash, 0n);
  assert.equal(chain.state.stashSupply, 0n);
  assert.ok(chain.state.minted >= 12n * 256n);
  assert.equal(server.stats.blocks, chain.tip.height);
  assert.ok(shares.filter((s) => s.accepted).length >= 12);
  // Anything not accepted can only be work on a block that had just been replaced.
  for (const s of shares.filter((x) => !x.accepted)) assert.equal(s.error[0], 21);

  let supply = 0n;
  for (let h = 1; h <= chain.tip.height; h++) {
    const block = parseBlock(chain.rawBlock(h));
    const coinbase = parseCoinbase(block.coinbase);
    assert.equal(coinbase.height, h);
    assert.equal(toHex(coinbase.minerId), toHex(key('rig').id));
    assert.equal(toHex(coinbase.extranonce.subarray(0, 4)), toHex(miner.extranonce1));
    assert.match(coinbase.tag.toString(), /^\/hashstash\/#[0-9a-f]+$/);
    assert.equal(block.header.version, 0x20000000 | 60); // the low bits state the block time: a minute here
    supply += work(bitsToTarget(block.header.bits));
  }
  assert.equal(chain.state.minted, supply);

  // Every mined block carries the root of the state it produces: replay and compare.
  const replay = new Chain({ params: EASY });
  for (let h = 1; h <= chain.tip.height; h++) {
    const raw = chain.rawBlock(h);
    replay.addBlock(raw);
    assert.equal(toHex(parseCoinbase(parseBlock(raw).coinbase).stateRoot), toHex(replay.stateRoot), `block ${h}`);
    audit(replay.state);
  }
  assert.equal(toHex(replay.stateRoot), toHex(chain.stateRoot));
});

test('version rolling (ASICBoost) is negotiated and rolled versions are accepted', async () => {
  const chain = new Chain({ params: EASY });
  const server = new StratumServer({ chain });
  const port = await server.listen();
  const miner = new StratumMiner({ port, address: address('rig'), versionRolling: true, batch: 200 });
  try {
    await miner.connect();
    assert.equal(miner.versionMask, 0x1fffe000);
    await until(() => chain.tip.height >= 6, 20000, '6 blocks');
    assert.equal(server.miners()[0].versionRolling, true);
  } finally {
    miner.stop();
    await server.close();
  }
  let rolled = 0;
  for (let h = 1; h <= chain.tip.height; h++) {
    const { version } = parseBlock(chain.rawBlock(h)).header;
    assert.equal(version & ~0x1fffe000, 0x20000000 | 60); // rolling leaves the stated block time alone
    if (version & 0x1fffe000) rolled += 1;
  }
  assert.ok(rolled > 0, 'expected at least one block with rolled version bits');
});

test('a proxy that never asks for version rolling can still pass on the rolled version bits of the rig behind it', async () => {
  const chain = new Chain({ params: MEDIUM });
  const server = new StratumServer({ chain, startDifficulty: LOW_SHARE_DIFFICULTY, minDifficulty: 1e-12, shareSeconds: 1e9 });
  const port = await server.listen();
  const plain = rawClient(port);
  const asked = rawClient(port);
  try {
    const user = address('rig', MEDIUM);
    const en2 = Buffer.alloc(8, 7);
    /** A share for this job whose header carries `bits` in its version, as [params, accepted?]. */
    const rolledShare = (job, extranonce1, bits) => {
      const version = Buffer.alloc(4);
      version.writeUInt32BE((job.version.readUInt32BE() | bits) >>> 0);
      const header = headerFromJob(job, extranonce1, en2, { version });
      const target = shareTarget(LOW_SHARE_DIFFICULTY);
      let nonce = 0;
      for (; ; nonce++) {
        header.writeUInt32LE(nonce, 76);
        const hash = hashHeader(header);
        if (meetsTarget(hash, target) && !meetsTarget(hash, chain.template().target)) break;
      }
      return [user, job.id, en2.toString('hex'), job.ntime.toString('hex'), nonce.toString(16).padStart(8, '0'), bits.toString(16).padStart(8, '0')];
    };

    // No mining.configure at all: bits inside the chain's mask are taken, others are not.
    const en1 = await plain.login(user);
    const job = parseNotify((await plain.next('mining.notify')).params);
    assert.equal((await plain.call('mining.submit', rolledShare(job, en1, 0x00a04000))).result, true);
    assert.equal((await plain.call('mining.submit', rolledShare(job, en1, 0x00000004))).error[0], 20);
    assert.equal(server.miners()[0].shares, 1);

    // A miner that did negotiate is held to the mask it was given.
    const configured = await asked.call('mining.configure', [['version-rolling'], { 'version-rolling.mask': '00006000' }]);
    assert.equal(configured.result['version-rolling.mask'], '00006000');
    const en1b = await asked.login(user);
    const jobB = parseNotify((await asked.next('mining.notify')).params);
    assert.equal((await asked.call('mining.submit', rolledShare(jobB, en1b, 0x00004000))).result, true);
    assert.equal((await asked.call('mining.submit', rolledShare(jobB, en1b, 0x00a04000))).error[0], 20);
  } finally {
    plain.close();
    asked.close();
    await server.close();
  }
});

test('what a miner says about itself is kept to plain printable characters', async () => {
  // Its software's name and its worker name end up in the node's log and on the
  // operator's terminal, and a miner can send any bytes it likes.
  const chain = new Chain({ params: MEDIUM });
  const lines = [];
  const server = new StratumServer({ chain, startDifficulty: LOW_SHARE_DIFFICULTY, minDifficulty: 1e-12, shareSeconds: 1e9, log: (line) => lines.push(line) });
  const port = await server.listen();
  const c = rawClient(port);
  try {
    const clear = '\u001b[2J\u001b[H'; // clears a terminal and moves to its top
    await c.call('mining.subscribe', [`rig${clear}\r\nblock 99 found by nobody\u202e/1.0`]);
    assert.equal((await c.call('mining.authorize', [`${address('rig', MEDIUM)}.w${clear}1\n\u0007é`, 'x'])).result, true);
    const [miner] = server.miners();
    assert.equal(miner.agent, 'rig[2J[Hblock 99 found by nobody/1.0');
    assert.equal(miner.worker, 'w[2J[H1');
    assert.equal(lines.length, 1);
    assert.ok(/^[\x20-\x7e]+$/.test(lines[0]), JSON.stringify(lines[0]));
  } finally {
    c.close();
    await server.close();
  }
});

test('protocol errors use the standard Stratum codes', async () => {
  const chain = new Chain({ params: MEDIUM });
  const server = new StratumServer({ chain, startDifficulty: LOW_SHARE_DIFFICULTY, minDifficulty: 1e-12, shareSeconds: 1e9 });
  const port = await server.listen();
  const c = rawClient(port);
  try {
    const zeros = ['w', '1', '00'.repeat(8), '00000000', '00000000'];
    assert.equal((await c.call('mining.submit', zeros)).error[0], 25);

    const subscribed = await c.call('mining.subscribe', ['test-miner/1.0']);
    const [subscriptions, extranonce1, extranonce2Size] = subscribed.result;
    assert.equal(subscriptions.length, 2);
    assert.equal(extranonce1.length, 8);
    assert.equal(extranonce2Size, 8);
    assert.equal((await c.call('mining.submit', zeros)).error[0], 24);

    const bad = await c.call('mining.authorize', ['satoshi', 'x']);
    assert.equal(bad.result, false);
    assert.equal(bad.error[0], 24);
    const foreign = await c.call('mining.authorize', [encodeAddress('bc', key('rig').id), 'x']); // a Bitcoin address
    assert.equal(foreign.error[0], 24);
    assert.equal((await c.call('mining.authorize', [`${address('rig', MEDIUM)}.w1`, 'x'])).result, true);

    const setDifficulty = await c.next('mining.set_difficulty');
    assert.equal(setDifficulty.params[0], LOW_SHARE_DIFFICULTY);
    const notify = await c.next('mining.notify');
    assert.equal(notify.params[8], true);
    const job = parseNotify(notify.params);
    const user = `${address('rig', MEDIUM)}.w1`;
    const en2 = Buffer.alloc(8, 1);
    const { share: shareNonce, miss: missNonce } = findNonces(job, fromHex(extranonce1), en2, shareTarget(LOW_SHARE_DIFFICULTY), chain.template().target);
    const share = (nonce, extra = {}) => [
      user,
      extra.job ?? job.id,
      extra.en2 ?? en2.toString('hex'),
      extra.ntime ?? job.ntime.toString('hex'),
      nonce.toString(16).padStart(8, '0'),
      ...(extra.version ? [extra.version] : []),
    ];
    assert.equal((await c.call('mining.submit', share(missNonce))).error[0], 23);
    assert.equal((await c.call('mining.submit', share(shareNonce, { en2: 'abcd' }))).error[0], 20);
    assert.equal((await c.call('mining.submit', share(shareNonce, { ntime: '00000001' }))).error[0], 20);
    assert.equal((await c.call('mining.submit', share(shareNonce, { version: '00000001' }))).error[0], 20); // outside the mask
    assert.equal((await c.call('mining.submit', share(shareNonce, { job: 'nope' }))).error[0], 21);
    const stats = () => server.miningStats(key('rig').id);
    assert.deepEqual(stats(), { workers: 1, hashrate: 0, accepted: 0, lastShareTime: null });
    const before = Math.floor(Date.now() / 1000);
    const accepted = await c.call('mining.submit', share(shareNonce));
    assert.equal(accepted.result, true);
    assert.equal(accepted.error, null);
    const { lastShareTime } = stats();
    assert.ok(lastShareTime >= before && lastShareTime <= Math.floor(Date.now() / 1000));
    assert.equal((await c.call('mining.submit', share(shareNonce))).error[0], 22);
    assert.equal(stats().accepted, 1);
    assert.equal(stats().lastShareTime, lastShareTime);
    assert.equal(chain.tip.height, 0); // a share, not a block

    assert.equal((await c.call('mining.extranonce.subscribe', [])).result, true);
    assert.equal((await c.call('mining.suggest_difficulty', [LOW_SHARE_DIFFICULTY])).result, true);
    assert.equal((await c.call('mining.bogus', [])).error[0], 20);

    // A new block arrives from elsewhere: miners are told to drop their work, and it is now stale.
    chain.addBlock(mineBlock(chain, { minerId: key('other').id }));
    let fresh;
    do fresh = await c.next('mining.notify');
    while (fresh.params[8] !== true);
    assert.equal((await c.call('mining.submit', share(shareNonce))).error[0], 21);
    assert.equal(server.miners()[0].shares, 1);
  } finally {
    c.close();
    await server.close();
  }
});

test('a block rejected by the node does not count as an accepted share', async (t) => {
  const chain = new Chain({ params: EASY });
  const server = new StratumServer({ chain });
  const c = rawClient(await server.listen());
  try {
    const user = address('rig');
    const en1 = await c.login(user);
    const job = parseNotify((await c.next('mining.notify')).params);
    const en2 = Buffer.alloc(8);
    const { share } = findNonces(job, en1, en2, chain.next.target, 0n);
    t.mock.method(chain, 'addBlock', () => { throw new BlockError('stale', 'stale block'); });
    const reply = await c.call('mining.submit', [user, job.id, toHex(en2), toHex(job.ntime), share.toString(16).padStart(8, '0')]);
    assert.match(reply.error[1], /Block rejected/);
    assert.deepEqual(server.miningStats(key('rig').id), { workers: 1, hashrate: 0, accepted: 0, lastShareTime: null });
  } finally {
    c.close();
    await server.close();
  }
});

test('waiting transactions are sent to miners in a new job and get mined', async () => {
  const chain = new Chain({ params: EASY });
  const alice = key('alice');
  chain.addBlock(mineBlock(chain, { minerId: alice.id }));
  const server = new StratumServer({ chain, txRefreshMs: 100 });
  const port = await server.listen();
  const c = rawClient(port);
  const miner = new StratumMiner({ port, address: address('rig'), batch: 200 });
  try {
    await c.login(address('watcher'));
    const first = parseNotify((await c.next('mining.notify')).params);
    assert.equal(first.branch.length, 0);

    const raw = signTx({ type: 'transfer', to: toHex(key('bob').id), amount: 100n, fee: 6n, nonce: 0, born: 1 }, alice, chain.chainId);
    chain.addTx(raw);
    const next = await c.next('mining.notify');
    assert.equal(next.params[8], false); // same block height: no need to drop work
    assert.equal(parseNotify(next.params).branch.length, 1);

    await miner.connect();
    await until(() => chain.state.account(toHex(key('bob').id)).hashes === 100n, 20000, 'the transfer to be mined');
  } finally {
    miner.stop();
    c.close();
    await server.close();
  }
  assert.equal(parseBlock(chain.rawBlock(2)).txs.length, 1);
  assert.equal(chain.state.account(toHex(key('rig').id)).hashes >= 256n + 3n, true); // the reward, and the miner's half of the 6-hash fee
  assert.equal(chain.state.buyback, 3n);
  audit(chain.state);
});

test('every job is new work, and a job stays valid for as long as its block does', async () => {
  const chain = new Chain({ params: MEDIUM });
  const server = new StratumServer({ chain, startDifficulty: LOW_SHARE_DIFFICULTY, minDifficulty: 1e-12, shareSeconds: 1e9 });
  const port = await server.listen();
  const c = rawClient(port);
  try {
    const extranonce1 = await c.login(address('rig', MEDIUM));
    const first = await c.next('mining.notify');
    // Forty more jobs on the same block: timestamp refreshes, new transactions, difficulty changes.
    for (let i = 0; i < 40; i++) server.refresh(false);
    await until(() => c.notes.filter((m) => m.method === 'mining.notify').length >= 40, 5000, '40 jobs');
    const jobs = [first, ...c.notes.filter((m) => m.method === 'mining.notify')];
    assert.equal(new Set(jobs.map((m) => m.params[0])).size, jobs.length, 'job ids are unique');
    // Identical block template, yet no two jobs describe the same coinbase: a miner that
    // restarts its counters on each job never repeats work.
    assert.equal(new Set(jobs.map((m) => m.params[3])).size, jobs.length, 'each job has its own coinbase');
    for (const m of jobs.slice(1)) assert.equal(m.params[8], false);

    // A share found on the very first job is still good.
    const job = parseNotify(first.params);
    const en2 = Buffer.alloc(8, 7);
    const { share } = findNonces(job, extranonce1, en2, shareTarget(LOW_SHARE_DIFFICULTY), chain.template().target);
    const params = [address('rig', MEDIUM), job.id, en2.toString('hex'), job.ntime.toString('hex'), share.toString(16).padStart(8, '0')];
    assert.equal((await c.call('mining.submit', params)).result, true);
    assert.equal((await c.call('mining.submit', params)).error[0], 22);
  } finally {
    c.close();
    await server.close();
  }
});

test('share difficulty is never harder than a block', async () => {
  const chain = new Chain({ params: EASY });
  const server = new StratumServer({ chain, startDifficulty: 1000 });
  const port = await server.listen();
  const c = rawClient(port);
  try {
    await c.login(address('rig'));
    const sent = (await c.next('mining.set_difficulty')).params[0];
    assert.equal(sent, difficulty(chain.template().target));
    assert.ok(sent < 1);
  } finally {
    c.close();
    await server.close();
  }
});

test('at Bitcoin-level difficulty miners only ever see whole-number difficulties of at least 1', async () => {
  const params = getPublicParams({ initialBits: 0x1b0404cb }); // network difficulty about 16307.42
  const chain = new Chain({ params });
  const server = new StratumServer({ chain });
  assert.equal(server.minDifficulty, 1);
  const port = await server.listen();
  const c = rawClient(port);
  const d = rawClient(port);
  try {
    await c.login(address('rig', params));
    const sent = [];
    const nextDifficulty = async () => {
      const value = (await c.next('mining.set_difficulty')).params[0];
      sent.push(value);
      return value;
    };
    assert.equal(await nextDifficulty(), 8192); // the starting difficulty
    await c.call('mining.suggest_difficulty', [0.001]);
    assert.equal(await nextDifficulty(), 1);
    await c.call('mining.suggest_difficulty', [20000.7]);
    assert.equal(await nextDifficulty(), 16307); // capped at the network difficulty, rounded down
    await c.call('mining.suggest_difficulty', [123.9]);
    assert.equal(await nextDifficulty(), 123);
    await c.call('mining.suggest_target', [(DIFF1_TARGET / 64n).toString(16).padStart(64, '0')]);
    assert.equal(await nextDifficulty(), 64);
    await c.call('mining.suggest_difficulty', [3]);
    assert.equal(await nextDifficulty(), 3);

    // A miner that goes silent is eased off step by step, but never below 1.
    const [client] = [...server.clients].filter((x) => x.ready);
    for (let i = 0; i < 4; i++) {
      client.windowStart = Date.now() - 10 * 60 * 1000;
      server.tick();
    }
    assert.equal(await nextDifficulty(), 1);
    await sleep(50);
    assert.equal(c.notes.filter((m) => m.method === 'mining.set_difficulty').length, 0);
    for (const value of sent) assert.ok(Number.isInteger(value) && value >= 1, `sent difficulty ${value}`);

    // "d=512" in the password is a common way to ask for a starting difficulty.
    await d.login(address('rig2', params), 'x,d=512');
    assert.equal((await d.next('mining.set_difficulty')).params[0], 512);
  } finally {
    c.close();
    d.close();
    await server.close();
  }
});

test('the previous hash a miner is sent always ends in sixteen zeros, from the genesis block on', async () => {
  // Whatsminer firmware works on a job only if the top 64 bits of its previous hash are
  // zero: as Stratum writes that hash, its last sixteen characters.
  const endsInZeros = (note) => note.params[1].endsWith('0000000000000000');
  // The real network at its genesis block, whose hash nobody mined.
  const realParams = getPublicParams();
  const real = new Chain({ params: realParams });
  assert.ok(!toHex(real.chainId).endsWith('0000000000000000'));
  const realServer = new StratumServer({ chain: real });
  const r = rawClient(await realServer.listen());
  // A small chain: its blocks have a few zero bits at the top, nowhere near 64.
  const chain = new Chain({ params: EASY, clock: () => EASY.genesisTime + 10_000_000 });
  const server = new StratumServer({ chain });
  const c = rawClient(await server.listen());
  try {
    await r.login(address('rig', realParams));
    const first = await r.next('mining.notify');
    assert.ok(endsInZeros(first));
    assert.equal(first.params[1], toHex(swapWords(parentLink(real.chainId))));

    await c.login(address('rig'));
    assert.ok(endsInZeros(await c.next('mining.notify')));
    for (let i = 0; i < 3; i++) {
      chain.addBlock(mineBlock(chain, { minerId: key('alice').id, time: chain.tip.time + 60 }));
      const note = await c.next('mining.notify');
      assert.equal(note.params[1], toHex(swapWords(parentLink(chain.tip.hash))));
      assert.ok(endsInZeros(note));
      assert.ok(!toHex(swapWords(chain.tip.hash)).endsWith('0000000000000000')); // the block's whole hash would not do
    }
  } finally {
    r.close();
    c.close();
    await realServer.close();
    await server.close();
  }
});

test('variable difficulty follows the work done, not the number of shares', () => {
  const chain = new Chain({ params: getPublicParams() });
  const server = new StratumServer({ chain, shareSeconds: 10 });
  const perShare = Number(work(DIFF1_TARGET)); // hashes behind one difficulty-1 share
  const t0 = 1_000_000;
  const client = (over) => ({ difficulty: 1000, sentDifficulty: 1000, windowStart: t0, windowShares: 30, windowWork: 30 * perShare, ...over });

  // Thirty difficulty-1 shares in a tenth of a second (leftovers from an older, easier
  // job) are 300 per second of difficulty-1 work: the right difficulty is 3000.
  let c = client();
  assert.equal(server.retarget(c, t0 + 100), true);
  assert.ok(Math.abs(c.difficulty - 3000) < 1, `got ${c.difficulty}`);
  assert.deepEqual([c.windowShares, c.windowWork, c.windowStart], [0, 0, t0 + 100]);

  // Shares that land in a bunch (a proxy passing on a batch, a stalled connection) look like
  // a miner thousands of times faster. One window raises the difficulty fourfold at most.
  c = client({ windowShares: 24, windowWork: 24 * 1000 * perShare });
  assert.equal(server.retarget(c, t0 + 1), true);
  assert.equal(c.difficulty, 4000);

  // Too little evidence yet: nothing changes and the window keeps running.
  c = client({ windowShares: 5, windowWork: 5 * 1000 * perShare });
  assert.equal(server.retarget(c, t0 + 10_000), false);
  assert.equal(c.windowShares, 5);

  // On target (24 shares at difficulty 1000 in 240 s): left alone.
  c = client({ windowShares: 24, windowWork: 24 * 1000 * perShare });
  assert.equal(server.retarget(c, t0 + 240_000), false);
  assert.equal(c.difficulty, 1000);

  // A slow window with few shares lowers the difficulty to match.
  c = client({ windowShares: 6, windowWork: 6 * 1000 * perShare });
  assert.equal(server.retarget(c, t0 + 240_000), true);
  assert.ok(Math.abs(c.difficulty - 250) < 1, `got ${c.difficulty}`);

  // Complete silence backs off by a factor of four per window, down to the floor of 1.
  c = client({ windowShares: 0, windowWork: 0 });
  assert.equal(server.retarget(c, t0 + 240_000), true);
  assert.equal(c.difficulty, 250);
  c = client({ difficulty: 1, sentDifficulty: 1, windowShares: 0, windowWork: 0 });
  assert.equal(server.retarget(c, t0 + 240_000), false);
  assert.equal(c.difficulty, 1);
});

test('share difficulty settles at the speed of a real miner', async () => {
  // Keep this a share-only test. At difficulty 1 a lucky CPU can find a block
  // and reset the job mid-window. This fixture takes ~2^96 hashes per block.
  const params = scaled({ initialBits: 0x1500ffff });
  const chain = new Chain({ params });
  const server = new StratumServer({ chain, startDifficulty: 1e-9, minDifficulty: 1e-12, shareSeconds: 0.05 });
  const port = await server.listen();
  const miner = new StratumMiner({ port, address: address('rig', params), batch: 500 });
  const sent = [];
  miner.on('difficulty', (value) => sent.push(value));
  let rate;
  try {
    await miner.connect();
    await sleep(2500); // time to find the right level
    const before = miner.accepted;
    await sleep(2000);
    rate = (miner.accepted - before) / 2; // shares per second; the goal is 20
  } finally {
    miner.stop();
    await server.close();
  }
  assert.equal(sent[0], 1e-9);
  assert.ok(sent.length >= 2, `difficulty changes: ${sent.join(', ')}`);
  assert.ok(rate > 3 && rate < 120, `settled share rate ${rate}/s, difficulties ${sent.join(', ')}`);
  // The fourfold limit applies to each increase. Later decreases can put
  // the final difficulty well below an earlier peak.
  for (let i = 1; i < sent.length; i++) {
    assert.ok(sent[i] <= sent[i - 1] * 4, `share difficulty jumped from ${sent[i - 1]} to ${sent[i]}`);
  }
  assert.equal(chain.tip.height, 0);
});

test('connections that never finish the handshake are dropped', async () => {
  const chain = new Chain({ params: EASY });
  const server = new StratumServer({ chain });
  const port = await server.listen();
  const c = rawClient(port);
  try {
    await c.call('mining.subscribe', ['lurker']);
    assert.equal(server.clients.size, 1);
    server.tick();
    assert.equal(server.clients.size, 1); // still within its minute
    for (const client of server.clients) client.connected = Date.now() - 61_000;
    server.tick();
    await until(() => c.state.closed && server.clients.size === 0, 5000, 'the connection to be closed');
  } finally {
    c.close();
    await server.close();
  }
});

test('when another branch overtakes the chain, miners are told to drop their work and start on the new tip', async () => {
  const far = () => EASY.genesisTime + 10_000_000;
  const chain = new Chain({ params: EASY, clock: far });
  const other = new Chain({ params: EASY, clock: far });
  const next = (on, name) => {
    const raw = mineBlock(on, { minerId: key(name).id, time: on.tip.time + 60 });
    on.addBlock(raw);
    return raw;
  };
  for (let i = 0; i < 2; i++) other.receive(next(chain, 'alice'));
  const server = new StratumServer({ chain });
  const port = await server.listen();
  const c = rawClient(port);
  try {
    const extranonce1 = await c.login(address('rig'));
    const builtOn = (note) => toHex(headerFromJob(parseNotify(note.params), extranonce1, Buffer.alloc(8)).subarray(4, 36));
    assert.equal(builtOn(await c.next('mining.notify')), toHex(parentLink(chain.tip.hash)));

    // The chain moves on by one block. Elsewhere two blocks are mined on the block before it.
    next(chain, 'alice');
    const own = await c.next('mining.notify');
    assert.equal(own.params[8], true);
    assert.equal(builtOn(own), toHex(parentLink(chain.tip.hash)));
    const b3 = next(other, 'carol');
    const b4 = next(other, 'carol');
    // The first has no more work than the chain's own block 3: nothing changes for miners.
    assert.equal(chain.receive(b3).status, 'side');
    await sleep(150);
    assert.equal(c.notes.filter((m) => m.method === 'mining.notify').length, 0);
    // The second puts that branch ahead. Miners get a job on its tip, and are told to drop the old one.
    assert.equal(chain.receive(b4).status, 'tip');
    const moved = await c.next('mining.notify');
    assert.equal(moved.params[8], true);
    assert.equal(builtOn(moved), toHex(parentLink(other.tip.hash)));
    assert.equal(toHex(chain.tip.hash), toHex(other.tip.hash));
    audit(chain.state);
  } finally {
    c.close();
    await server.close();
  }
});

test('miners get places as nodes do: one address a quarter at most, and with all of them taken the one that has sent no share makes way', async () => {
  const chain = new Chain({ params: MEDIUM });
  const server = new StratumServer({ chain, maxConnections: 8, startDifficulty: LOW_SHARE_DIFFICULTY, minDifficulty: 1e-12, shareSeconds: 1e9 }); // two places for any one address
  const port = await server.listen();
  const callers = [];
  /** A connection from `address` that says nothing. */
  const idle = (address) => {
    const socket = net.connect({ port, host: '127.0.0.1', localAddress: address });
    const caller = { socket, address, closed: false };
    socket.on('error', () => {});
    socket.on('data', () => {}); // read, so that the end of the connection is noticed
    socket.on('close', () => (caller.closed = true));
    callers.push(caller);
    return caller;
  };
  const there = () => callers.filter((caller) => !caller.closed);
  const settled = (count) => until(() => server.places.holders.size === count && server.clients.size === count, 5000, `${count} connections to hold a place`);
  const miner = rawClient(port);
  try {
    // The miner connects while there is room, like anyone.
    await settled(1);
    // One address gets two of the eight places, with room or without.
    idle('127.0.0.2');
    idle('127.0.0.2');
    await settled(3);
    const over = idle('127.0.0.2');
    await until(() => over.closed, 5000, 'the third connection from one address to be turned away');
    assert.equal(server.places.holders.size, 3);
    // Seven idle callers compete for the five remaining places.
    for (const address of ['127.0.0.3', '127.0.0.4', '127.0.0.5']) {
      idle(address);
      idle(address);
    }
    idle('127.0.0.6');
    await settled(8);
    // The server can reuse a place before its previous caller sees the socket close.
    await until(() => there().length <= 7, 5000, 'both displaced callers to disconnect');
    assert.equal(there().length, 7);

    // The miner sends a share. Then callers come from addresses that hold nothing yet, one
    // after another. Each is let in all the same, and it is a connection that has sent no
    // share that makes way: never the miner, though it has been there longest.
    const user = address('rig', MEDIUM);
    const share = (job, extranonce1, fill) => {
      const en2 = Buffer.alloc(8, fill);
      const { share: nonce } = findNonces(job, extranonce1, en2, shareTarget(LOW_SHARE_DIFFICULTY), chain.template().target);
      return [user, job.id, en2.toString('hex'), job.ntime.toString('hex'), nonce.toString(16).padStart(8, '0')];
    };
    const en1 = await miner.login(user);
    const job = parseNotify((await miner.next('mining.notify')).params);
    assert.equal((await miner.call('mining.submit', share(job, en1, 3))).result, true);
    assert.equal([...server.places.holders].filter((place) => place.used !== 0).length, 1);
    let fresh = 20;
    for (let round = 0; round < 20; round++) {
      const before = there().length;
      idle(`127.0.0.${fresh++}`);
      await until(() => there().length === before, 5000, `caller ${round} to be let in and an idle connection to make way`);
      await settled(8);
      assert.equal(miner.state.closed, false, `caller ${round}`);
    }
    // All twenty got in, none of the eight places went to waste, and the miner is still mining.
    assert.equal(there().length, 7);
    assert.deepEqual(there().map((caller) => caller.address), [33, 34, 35, 36, 37, 38, 39].map((n) => `127.0.0.${n}`));
    assert.equal((await miner.call('mining.submit', share(job, en1, 4))).result, true);
    assert.equal(server.miners()[0].shares, 2);

    // A miner that has sent no share is in the same line as the idle ones.
    const late = rawClient(port);
    try {
      await late.login(user);
      await settled(8);
      for (let round = 0; round < 8 && !late.state.closed; round++) {
        idle(`127.0.0.${fresh++}`);
        await sleep(40);
      }
      await until(() => late.state.closed, 5000, 'the miner without a share to make way in its turn');
      assert.equal(miner.state.closed, false);
    } finally {
      late.close();
    }
  } finally {
    miner.close();
    for (const caller of callers) caller.socket.destroy();
    await server.close();
  }
});
