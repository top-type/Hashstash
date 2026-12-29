import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ApiServer } from '../src/api.js';
import { Chain } from '../src/chain.js';
import { audit } from '../src/consensus.js';
import { encodeAddress, keyFromSeed } from '../src/keys.js';
import { LEDGER_EVERY, ledgerText } from '../src/ledgerfile.js';
import { mineBlock } from '../src/mining.js';
import { getCurveParams } from '../src/params.js';
import { displayHash } from '../src/pow.js';
import { verifyBalanceProof } from '../src/proof.js';
import { signTx, txSize } from '../src/tx.js';
import { toHex, toJson } from '../src/util.js';
import { quote } from '../web/lib/curve.js';
import { verifyLeaves } from '../web/lib/stateproof.js';

const params = getCurveParams({
  initialBits: 0x2000ffff, easiestBits: 0x2000ffff,
  curveBacking: 0, curveLead: 0, curveWindow: 600, curveStorage: 3n,
});
const clock = () => params.genesisTime + 1_000_000;
const [alice, bob, carol] = [17, 18, 19].map(n => keyFromSeed(Buffer.alloc(57, n)));
const id = user => toHex(user.id);
const fund = user => ({ type: 'transfer', to: id(user), amount: 4000n, storageFee: 43n * params.curveStorage });
const memo = { type: 'setmemo', memo: 'deadbeef', storageFee: 4n * params.curveStorage };

function send(chain, user, fields) {
  const { nonce, born } = chain.pendingState().account(id(user));
  const fee = chain.params.minFee * BigInt(txSize(fields));
  return chain.addTx(signTx({ ...fields, nonce, born, fee }, user, chain.chainId));
}

function mine(chain, miner = alice) {
  const raw = mineBlock(chain, { time: chain.tip.time + 60, minerId: miner.id });
  chain.addBlock(raw);
  return raw;
}

// Independently verify each stash balance, account lifetime and pending order
// with the single-address CLI proof and the light wallet's multi-leaf proof.
function verify(chain, expected) {
  const { params } = chain;
  audit(chain.state);
  const api = new ApiServer({ chain });
  const keys = ['g', ...expected.flatMap(([user]) => ['a' + id(user), 'o' + id(user)])];
  const data = api.stateProof(new URLSearchParams({ keys: keys.join(',') }));
  const tip = { height: chain.tip.height, hash: displayHash(chain.tip.hash), curve: true,
    chainId: displayHash(chain.chainId), header: toHex(chain.tipCommitment().header) };
  const leaves = verifyLeaves(data, tip, keys);
  for (const [user, stash, born, claim = null] of expected) {
    const address = encodeAddress(params.hrp, user.id);
    const proof = verifyBalanceProof(JSON.parse(toJson(api.proof(address))), params, address);
    assert.equal(proof.blockHash, tip.hash);
    assert.deepEqual([proof.exists, proof.stash, proof.born], [born !== null, stash, born]);
    assert.deepEqual(proof.order, claim);
    const account = leaves.get('a' + id(user));
    assert.deepEqual([account.exists, account.stash, account.born], [proof.exists, proof.stash, proof.born]);
    assert.equal(account.memo ?? null, chain.state.account(id(user)).memo ?? null);
    assert.deepEqual(leaves.get('o' + id(user)), proof.order);
  }
}

test('one template can pay either emptied miner without losing its memo, lifetime or next nonce', t => {
  const chain = new Chain({ params, clock });
  t.after(() => chain.close());
  mine(chain);
  for (const miner of [bob, carol]) {
    for (let i = 0; i < 4; i++) mine(chain, miner);
  }
  const before = new Map();
  for (const miner of [bob, carol]) {
    before.set(miner, chain.state.account(id(miner)));
    send(chain, miner, memo);
    const spend = { type: 'transfer', to: id(alice), amount: 1n };
    const fee = BigInt(txSize(spend)) * params.minFee;
    const hashes = chain.pendingState().account(id(miner)).hashes;
    send(chain, miner, { ...spend, amount: hashes - fee });
    assert.equal(chain.pendingState().account(id(miner)).hashes, 0n);
  }
  const template = chain.template();
  assert.equal(template.txs.length, 4);
  for (const miner of [bob, alice, carol, bob]) {
    assert.deepEqual(template.stateRootFor(miner.id), chain.stateRootAfter(template.txs, miner.id));
  }
  mine(chain, bob);
  assert.deepEqual(chain.stateRoot, template.stateRootFor(bob.id));
  assert.equal(chain.state.accounts.has(id(carol)), false);
  assert.deepEqual(chain.state.account(id(bob)), { ...before.get(bob), hashes: template.reward + template.fees,
    nonce: before.get(bob).nonce + 2, memo: memo.memo });
  assert.throws(() => chain.addTx(template.txs[0]), /nonce/);
  verify(chain, [[bob, 0n, before.get(bob).born], [carol, 0n, null]]);
});

for (const existing of [false, true]) {
  test(`a fork that ${existing ? 'removes' : 'creates'} the recipient drops a payment with a stale signed storage charge`, t => {
    const live = new Chain({ params, clock });
    const fork = new Chain({ params, clock });
    t.after(() => { live.close(); fork.close(); });
    for (let i = 0; i < 4; i++) fork.receive(mine(live));
    mine(live, existing ? bob : carol);
    const payment = { type: 'transfer', to: id(bob), amount: 1n };
    const opening = { ...payment, storageFee: params.curveStorage * 43n };
    send(live, alice, existing ? payment : opening);
    const [raw] = live.template().txs;
    mine(live);
    // The sender and nonce are identical on both branches. The first
    // reward on the other branch alone changes whether Bob already exists.
    live.receive(mine(fork, existing ? carol : bob));
    live.receive(mine(fork, carol));
    live.receive(mine(fork, carol));
    assert.equal(live.tip.hex, fork.tip.hex);
    assert.equal(live.state.accounts.has(id(bob)), !existing);
    assert.equal(live.mempool.length, 0);
    assert.throws(() => live.addTx(raw), /storage fee/);
    assert.deepEqual(live.stateRoot, fork.stateRoot);
    const prior = live.state.account(id(bob)).hashes;
    const updated = existing ? opening : payment;
    send(live, alice, updated);
    const fees = live.template().fees;
    mine(live);
    const network = params.minFee * BigInt(txSize(updated));
    assert.equal(live.state.buyback, network - fees + (updated.storageFee ?? 0n));
    assert.equal(live.state.account(id(bob)).hashes, prior + 1n);
    audit(live.state);
  });
}

test('reorg restores the surviving burn, both half-lives and fractional amounts after a decision switched off burns', t => {
  const profile = getCurveParams({
    initialBits: 0x2000ffff, easiestBits: 0x2000ffff, minFee: 0n,
    curveLead: 0, curveWindow: 360, curveHalfLife: 480, curveReverseHalfLife: 6000,
  });
  const live = new Chain({ params: profile, clock });
  const fork = new Chain({ params: profile, clock });
  t.after(() => { live.close(); fork.close(); });
  for (let i = 0; i < 64; i++) fork.receive(mine(live));
  const buy = { type: 'swap', side: 'buy', minOut: 1n, expiry: 100 };
  send(live, alice, { ...buy, market: 'spot', amount: 6000n });
  fork.receive(mine(live));
  const key = send(live, alice, { type: 'propose', policy: { halfLife: 120, reverseHalfLife: 0 },
    payments: [], burn: 0n, backing: 333n });
  fork.receive(mine(live));
  const prior = live.state.burned;
  const branch = [];
  for (const [chain, market, amount] of [[live, 'pass', 7000n], [fork, 'fail', 2500n]]) {
    send(chain, alice, { ...buy, market, proposal: 1, key, amount });
    for (let i = 0; i < profile.curveWindow / profile.targetSpacing; i++) {
      const raw = mine(chain);
      if (chain === fork) branch.push(raw);
      if (chain.state.active) assert.equal(chain.state.burned, prior);
    }
    const { result } = chain.proposal(1);
    assert.equal(result.outcome, market);
    assert.equal(chain.state.burned, prior + result.curve[market].destroyed);
    assert.equal(chain.state.curve.spot.destroyed, 0n);
    audit(chain.state);
  }
  assert.notEqual(fork.state.burned, live.state.burned);
  assert.equal(live.state.curve.spot.burnFraction, 0n);
  assert.ok(fork.state.curve.spot.burnFraction > 0n);
  mine(live);
  branch.push(mine(fork), mine(fork));
  assert.notEqual(live.state.buyback, fork.state.buyback);
  assert.notEqual(live.state.curve.buybackFraction, fork.state.curve.buybackFraction);
  for (const raw of branch) live.receive(raw);
  assert.equal(live.tip.hex, fork.tip.hex);
  assert.equal(live.state.curve.halfLife, profile.curveHalfLife);
  assert.equal(live.state.curve.reverseHalfLife, profile.curveReverseHalfLife);
  assert.equal(live.proposal(1).result.outcome, 'fail');
  assert.equal(live.state.burned, fork.state.burned);
  assert.deepEqual(live.stateRoot, fork.stateRoot);
  assert.equal(ledgerText(live.state), ledgerText(fork.state));
  assert.equal(live.mempool.length, 0);
  audit(live.state);
});

for (const [cheaper, split] of [['pass', false], ['fail', false], ['fail', true]]) {
  const route = split ? 'successive Fail and Pass buys' : `a Both buy with cheaper ${cheaper} stash`;
  test(`storage after ${route} leaves an idle miner's template consistent with replay`, t => {
    const profile = getCurveParams({ initialBits: 0x2000ffff, easiestBits: 0x2000ffff,
      curveLead: 0, curveWindow: 1200, curveStorage: params.curveStorage });
    const live = new Chain({ params: profile, clock });
    const replay = new Chain({ params: profile, clock });
    t.after(() => { live.close(); replay.close(); });
    assert.ok(profile.minFee > 0n && profile.curveStorage > 0n);
    for (let i = 0; i < 51; i++) mine(live);
    for (let i = 0; i < 9; i++) mine(live, bob);
    const swap = { type: 'swap', side: 'buy', minOut: 1n, expiry: 100 };
    send(live, alice, { ...swap, market: 'spot', amount: 10000n });
    mine(live);
    const key = send(live, alice, { type: 'propose', policy: { premium: 0 }, payments: [],
      burn: 0n, backing: 100n });
    mine(live);
    const conditional = { ...swap, proposal: 1, key };
    send(live, alice, { ...conditional, market: cheaper, side: 'sell',
      amount: live.state.account(id(alice)).stash * 3n / 4n });
    mine(live);
    const amount = 1200n;
    send(live, bob, { ...conditional, market: split ? 'fail' : 'both', amount });
    const pay = { type: 'transfer', to: id(alice), amount: 1n };
    const fee = profile.minFee * BigInt(txSize(pay));
    const second = { ...conditional, market: 'pass', amount };
    const reserved = split ? profile.minFee * BigInt(txSize(second)) : 0n;
    send(live, bob, { ...pay, amount: live.pendingState().account(id(bob)).hashes - fee - reserved });
    mine(live);
    const who = id(bob), start = live.state.account(who);
    const extra = live.state.active.locks.get(who)[cheaper + 'Stash'];
    assert.ok(start.hashes === reserved && extra > 0n);

    // The second leg can reuse the unused input from the first buy, but
    // its fee requires the hashes Bob kept available.
    if (split) {
      assert.equal(start.stash, 0n);
      send(live, bob, second);
    }
    mine(live);
    const free = live.state.account(who).stash;
    const credit = live.state.active.locks.get(who);
    assert.ok(free > 0n);
    if (!split) {
      assert.equal(free, start.stash);
      assert.equal(credit[cheaper + 'Stash'], extra);
    }
    verify(live, [[bob, free, start.born, credit]]);

    // A memo update cannot draw on stash. Explicitly sell a fixed amount
    // on both sides, then spend the guaranteed proceeds in the same block.
    assert.equal(live.state.account(who).hashes, 0n);
    assert.throws(() => send(live, bob, memo), /not enough hashes/);
    const sale = { ...conditional, market: 'both', side: 'sell', amount: free * 3n / 4n };
    const { round, ratio } = live.pendingState().curve;
    const guaranteed = quote(round[cheaper], ratio, 'sell', sale.amount);
    send(live, bob, sale);
    send(live, bob, memo);
    mine(live);
    const paid = live.state.account(who);
    assert.equal(paid.stash, free - sale.amount);
    assert.equal(paid.hashes, guaranteed - BigInt(txSize(sale) + txSize(memo)) * profile.minFee - memo.storageFee);
    assert.equal(paid.memo, memo.memo);
    const claim = structuredClone(live.state.active.locks.get(who));
    assert.equal(claim[cheaper + 'Stash'], credit[cheaper + 'Stash']);
    assert.equal(claim[cheaper + 'Hashes'], 0n);
    for (let i = 0; i < 5; i++) mine(live);
    assert.deepEqual(live.state.account(who), paid);
    assert.deepEqual(live.state.active.locks.get(who), claim);
    const reward = live.next.reward;
    const root = live.template().stateRootFor(bob.id);
    assert.deepEqual(root, live.stateRootAfter([], bob.id));
    mine(live, bob);
    assert.deepEqual(live.stateRoot, root);
    assert.deepEqual(live.state.account(who), { ...paid, hashes: paid.hashes + reward });
    for (let h = 1; h <= live.tip.height; h++) replay.receive(live.rawBlock(h));
    assert.deepEqual(replay.stateRoot, root);
    while (live.state.active && live.tip.height < 85) replay.receive(mine(live));
    const outcome = cheaper === 'pass' ? 'fail' : 'pass';
    assert.equal(live.proposal(1).result.outcome, outcome);
    assert.deepEqual(replay.stateRoot, live.stateRoot);
    assert.equal(live.state.account(who).hashes, paid.hashes + reward + claim[outcome + 'Hashes']);
    verify(live, [[bob, paid.stash + claim[outcome + 'Stash'], start.born]]);
  });
}

test('a fork replaces a funded swap, explicit sale, memo and the resulting conditional claims', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-swap-reorg-'));
  let live = new Chain({ params, clock, dataDir });
  const fork = new Chain({ params, clock });
  t.after(() => {
    live.close();
    fork.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const restart = (height = LEDGER_EVERY) => {
    const lines = [], previous = ledgerText(live.state);
    live.close();
    live = new Chain({ params, clock, dataDir, log: line => lines.push(line) });
    assert.ok(lines.some(line => line.includes('ledger of block ' + height + ' was read from disk')), lines.join('\n'));
    assert.equal(ledgerText(live.state), previous);
  };
  while (live.tip.height < LEDGER_EVERY - 4) mine(live);
  send(live, alice, { type: 'swap', market: 'spot', side: 'buy', amount: 7000n, minOut: 1n, expiry: LEDGER_EVERY });
  mine(live);
  const supply = live.state.stashSupply, locked = supply / 4n, liquid = supply - locked;
  const key = send(live, alice, { type: 'propose', policy: { premium: 3000 },
    payments: [], burn: 0n, backing: 1n });
  mine(live);
  const opening = live.pendingState().curve;
  const aliceClaim = { passHashes: quote(opening.round.pass, opening.ratio, 'sell', locked),
    passStash: 0n, failHashes: 0n, failStash: locked };
  send(live, alice, { type: 'swap', market: 'pass', side: 'sell', amount: locked,
    minOut: 1n, expiry: LEDGER_EVERY, proposal: 1, key });
  mine(live);
  for (let h = 1; h < LEDGER_EVERY; h++) fork.receive(live.rawBlock(h));

  // Alice and the new buyer are the only stash holders. Infer the buyer's
  // balances from book supplies and the difference in sale proceeds.
  function checkBuyer(chain, user, extra = 0n) {
    const { pass, fail } = chain.state.curve.round;
    const inPass = pass.supply - liquid, inFail = fail.supply - supply;
    const shared = inPass < inFail ? inPass : inFail;
    assert.equal(chain.state.account(id(user)).stash, shared);
    const claim = chain.state.active.locks.get(id(user));
    assert.deepEqual(claim, { passHashes: 0n, passStash: inPass - shared,
      failHashes: extra, failStash: inFail - shared });
    return claim;
  }

  function buy(chain, user) {
    const next = chain.pendingState();
    const { round, ratio } = next.curve;
    const balance = next.account(id(user)).hashes;
    assert.equal(balance, fund(user).amount); // sender paid the creation charge
    const order = { type: 'swap', market: 'both', side: 'buy', amount: balance, minOut: 1n,
      expiry: LEDGER_EVERY + 1, proposal: 1, key };
    assert.throws(() => send(chain, user, order), /cover the fee/);
    const amount = balance - params.minFee * BigInt(txSize(order));
    const gross = [round.pass, round.fail].map(b => quote(b, ratio, 'buy', amount));
    send(chain, user, { ...order, amount });
    const raw = mine(chain);
    const { stash, hashes } = chain.state.account(id(user));
    assert.equal(hashes, 0n);
    assert.equal(stash, gross[0] < gross[1] ? gross[0] : gross[1]);
    const claim = checkBuyer(chain, user);
    assert.ok(claim.passStash || claim.failStash);
    return { raw, stash, claim };
  }
  function sellAndStore(chain, user, update) {
    assert.throws(() => send(chain, user, update), /not enough hashes/);
    const { round, ratio } = chain.pendingState().curve;
    const amount = chain.state.account(id(user)).stash / 2n;
    const low = quote(round.pass, ratio, 'sell', amount);
    const high = quote(round.fail, ratio, 'sell', amount);
    assert.ok(low < high);
    const sale = { type: 'swap', market: 'both', side: 'sell', amount, minOut: low,
      expiry: LEDGER_EVERY + 2, proposal: 1, key };
    send(chain, user, sale);
    send(chain, user, update);
    const raw = mine(chain);
    const fees = params.minFee * BigInt(txSize(sale) + txSize(update)) + update.storageFee;
    assert.equal(chain.state.account(id(user)).hashes, low - fees);
    return { raw, extra: high - low, amount };
  }
  send(live, alice, fund(bob));
  mine(live);
  restart();
  verify(live, [[alice, liquid, 1, aliceClaim], [bob, 0n, LEDGER_EVERY], [carol, 0n, null]]);
  const abandoned = buy(live, bob);
  const sold = sellAndStore(live, bob, memo);
  const abandonedAfterFee = live.state.account(id(bob)).stash;
  assert.equal(abandonedAfterFee, abandoned.stash - sold.amount);
  assert.equal(live.state.account(id(bob)).memo, memo.memo);
  verify(live, [[bob, abandonedAfterFee, LEDGER_EVERY, checkBuyer(live, bob, sold.extra)], [carol, 0n, null]]);

  // On the other branch Alice funds Carol instead. Bob's purchase can no
  // longer enter the mempool and only Carol pays to store a memo.
  send(fork, alice, fund(carol));
  const funding = mine(fork);
  const replacement = buy(fork, carol);
  assert.equal(replacement.stash, abandoned.stash);
  assert.deepEqual(replacement.claim, abandoned.claim);
  const resale = sellAndStore(fork, carol, { ...memo, memo: 'baadf00d' });
  assert.equal(resale.extra, sold.extra);
  const branch = [funding, replacement.raw, resale.raw];
  assert.equal(fork.state.account(id(carol)).stash, abandonedAfterFee);
  branch.push(mine(fork));
  const afterFee = fork.state.account(id(carol)).stash;
  assert.equal(afterFee, abandonedAfterFee);
  // A checkpoint restart has discarded the ledger just before the fork.
  // Present the heavier header path first so validating its bodies warrants replay.
  for (const raw of branch) live.addHeader(raw.subarray(0, 80));
  for (const raw of branch) live.receive(raw);
  const checkFork = () => {
    assert.equal(live.tip.hex, fork.tip.hex);
    assert.deepEqual(live.stateRoot, fork.stateRoot);
    assert.equal(live.mempool.length, 0);
    assert.equal(live.state.account(id(carol)).memo, 'baadf00d');
    const claim = checkBuyer(fork, carol, resale.extra);
    assert.deepEqual(checkBuyer(live, carol, resale.extra), claim);
    verify(live, [[alice, liquid, 1, aliceClaim], [bob, 0n, null], [carol, afterFee, LEDGER_EVERY, claim]]);
  };
  checkFork();
  restart();
  checkFork();
  while (live.state.active && live.tip.height < LEDGER_EVERY + 12) live.receive(mine(fork));
  assert.equal(live.proposal(1).status, 'rejected');
  assert.equal(live.state.resolved[0].locks.size, 0);
  const settled = fork.state.account(id(carol)).stash;
  assert.ok(settled > 0n);
  verify(live, [[alice, supply, 1], [bob, 0n, null], [carol, settled, LEDGER_EVERY]]);
  assert.equal(live.state.stashSupply, supply + settled);
  assert.deepEqual(live.stateRoot, fork.stateRoot);

  // Restore the archived result from disk, without replaying its settlement.
  while (live.tip.height < 2 * LEDGER_EVERY) live.receive(mine(fork));
  restart(2 * LEDGER_EVERY);
  assert.equal(live.proposal(1).locks.size, 0);
  assert.equal(live.proposal(1).result.outcome, 'fail');
  assert.deepEqual(live.proposal(1).result, fork.proposal(1).result);
  const remaining = fork.state.account(id(carol)).stash;
  assert.equal(remaining, settled);
  assert.equal(live.state.account(id(carol)).memo, 'baadf00d');
  assert.deepEqual(live.stateRoot, fork.stateRoot);
  verify(live, [[alice, supply, 1], [bob, 0n, null], [carol, remaining, LEDGER_EVERY]]);
});
