import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ApiServer } from '../src/api.js';
import { Chain } from '../src/chain.js';
import { State } from '../src/consensus.js';
import { curveLeader } from '../src/curve-market.js';
import { encodeAddress, keyFromSeed } from '../src/keys.js';
import { LEDGER_EVERY, fromPlain, ledgerFromText, ledgerText, openOutcomes, readLedger, writeLedger } from '../src/ledgerfile.js';
import { mineBlock } from '../src/mining.js';
import { getCurveParams } from '../src/params.js';
import { displayHash } from '../src/pow.js';
import { verifyBalanceProof } from '../src/proof.js';
import { decodeTotals, encodeTotals, keyPath, leafName, leafOf, referenceRoot, smtProve, smtRootFromProof } from '../src/statetree.js';
import { signTx } from '../src/tx.js';
import { sha256, toHex, toJson } from '../src/util.js';
import { verifyLeaves } from '../web/lib/stateproof.js';
import { projectCurve } from '../web/lib/curve-flow.js';

const alice = keyFromSeed(Buffer.alloc(57, 11)), bob = keyFromSeed(Buffer.alloc(57, 22));
const address = encodeAddress('hash', alice.id), id = toHex(alice.id), other = toHex(bob.id);
const policy = { reverseHalfLife: 0, premium: 0, halfLife: 13, adjustment: 120, ratio: 890000, storage: 20_000_000_000_000_000n,
  fee: 0n, backing: 0, lead: 180, window: 360, miners: 123456, blocktime: 60, blocksize: 16384, candidates: 1 };

// Exercise values that are hard to reach on a short local chain, especially
// large branch burns, fractional deposits and counters beyond 32 bits.
function books() {
  const spot = { reserve: 912n, supply: 700n,
    destroyed: 0n, burnFraction: (1n << 128n) - 4n };
  const round = { pass: { ...spot, destroyed: 1n << 126n, burnFraction: 1n << 127n },
    fail: { ...spot, destroyed: 1n << 125n, burnFraction: 1n << 126n },
    opened: 2 ** 34, duration: 3600, ahead: 100, escrow: 29n, premium: 2500 };
  return {
    ratio: 900000, target: 910000, adjustment: 259200, premium: 2500, halfLife: 21600,
    reverseHalfLife: 4294967294, storage: (1n << 128n) - 2n, origin: 890000, since: 1990, spot, round,
    fee: ((1n << 128n) - 1n) / 283n, backing: 765432, lead: 720, window: 1440, miners: 750000,
    blocktime: 60, blocksize: 16384, candidates: 8,
    buybackFraction: (1n << 128n) - 3n,
  };
}

test('genesis root stays fixed, curve totals commit every field of both books, the fractions and the policy', () => {
  const s = new State();
  assert.equal(toHex(s.root()), 'e8ab18904140f8302981ec4cc2943d263fe65a25814ccdf6b762c5cd3998bea9');
  assert.equal(toHex(referenceRoot(s)), toHex(s.root()));
  assert.equal(Object.hasOwn(JSON.parse(ledgerText(s)), 'curve'), false);
  assert.equal(Object.hasOwn(JSON.parse(ledgerText(s)), 'releases'), false);
  s.height = 1;
  s.curve = books();
  const bytes = encodeTotals(s), root = referenceRoot(s);
  assert.deepEqual(decodeTotals(bytes).curve, s.curve);
  function checkFields(record) {
    for (const [field, old] of Object.entries(record)) {
      if (typeof old === 'object') checkFields(old);
      else {
        record[field] = typeof old === 'bigint' ? (old ? old - 1n : 1n) : old + 1;
        assert.notDeepEqual(referenceRoot(s), root, field);
        record[field] = old;
      }
    }
  }
  checkFields(s.curve);
  assert.deepEqual(referenceRoot(s), root);
  assert.throws(() => decodeTotals(bytes.subarray(0, -1)), /cut short/);
  assert.throws(() => decodeTotals(Buffer.concat([bytes, Buffer.from([0])])), /trailing/);
  s.curve.round = null;
  assert.deepEqual(decodeTotals(encodeTotals(s)).curve, s.curve);
  s.curve.target = 1.2;
  assert.throws(() => encodeTotals(s), /counter/);
});

test('one totals proof binds the whole pool and both fractional balances across checkpoints', () => {
  const s = new State();
  s.curve = books();
  s.height = 1;
  s.curve.round = null;
  s.clock = 2 ** 34;
  s.buyback = 17n;
  const root = s.root();
  assert.deepEqual(root, referenceRoot(s));
  const leaf = leafOf(s, leafName.globals);
  const path = keyPath(leaf.key);
  const proof = smtProve(s.tree, path);
  assert.deepEqual(proof.terminal.valueHash, sha256(leaf.value));
  assert.deepEqual(smtRootFromProof(path, proof), root);
  const totals = decodeTotals(leaf.value);
  assert.equal(totals.buyback, 17n);
  assert.equal(totals.curve.buybackFraction, s.curve.buybackFraction);
  assert.equal(totals.curve.spot.burnFraction, s.curve.spot.burnFraction);
  const original = ledgerText(s);
  const restored = ledgerFromText(original);
  assert.equal(restored.buyback, s.buyback);
  assert.equal(restored.curve.buybackFraction, s.curve.buybackFraction);
  assert.equal(restored.curve.spot.burnFraction, s.curve.spot.burnFraction);
  assert.deepEqual(restored.root(), root);
  for (const change of [
    t => { t.buyback++; }, t => { t.curve.buybackFraction++; }, t => { t.curve.spot.burnFraction++; },
  ]) {
    const modified = ledgerFromText(original);
    change(modified);
    modified.changed.add(leafName.globals);
    const valueHash = sha256(leafOf(modified, leafName.globals).value);
    assert.notDeepEqual(modified.root(), root);
    assert.deepEqual(smtRootFromProof(path, { ...proof, terminal: { path, valueHash } }), modified.root());
  }
});

function mine(chain) {
  chain.addBlock(mineBlock(chain, { time: chain.tip.time + 60, minerId: alice.id }));
  assert.deepEqual(chain.state.root(), referenceRoot(chain.state));
}

function fixture(t, dataDir, curveHalfLife = 21600) {
  const params = getCurveParams({ initialBits: 0x2000ffff, easiestBits: 0x2000ffff,
    minFee: 0n, curveBacking: 0, curveLead: 60, curveWindow: 600, curveHalfLife, curveReverseHalfLife: 500000 });
  const clock = () => params.genesisTime + 1_000_000;
  const chain = new Chain({ params, clock, dataDir });
  t.after(() => chain.close());
  const api = new ApiServer({ chain });
  const send = (fields) => {
    const { nonce, born } = chain.pendingState().account(id);
    return chain.addTx(signTx({ nonce, born, fee: 0n, ...fields }, alice, chain.chainId));
  };
  const step = () => mine(chain);
  const proof = (...names) => {
    const data = api.stateProof(new URLSearchParams({ keys: names.join(',') }));
    const tip = { height: chain.tip.height, hash: displayHash(chain.tip.hash),
      header: toHex(chain.tipCommitment().header), chainId: displayHash(chain.chainId), curve: true };
    return { data, tip, names, leaves: verifyLeaves(data, tip, names) };
  };
  const balance = (who) => JSON.parse(toJson(api.proof(encodeAddress('hash', who.id))));
  // On disk, arrange for the first checkpoint to contain both contingent claims.
  while (chain.tip.height < (dataDir ? LEDGER_EVERY - 4 : 1)) step();
  send({ type: 'swap', market: 'spot', side: 'buy', amount: 100n, minOut: 1n, expiry: 100 });
  if (dataDir) send({ type: 'buyback', amount: 1n });
  step();
  if (dataDir) send({ type: 'buyback', amount: 2n });
  const key = send({ type: 'propose', burn: 0n, backing: 4n,
    payments: [{ to: other, amount: 1n }], policy, memo: 'ff' });
  step();
  const open = (failAmount = 15n) => {
    step();
    const order = { type: 'swap', side: 'buy', proposal: 1, key, expiry: 100, minOut: 1n };
    send({ ...order, market: 'pass', amount: 35n });
    if (failAmount) send({ ...order, market: 'fail', amount: failAmount });
    step();
  };
  return { chain, params, clock, open, step, send, proof, balance };
}

test('verified next-block prices use only totals and proposal across fractional deposits and settlement', (t) => {
  const { chain, open, proof, send, step } = fixture(t, undefined, 300);
  const first = proof('g', 'p');
  open();
  send({ type: 'buyback', amount: 500n });
  step();
  const { data, tip, names, leaves } = proof('g', 'p');
  assert.equal(leaves.get('g').buyback, 504n);
  assert.ok(leaves.get('g').curve.buybackFraction > 0n);
  const { pass, fail } = leaves.get('g').curve.round;
  assert.ok(pass.burnFraction > 0n && fail.burnFraction > 0n);
  assert.notEqual(pass.burnFraction, fail.burnFraction);
  assert.deepEqual(Object.keys(data.leaves).sort(), ['g', 'p']);
  for (const bad of [undefined, first.data.leaves.g, { ...data.leaves.g, value: data.leaves.g.value + '00' }]) {
    const altered = structuredClone(data);
    altered.leaves.g = bad;
    assert.throws(() => verifyLeaves(altered, tip, names));
  }
  let paying = false, settled = false;
  for (let i = 0; i < 12; i++) {
    const { leaves: values } = proof('g', 'p');
    const totals = values.get('g');
    const prior = structuredClone(totals);
    const next = projectCurve(totals, values.get('p'), chain.elapsedBefore(chain.tip), 600);
    const expected = chain.nextState().curve;
    if (expected.settling) {
      settled = true;
      expected.round = null;
      delete expected.settling;
    }
    if (next.round && next.round.fail.reserve > totals.curve.round.fail.reserve) paying = true;
    assert.deepEqual(next, expected);
    assert.deepEqual(totals, prior);
    step();
  }
  assert.ok(paying && settled);
  assert.ok(chain.state.buyback < 504n);
});

test('candidate proofs bind every surviving id in numeric order after displacement and before selection', (t) => {
  const { chain, send, step, proof } = fixture(t);
  const first = proof('g', 'c1');
  for (let i = 2; i <= 11; i++) {
    send({ type: 'propose', backing: BigInt(i + 3), burn: 0n, policy: {}, payments: [{ to: other, amount: 1n }] });
  }
  step();
  const ids = Array.from({ length: 10 }, (_, i) => i + 2);
  const { data, tip, names, leaves } = proof('g', 'c1', ...ids.map(i => 'c' + i));
  assert.equal(leaves.get('c1'), null);
  assert.equal(leaves.get('g').lead.id, 11);
  assert.deepEqual(leaves.get('g').candidateIds, ids);
  assert.ok(!Object.hasOwn(data, 'candidateIds'));
  for (const id of ids) assert.equal(leaves.get('c' + id).id, id);
  const stale = structuredClone(data);
  stale.leaves.g = first.data.leaves.g;
  assert.throws(() => verifyLeaves(stale, tip, names));

  const copy = chain.state.clone(), encoded = encodeTotals(copy);
  copy.candidates = new Map([...copy.candidates].reverse());
  assert.deepEqual(encodeTotals(copy), encoded);
  assert.deepEqual(decodeTotals(encoded).candidateIds, ids);
  copy.candidates.delete(2);
  assert.notDeepEqual(encodeTotals(copy), encoded);
  copy.candidates.delete(11);
  assert.throws(() => decodeTotals(encodeTotals(copy)), /Missing proposal leader/);
  // During startup the median clock sometimes stays still for one block.
  const since = chain.state.lead.at;
  for (let i = 0; i < 2 && !chain.state.active; i++) step();
  assert.equal(chain.state.clock - since, 60);
  const selected = proof('g', 'p');
  assert.deepEqual(selected.leaves.get('g').candidateIds, []);
  assert.equal(selected.leaves.get('p').id, 11);
});

test('curve proofs bind policy, spendable matches and remaining branch credits to the same header', (t) => {
  const { chain, params, open, step, proof, balance } = fixture(t);
  const candidate = proof('g', 'c1', 'o' + id);
  assert.deepEqual(candidate.leaves.get('c1').policy, policy);
  assert.deepEqual(candidate.leaves.get('g').candidateIds, [1]);
  assert.equal(candidate.leaves.get('g').curve.round, null);
  assert.equal(verifyBalanceProof(balance(alice), params, address).order, null);
  open();
  const { data, tip, names, leaves } = proof('g', 'p', 'a' + id, 'o' + id, 'o' + other);
  const { active, curve } = chain.state;
  assert.deepEqual(leaves.get('g').curve, curve);
  assert.deepEqual(leaves.get('p').policy, policy);
  assert.deepEqual(leaves.get('g').candidateIds, []);
  for (const key of ['leader', 'leaderAt', 'leaderSince']) {
    assert.ok(!(key in active) && !(key in leaves.get('p')));
  }
  assert.equal(curveLeader(chain.state), 'pass');
  const trader = leaves.get('o' + id);
  const { pass, fail } = curve.round;
  assert.ok(pass.supply > fail.supply && fail.supply > curve.spot.supply);
  // The only trader bought for 35 on Pass and reused 15 of the 35
  // refundable on Fail. Anything owned either way is already spendable.
  assert.equal(leaves.get('a' + id).stash, fail.supply);
  assert.deepEqual(trader, { passHashes: 0n, passStash: pass.supply - fail.supply,
    failHashes: 20n, failStash: 0n });
  assert.deepEqual(trader, active.locks.get(id));
  assert.equal(leaves.get('o' + other), null);
  const original = balance(alice), absent = balance(bob);
  const verified = verifyBalanceProof(original, params, address);
  assert.deepEqual(verified.curve, curve);
  assert.deepEqual(verified.order, trader);
  assert.equal(verified.hashes, leaves.get('a' + id).hashes);
  assert.equal(verifyBalanceProof(absent, params).order, null);
  for (const order of [undefined, absent.order, { ...original.order, value: null },
    { ...original.order, terminal: null, value: null },
    { ...original.order, value: original.order.value + '00' }]) {
    assert.throws(() => verifyBalanceProof({ ...original, order }, params));
  }
  assert.throws(() => verifyBalanceProof(original, { ...params, curve: false }), /market rules/);
  for (const key of ['g', 'p', 'o' + id]) {
    const tampered = structuredClone(data);
    tampered.leaves[key].value += '00';
    assert.throws(() => verifyLeaves(tampered, tip, names), /value has changed/);
  }
  const empty = structuredClone(data);
  empty.leaves['o' + id].terminal = empty.leaves['o' + id].value = null;
  assert.throws(() => verifyLeaves(empty, tip, names), /committed state/);
  assert.throws(() => verifyLeaves(data, { ...tip, height: tip.height + 1 }, names));
  const deadline = curve.round.opened + curve.round.duration;
  while (chain.state.clock < deadline) step();
  assert.equal(chain.state.active, null);
  const after = balance(alice);
  assert.equal(verifyBalanceProof(after, params).order, null);
  assert.throws(() => verifyBalanceProof({ ...after, order: original.order }, params));
});

test('matching the last branch credit removes its leaf, including on replay from an open checkpoint', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-curve-match-'));
  const { chain, params, clock, open, step, send, proof, balance } = fixture(t, dataDir);
  let replay;
  t.after(() => {
    chain.close();
    replay?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  open(0n);
  assert.equal(chain.tip.height, LEDGER_EVERY);
  const key = 'o' + id;
  const before = chain.state.account(id), reward = chain.next.reward;
  const claim = proof(key).leaves.get(key);
  assert.equal(claim.failHashes, 35n);
  assert.ok(claim.passStash > 0n);
  // No escrow installment or buyback has rounded up to a hash yet. The
  // identical trade in Fail uses the refund and exactly matches Pass.
  assert.equal(chain.state.curve.round.escrow, 0n);
  send({ type: 'swap', market: 'fail', side: 'buy', amount: 35n, proposal: 1,
    key: chain.state.active.key, expiry: LEDGER_EVERY + 1, minOut: claim.passStash });
  step();
  const after = chain.state.account(id);
  assert.equal(after.stash, before.stash + claim.passStash);
  assert.equal(after.hashes, before.hashes + reward);
  assert.equal(chain.state.active.locks.size, 0);
  assert.equal(leafOf(chain.state, key).value, null);
  assert.equal(proof(key).leaves.get(key), null);
  assert.equal(verifyBalanceProof(balance(alice), params, address).order, null);
  const text = ledgerText(chain.state), root = chain.state.root(), lines = [];
  chain.close();
  replay = new Chain({ params, clock, dataDir, log: line => lines.push(line) });
  assert.ok(lines.some(line => line.includes('ledger of block ' + LEDGER_EVERY + ' was read from disk')));
  assert.equal(replay.state.active.locks.size, 0);
  assert.equal(ledgerText(replay.state), text);
  assert.deepEqual(replay.state.root(), root);
  assert.deepEqual(referenceRoot(replay.state), root);
});

test('open and settled checkpoints match replay, then a deep reorg removes the payment and its spend', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-curve-restart-'));
  const { chain, params, clock, open } = fixture(t, dataDir);
  let live = chain;
  t.after(() => {
    live.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const restart = (height) => {
    assert.equal(live.tip.height, height);
    const lines = [], root = live.state.root(), text = ledgerText(live.state);
    live.close();
    live = new Chain({ params, dataDir, clock, log: (line) => lines.push(line) });
    assert.ok(lines.some((line) => line.includes('ledger of block ' + height + ' was read from disk')), lines.join('\n'));
    assert.deepEqual(live.state.root(), root);
    assert.equal(ledgerText(live.state), text);
  };
  open();
  restart(LEDGER_EVERY);
  assert.ok(live.state.active.locks.get(id).passStash > 0n);
  assert.equal(live.state.buyback, 7n);
  assert.ok(live.state.curve.buybackFraction > 0n);
  assert.ok(live.state.curve.round.pass.burnFraction > 0n);
  assert.ok(live.state.curve.round.fail.burnFraction > 0n);
  const replay = new Chain({ params, clock });
  t.after(() => replay.close());
  for (let i = 1; i <= 2 * LEDGER_EVERY; i++) {
    if (i > LEDGER_EVERY) mine(live);
    replay.receive(live.rawBlock(i));
    if (i >= LEDGER_EVERY) assert.deepEqual(replay.state.root(), live.state.root());
  }
  restart(2 * LEDGER_EVERY);
  assert.equal(live.state.active, null);
  assert.equal(live.state.curve.round, null);
  assert.equal(live.state.account(other).hashes, 1n);
  assert.equal(live.state.curve.target, policy.ratio);
  assert.equal(live.state.curve.storage, policy.storage);
  assert.equal(live.state.curve.miners, policy.miners);
  assert.equal(live.state.curve.halfLife, policy.halfLife);
  assert.equal(live.state.curve.reverseHalfLife, 0);
  assert.equal(live.state.curve.spot.burnFraction, 0n);
  assert.equal(live.state.curve.window, policy.window);
  assert.deepEqual(live.proposal(1).result, replay.proposal(1).result);
  assert.equal(ledgerText(live.state), ledgerText(replay.state));

  const { nonce, born } = live.state.account(other);
  live.addTx(signTx({ type: 'transfer', to: id, amount: 1n, fee: 0n, nonce, born }, bob, live.chainId));
  mine(live);
  assert.equal(live.state.accounts.has(other), false);

  // Fork immediately before the trades in the first checkpoint. The same
  // proposal now fails. Require the alternative history's persisted result,
  // account absence and reserve to match a clean replay from genesis.
  const fork = new Chain({ params, clock });
  t.after(() => fork.close());
  for (let i = 1; i < LEDGER_EVERY; i++) fork.receive(live.rawBlock(i));
  assert.equal(fork.state.active.key, live.proposal(1).key);
  const oldHeight = live.tip.height;
  while (fork.tip.height < oldHeight + 3) mine(fork);
  assert.equal(fork.proposal(1).status, 'rejected');
  const events = [];
  live.on('reorg', (e) => events.push(e));
  assert.equal(live.receive(fork.rawBlock(LEDGER_EVERY)).status, 'header');
  for (let i = LEDGER_EVERY + 1; i <= fork.tip.height; i++) live.receive(fork.rawBlock(i));
  live.receive(fork.rawBlock(LEDGER_EVERY));
  assert.equal(events.length, 1);
  assert.equal(events[0].dropped, oldHeight - LEDGER_EVERY + 1);
  const checkFork = () => {
    assert.deepEqual(live.stateRoot, fork.stateRoot);
    assert.equal(ledgerText(live.state), ledgerText(fork.state));
    assert.equal(live.state.curve.target, params.curveRatio);
    assert.equal(live.state.curve.storage, params.curveStorage);
    assert.equal(live.state.curve.miners, params.curveMiners);
    assert.equal(live.state.curve.halfLife, params.curveHalfLife);
    assert.equal(live.state.curve.reverseHalfLife, params.curveReverseHalfLife);
    assert.ok(live.state.curve.spot.burnFraction > 0n);
    assert.equal(live.state.curve.window, params.curveWindow);
    assert.equal(live.mempool.length, 0);
    assert.deepEqual(live.proposal(1).result, fork.proposal(1).result);
    const api = new ApiServer({ chain: live });
    const absent = verifyBalanceProof(JSON.parse(toJson(api.proof(encodeAddress('hash', bob.id)))), params);
    assert.equal(absent.exists, false);
    assert.equal(absent.order, null);
    assert.deepEqual(absent.curve, fork.state.curve);
  };
  checkFork();
  live.close();
  live = new Chain({ params, dataDir, clock });
  checkFork();
});

test('curve checkpoints round-trip active claims, reject malformed positions and retain branch burns', (t) => {
  const { chain, open } = fixture(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-curve-ledger-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const candidate = ledgerFromText(ledgerText(chain.state));
  assert.deepEqual(candidate.root(), chain.state.root());
  candidate.candidates.get(1).policy = { ...policy, reverseHalfLife: 1 };
  assert.notDeepEqual(referenceRoot(candidate), chain.state.root());
  open();
  const state = chain.state;
  const block = { chainId: toHex(chain.chainId), height: chain.tip.height, hex: chain.tip.hex };
  const file = writeLedger(dir, block, state);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /^hashstash ledger 9 /);
  for (const retired of [2, 3]) {
    const changed = path.join(dir, 'old-format-' + retired);
    fs.writeFileSync(changed, text.replace(/^hashstash ledger 9 /, 'hashstash ledger ' + retired + ' '));
    assert.throws(() => readLedger(changed, block), /format/);
  }
  const restored = readLedger(file, block);
  assert.deepEqual(restored.root(), state.root());
  assert.deepEqual(restored.active, state.active);
  assert.deepEqual(restored.curve, state.curve);
  assert.equal(ledgerText(restored), ledgerText(state));
  const plain = JSON.parse(ledgerText(restored));
  assert.ok(!('steps' in plain) && !('rentTotal' in plain) && !('byteRent' in plain));
  assert.ok(!('steps' in plain.active) && !('releases' in plain));
  assert.ok(!('stream' in plain.curve) && !('period' in plain.curve) && !('periodEnd' in plain.curve));
  assert.ok(!('capacity' in plain.curve.spot) && !('net' in plain.curve.spot) && !('unspent' in plain.curve.spot));
  assert.throws(() => ledgerFromText(JSON.stringify({ ...plain, rentTotal: '1' })), /obsolete/);
  for (const stale of [{ steps: {} }, { releases: [] }, { active: { ...plain.active, steps: [] } }]) {
    assert.throws(() => ledgerFromText(JSON.stringify({ ...plain, ...stale })), /obsolete|unexpected/);
  }
  for (const bad of [undefined, { '-#': '1' }, { '#': String(1n << 128n) }]) {
    for (const edit of [
      c => { c.buybackFraction = bad; }, c => { c.spot.burnFraction = bad; },
      c => { c.round.pass.burnFraction = bad; }, c => { c.round.fail.burnFraction = bad; },
    ]) {
      const damaged = structuredClone(plain);
      edit(damaged.curve);
      assert.throws(() => ledgerFromText(JSON.stringify(damaged)), /Invalid curve fraction/);
    }
  }
  for (const field of ['release', 'stream', 'period', 'periodEnd', 'reverse', 'reverseFraction']) {
    const damaged = { ...plain, curve: { ...plain.curve, [field]: 0 } };
    assert.throws(() => ledgerFromText(JSON.stringify(damaged)), /obsolete/);
  }
  assert.equal(restored.active.raise, 1n);
  for (const field of ['leader', 'leaderAt', 'leaderSince', 'raise']) {
    assert.ok(!Object.hasOwn(plain.active, field));
    const damaged = { ...plain, active: { ...plain.active, [field]: field === 'leader' ? 'pass' : 1 } };
    assert.throws(() => ledgerFromText(JSON.stringify(damaged)), /obsolete|unexpected/);
  }
  for (const field of ['net', 'capacity', 'unspent', 'anchorH', 'anchorS']) {
    const damaged = structuredClone(plain);
    damaged.curve.round.fail[field] = { '#': '0' };
    assert.throws(() => ledgerFromText(JSON.stringify(damaged)), /obsolete/);
  }
  for (const storage of [undefined, -1, { '#': String(1n << 128n) }]) {
    const damaged = { ...plain, curve: { ...plain.curve, storage } };
    assert.throws(() => ledgerFromText(JSON.stringify(damaged)), /invalid storage fee/);
  }
  const lock = restored.active.locks.get(id);
  for (const field of Object.keys(lock)) {
    lock[field]++;
    assert.notDeepEqual(referenceRoot(restored), state.root(), field);
    lock[field]--;
  }
  delete restored.active.policy.reverseHalfLife;
  assert.notDeepEqual(referenceRoot(restored), state.root(), 'explicit zero differs from omission');
  restored.active.locks.set('not-an-address', lock);
  assert.throws(() => ledgerFromText(ledgerText(restored)), /invalid curve trader/);
  restored.active.locks.delete('not-an-address');
  for (const invalid of [
    { ...lock, stash: 1n }, { ...lock, passStash: -1n },
    { passHashes: 0n, passStash: 0n, failHashes: 0n, failStash: 0n },
  ]) {
    restored.active.locks.set(id, invalid);
    assert.throws(() => ledgerFromText(ledgerText(restored)), /invalid curve position/);
  }
  restored.active.locks.set(id, lock);
  restored.active.offers = new Map([[other, 1n]]);
  assert.throws(() => ledgerFromText(ledgerText(restored)), /unexpected curve proposal fields/);
  delete restored.active.offers;
  const largeBurns = books().round;
  restored.curve.round = largeBurns;
  assert.deepEqual(ledgerFromText(ledgerText(restored)).curve.round, largeBurns);
  assert.throws(() => fromPlain({ '-#': '0' }));
  const log = openOutcomes(dir, { chainId: block.chainId });
  try {
    const result = [{ id: 1, result: { curve: largeBurns } }];
    const at = log.add(block.hex, { minerId: id, reward: 1n, stash: 0n, rent: 0n, fees: 0n, deleted: 0, txCount: 0 }, result);
    assert.deepEqual(log.read(at).resolved, result);
  } finally {
    log.close();
  }
});
