import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as pause } from 'node:timers/promises';
import { getCurveParams } from '../src/params.js';
import { startNode } from '../src/node.js';
import { audit, digest } from '../src/consensus.js';
import { encodeAddress, keyFromSeed } from '../src/keys.js';
import { StratumMiner } from '../src/miner.js';
import { bitsToTarget, work } from '../src/pow.js';
import { mineBlock } from '../src/mining.js';
import { signTx } from '../src/tx.js';
import { toHex } from '../src/util.js';

const params = getCurveParams({
  initialBits: 0x2000ffff, easiestBits: 0x2000ffff,
  minFee: 0n, minBackingDivisor: 0, curveStorage: 2n, curveLead: 0, curveWindow: 360, curveHalfLife: 180,
});
const options = { params, apiPort: 0, stratumPort: 0, p2pPort: 0 };
const alice = keyFromSeed(Buffer.alloc(57, 41));
const recipient = toHex(keyFromSeed(Buffer.alloc(57, 42)).id);
const spot = { type: 'swap', market: 'spot', side: 'buy', amount: 1000n, minOut: 1n, expiry: 50 };
const proposal = {
  type: 'propose', burn: 0n, backing: 10n,
  payments: [{ to: recipient, amount: 5n }], policy: { premium: 1500, storage: 7n, reverseHalfLife: 600 },
};

function place(chain, fields) {
  const { nonce, born } = chain.pendingState().account(toHex(alice.id));
  return chain.addTx(signTx({ fee: 0n, nonce, born, ...fields }, alice, chain.chainId));
}

function step(chain) {
  const block = mineBlock(chain, { time: chain.tip.time + 60, minerId: alice.id });
  chain.addBlock(block);
  audit(chain.state);
  return block;
}

async function until(check) {
  const deadline = Date.now() + 15000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('local peer synchronization timed out');
    await pause(10);
  }
}

test('two loopback nodes replace an approved payout with an open decision, then settle Fail together', async (t) => {
  const first = await startNode(options);
  t.after(() => first.close());
  const second = await startNode(options);
  t.after(() => second.close());
  const a = first.chain, b = second.chain;
  a.clock = b.clock = () => params.genesisTime + 1_000_000;
  for (let i = 0; i < 11; i++) b.receive(step(a));
  place(a, spot);
  b.receive(step(a));

  const old = place(a, proposal);
  step(a);
  place(a, { ...spot, market: 'pass', proposal: 1, key: old });
  do step(a); while (a.state.active && a.tip.height < 25);
  assert.equal(a.proposal(1).status, 'approved');
  assert.equal(a.proposal(1).result.outcome, 'pass');
  assert.equal(a.state.account(recipient).hashes, 5n);
  assert.equal(a.state.curve.premium, 1500);
  assert.equal(a.state.curve.storage, 7n);
  assert.equal(a.state.curve.reverseHalfLife, 600);
  assert.equal(a.state.buyback, 3n); // six blocks, two half-lives, 2.5 hashes still in the pool
  assert.equal(a.proposal(1).raise, proposal.payments[0].amount);
  assert.equal(a.state.curve.spot.reserve + a.state.buyback, 2000n + proposal.backing - a.proposal(1).raise);

  // Another branch selected a different signed proposal with the same number.
  while (b.tip.height < a.tip.height - 2) step(b);
  const key = place(b, { ...proposal, memo: 'abcd' });
  assert.notEqual(key, old);
  step(b);
  place(b, { ...spot, market: 'fail', proposal: 1, key, amount: 333n });
  while (b.tip.height <= a.tip.height) step(b);
  assert.equal(b.state.active.key, key);
  const events = [];
  a.on('reorg', event => events.push(event));
  first.p2p.connect('127.0.0.1:' + second.p2p.port);
  await until(() => a.tip.hex === b.tip.hex);
  assert.equal(events.length, 1);
  assert.equal(a.state.active.key, key);
  assert.equal(a.state.account(recipient).hashes, 0n);
  assert.equal(a.mempool.length, 0);
  assert.equal(a.state.curve.premium, params.curvePremium);
  assert.equal(a.state.curve.reverseHalfLife, 0);
  assert.equal(a.state.curve.storage, params.curveStorage);
  assert.equal(digest(a.state), digest(b.state));
  audit(a.state);

  // The first purchase left 333 hashes available only on Pass. Relay a
  // second swap that reuses some and makes the matching stash spendable.
  const id = toHex(alice.id), before = a.state.account(id);
  assert.equal(a.state.active.locks.get(id).passHashes, 333n);
  place(a, { ...spot, market: 'pass', proposal: 1, key, amount: 20n });
  await until(() => b.mempool.length === 1);
  const pending = b.pendingState();
  assert.equal(pending.account(id).hashes, before.hashes);
  assert.ok(pending.account(id).stash > before.stash);
  assert.equal(pending.active.locks.get(id).passHashes, 313n);
  do step(b); while (b.state.active && b.tip.height < 30);
  await until(() => a.tip.hex === b.tip.hex);
  assert.equal(a.proposal(1).status, 'rejected');
  assert.equal(a.proposal(1).result.outcome, 'fail');
  assert.deepEqual(a.proposal(1).result, b.proposal(1).result);
  assert.equal(a.state.account(recipient).hashes, 0n);
  assert.equal(a.state.curve.spot.reserve + a.state.buyback, 1333n + proposal.backing);
  assert.equal(a.state.buyback, 3n);
  assert.ok(a.state.curve.buybackFraction > 0n);
  assert.equal(a.state.curve.storage, params.curveStorage);
  assert.equal(a.state.account(id).stash, a.state.curve.spot.supply);
  assert.equal(digest(a.state), digest(b.state));
  assert.deepEqual(a.stateRoot, b.stateRoot);
  audit(a.state);

  // Paid account growth also has to relay and settle at the restored rate.
  const beforeMemo = a.state.account(id);
  const storageFee = 2n * params.curveStorage;
  place(a, { type: 'setmemo', memo: '00ab', storageFee });
  await until(() => b.mempool.length === 1);
  assert.equal(b.pendingState().account(id).hashes, beforeMemo.hashes - storageFee);
  step(b);
  await until(() => a.tip.hex === b.tip.hex);
  assert.equal(a.state.account(id).memo, '00ab');
  assert.equal(a.state.buyback, 2n + storageFee); // one whole hash left the pool before the memo arrived
  assert.deepEqual(a.stateRoot, b.stateRoot);
  audit(a.state);
});

test('the curve node refuses nonlocal services and discovery before opening sockets', async () => {
  for (const invalid of [
    { apiHost: '0.0.0.0' }, { p2pHost: '::' }, { stratumHost: '0.0.0.0' },
    { peers: ['example.invalid:18443'] }, { seeds: ['example.invalid'] },
    { publicStratum: '192.0.2.1:13333' },
  ]) await assert.rejects(startNode({ ...options, ...invalid }), /loopback/);
});

test('the isolated Stratum node pays the full expected work on a new local chain', async () => {
  const profile = getCurveParams();
  const local = await startNode({ ...options, params: profile });
  // The server already has its first template. Keep its timestamp valid
  // even on test machines whose wall clock predates this genesis.
  local.chain.clock = () => Math.max(Math.floor(Date.now() / 1000), profile.genesisTime + 10);
  const miner = new StratumMiner({ address: encodeAddress('hash', alice.id), port: local.stratum.port });
  try {
    await Promise.all([once(local.chain, 'block', { signal: AbortSignal.timeout(30000) }), miner.connect()]);
    const reward = work(bitsToTarget(profile.initialBits));
    assert.equal(local.chain.state.account(toHex(alice.id)).hashes, reward);
    assert.equal(local.chain.state.stashSupply, 0n);
    assert.equal(local.chain.state.curve.spot.reserve, 0n);
    assert.equal(local.chain.state.minted, reward);
    audit(local.chain.state);
  } finally {
    miner.stop();
    await local.close();
  }
});
