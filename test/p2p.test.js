// Nodes talking to each other over real TCP connections on this machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { scaled } from '../test-support/scaled.js';
import { getParams } from '../src/params.js';
import { Chain } from '../src/chain.js';
import { PeerNetwork, MESSAGE, frame } from '../src/p2p.js';
import { parseSeeds, resolveSeeds } from '../src/discovery.js';
import { mineBlock, solve } from '../src/mining.js';
import { serializeBlock, MAX_BLOCK_BYTES } from '../src/block.js';
import { hashHeader, parentLink } from '../src/pow.js';
import { audit, digest } from '../src/consensus.js';
import { signTx, txSize } from '../src/tx.js';
import { keyFromSeed, seedFromPassphrase } from '../src/keys.js';
import { sha256, toHex } from '../src/util.js';

const OVERRIDES = {
  initialBits: 0x2000ffff, // 256 expected hashes per block
  targetSpacing: 60,
  asertHalflife: 600,
  leadPeriod: 1,
  stabilityWindow: 2,
  rentDivisor: 64,
  minFee: 0n, // a minimum is so much a byte, too much for blocks this small: every transaction here pays a fee of 2
};
const PARAMS = scaled(OVERRIDES);
const FAR = () => PARAMS.genesisTime + 10_000_000;
const key = (name) => keyFromSeed(seedFromPassphrase(`seed:${name}`));
const id = (name) => toHex(key(name).id);
const blockHash = (raw) => toHex(hashHeader(raw.subarray(0, 80)));
const newChain = (params = PARAMS) => new Chain({ params, clock: FAR });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const history = (chain) => [...chain.closed.values()].map((p) => `${p.id}:${p.status}:${p.resolved}:${p.proposer}`).join(',');

function mine(chain, name) {
  const raw = mineBlock(chain, { minerId: key(name).id, time: chain.tip.time + 60 });
  chain.addBlock(raw);
  return raw;
}

function send(chain, name, fields) {
  const account = chain.pendingState().account(id(name));
  return chain.addTx(signTx({ fee: 2n, nonce: account.nonce, born: account.born, ...fields }, key(name), chain.chainId));
}

async function until(condition, what, ms = 20_000) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** Runs a test with a helper that starts networks and closes them all afterwards. */
async function withNetworks(body) {
  const open = [];
  const start = async (chain, options = {}) => {
    const logs = [];
    const network = new PeerNetwork({ chain, port: 0, tickMs: 100, requestMs: 400, retryMs: 50, handshakeMs: 2000, log: (line) => logs.push(line), ...options });
    network.logs = logs;
    open.push(network);
    await network.listen();
    return network;
  };
  try {
    await body(start);
  } finally {
    await Promise.all(open.map((network) => network.close()));
  }
}
const at = (network) => `127.0.0.1:${network.port}`;
const sameTip = (...chains) => chains.every((c) => toHex(c.tip.hash) === toHex(chains[0].tip.hash));

test('configured IPv6 peers retain their bracketed address but dial the bare literal', () => {
  const address = '[2001:db8::1]:8443';
  const network = new PeerNetwork({ chain: newChain(), peers: [address] });
  assert.equal(network.targets[0].host, '2001:db8::1');
  assert.equal(network.targets[0].port, 8443);
  assert.equal(network.configuredPeers()[0].address, address);
});

test('removing live, connecting and retrying peers cancels each dial without losing other connections', async () => {
  await withNetworks(async (start) => {
    const local = await start(newChain());
    const first = await start(newChain());
    const second = await start(newChain());
    local.connect(at(first));
    assert.deepEqual(local.configuredPeers(), [{ address: at(first), status: 'connecting', height: null }]);
    local.connect(at(second));
    await until(() => local.peers().length === 2, 'both peers to connect');
    const kept = local.ready().find((peer) => peer.address === at(second));
    assert.equal(local.disconnect(at(first)), true);
    assert.equal(local.disconnect(at(first)), false);
    assert.deepEqual(local.configuredPeers(), [{ address: at(second), status: 'connected', height: 0 }]);
    assert.equal(local.ready().length, 1);
    assert.equal(local.ready()[0], kept);
    local.drop(kept, 'lost connection');
    assert.deepEqual(local.configuredPeers(), [{ address: at(second), status: 'retrying', height: null }]);
    local.disconnect(at(second));
    local.connect(at(first));
    local.disconnect(at(first));
    const nextId = local.nextId;
    await sleep(local.retryMs * 3);
    assert.equal(local.nextId, nextId, 'no retries after removal');
    assert.equal(local.connections.size, 0);
    assert.deepEqual(local.configuredPeers(), []);
    local.connect(at(first));
    await until(() => local.peers().length === 1, 'a removed peer to be added again');
  });
});

test('DNS discovery is opt-in and takes bounded hostname lists with optional ports', () => {
  const chain = newChain();
  assert.equal(new PeerNetwork({ chain }).seedResolver, null);
  assert.deepEqual(parseSeeds(['First.example.', 'first.example:8443', 'second.example:443'], 8443), [
    { host: 'first.example', port: 8443 }, { host: 'second.example', port: 443 },
  ]);
  for (const bad of ['127.0.0.1', '[::1]:8443', 'localhost', 'anything.local', 'peer.localhost', 'https://seed.example',
    'a..example', '-a.example', 'a.example:', 'a.example:0', 'a.example:65536', 'a.example:1:2']) {
    assert.throws(() => new PeerNetwork({ chain, seeds: [bad] }), /DNS name/);
  }
  assert.throws(() => new PeerNetwork({ chain, seeds: Array(9).fill('seed.example') }), /at most 8/);
});

test('seed answers are public literals only, deduplicated across names and IPv6 spellings', async () => {
  const seeds = parseSeeds(['first.example', 'second.example', 'third.example:4444'], 8443);
  const resolved = await resolveSeeds(seeds, {
    async resolve4(name) {
      if (name === 'third.example') throw new Error('no A records');
      return ['8.8.8.8', '0.0.0.0', '10.1.2.3', '127.0.0.1', '169.254.1.2', '100.100.10.1', '172.19.2.1',
        '192.168.1.1', '192.0.2.16', '198.19.1.7', '198.51.100.4', '203.0.113.1', '224.0.0.1', '255.255.255.255', 'invalid.example'];
    },
    async resolve6(name) {
      if (name === 'third.example') return ['2606:4700::1111'];
      return ['2606:4700::1111', '2606:4700:0:0:0:0:0:1111', '::', '::1', '::ffff:10.1.2.3', '64:ff9b::1',
        'fe80::1', 'fc00::1', 'ff02::1', '2001:db8::1', '2002:c0a8:101::1', '2001::1', '3fff::1', '2606:4700::1%1'];
    },
  });
  assert.equal(resolved.length, 3);
  assert.deepEqual(new Set(resolved.map(({ host, port }) => [host, port])), new Set([
    ['8.8.8.8', 8443], ['2606:4700::1111', 8443], ['2606:4700::1111', 4444],
  ]));
});

test('a large dual-stack seed cannot crowd smaller seeds out of the first eight dials', async () => {
  const seeds = parseSeeds(Array.from({ length: 8 }, (_, i) => `seed${i}.example:${8443 + i}`), 8443);
  const resolved = await resolveSeeds(seeds, {
    async resolve4() { return Array.from({ length: 100 }, (_, i) => `8.8.4.${i + 1}`); },
    async resolve6() { return ['2606:4700::1111']; },
  });
  assert.deepEqual(resolved.slice(0, 8).map((item) => item.port), seeds.map((seed) => seed.port));
  assert.equal(resolved.length, 8 * (32 + 1));
});

// Record attempts using unconnected sockets. No actual DNS or outbound TCP is used.
function discoveryNetwork(t, seedResolver, options = {}) {
  const network = new PeerNetwork({ chain: newChain(), seeds: ['seed.example'], seedResolver, ...options });
  const attempts = [];
  network.dial = (target) => {
    attempts.push(target);
    target.peer = network.setup(new net.Socket(), target);
  };
  t.after(() => network.close());
  return { network, attempts };
}

test('discovery uses both address families, caps pending and active dials, and keeps explicit peers independent', async (t) => {
  let calls = 0;
  let answers = Array.from({ length: 60 }, (_, i) => `8.8.8.${i + 1}`);
  const { network, attempts } = discoveryNetwork(t, {
    async resolve4() { calls++; return answers; },
    async resolve6() { return ['2606:4700::1111']; },
    cancel() {},
  }, { peers: ['127.0.0.1:8443', '8.8.8.1:8443'] });
  await network.listen();
  await until(() => !network.seedDeadline, 'seed discovery');
  assert.equal(calls, 1);
  assert.equal(network.targets.length, 2);
  assert.equal(attempts.length, 10);
  assert.equal(new Set(attempts.map((t) => t.name)).size, 10);
  assert.ok(attempts.some((t) => t.host === '2606:4700::1111' && t.port === 8443));
  network.tick();
  assert.equal(calls, 1, 'a normal tick must respect the refresh interval');
  await network.discover();
  assert.equal(attempts.length, 10, 'the cap includes pending connections');
  const lost = attempts.find((target) => target.discovered && net.isIPv4(target.host));
  network.drop(lost.peer, 'disconnected');
  assert.ok(!lost.timer, 'a stale address must not be redialled directly');
  answers = ['1.1.1.1'];
  network.nextDiscovery = 0;
  network.tick();
  await until(() => !network.seedDeadline, 'fresh answers');
  assert.equal(attempts.length, 11);
  assert.equal(attempts.at(-1).host, '1.1.1.1');
  network.drop(attempts[0].peer, 'disconnected');
  assert.ok(attempts[0].timer, 'an explicit peer keeps its normal reconnect behaviour');
});

test('DNS failure can recover on the next refresh and shutdown cancels outstanding work', async (t) => {
  let lookups = 0;
  let finish;
  const { network, attempts } = discoveryNetwork(t, {
    async resolve4() {
      if (++lookups === 1) throw new Error('DNS unavailable');
      if (lookups === 2) return ['8.8.4.4'];
      return new Promise((resolve) => { finish = resolve; });
    },
    async resolve6() { throw new Error('no AAAA records'); },
    cancel() { finish(['1.1.1.1']); },
  });
  await network.listen();
  await until(() => !network.seedDeadline, 'first lookup to fail');
  assert.equal(attempts.length, 0);
  await network.discover();
  assert.equal(attempts.length, 1);
  const pending = network.discover();
  network.tick();
  await network.discover();
  assert.equal(lookups, 3, 'only one DNS round can be in progress');
  await network.close();
  await pending;
  assert.equal(attempts.length, 1, 'no dials after shutdown');
});

test('a block mined on one node reaches the others, and so does a transaction', async () => {
  await withNetworks(async (start) => {
    const a = newChain();
    const b = newChain();
    const c = newChain();
    // A line: c is connected to b, and b to a.
    const netA = await start(a);
    const netB = await start(b, { peers: [at(netA)] });
    const netC = await start(c, { peers: [at(netB)] });
    await until(() => netA.peers().length === 1 && netB.peers().length === 2 && netC.peers().length === 1, 'the three to connect');

    for (let i = 0; i < 3; i++) mine(a, 'alice');
    await until(() => c.tip.height === 3, 'the blocks to reach the far end');
    assert.ok(sameTip(a, b, c));

    // A transaction handed to the far end travels the other way, and comes back in a block.
    send(c, 'alice', { type: 'transfer', to: id('bob'), amount: 40n });
    await until(() => a.mempool.length === 1 && b.mempool.length === 1, 'the transaction to reach the miner');
    mine(a, 'alice');
    await until(() => c.tip.height === 4, 'the block with the transaction');
    assert.equal(c.state.account(id('bob')).hashes, 40n);
    assert.equal(c.mempool.length, 0);
    // Blocks can come from either end.
    mine(c, 'carol');
    await until(() => a.tip.height === 5, 'a block mined at the far end');
    for (const chain of [a, b, c]) audit(chain.state);
    assert.ok(sameTip(a, b, c));
    assert.equal(digest(a.state), digest(c.state));
    assert.equal(digest(b.state), digest(c.state));
    assert.deepEqual(netB.peers().map((p) => p.height), [5, 5]);
  });
});

test('pending payments reach a late miner after block sync, in nonce order with live payments', async () => {
  await withNetworks(async (start) => {
    const wallet = newChain();
    const miner = newChain();
    for (let i = 0; i < 5; i++) mine(wallet, 'carol');
    mine(wallet, 'alice'); // none of the payments is valid until this last reward has arrived
    const pay = () => send(wallet, 'alice', { type: 'transfer', to: id('bob'), amount: 1n });
    const ids = Array.from({ length: 36 }, pay);
    const net = await start(wallet, { headersPerMessage: 2 });
    const write = net.send.bind(net);
    let resume;
    let relayed = 0;
    // Hold the write completion of the first batch while another payment arrives.
    net.send = (peer, type, payload, sent) => {
      if (type === MESSAGE.TX) {
        relayed++;
        if (sent && !resume) {
          resume = sent;
          return write(peer, type, payload);
        }
      }
      return write(peer, type, payload, sent);
    };
    await start(miner, { peers: [at(net)], window: 1 });
    await until(() => resume && miner.mempool.length === relayed, 'the first batch after sync');
    assert.ok(sameTip(wallet, miner));
    assert.ok(relayed > 0 && relayed < ids.length);
    const firstBatch = relayed;
    ids.push(pay());
    assert.equal(relayed, firstBatch);
    resume();
    await until(() => miner.mempool.length === ids.length, 'the remaining payments');
    assert.deepEqual(miner.mempool.map((entry) => entry.idHex), ids);
    mine(miner, 'carol');
    await until(() => sameTip(wallet, miner), 'the payments to confirm');
    assert.equal(wallet.mempool.length, 0);
    assert.equal(wallet.state.account(id('bob')).hashes, BigInt(ids.length));
    assert.equal(relayed, ids.length);
  });
});

test('a wallet reconnecting at the same tip relays payments made while offline without a new block', async () => {
  await withNetworks(async (start) => {
    const wallet = newChain();
    const miner = newChain();
    wallet.receive(mine(miner, 'alice'));
    const net = await start(miner);
    const first = await start(wallet, { peers: [at(net)] });
    await until(() => net.peers().length === 1, 'the original connection');
    await first.close();
    await until(() => net.peers().length === 0, 'the wallet to disconnect');
    const tx = send(wallet, 'alice', { type: 'transfer', to: id('bob'), amount: 30n });
    await start(wallet, { peers: [at(net)] });
    await until(() => miner.mempool.length === 1, 'the offline payment on reconnect');
    assert.equal(miner.mempool[0].idHex, tx);
    assert.equal(miner.tip.height, 1);
  });
});

test('a wallet catching up relays only payments still pending on the new tip, once each', async () => {
  await withNetworks(async (start) => {
    const wallet = newChain();
    const miner = newChain();
    const other = newChain();
    const reward = mine(miner, 'alice');
    wallet.receive(reward);
    other.receive(reward);
    const pay = () => send(wallet, 'alice', { type: 'transfer', to: id('bob'), amount: 10n });
    pay();
    const pending = pay();
    other.addTx(wallet.mempool[0].raw);
    for (let i = 0; i < 4; i++) miner.receive(mine(other, 'carol'));
    const net = await start(miner, { headersPerMessage: 2 });
    const receive = net.onTxMessage.bind(net);
    const received = [];
    net.onTxMessage = (peer, raw) => {
      received.push(toHex(raw));
      return receive(peer, raw);
    };
    await start(wallet, { peers: [at(net)], window: 1 });
    await until(() => miner.mempool.length === 1, 'the pending payment');
    assert.equal(miner.mempool[0].idHex, pending);
    // An unrelated block keeps this payment pending. Only the next payment should be sent.
    miner.receive(mine(other, 'carol'));
    await until(() => sameTip(wallet, miner), 'the unrelated block');
    pay();
    await until(() => miner.mempool.length === 2, 'the next payment');
    assert.deepEqual(received, wallet.mempool.map((entry) => toHex(entry.raw)));
  });
});

test('three simulated days of launch issuance, an offline miner and a sale that settles on Fail', async () => {
  // Use a separate genesis and CPU-sized work and fees. Keep the actual
  // 60-second spacing, 6-hour competition, 24-hour window and daily rate.
  const params = getParams({
    genesisMessage: 'three-node rehearsal',
    // Each account pays at least one hash per byte per block on this small chain.
    // Give each miner enough to bid above the accumulated rent in the buyback.
    initialBits: 0x20005555, easiestBits: 0x20005555, minFee: 1n,
  });
  const unit = 10n ** 18n;
  const [a, b, c] = [newChain(params), newChain(params), newChain(params)];
  const miners = ['alice', 'bob', 'carol'].map((name) => key(name).id);
  const advance = async (chain, count) => {
    for (let i = 0; i < count; i++) {
      const minerId = miners[chain.tip.height % miners.length];
      chain.addBlock(mineBlock(chain, { minerId, time: chain.tip.time + 60 }));
      if (i % 25 === 24) await sleep(1);
    }
  };
  await withNetworks(async (start) => {
    const netB = await start(b);
    const netC = await start(c, { peers: [at(netB)] });
    const peers = [at(netB), at(netC)];
    const netA = await start(a, { peers });
    await until(() => [netA, netB, netC].every((net) => net.peers().length === 2), 'all nodes connected');
    await advance(a, 1085);
    await until(() => sameTip(a, b, c), 'the block before hour 18');
    const proposal = { type: 'propose', raise: 250n, mint: unit, burn: 250n, payments: [], backing: a.next.reward };
    send(c, 'carol', { ...proposal, fee: BigInt(txSize(proposal)) });
    await until(() => a.mempool.length === 1, 'proposal relay');
    await advance(a, 361);
    await until(() => sameTip(a, b, c), 'market opening');
    const p = a.state.active;
    assert.equal(a.state.clock, 86_400);
    assert.equal(p.baseMint, 1_000n * unit);
    assert.ok(p.buybackStash < p.baseMint, 'both markets still need outside bids');
    await netA.close();
    await until(() => netB.peers().length === 1 && netC.peers().length === 1, 'the first miner to disconnect');
    for (const [name, auction, stash] of [['alice', 'nonmint', p.baseMint], ['bob', 'mint', p.baseMint + p.mint]]) {
      const order = { type: 'bid', proposal: p.id, key: p.key, auction, stash };
      send(c, name, { ...order, fee: BigInt(txSize(order)) });
    }
    await until(() => b.mempool.length === 2, 'both bids');
    await advance(b, 1440);
    await until(() => sameTip(b, c), 'the final minute');
    assert.equal(c.state.active.leader, 'nonmint');
    await advance(c, 1);
    await until(() => sameTip(b, c), 'settlement');
    await start(a, { peers });
    await until(() => sameTip(a, b, c), 'the returning node to replay the auction');
    await advance(a, 1439);
    await until(() => sameTip(a, b, c), 'hour 72');
    for (const chain of [a, b, c]) {
      assert.equal(chain.state.clock, 3 * 86_400);
      assert.equal(chain.proposal(1).status, 'rejected');
      assert.equal(chain.proposal(1).result.baseMinted, 1_000n * unit);
      assert.equal(chain.state.pendingStash, 2_000n * unit);
      assert.deepEqual(chain.stateRoot, a.stateRoot);
      audit(chain.state);
    }
  });
});

test('a node that starts late catches up: headers first, then the blocks a few at a time', async () => {
  await withNetworks(async (start) => {
    const a = newChain();
    for (let i = 0; i < 4; i++) mine(a, i < 2 ? 'alice' : 'bob');
    send(a, 'alice', { type: 'transfer', to: id('dave'), amount: 300n });
    send(a, 'alice', { type: 'propose', raise: 100n, mint: 100n, burn: 100n, payments: [], steps: [{ param: 'rent', direction: 'halve' }], backing: 20n });
    for (let i = 0; i < 41; i++) mine(a, 'alice'); // 45 blocks: a transfer, a decided proposal, rent charged throughout
    assert.equal(a.proposal(1).status, 'unfilled');
    assert.equal(a.proposal(1).result.baseMinted, 0n);

    // Small batches on both sides, so the sync takes several rounds of each kind.
    const netA = await start(a, { headersPerMessage: 10 });
    const b = newChain();
    const netB = await start(b, { peers: [at(netA)], window: 4 });
    await until(() => b.tip.height === 45, 'the new node to catch up');
    assert.ok(sameTip(a, b));
    assert.equal(digest(b.state), digest(a.state));
    assert.equal(toHex(b.stateRoot), toHex(a.stateRoot));
    audit(b.state);
    assert.equal(history(b), history(a));
    for (let h = 1; h <= 45; h++) assert.equal(toHex(b.rawBlock(h)), toHex(a.rawBlock(h)), `block ${h}`);

    // And it stays in step afterwards, in both directions.
    mine(a, 'alice');
    await until(() => b.tip.height === 46, 'the next block');
    mine(b, 'carol');
    await until(() => a.tip.height === 47, 'a block from the node that joined late');
    assert.equal(digest(b.state), digest(a.state));
    assert.equal(netB.peers().length, 1);
  });
});

test('two nodes that mined apart end up on the branch with more work, with the same ledger', async () => {
  await withNetworks(async (start) => {
    const a = newChain();
    const b = newChain();
    // Eleven blocks together first: from there the median date of the last eleven blocks,
    // which the periods are counted by, moves on with every block.
    for (let i = 0; i < 11; i++) b.receive(mine(a, i < 2 ? 'alice' : 'bob'));

    // Apart: a decides a proposal and makes a transfer; b mines a longer branch with a proposal of its own.
    send(a, 'alice', { type: 'propose', raise: 100n, mint: 100n, burn: 100n, payments: [], steps: [], backing: 20n });
    send(a, 'alice', { type: 'transfer', to: id('erin'), amount: 70n });
    for (let i = 0; i < 4; i++) mine(a, 'alice'); // heights 12 to 15
    assert.equal(a.proposal(1).status, 'unfilled');
    assert.equal(a.proposal(1).result.baseMinted, 0n);
    send(b, 'bob', { type: 'propose', raise: 60n, mint: 30n, burn: 60n, payments: [], steps: [], backing: 30n });
    for (let i = 0; i < 6; i++) mine(b, 'carol'); // heights 12 to 17
    const reorgs = [];
    a.on('reorg', (r) => reorgs.push([r.fork, r.dropped, r.added]));
    b.on('reorg', (r) => reorgs.push('b should not move'));

    const netA = await start(a);
    await start(b, { peers: [at(netA)] });
    await until(() => sameTip(a, b), 'the two to agree');
    assert.equal(a.tip.height, 17);
    assert.equal(reorgs.length, 1);
    assert.deepEqual(reorgs[0].slice(0, 2), [11, 4]); // back to block 11, four blocks dropped
    assert.equal(digest(a.state), digest(b.state));
    audit(a.state);
    assert.equal(history(a), history(b));
    assert.equal(a.proposal(1).proposer, id('bob'));
    assert.equal(a.state.account(id('erin')).hashes, 0n); // the transfer was on the dropped branch

    // What a's dropped blocks carried waits again on a and reaches b in the same order.
    assert.equal(a.mempool.length, 2);
    await until(() => b.mempool.length === 2, 'the transactions from the displaced branch');
    assert.deepEqual(b.mempool.map((entry) => entry.idHex), a.mempool.map((entry) => entry.idHex));
    mine(b, 'alice');
    await until(() => a.tip.height === 18, 'the next block');
    assert.equal(b.state.account(id('erin')).hashes, 70n);
    assert.equal(b.state.proposal(2).proposer, id('alice'));
    assert.equal(digest(a.state), digest(b.state));
    audit(b.state);
  });
});

test('the heavier chain wins even when the fork is older than the ledgers a node keeps at hand', async () => {
  await withNetworks(async (start) => {
    const a = newChain();
    const b = newChain();
    for (let i = 0; i < 2; i++) b.receive(mine(a, 'alice'));
    for (let i = 0; i < 20; i++) mine(a, 'alice'); // a: 22 blocks
    for (let i = 0; i < 26; i++) mine(b, 'carol'); // b: 28 blocks, parting after block 2
    const reorgs = [];
    a.on('reorg', (r) => reorgs.push([r.fork, r.dropped]));

    const netB = await start(b);
    await start(a, { peers: [at(netB)], window: 5 });
    await until(() => sameTip(a, b), 'a to move to the heavier chain');
    assert.equal(a.tip.height, 28);
    assert.deepEqual(reorgs, [[2, 20]]);
    assert.equal(digest(a.state), digest(b.state));
    audit(a.state);
    assert.equal(a.held, 0);
  });
});

test('nodes on different networks refuse each other', async () => {
  await withNetworks(async (start) => {
    const a = newChain();
    const other = newChain(scaled({ ...OVERRIDES, genesisMessage: 'some other chain' }));
    assert.notEqual(toHex(a.chainId), toHex(other.chainId));
    mine(other, 'alice');
    const netA = await start(a);
    const netOther = await start(other, { peers: [at(netA)] });
    await until(() => netA.logs.some((line) => /is on another chain/.test(line)), 'the refusal');
    await sleep(150);
    assert.equal(netA.peers().length, 0);
    assert.equal(netOther.peers().length, 0);
    assert.equal(a.tip.height, 0);
  });
});

/** A bare TCP client that speaks the framing, for sending a node things a real node would not. */
function rawPeer(port, chain) {
  const socket = net.connect({ port, host: '127.0.0.1' });
  const peer = { socket, frames: [], closed: false };
  let buf = Buffer.alloc(0);
  socket.on('data', (data) => {
    buf = Buffer.concat([buf, data]);
    while (buf.length >= 9 && buf.length >= 9 + buf.readUInt32LE(5)) {
      const length = buf.readUInt32LE(5);
      peer.frames.push({ type: buf[4], payload: buf.subarray(9, 9 + length) });
      buf = buf.subarray(9 + length);
    }
  });
  socket.on('error', () => {});
  socket.on('close', () => (peer.closed = true));
  peer.hello = (extra = {}) => {
    const hello = { v: 2, chain: toHex(chain.chainId), nonce: toHex(sha256(Buffer.from(String(Math.random())))).slice(0, 16), height: 0, work: '0', ...extra };
    socket.write(frame(MESSAGE.HELLO, Buffer.from(JSON.stringify(hello))));
  };
  peer.send = (type, payload) => socket.write(frame(type, payload));
  return peer;
}

test('requested blocks are bounded by the branch and its checked parent, even on a deep fork', async () => {
  const params = scaled({ ...OVERRIDES, leadPeriod: 0, rentDivisor: 0, maxBlockBytes: 8192 });
  const local = newChain(params);
  const source = newChain(params);
  for (let i = 0; i < 4; i++) source.receive(mine(local, 'alice'));
  const shared = local.tip;
  send(local, 'alice', { type: 'propose', raise: 10n, mint: 1n, burn: 10n, payments: [], steps: [{ param: 'blocksize', direction: 'halve' }], backing: 20n });
  mine(local, 'alice');
  const p = local.state.active;
  send(local, 'alice', { type: 'bid', proposal: p.id, key: p.key, auction: 'mint', stash: p.baseMint + p.mint });
  for (let i = 0; i < 24; i++) mine(local, 'alice');
  assert.equal(local.blockBytes(), 4096);
  assert.equal(local.stateOf(shared), null); // the parent must be recovered from history
  send(source, 'alice', { type: 'transfer', to: id('bob'), amount: 1n, memo: '12'.repeat(6500) });
  const historical = mine(source, 'bob');
  assert.ok(historical.length > local.blockBytes() && historical.length <= 8192);
  for (let i = 0; i < 32; i++) mine(source, 'bob');
  await withNetworks(async (start) => {
    const net = await start(local, { requestMs: 5000 });
    const first = rawPeer(net.port, local);
    first.hello({ height: source.tip.height, work: source.tip.work.toString(16) });
    await until(() => first.frames.some((frame) => frame.type === MESSAGE.GETHEADERS), 'locator');
    const batch = source.headersAfter([shared.hash], 100);
    first.send(MESSAGE.HEADERS, Buffer.concat([Buffer.from([batch.length / 80, 0]), batch]));
    await until(() => net.inflight.size > 0, 'requests for historical blocks');
    assert.equal(net.inflight.get(blockHash(historical)).bytes, 8192);
    assert.ok(net.cap(MESSAGE.BLOCK, net.ready()[0]) < 8 * 1024 * 1024);
    // Even with other, larger requests, the historical header only gets
    // space for the size allowed by its own parent.
    const head = frame(MESSAGE.BLOCK, historical.subarray(0, 80));
    head.writeUInt32LE(8193, 5);
    first.socket.write(head.subarray(0, 9));
    first.socket.write(head.subarray(9));
    await until(() => first.closed, 'refusal after the header alone');
    await start(source, { peers: [at(net)] });
    await until(() => sameTip(local, source), 'old large block and fork replay');
    assert.equal(local.blockBytes(), 8192);
    assert.equal(digest(local.state), digest(source.state));
  });
});

test('a peer that sends something invalid is disconnected, and nothing it sent changes the chain', async () => {
  await withNetworks(async (start) => {
    const a = newChain();
    for (let i = 0; i < 3; i++) mine(a, 'alice');
    const netA = await start(a);
    const before = { tip: toHex(a.tip.hash), state: digest(a.state) };
    const base = { version: a.template().version, prevHash: parentLink(a.tip.hash), bits: a.nextBits(), time: a.tip.time + 60, height: 4, minerId: key('mallory').id };

    // A block with real proof of work that commits to the wrong ledger state.
    const wrong = solve({ ...base, stateRoot: sha256(Buffer.from('made up')) });
    const bad = serializeBlock(wrong.header, wrong.coinbase, []);
    let peer = rawPeer(netA.port, a);
    peer.hello();
    await until(() => netA.peers().length === 1, 'the handshake');
    peer.send(MESSAGE.BLOCK, bad);
    await until(() => peer.closed, 'the peer to be dropped');
    assert.ok(netA.logs.some((line) => /sent an invalid block/.test(line)));
    assert.equal(a.entries.get(blockHash(bad)).status, 'invalid');
    assert.equal(netA.peers().length, 0);

    // A block nobody can place: the node asks where it comes from, and keeps the connection.
    const lost = solve({ ...base, prevHash: sha256(Buffer.from('nowhere')), stateRoot: sha256(Buffer.from('x')) });
    peer = rawPeer(netA.port, a);
    peer.hello();
    await until(() => netA.peers().length === 1, 'the handshake');
    peer.send(MESSAGE.BLOCK, serializeBlock(lost.header, lost.coinbase, []));
    await until(() => peer.frames.some((f) => f.type === MESSAGE.GETHEADERS), 'the node to ask for headers');
    assert.equal(peer.closed, false);
    // It answers with a header that is not what this chain asks of its next block.
    const fake = Buffer.concat([Buffer.from([1, 0]), Buffer.from(wrong.header).fill(0xff, 72, 76)]);
    peer.send(MESSAGE.HEADERS, fake);
    await until(() => peer.closed, 'the peer to be dropped for a bad header');
    assert.ok(netA.logs.some((line) => /sent an invalid header/.test(line)));

    // Headers are an answer. Sent without a question they end the connection, and so does
    // an answer that does not follow from the question.
    peer = rawPeer(netA.port, a);
    peer.hello();
    await until(() => netA.peers().length === 1, 'the handshake');
    peer.send(MESSAGE.HEADERS, Buffer.from([0, 0]));
    await until(() => peer.closed, 'unasked headers to end the connection');
    assert.ok(netA.logs.some((line) => /sent headers it was not asked for/.test(line)));
    peer = rawPeer(netA.port, a);
    peer.hello();
    await until(() => netA.peers().length === 1, 'the handshake');
    peer.send(MESSAGE.TIP, lost.header); // the header of a block nobody can place: the node asks, once
    await until(() => peer.frames.some((f) => f.type === MESSAGE.GETHEADERS), 'the node to ask for headers');
    for (let i = 0; i < 20; i++) peer.send(MESSAGE.TIP, lost.header);
    await sleep(100);
    assert.equal(peer.frames.filter((f) => f.type === MESSAGE.GETHEADERS).length, 1);
    assert.equal(peer.closed, false);
    peer.send(MESSAGE.HEADERS, Buffer.concat([Buffer.from([1, 0]), lost.header])); // "after what you named comes this", and it does not
    await until(() => peer.closed, 'an answer out of nowhere to end the connection');
    assert.ok(netA.logs.some((line) => /answered with headers that do not follow/.test(line)));
    // A tip that breaks the rules does as well.
    peer = rawPeer(netA.port, a);
    peer.hello();
    await until(() => netA.peers().length === 1, 'the handshake');
    peer.send(MESSAGE.TIP, Buffer.from(wrong.header).fill(0xff, 72, 76));
    await until(() => peer.closed, 'a bad tip to end the connection');

    // Bytes that are not this protocol, a message far too large, and talking before the hello.
    peer = rawPeer(netA.port, a);
    peer.socket.write(Buffer.from('GET / HTTP/1.1\r\n\r\n'));
    await until(() => peer.closed, 'a stranger to be dropped');
    peer = rawPeer(netA.port, a);
    peer.hello();
    await until(() => netA.peers().length === 1, 'the handshake');
    const huge = Buffer.alloc(9);
    Buffer.from('BHP1').copy(huge);
    huge[4] = MESSAGE.BLOCK;
    huge.writeUInt32LE(MAX_BLOCK_BYTES, 5); // the wire maximum is far beyond the current budget
    peer.socket.write(huge);
    await until(() => peer.closed, 'an oversized message to be refused');
    // A block nobody asked for is a new block, and no new block is bigger than the block size in force.
    peer = rawPeer(netA.port, a);
    peer.hello();
    await until(() => netA.peers().length === 1, 'the handshake');
    huge.writeUInt32LE(a.blockBytes() + 1, 5);
    peer.socket.write(huge);
    await until(() => peer.closed, 'an unasked block over the size in force to be refused');
    peer = rawPeer(netA.port, a);
    peer.send(MESSAGE.GETHEADERS, Buffer.from([0, 0]));
    await until(() => peer.closed, 'a peer that skips the hello to be dropped');
    // Before the hello nothing else is waited for: the start of a large message is enough to end it.
    peer = rawPeer(netA.port, a);
    huge.writeUInt32LE(100_000, 5);
    peer.socket.write(huge);
    await until(() => peer.closed, 'a peer that starts with a block to be dropped before the block comes');
    assert.equal(netA.logs.filter((line) => /spoke before saying hello/.test(line)).length, 2);

    assert.deepEqual({ tip: toHex(a.tip.hash), state: digest(a.state) }, before);
    assert.equal(netA.peers().length, 0);
    // The node is still fine: a real block is taken as usual.
    mine(a, 'alice');
    assert.equal(a.tip.height, 4);
  });
});

test('a peer that claims a longer chain and then says nothing does not hold a node up', async () => {
  await withNetworks(async (start) => {
    const a = newChain();
    for (let i = 0; i < 30; i++) mine(a, 'alice');
    const netA = await start(a);
    // The silent one: it completes the handshake claiming an enormous amount of work, then ignores everything.
    const sockets = [];
    const liar = net.createServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => {});
      socket.write(frame(MESSAGE.HELLO, Buffer.from(JSON.stringify({ v: 2, chain: toHex(a.chainId), nonce: '00ff00ff00ff00ff', height: 999999, work: 'ffffffffffffffff' }))));
    });
    await new Promise((resolve) => liar.listen(0, '127.0.0.1', resolve));
    try {
      const b = newChain();
      const netB = await start(b, { peers: [`127.0.0.1:${liar.address().port}`, at(netA)], window: 3 });
      const began = Date.now();
      await until(() => b.tip.height === 30, 'the node to catch up from the honest peer');
      assert.ok(Date.now() - began < 2000, 'the silent peer should not slow the others down');
      assert.ok(sameTip(a, b));
      assert.equal(digest(a.state), digest(b.state));
      // And the silent one is let go once it has failed to answer.
      await until(() => netB.logs.some((line) => /did not answer a request for headers/.test(line)), 'the silent peer to be dropped');
      assert.ok(netB.peers().some((p) => p.address === at(netA)));
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => liar.close(resolve));
    }
  });
});

test('two nodes that list each other keep a single connection between them', async () => {
  await withNetworks(async (start) => {
    const a = newChain();
    const b = newChain();
    const netA = await start(a);
    const netB = await start(b, { peers: [at(netA)] });
    netA.connect(at(netB));
    await until(() => netA.peers().length === 1 && netB.peers().length === 1, 'the two to connect');
    await sleep(600); // long enough for the second connection to be made, noticed and dropped, and for any redial
    assert.equal(netA.peers().length, 1);
    assert.equal(netB.peers().length, 1);
    assert.equal(netA.connections.size, 1);
    assert.equal(netB.connections.size, 1);
    assert.deepEqual(netA.configuredPeers(), [{ address: at(netB), status: 'connected', height: 0 }]);
    assert.deepEqual(netB.configuredPeers(), [{ address: at(netA), status: 'connected', height: 0 }]);
    mine(a, 'alice');
    await until(() => b.tip.height === 1, 'a block over the one connection');
    mine(b, 'bob');
    await until(() => a.tip.height === 2, 'a block the other way');
  });
});

test('a header whose block never arrives does not silence a node or cost honest peers their connection', async () => {
  await withNetworks(async (start) => {
    const a = newChain();
    const b = newChain();
    const d = newChain();
    const c = newChain(); // where the withheld blocks really are
    for (let i = 0; i < 3; i++) {
      const raw = mine(a, 'alice');
      for (const chain of [b, c, d]) chain.receive(raw);
    }
    const x1 = mine(c, 'carol');
    const x2 = mine(c, 'carol'); // blocks 4 and 5 of another branch
    const netA = await start(a);
    const netB = await start(b, { peers: [at(netA)] });
    const netD = await start(d, { peers: [at(netA)] });
    await until(() => netA.peers().length === 2, 'the honest peers to connect');

    // A peer announces both headers and then says nothing more.
    const peer = rawPeer(netA.port, a);
    peer.hello();
    await until(() => netA.peers().length === 3, 'the withholder to connect');
    peer.send(MESSAGE.TIP, x1.subarray(0, 80));
    peer.send(MESSAGE.TIP, x2.subarray(0, 80));
    await until(() => a.bestHeader.height === 5, 'the headers to be taken');
    assert.equal(a.tip.height, 3);
    await until(() => peer.frames.some((f) => f.type === MESSAGE.GETBLOCKS), 'the node to ask for the blocks');

    // Meanwhile a mines its own block 4. It goes out as usual, though a header with more work is known.
    mine(a, 'alice');
    await until(() => b.tip.height === 4 && d.tip.height === 4, 'the honest peers to get the new block');
    // The withholder is let go for not sending what it announced. The honest peer never
    // announced those blocks, so being asked for them and not having them costs it nothing.
    await until(() => peer.closed, 'the withholder to be dropped');
    assert.ok(netA.logs.some((line) => /did not send a block it was asked for/.test(line)));
    await sleep(1000);
    assert.equal(netA.peers().length, 2);
    assert.equal(netB.peers().length, 1);
    assert.equal(netD.peers().length, 1);
    assert.equal(a.tip.height, 4);

    // When the real blocks turn up, all three move to them: that branch has more work.
    // Peers with similar work on a different branch are still connected.
    await start(c, { peers: [at(netA)] });
    await until(() => a.tip.height === 5 && b.tip.height === 5 && d.tip.height === 5, 'the withheld branch to arrive for real');
    assert.ok(sameTip(a, b, c, d));
    assert.equal(digest(a.state), digest(c.state));
    assert.equal(digest(b.state), digest(c.state));
  });
});

test('one large historical write keeps its allowance through smaller messages and gives it back on drain', () => {
  const chain = newChain();
  const network = new PeerNetwork({ chain });
  const big = Buffer.alloc(9 * 1024 * 1024);
  const callbacks = [];
  const socket = {
    writableLength: 0,
    write(data, done) {
      this.writableLength += data.length;
      if (done) callbacks.push(done);
    },
    destroy() {},
  };
  const peer = { socket, place: null };
  network.send(peer, MESSAGE.BLOCK, big);
  network.send(peer, MESSAGE.TIP, Buffer.alloc(80));
  network.send(peer, MESSAGE.PONG, Buffer.alloc(8));
  assert.ok(!peer.closed);
  assert.ok(socket.writableLength > big.length);
  socket.writableLength -= big.length + 9;
  callbacks.shift()();
  assert.equal(peer.largeReply, null);
  network.send(peer, MESSAGE.BLOCK, big);
  const queued = socket.writableLength;
  network.send(peer, MESSAGE.BLOCK, big);
  assert.equal(peer.closed, true);
  assert.equal(socket.writableLength, queued);
});

test('progress on a requested body extends the request timeout but keeps the partial frame deadline', async () => {
  await withNetworks(async (start) => {
    const local = newChain();
    const source = newChain();
    const network = await start(local, { tickMs: 60_000, requestMs: 5_000 });
    const client = rawPeer(network.port, local);
    client.hello();
    const header = mine(source, 'bob').subarray(0, 80);
    client.send(MESSAGE.TIP, header);
    await until(() => network.inflight.has(source.tip.hex), 'a request for the known header');
    const peer = network.ready()[0];
    const request = network.inflight.get(source.tip.hex);
    const partial = frame(MESSAGE.BLOCK, Buffer.concat([header, Buffer.alloc(90_000)]));
    client.socket.write(partial.subarray(0, 89));
    await until(() => peer.buffered === 89, 'the start of a requested frame');
    const first = peer.partialSince;
    request.at = Date.now() - 10_000;
    client.socket.write(partial.subarray(89, 70_000));
    await until(() => peer.buffered === 70_000, 'substantial progress on that frame');
    network.fetch();
    assert.ok(!peer.closed);
    assert.ok(peer.answeredAt > request.at);
    assert.equal(peer.partialSince, first);
    const progress = peer.answeredAt;
    client.socket.write(partial.subarray(70_000, 70_001));
    await until(() => peer.buffered === 70_001, 'one more byte');
    assert.equal(peer.answeredAt, progress, 'a trickle is not progress');
    peer.partialSince = Date.now() - network.deadMs - 1;
    network.tick();
    assert.equal(peer.reason, 'did not finish a message');
  });
});

test('a peer that asks and does not read what it is sent is let go', async () => {
  await withNetworks(async (start) => {
    const a = newChain();
    for (let i = 0; i < 40; i++) mine(a, 'alice');
    // Here 20,000 bytes may wait for a peer; on the network it is megabytes.
    const netA = await start(a, { maxQueued: 20_000 });
    const socket = net.connect({ port: netA.port, host: '127.0.0.1' });
    socket.on('error', () => {});
    let closed = false;
    socket.on('close', () => (closed = true));
    socket.pause(); // it never reads
    socket.write(frame(MESSAGE.HELLO, Buffer.from(JSON.stringify({ v: 2, chain: toHex(a.chainId), nonce: 'aa00aa00aa00aa00', height: 0, work: '0' }))));
    await until(() => netA.peers().length === 1, 'the handshake');
    // Each question names the 40 blocks, and its answer is all of them.
    const ask = frame(MESSAGE.GETBLOCKS, Buffer.concat([Buffer.from([40, 0]), ...a.index.slice(1).map((entry) => entry.hash)]));
    for (let i = 0; i < 2000 && !closed; i++) {
      socket.write(ask);
      if (i % 100 === 99) await sleep(5);
    }
    await until(() => netA.peers().length === 0, 'the peer that does not read to be let go');
    assert.ok(netA.logs.some((line) => /does not read what it is sent/.test(line)));
    socket.destroy();
    // A peer that reads is not touched by any of it.
    const b = newChain();
    await start(b, { peers: [at(netA)] });
    await until(() => b.tip.height === 40, 'an ordinary node to catch up');
  });
});

test('headers are asked for one question at a time: a peer that asks again before its answer has gone out is let go', async () => {
  await withNetworks(async (start) => {
    const a = newChain();
    for (let i = 0; i < 120; i++) mine(a, 'alice');
    const netA = await start(a, { headersPerMessage: 50 });
    const ask = (from) => Buffer.concat([Buffer.from([1, 0]), from]);
    const answers = (peer) => peer.frames.filter((f) => f.type === MESSAGE.HEADERS).map((f) => f.payload);

    // Asking, waiting for the answer and asking again goes on for as long as a peer likes:
    // along the chain as a node does that is catching up, and the same question over and over.
    const patient = rawPeer(netA.port, a);
    patient.hello();
    await until(() => netA.peers().length === 1, 'the handshake');
    let from = a.genesis.hash;
    for (let round = 1; round <= 60; round++) {
      patient.send(MESSAGE.GETHEADERS, ask(from));
      await until(() => answers(patient).length === round || patient.closed, `answer ${round}`);
      assert.equal(patient.closed, false, `question ${round}`);
      const answer = answers(patient)[round - 1];
      assert.equal(answer.readUInt16LE(0), round === 3 ? 20 : 50, `answer ${round}`);
      assert.equal(answer.length, 2 + 80 * answer.readUInt16LE(0));
      // The first three follow the chain to its end; after that it is the first question again.
      from = round < 3 ? hashHeader(answer.subarray(answer.length - 80)) : a.genesis.hash;
    }
    assert.equal(toHex(Buffer.concat(answers(patient).slice(0, 3).map((answer) => answer.subarray(2)))), toHex(a.headers.subarray(80, 80 * 121)));

    // Two questions at once: the second is there before the answer to the first can have gone out.
    const hasty = rawPeer(netA.port, a);
    hasty.hello();
    await until(() => netA.peers().length === 2, 'the handshake');
    const question = frame(MESSAGE.GETHEADERS, ask(a.genesis.hash));
    hasty.socket.write(Buffer.concat([question, question]));
    await until(() => hasty.closed, 'the peer that does not wait to be let go');
    assert.ok(netA.logs.some((line) => /asked for headers again before its last answer had gone out/.test(line)));
    assert.ok(answers(hasty).length <= 1);
    // The one that waits is not touched by it, and neither is a node that catches up in the ordinary way.
    patient.send(MESSAGE.GETHEADERS, ask(a.genesis.hash));
    await until(() => answers(patient).length === 61 || patient.closed, 'one more answer');
    assert.equal(patient.closed, false);
    patient.socket.destroy();
    const b = newChain();
    await start(b, { peers: [at(netA)] });
    await until(() => b.tip.height === 120, 'an ordinary node to catch up, fifty headers at a time');
  });
});

test('a peer that sends a transaction no node would pass on is disconnected; one that is only out of order here is not', async () => {
  await withNetworks(async (start) => {
    const a = newChain();
    for (let i = 0; i < 3; i++) mine(a, 'alice');
    const netA = await start(a);
    const account = a.state.account(id('alice'));
    const pay = { type: 'transfer', to: id('bob'), amount: 5n, fee: 2n, born: account.born };
    const signed = (fields, chainId = a.chainId) => signTx({ ...pay, ...fields }, key('alice'), chainId);
    const forged = (raw) => {
      const out = Buffer.from(raw);
      out[out.length - 1] ^= 1; // the last byte of the signature
      return out;
    };
    let peers = 0;
    const join = async () => {
      const peer = rawPeer(netA.port, a);
      peer.hello();
      peers += 1;
      await until(() => netA.peers().length === peers, 'the handshake');
      return peer;
    };
    const dropped = async (peer, reason) => {
      await until(() => peer.closed, `the peer to be let go: ${reason}`);
      peers -= 1;
      await until(() => netA.peers().length === peers, 'the node to have let it go');
      assert.ok(netA.logs.some((line) => line.includes(reason)), reason);
    };

    // What a node doing its work can send: a transaction, the same one again, one for a
    // later turn, one from an address that holds nothing. And a forged one that is out of
    // order besides: its signature is not looked at, so nothing tells it from the others.
    const honest = await join();
    const first = signed({ nonce: account.nonce });
    honest.send(MESSAGE.TX, first);
    await until(() => a.mempool.length === 1, 'the transaction to be taken');
    honest.send(MESSAGE.TX, first);
    honest.send(MESSAGE.TX, signed({ nonce: account.nonce + 5 }));
    honest.send(MESSAGE.TX, signTx({ ...pay, nonce: 0, born: 0 }, key('nobody'), a.chainId));
    honest.send(MESSAGE.TX, forged(signed({ nonce: account.nonce + 5 })));
    honest.send(MESSAGE.PING, Buffer.alloc(8, 7));
    await until(() => honest.frames.some((f) => f.type === MESSAGE.PONG), 'all of it to have been read');
    assert.equal(honest.closed, false);
    assert.equal(a.mempool.length, 1);

    // Bytes that are no transaction.
    let peer = await join();
    peer.send(MESSAGE.TX, Buffer.from('this is not a transaction'));
    await dropped(peer, 'sent a transaction that cannot be read');
    peer = await join();
    peer.send(MESSAGE.TX, first.subarray(0, first.length - 1));
    await dropped(peer, 'sent a transaction that cannot be read');
    // One that is in order but for its signature, and one signed for another chain.
    const next = signed({ nonce: account.nonce + 1 });
    peer = await join();
    peer.send(MESSAGE.TX, forged(next));
    await dropped(peer, 'sent a transaction with a bad signature');
    peer = await join();
    peer.send(MESSAGE.TX, signed({ nonce: account.nonce + 1 }, sha256(Buffer.from('another chain'))));
    await dropped(peer, 'sent a transaction with a bad signature');
    assert.equal(a.mempool.length, 1);
    assert.equal(netA.logs.filter((line) => /sent a transaction/.test(line)).length, 4);

    // The peer that sent nothing of the kind is still there, and what it sends is still taken.
    assert.equal(honest.closed, false);
    honest.send(MESSAGE.TX, next);
    await until(() => a.mempool.length === 2, 'the next transaction to be taken');
    honest.socket.destroy();
  });
});

test('a message is read whole however it arrives, and one that never finishes ends the connection', async () => {
  await withNetworks(async (start) => {
    const a = newChain();
    const b = newChain();
    for (let i = 0; i < 3; i++) mine(b, 'alice');
    const netA = await start(a, { deadMs: 600, pingMs: 100_000 });
    const peer = rawPeer(netA.port, a);
    peer.hello();
    await until(() => netA.peers().length === 1, 'the handshake');
    // Three blocks in one stream, a few bytes at a time.
    const stream = Buffer.concat([1, 2, 3].map((h) => frame(MESSAGE.BLOCK, b.rawBlock(h))));
    for (let at = 0; at < stream.length; at += 7) {
      peer.socket.write(stream.subarray(at, at + 7));
      if (at % 70 === 0) await sleep(1);
    }
    await until(() => a.tip.height === 3, 'the blocks to be put together');
    assert.equal(peer.closed, false);
    // A message that goes on arriving a byte at a time and would take minutes to be all
    // there. The connection is never silent, and it is ended all the same.
    const slow = frame(MESSAGE.TX, Buffer.alloc(2000));
    let sent = 0;
    const drip = setInterval(() => {
      if (!peer.closed && sent < slow.length) peer.socket.write(slow.subarray(sent, ++sent));
    }, 50);
    try {
      await until(() => peer.closed, 'the unfinished message to end the connection');
    } finally {
      clearInterval(drip);
    }
    assert.ok(netA.logs.some((line) => /did not finish a message/.test(line)));
    assert.ok(!netA.logs.some((line) => /went silent/.test(line)));
  });
});

test('a node deep on its own branch gets to a heavier one a batch of headers at a time', async () => {
  await withNetworks(async (start) => {
    const a = newChain();
    const b = newChain();
    for (let i = 0; i < 3; i++) b.receive(mine(a, 'alice'));
    for (let i = 0; i < 25; i++) mine(a, 'alice'); // a is 25 blocks along its own branch
    for (let i = 0; i < 45; i++) mine(b, 'bob'); // b's branch is longer, and its headers come ten at a time
    const netB = await start(b, { headersPerMessage: 10 });
    await start(a, { peers: [at(netB)], window: 8 });
    // The first batches do not add up to more work than a's own chain. It has to go on
    // asking from where the last batch ended, not from its own best header again.
    await until(() => a.tip.height === 48, 'a to move to the heavier branch');
    assert.ok(sameTip(a, b));
    assert.equal(digest(a.state), digest(b.state));
  });
});

test('a fork deeper than the loose header cache can prove its work and replace the active chain', async () => {
  await withNetworks(async (start) => {
    const params = scaled({ ...OVERRIDES, initialBits: 0x207fffff });
    const a = new Chain({ params, clock: FAR, maxLooseHeaders: 40 });
    const b = newChain(params);
    for (let i = 0; i < 5; i++) b.receive(mine(a, 'alice'));
    for (let i = 0; i < 70; i++) mine(a, 'alice');
    for (let i = 0; i < 82; i++) mine(b, 'bob');
    const changes = [];
    a.on('reorg', ({ fork, dropped }) => changes.push([fork, dropped]));
    const remote = await start(b, { headersPerMessage: 13 }); // straddles the 20-header page boundary
    const local = await start(a, { peers: [at(remote)], window: 8, requestMs: 3000 });
    await until(() => sameTip(a, b) || local.logs.some((s) => s.includes('disconnected')), 'deep fork to finish');
    assert.ok(sameTip(a, b), local.logs.join('\n'));
    assert.deepEqual(changes, [[5, 70]]);
    assert.equal(digest(a.state), digest(b.state));
    assert.equal(local.inflight.size, 0);
    assert.equal(local.ready().length, 1);
  });
});

test('a deep scan fetches no bodies for a losing fork or a changed page and recovers on the same connection', async () => {
  await withNetworks(async (start) => {
    const params = scaled({ ...OVERRIDES, initialBits: 0x207fffff });
    const local = new Chain({ params, clock: FAR, maxLooseHeaders: 16 });
    const source = newChain(params);
    for (let i = 0; i < 36; i++) mine(local, 'alice');
    for (let i = 0; i < 45; i++) mine(source, 'bob');
    const tip = local.tip;
    const net = await start(local, { requestMs: 5000 });
    const batch = (count) => Buffer.concat([Buffer.from([count, 0]), source.headerRange(1, count)]);
    const connect = () => {
      const peer = rawPeer(net.port, local);
      peer.hello({ height: source.tip.height, work: source.tip.work.toString(16) });
      let answers = 0;
      peer.locator = async () => {
        const requests = () => peer.frames.filter((f) => f.type === MESSAGE.GETHEADERS);
        await until(() => requests().length > answers, 'next header request', 4000);
        return requests()[answers++].payload;
      };
      return peer;
    };

    const short = connect();
    await short.locator();
    short.send(MESSAGE.HEADERS, batch(30));
    await short.locator(); // scan from genesis with a sliding window
    short.send(MESSAGE.HEADERS, batch(30));
    await short.locator();
    short.send(MESSAGE.HEADERS, batch(0));
    await until(() => !net.ready()[0]?.scan, 'end of losing fork');
    assert.equal(local.tip, tip);
    assert.ok(local.entries.size <= local.index.length + 18);
    assert.ok(!short.frames.some((f) => f.type === MESSAGE.GETBLOCKS));
    short.socket.destroy();
    await until(() => !net.ready().length, 'end of first connection');

    const peer = connect();
    await peer.locator();
    peer.send(MESSAGE.HEADERS, batch(45));
    await peer.locator();
    peer.send(MESSAGE.HEADERS, batch(45));
    await peer.locator(); // replay must agree with the verified pages
    assert.equal(local.syncTip.height, 37);
    assert.equal(local.downloadTip, tip);
    const changed = batch(8);
    changed[42] ^= 1;
    peer.send(MESSAGE.HEADERS, changed);
    const retry = await peer.locator();
    assert.deepEqual(retry.subarray(2, 34), tip.hash);
    assert.ok(!peer.frames.some((f) => f.type === MESSAGE.GETBLOCKS));
    assert.equal(local.tip, tip);
    peer.send(MESSAGE.HEADERS, batch(45));
    await peer.locator();
    peer.send(MESSAGE.HEADERS, batch(45));
    await peer.locator();
    peer.send(MESSAGE.HEADERS, batch(8));
    await until(() => peer.frames.some((f) => f.type === MESSAGE.GETBLOCKS), 'blocks for a matching page');
    assert.equal(local.tip, tip);
    assert.equal(local.downloadTip.height, 37);
    peer.socket.destroy();
    await until(() => !net.ready().length, 'the source to disconnect');
    assert.equal(local.downloadTip, tip);
    assert.equal(local.syncTip, tip);
    assert.equal(net.inflight.size, 0);
    await start(source, { peers: [at(net)], headersPerMessage: 5 });
    await until(() => sameTip(local, source), 'returning fork to finish');
    assert.equal(digest(local.state), digest(source.state));
  });
});

test('losing a source resumes a reachable fork and a returning source can still win', async () => {
  await withNetworks(async (start) => {
    const local = newChain();
    const longer = newChain();
    const available = newChain();
    for (let i = 0; i < 3; i++) {
      const raw = mine(local, 'alice');
      longer.receive(raw);
      available.receive(raw);
    }
    // Both alternatives fork further back than the cached ledgers.
    for (let i = 0; i < 21; i++) mine(local, 'alice');
    for (let i = 0; i < 31; i++) mine(available, 'bob');
    const headers = [];
    for (let i = 0; i < 37; i++) headers.push(mine(longer, 'carol').subarray(0, 80));
    const net = await start(local, { requestMs: 10_000, window: 4 });
    const first = rawPeer(net.port, local);
    first.hello();
    for (const header of headers) first.send(MESSAGE.TIP, header);
    await until(() => local.bestHeader.hex === longer.tip.hex, 'the strongest headers');
    const other = await start(available, { peers: [at(net)], headersPerMessage: 8 });
    await until(() => net.ready().some((p) => p.lastHeader && p.lastHeader.height > 3 && p.lastHeader.hex === available.index[p.lastHeader.height]?.hex),
      'the second peer to offer its first batch', 5000);
    first.socket.destroy();
    await until(() => sameTip(local, available), 'catch-up over the available fork without a restart', 5000);
    assert.equal(digest(local.state), digest(available.state));
    assert.equal(local.bestHeader.hex, available.tip.hex);
    assert.equal(net.inflight.size, 0);
    assert.equal(other.peers().length, 1);
    assert.equal(local.entries.get(longer.tip.hex).status, 'header');

    await start(longer, { peers: [at(net)], headersPerMessage: 9 });
    await until(() => sameTip(local, longer, available), 'the known stronger branch to become reachable again', 7500);
    assert.equal(digest(local.state), digest(longer.state));
  });
});

test('a short header batch cannot withdraw a newer tip already shown by its sender', async () => {
  await withNetworks(async (start) => {
    const local = newChain();
    const source = newChain();
    const net = await start(local, { requestMs: 10_000 });
    const first = rawPeer(net.port, local);
    const h1 = mine(source, 'bob').subarray(0, 80);
    const h2 = mine(source, 'bob').subarray(0, 80);
    first.hello({ height: 2, work: source.tip.work.toString(16) });
    await until(() => first.frames.some((f) => f.type === MESSAGE.GETHEADERS), 'request for the first batch');
    first.send(MESSAGE.TIP, h1);
    first.send(MESSAGE.TIP, h2);
    first.send(MESSAGE.HEADERS, Buffer.concat([Buffer.from([1, 0]), h1]));
    await until(() => net.ready()[0]?.lastHeader?.height === 1, 'the short batch to arrive');
    assert.equal(local.bestHeader.hex, source.tip.hex);
    assert.equal(net.inflight.size, 2);
    first.socket.destroy();
  });
});

test('a replacement source can supply the same known headers after a disconnect', async () => {
  await withNetworks(async (start) => {
    const local = newChain();
    const source = newChain();
    const net = await start(local, { requestMs: 10_000 });
    const first = rawPeer(net.port, local);
    first.hello();
    for (let i = 0; i < 7; i++) first.send(MESSAGE.TIP, mine(source, 'bob').subarray(0, 80));
    await until(() => local.bestHeader.hex === source.tip.hex, 'headers without bodies');
    first.socket.destroy();
    await until(() => net.peers().length === 0, 'source departure');
    assert.equal(net.inflight.size, 0);
    assert.equal(local.bestHeader, local.tip);
    await start(source, { peers: [at(net)] });
    await until(() => sameTip(local, source), 'download of the same headers from a new source', 5000);
    assert.equal(net.inflight.size, 0);
  });
});

test('two peers answering the same question do not put each other out of use', async () => {
  await withNetworks(async (start) => {
    const a = newChain();
    const twin = newChain();
    for (let i = 0; i < 60; i++) twin.receive(mine(a, 'alice'));
    const netA = await start(a, { headersPerMessage: 10 });
    const netTwin = await start(twin, { headersPerMessage: 10 });
    const n = newChain();
    await start(n, { peers: [at(netA), at(netTwin)], window: 4 });
    // Both are asked and both answer with the same headers. One of them then goes away,
    // and the other is still someone to ask for the rest.
    await until(() => n.bestHeader.height >= 10, 'the first headers');
    await netA.close();
    await until(() => n.tip.height === 60, 'the node to catch up from the peer that stayed', 15_000);
    assert.ok(sameTip(n, twin));
  });
});

test('one address gets a share of the places for callers, and a stranger repeating a nonce costs nobody a connection', async () => {
  await withNetworks(async (start) => {
    const a = newChain();
    const b = newChain();
    const netA = await start(a, { maxInbound: 8 }); // two places for any one address
    const netB = await start(b, { peers: [at(netA)] });
    await until(() => netA.peers().length === 1, 'the real node to connect');
    // The same nonce from another address is not the same node twice.
    const other = net.connect({ port: netA.port, host: '127.0.0.1', localAddress: '127.0.0.2' });
    other.on('error', () => {});
    let otherClosed = false;
    other.on('close', () => (otherClosed = true));
    other.write(frame(MESSAGE.HELLO, Buffer.from(JSON.stringify({ v: 2, chain: toHex(a.chainId), nonce: netB.nonce, height: 0, work: '0' }))));
    await until(() => netA.peers().length === 2, 'the stranger to be taken as a peer of its own');
    await sleep(300);
    assert.equal(netB.peers().length, 1);
    assert.equal(otherClosed, false);
    mine(a, 'alice');
    await until(() => b.tip.height === 1, 'the real node to go on getting blocks');
    // From its own address it is: the later of the two connections goes.
    const same = rawPeer(netA.port, a);
    same.hello({ nonce: netB.nonce });
    await until(() => same.closed || netB.peers().length === 0, 'one of the two to go');
    await until(() => netA.ready().filter((peer) => peer.host === '127.0.0.1').length === 1, 'one connection from that address to stay');
    // Two connections from one address are all it gets here.
    const extra = [rawPeer(netA.port, a), rawPeer(netA.port, a), rawPeer(netA.port, a)];
    await until(() => extra.filter((peer) => peer.closed).length >= 2, 'the callers over the share to be turned away');
    other.destroy();
    for (const peer of extra) peer.socket.destroy();
    same.socket.destroy();
  });
});

test('when every place for callers is taken a new caller is let in, and the one that has been of least use makes way', async () => {
  await withNetworks(async (start) => {
    const a = newChain();
    for (let i = 0; i < 3; i++) mine(a, 'alice');
    const netA = await start(a, { maxInbound: 8 }); // two places for any one address
    const callers = [];
    /** A caller from `address` that says hello and nothing after it. */
    const idle = (address) => {
      const socket = net.connect({ port: netA.port, host: '127.0.0.1', localAddress: address });
      const caller = { socket, address, closed: false };
      socket.on('error', () => {});
      socket.on('data', () => {}); // read, so that the end of the connection is noticed
      socket.on('close', () => (caller.closed = true));
      socket.write(frame(MESSAGE.HELLO, Buffer.from(JSON.stringify({ v: 2, chain: toHex(a.chainId), nonce: toHex(sha256(Buffer.from(`${address}/${callers.length}`))).slice(0, 16), height: 0, work: '0' }))));
      callers.push(caller);
      return caller;
    };
    const there = () => callers.filter((caller) => !caller.closed);
    const settled = (count) => until(() => netA.peers().length === count && netA.places.holders.size === count, `${count} callers to hold a place`);

    // Four addresses take every place, a quarter each.
    const crowd = ['127.0.0.2', '127.0.0.3', '127.0.0.4', '127.0.0.5'];
    for (const address of crowd) {
      idle(address);
      await settled(callers.length);
      idle(address);
      await settled(callers.length);
    }
    assert.equal(netA.places.holders.size, 8);
    const over = idle('127.0.0.2'); // its share is two
    await until(() => over.closed, 'the caller over its address\'s share to be turned away');

    // A node calls. It is let in, the idle caller that has been there longest makes way,
    // and the node catches up.
    const b = newChain();
    const netB = await start(b, { peers: [at(netA)] });
    await until(() => b.tip.height === 3, 'the node that called to catch up');
    await until(() => there().length === 7, 'one idle caller to have made way');
    assert.equal(callers[0].closed, true);
    assert.ok(netA.logs.some((line) => /made way for a new caller/.test(line)));
    await settled(8);

    // The four call again, each as soon as it has a place free. Every such call costs one
    // of their own its place: their addresses hold two, the node's holds one.
    for (let round = 0; round < 12; round++) {
      const short = crowd.find((address) => there().filter((caller) => caller.address === address).length < 2);
      const before = new Set(there());
      idle(short);
      await until(() => there().length === 7 && [...before].some((caller) => caller.closed), `call ${round} to push one of their own out`);
      await settled(8);
      assert.equal(netB.peers().length, 1, `call ${round}`);
    }
    mine(a, 'alice');
    await until(() => b.tip.height === 4, 'the node to go on getting blocks');

    // A second node calls, from an address of its own, and sends a block this one did not
    // have. Then callers come from addresses that hold nothing yet, one after another.
    // The idle ones go first. After them goes the first node, which has sent nothing
    // new. The second, which has, stays.
    const c = newChain();
    for (let h = 1; h <= 4; h++) c.receive(a.rawBlock(h));
    const netC = new PeerNetwork({ chain: c, port: 0, tickMs: 100, requestMs: 400, retryMs: 50, handshakeMs: 2000 });
    netC.dial = function dialFrom(target) {
      // As dial does, from another address of this machine.
      if (!this.running || target.peer) return;
      target.peer = this.setup(net.connect({ host: target.host, port: target.port, localAddress: '127.0.0.9' }), target);
    };
    await netC.listen();
    try {
      netC.connect(at(netA));
      await until(() => netC.peers().length === 1, 'the second node to connect');
      mine(c, 'carol');
      await until(() => a.tip.height === 5, 'its block to arrive');
      const useful = [...netA.places.holders].filter((place) => place.used !== 0);
      assert.deepEqual(useful.map((place) => place.address), ['127.0.0.9']);
      let fresh = 20;
      for (let round = 0; round < 12 && netB.peers().length === 1; round++) {
        idle(`127.0.0.${fresh++}`);
        await sleep(60);
      }
      await until(() => netB.logs.some((line) => /disconnected/.test(line)), 'the node that sent nothing new to make way in its turn');
      for (let round = 0; round < 12; round++) {
        idle(`127.0.0.${fresh++}`);
        await sleep(30);
      }
      assert.equal(netC.peers().length, 1);
      assert.ok(netA.places.holders.has(useful[0]));
      mine(a, 'alice');
      await until(() => c.tip.height === 6, 'the node that was of use to go on getting blocks');
    } finally {
      await netC.close();
      for (const caller of callers) caller.socket.destroy();
    }
  });
});
