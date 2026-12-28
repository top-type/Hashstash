import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getPublicParams } from '../src/params.js';
import { ledgerFromText, ledgerText } from '../src/ledgerfile.js';
import { scaled } from '../test-support/scaled.js';
import { eh, said } from '../test-support/amounts.js';
import {
  State, applyTx, audit, digest, feePerByte, minimumBacking, candidateLimit, startBlock, processBlock, TxError,
} from '../src/consensus.js';
import { signTx, decodeTx, txSize } from '../src/tx.js';
import { keyFromSeed, seedFromPassphrase } from '../src/keys.js';
import { bitsToTarget, work } from '../src/pow.js';
import { sha256, toHex } from '../src/util.js';

const TARGET = bitsToTarget(0x1f00ffff);
const REWARD = work(TARGET); // 65537 hashes per block

function world(overrides = {}) {
  const params = scaled({ curveLead: 0, curveWindow: 15, minFee: 0n, ...overrides });
  const chainId = sha256(Buffer.from('test-chain'));
  const keys = {};
  const queued = {};
  const closed = new Map(); // proposals that have left the ledger, kept as history
  let state = new State();
  const key = (name) => (keys[name] ??= keyFromSeed(seedFromPassphrase(`seed:${name}`)));
  const id = (name) => toHex(key(name).id);
  const ctx = () => ({ height: state.height + 1, params, chainId, reward: REWARD });
  /** The least the next block takes as the fee of a transaction with these fields: so much for each of its bytes. */
  const least = (fields) => feePerByte(state, REWARD, params) * BigInt(txSize(fields));
  /** The state as the next block's transactions meet it: that block begun. */
  const scratch = () => {
    const s = state.clone();
    startBlock(s, { height: state.height + 1, target: TARGET }, params);
    return s;
  };
  return {
    params,
    chainId,
    id,
    ctx,
    scratch,
    least,
    get state() {
      return state;
    },
    /** A signed transaction from `name`, using the next unused nonce. */
    tx(name, fields) {
      const account = state.account(id(name));
      const nonce = account.nonce + (queued[name] ?? 0);
      queued[name] = (queued[name] ?? 0) + 1;
      return decodeTx(signTx({ fee: least(fields), nonce, born: account.born, ...fields }, key(name), chainId));
    },
    /** A signed transaction with an explicitly chosen nonce. */
    signed(name, fields) {
      return decodeTx(signTx({ fee: least(fields), born: state.account(id(name)).born, ...fields }, key(name), chainId));
    },
    /** Asserts that a transaction from `name` would be rejected in the next block. */
    rejects(name, fields, pattern) {
      const s = scratch();
      const account = s.account(id(name));
      const tx = decodeTx(signTx({ fee: least(fields), nonce: account.nonce, born: account.born, ...fields }, key(name), chainId));
      const before = digest(s);
      assert.throws(() => applyTx(s, tx, ctx()), (e) => e instanceof TxError && pattern.test(e.message), String(pattern));
      assert.equal(digest(s), before, 'a rejected transaction must not change the state');
    },
    /** The next block. `elapsed` is the seconds that passed before it; left out, it came on schedule. */
    block(txs = [], miner = 'miner', elapsed) {
      const next = state.clone();
      const out = processBlock(next, { height: state.height + 1, minerId: id(miner), target: TARGET, txs, elapsed }, { params, chainId });
      audit(next);
      state = next;
      for (const p of out.resolved) closed.set(p.id, p);
      for (const k of Object.keys(queued)) delete queued[k];
      return out;
    },
    blocks(n) {
      for (let i = 0; i < n; i++) this.block();
    },
    until(height) {
      while (state.height < height) this.block();
    },
    account(name) {
      return state.account(id(name));
    },
    /** A proposal by number: competing, under consideration, or history. */
    proposal(n = 1) {
      return state.proposal(n) ?? closed.get(n);
    },
    /** The key a transaction must quote for proposal n. */
    key(n = 1) {
      return (state.proposal(n) ?? closed.get(n))?.key ?? '00'.repeat(32);
    },
  };
}

function governed(overrides) {
  const w = world(overrides);
  for (const miner of ['alice', 'bob', 'carol']) w.block([], miner);
  w.block([w.tx('carol', { type: 'swap', market: 'spot', side: 'buy', amount: 10000n, minOut: 1n, expiry: 4 })], 'carol');
  return w;
}

const passBuy = w => ({
  type: 'swap', side: 'buy', market: 'pass', amount: 30000n,
  minOut: 1n, expiry: w.state.height + 1, proposal: 1, key: w.key(),
});
const propose = (w, extra = {}) =>
  w.tx('alice', {
    type: 'propose',
    raise: 1000n,
    policy: {},
    burn: 400n,
    payments: [{ to: w.id('dave'), amount: 600n }],
    backing: 1n,
    ...extra,
  });
const back = (w, who, amount, proposal = 1) => w.tx(who, { type: 'back', proposal, key: w.key(proposal), amount });

// ---------------------------------------------------------------------------
// Money

test('mining mints exactly one coin per expected hash', () => {
  const w = world();
  for (let i = 0; i < 7; i++) w.block([], i % 2 ? 'alice' : 'bob');
  assert.equal(REWARD, 65537n);
  assert.equal(w.state.minted, 7n * REWARD);
  assert.equal(w.account('alice').hashes, 3n * REWARD);
  assert.equal(w.account('bob').hashes, 4n * REWARD);
});

test('transfers move hashes, their fees are split between the miner and the buyback, and stash cannot be transferred', () => {
  const w = governed();
  const supply = w.state.stashSupply;
  w.block(
    [
      w.tx('alice', { type: 'transfer', to: w.id('dave'), amount: 1000n, fee: 7n }),
      w.tx('alice', { type: 'transfer', to: w.id('dave'), amount: 50n, fee: 3n }),
    ],
    'erin',
  );
  assert.equal(w.account('alice').hashes, REWARD - 1060n);
  assert.deepEqual(w.account('dave'), { hashes: 1050n, stash: 0n, nonce: 0, born: 5, memo: null }); // created by the transfer in block 5
  // Half of each fee to the miner, rounded down: 3 of the 7 and 1 of the 3. The rest to the buyback.
  assert.equal(w.account('erin').hashes, REWARD + 4n);
  assert.equal(w.state.buyback, 6n);
  w.rejects('dave', { type: 'transfer', to: w.id('alice'), amount: 1051n }, /not enough hashes/);
  w.rejects('dave', { type: 'transfer', to: w.id('alice'), amount: 0n }, /positive/);
  // A transfer of stash cannot even be written: the transaction has no field for it.
  const key = keyFromSeed(seedFromPassphrase('seed:alice'));
  const fields = { type: 'transfer', to: w.id('dave'), amount: 1n, fee: 0n, nonce: 2, born: 1 };
  assert.throws(() => signTx({ ...fields, asset: 'stash' }, key, w.chainId), /only hashes can be transferred/);
  assert.equal(decodeTx(signTx(fields, key, w.chainId)).asset, undefined);
  assert.equal(w.state.stashSupply, supply);
});

// ---------------------------------------------------------------------------
// The competition: which proposal gets under consideration

test('restoring a candidate map in a different order cannot change a tied election or the next root', () => {
  const w = governed({ curveLead: 10 });
  w.block([10n, 5n, 5n].map((backing) => propose(w, { backing })));
  const txs = [2, 3].map((id) => back(w, 'carol', 10n, id));
  const original = w.state;
  w.block(txs);
  assert.equal(w.state.lead.id, 2);
  for (const order of [[3, 2, 1], [1, 3, 2], [2, 3, 1]]) {
    const copy = original.clone();
    copy.candidates = new Map(order.map((id) => [id, original.candidates.get(id)]));
    const restored = ledgerFromText(ledgerText(copy));
    assert.deepEqual(restored.root(), original.root());
    processBlock(restored, { height: original.height + 1, minerId: w.id('miner'), target: TARGET, txs }, w);
    assert.equal(restored.lead.id, 2);
    assert.deepEqual(restored.root(), w.state.root());
  }
});

test('a tie does not take the lead away', () => {
  const w = governed({ curveLead: 50 });
  w.block([propose(w, { backing: 100n })]); // height 5
  assert.deepEqual(w.state.lead, { id: 1, since: 5, at: 5 * 5 });
  w.block([w.tx('bob', { type: 'propose', raise: 10n, policy: {}, burn: 10n, payments: [], backing: 100n })]); // height 6: equal backing
  assert.deepEqual(w.state.lead, { id: 1, since: 5, at: 5 * 5 });
  w.block([back(w, 'bob', 1n, 2)]); // height 7: now ahead
  assert.deepEqual(w.state.lead, { id: 2, since: 7, at: 7 * 5 });
  w.block([back(w, 'alice', 1n, 1)]); // height 8: level again, the leader stays
  assert.deepEqual(w.state.lead, { id: 2, since: 7, at: 7 * 5 });
  w.block([back(w, 'alice', 1n, 1)]); // height 9
  assert.deepEqual(w.state.lead, { id: 1, since: 9, at: 9 * 5 });
});

test('a new proposal needs a minimum backing, and backing is checked for what it is', () => {
  const w = governed({ curveBacking: 100000, maxCandidates: 2, curveLead: 50 });
  assert.equal(minimumBacking(w.state, REWARD, w.params), 6553n);
  assert.equal(minimumBacking(new State(), REWARD, scaled()), 1n); // never zero
  assert.equal(minimumBacking(w.state, 10n ** 24n, w.params), 10n ** 23n); // keeps pace with difficulty
  const tiny = { type: 'propose', raise: 10n, policy: {}, burn: 10n, payments: [] };
  w.rejects('alice', { ...tiny, backing: 6552n }, said(`backed with at least ${eh(6553)} EH`));
  w.rejects('alice', { ...tiny, backing: REWARD + 1n }, /not enough hashes/);
  w.block([w.tx('alice', { ...tiny, backing: 6553n }), w.tx('bob', { ...tiny, backing: 7000n })]);
  assert.equal(w.state.candidates.size, 2);

  w.rejects('carol', { type: 'back', proposal: 1, key: w.key(1), amount: 0n }, /positive/);
  w.rejects('carol', { type: 'back', proposal: 9, key: w.key(9), amount: 5n }, /not competing/);
  w.rejects('carol', { type: 'back', proposal: 1, key: w.key(2), amount: 5n }, /not the proposal this transaction was signed for/);
  w.rejects('carol', { type: 'back', proposal: 1, key: w.key(1), amount: 3n * REWARD }, /not enough hashes/);
});

test('when the competition is full, a new proposal gets in by bringing more backing than the least-backed one, which leaves', () => {
  // Room for two proposals here. The lead period is long, so nothing is taken up meanwhile.
  const w = governed({ maxCandidates: 2, curveLead: 50 });
  const tiny = { type: 'propose', raise: 10n, policy: {}, burn: 10n, payments: [] };
  w.block([w.tx('alice', { ...tiny, backing: 600n }), w.tx('bob', { ...tiny, backing: 700n })]); // 5: proposals 1 and 2
  assert.deepEqual(w.state.lead, { id: 2, since: 5, at: 5 * 5 });

  // Both places are taken. As much backing as the least-backed one has is not enough.
  w.rejects('carol', { ...tiny, backing: 600n }, said(`the competition is full: a new proposal needs more backing than the least-backed one there, which has ${eh(600)} EH`));
  // One hash more is. Alice's proposal leaves, with its backing returned, like any that loses the competition.
  const alices = w.account('alice').hashes;
  let out = w.block([w.tx('carol', { ...tiny, backing: 601n })]); // 6: proposal 3
  assert.deepEqual([...w.state.candidates.keys()], [2, 3]);
  assert.deepEqual(out.resolved.map((p) => [p.id, p.status, p.resolved]), [[1, 'dropped', 6]]);
  assert.equal(w.proposal(1).status, 'dropped');
  assert.equal(w.account('alice').hashes, alices + 600n);
  assert.deepEqual(w.state.lead, { id: 2, since: 5, at: 5 * 5 }); // the lead is not touched by it
  // Backing a proposal that is no longer there is refused, as always.
  w.rejects('alice', { type: 'back', proposal: 1, key: w.key(1), amount: 5n }, /not competing/);

  // Of two that are equally the least backed, the newer one gives way.
  w.block([back(w, 'carol', 99n, 3)]); // 7: both have 700 now
  const carols = w.account('carol').hashes;
  out = w.block([w.tx('alice', { ...tiny, backing: 701n })]); // 8: proposal 4
  assert.deepEqual([...w.state.candidates.keys()], [2, 4]);
  assert.deepEqual(out.resolved.map((p) => [p.id, p.status]), [[3, 'dropped']]);
  assert.equal(w.account('carol').hashes, carols + 700n);
  assert.deepEqual(w.state.lead, { id: 4, since: 8, at: 8 * 5 }); // and the best backed leads, from this block

  // The one that gives way may be the newcomer's own: its backing comes back on top of what the new one cost.
  w.block([back(w, 'bob', 300n, 2)]); // 9: bob's has 1000, so alice's 701 is the least
  const before = w.account('alice').hashes;
  out = w.block([w.tx('alice', { ...tiny, backing: 702n })]); // 10: proposal 5
  assert.deepEqual([...w.state.candidates.keys()], [2, 5]);
  assert.equal(w.account('alice').hashes, before - 702n + 701n);
  assert.deepEqual(w.state.lead, { id: 2, since: 9, at: 9 * 5 });

  // With room for one, the one that leaves is the leader, and the newcomer leads from that block.
  const one = governed({ maxCandidates: 1, curveLead: 50 });
  one.block([one.tx('alice', { ...tiny, backing: 10n })]); // 5
  assert.deepEqual(one.state.lead, { id: 1, since: 5, at: 5 * 5 });
  one.rejects('bob', { ...tiny, backing: 10n }, /the competition is full/);
  one.block([one.tx('bob', { ...tiny, backing: 11n })]); // 6
  assert.deepEqual([...one.state.candidates.keys()], [2]);
  assert.deepEqual(one.state.lead, { id: 2, since: 6, at: 6 * 5 });
  assert.equal(one.account('alice').hashes, REWARD);
});

test('the signature is the last thing checked, and a transaction its sender did not sign changes nothing', () => {
  // The same transaction with a signature that is not its sender's: the last byte of it changed.
  const forged = (tx) => {
    const raw = Buffer.from(tx.raw);
    raw[raw.length - 1] ^= 1;
    return decodeTx(raw);
  };
  const turnedDown = (w, tx, pattern, code) => {
    const s = w.scratch();
    const before = digest(s);
    assert.throws(() => applyTx(s, tx, w.ctx()), (e) => e instanceof TxError && pattern.test(e.message) && e.code === code, `${tx.type}: ${pattern}`);
    assert.equal(digest(s), before, 'a transaction that is turned down must not change the state');
  };
  const sound = [];
  /**
   * `flawed`: whatever else is wrong with a transaction is found, and said, before its
   * signature is looked at: these are turned down for what is wrong with them, forged as
   * they are. `inOrder`: nothing wrong but the signature: that is what it is turned down
   * for, nothing has been changed by then, and the same transaction signed by its sender goes through.
   */
  const check = (w, flawed, inOrder) => {
    for (const [tx, pattern] of flawed) {
      turnedDown(w, tx, pattern, 'invalid');
      turnedDown(w, forged(tx), pattern, 'invalid');
    }
    for (const tx of inOrder) {
      turnedDown(w, forged(tx), /^bad signature$/, 'bad-signature');
      const s = w.scratch();
      const before = digest(s);
      applyTx(s, tx, w.ctx());
      assert.notEqual(digest(s), before, tx.type);
      sound.push(tx.type);
    }
  };
  const signedIn = (w) => (name, fields) => w.signed(name, { nonce: w.account(name).nonce, ...fields });
  const w = governed({ curveLead: 5 });
  w.block([propose(w)]);
  const from = signedIn(w);
  const another = { type: 'propose', policy: {}, burn: 1n, payments: [], backing: 1n };
  const support = { type: 'back', proposal: 1, key: w.key(), amount: 1n };
  const payment = { type: 'transfer', amount: 12n, to: w.id('bob') };
  check(w, [
    [from('alice', { ...support, key: 'ff'.repeat(32) }), /not the proposal/],
    [from('alice', { ...payment, amount: 0n }), /positive/],
    [from('alice', { ...payment, nonce: 111 }), /nonce/],
    [from('alice', { ...payment, born: 99 }), /created/],
    [from('alice', { ...payment, fee: 500000n }), /not enough/],
  ], [from('alice', another), from('alice', support), from('alice', payment),
      from('alice', { type: 'buyback', amount: 1n }), from('alice', { type: 'setmemo', memo: 'fe' })]);
  w.block();
  check(w, [
    [from('alice', another), /under consideration/],
    [from('alice', { ...passBuy(w), expiry: 1 }), /expired/],
  ], [from('alice', passBuy(w))]);
  assert.equal(new Set(sound).size, 6);
});

test('the minimum fee is so many hashes for each byte of a transaction, an amount the block reward does not move, and whatever is paid is split between the miner and the buyback', () => {
  const w = world({ minFee: 3n });
  w.block([], 'alice');
  w.block([], 'bob');
  assert.equal(feePerByte(w.state, REWARD, w.params), 3n);
  // The launch rate of 5 TH per byte makes a 241-byte transfer cost 0.001205 EH.
  assert.equal(feePerByte(new State(), 4295032833n, getPublicParams()), 5_000_000_000_000n);
  assert.equal(feePerByte(new State(), 4295032833n, getPublicParams()) * 241n, 1_205_000_000_000_000n);
  assert.equal(feePerByte(new State(), REWARD, scaled()), 1n);
  assert.equal(feePerByte(new State(), REWARD, scaled({ minFee: 0n })), 0n); // switched off, there is none
  assert.equal(feePerByte(w.state, 10n ** 24n, w.params), 3n); // the same however much a block pays
  assert.equal(feePerByte(w.state, 3n, w.params), 3n); // or however little

  // A transfer is 241 bytes: 723 hashes here, and not one less.
  const transfer = { type: 'transfer', to: w.id('dave'), amount: 5n };
  assert.equal(txSize(transfer), 241);
  assert.equal(w.least(transfer), 723n);
  const below = (floor, bytes) => said(`fee is below the minimum of ${eh(floor)} EH for a transaction of ${bytes} bytes, at ${eh(3)} EH a byte`);
  w.rejects('alice', { ...transfer, fee: 722n }, below(723, 241));
  w.rejects('alice', { ...transfer, fee: 0n }, below(723, 241));
  const out = w.block([w.tx('alice', { ...transfer, fee: 723n }), w.tx('bob', { ...transfer, fee: 1000n })], 'erin');
  assert.equal(out.fees, 861n);
  assert.equal(w.account('erin').hashes, REWARD + 861n); // the reward, and half of each fee: 361 and 500
  assert.equal(w.state.buyback, 862n); // the other half of each, with the odd hash: 362 and 500
  assert.equal(w.account('alice').hashes, REWARD - 5n - 723n);
  assert.equal(w.account('bob').hashes, REWARD - 5n - 1000n);

});

test('payment counts use canonical CompactSize and must fit in the remaining signed bytes', () => {
  const w = governed();
  const to = w.id('dave');
  const offset = 1 + 57 + 8 + 8 + 16 + 2 * 16; // common fields and proposal amounts
  for (const [count, prefix] of [[32, '20'], [33, '21'], [252, 'fc'], [253, 'fdfd00'], [255, 'fdff00'], [256, 'fd0001']]) {
    const payments = Array.from({ length: count }, () => ({ to, amount: 1n }));
    const tx = propose(w, { payments, burn: 1_000n - BigInt(count) });
    assert.equal(tx.raw.subarray(offset, offset + prefix.length / 2).toString('hex'), prefix);
    assert.equal(tx.size, 239 + prefix.length / 2 + count * 36);
    assert.deepEqual(tx.payments, payments);
  }
  const raw = propose(w).raw;
  const replaceCount = (hex) => Buffer.concat([raw.subarray(0, offset), Buffer.from(hex, 'hex'), raw.subarray(offset + 1)]);
  for (const bad of ['fd0100', 'fe01000000', 'ff0100000000000000']) {
    assert.throws(() => decodeTx(replaceCount(bad)), /non-canonical varint/);
  }
  for (const bad of ['02', 'feffffffff', 'ffffffffffffff1f00']) {
    assert.throws(() => decodeTx(replaceCount(bad)), /payment count/);
  }
  assert.throws(() => decodeTx(raw.subarray(0, -1)), /payment count/);
});

test('a single instruction can pay more than 255 accounts, committing to every line through settlement', () => {
  const w = governed({ maxBlockBytes: getPublicParams().maxBlockBytes });
  const payments = Array.from({ length: 436 }, (_, n) => ({ to: n.toString(16).padStart(40, '0'), amount: 1n }));
  const policy = { candidates: 15 };
  const tx = propose(w, { payments, policy, burn: 564n });
  assert.deepEqual(tx.policy, policy);
  assert.deepEqual(tx.payments, payments);
  w.block([tx]);
  const restored = ledgerFromText(ledgerText(w.state));
  assert.deepEqual(restored.root(), w.state.root());
  assert.deepEqual(restored.active.payments, payments);
  // Moving only the last payment must alter the commitment.
  restored.active.payments.at(-1).to = w.id('dave');
  restored.changed.add('p');
  assert.notDeepEqual(restored.root(), w.state.root());
  w.block([w.tx('carol', passBuy(w))]);
  w.blocks(2);
  assert.equal(w.proposal().result.paidByInstruction, 436n);
  assert.equal(candidateLimit(w.state, w.params), 15);
  for (const { to, amount } of payments) assert.equal(w.state.account(to).hashes, amount);
});

test('a proposal can carry a memo, which stays with it and changes nothing it does', () => {
  const memo = Buffer.from('payment instructions').toString('hex');
  const run = (extra) => {
    const w = governed({ curveLead: 10 });
    w.block([propose(w, extra)]); // 5: it competes
    const competing = w.proposal(1).memo;
    w.blocks(2); // 7: it has led for two blocks and is taken up
    const open = w.state.active.memo;
    w.block([w.tx('carol', passBuy(w))]);
    while (w.state.active) w.block();
    return { w, seen: [competing, open, w.proposal(1).memo] };
  };
  const withMemo = run({ memo });
  const without = run({});
  // It is there while the proposal competes, while it is under consideration, and in its history.
  assert.deepEqual(withMemo.seen, [memo, memo, memo]);
  assert.deepEqual(without.seen, [null, null, null]);
  // No rule reads it: both proposals did exactly the same.
  for (const w of [withMemo.w, without.w]) assert.equal(w.proposal(1).status, 'approved');
  for (const name of ['alice', 'bob', 'carol', 'dave']) assert.deepEqual(withMemo.w.account(name), without.w.account(name), name);
  assert.equal(withMemo.w.state.stashSupply, without.w.state.stashSupply);
  assert.equal(withMemo.w.state.burned, without.w.state.burned);
  assert.notEqual(withMemo.w.proposal(1).key, without.w.proposal(1).key); // it is part of what was signed
});

test('a buyback transaction pays hashes straight into the buyback: all of the amount, with a memo if the sender wants one', () => {
  const w = governed({ minFee: 1n }); // a hash for every byte: 221 without a memo, 253 with this one of 32 bytes
  const memo = 'ab'.repeat(32);
  const before = { alice: w.account('alice').hashes, buyback: w.state.buyback, burned: w.state.burned, root: toHex(w.state.root()) };
  const out = w.block([w.tx('alice', { type: 'buyback', amount: 5000n, memo, fee: 300n })], 'erin');
  assert.equal(w.account('alice').hashes, before.alice - 5000n - 300n);
  assert.equal(w.state.buyback, before.buyback + 5000n + 150n); // the whole amount, and the buyback's half of the fee
  assert.equal(out.fees, 150n); // the miner's half of the fee, and none of the amount
  assert.equal(w.state.burned, before.burned); // nothing is destroyed
  assert.notEqual(toHex(w.state.root()), before.root);

  // Without a memo it does the same. The ledger keeps nothing of a memo: it lives in the transaction.
  const one = w.state.clone();
  const two = w.state.clone();
  applyTx(one, w.signed('bob', { type: 'buyback', amount: 7n, fee: 253n, nonce: 0 }), w.ctx());
  applyTx(two, w.signed('bob', { type: 'buyback', amount: 7n, fee: 253n, nonce: 0, memo }), w.ctx());
  assert.equal(digest(one), digest(two));
  assert.equal(one.buyback, w.state.buyback + 7n + 127n); // 253 does not halve evenly: the odd hash goes to the buyback

  const below = (floor, bytes) => said(`fee is below the minimum of ${eh(floor)} EH for a transaction of ${bytes} bytes, at ${eh(1)} EH a byte`);
  w.rejects('alice', { type: 'buyback', amount: 0n, fee: 300n }, /amount must be positive/);
  w.rejects('alice', { type: 'buyback', amount: before.alice, fee: 300n }, /not enough hashes/);
  w.rejects('alice', { type: 'buyback', amount: 10n, fee: 220n }, below(221, 221));
  // The memo is paid for by the byte, like the rest: what covers the payment alone does not cover the two together.
  w.rejects('alice', { type: 'buyback', amount: 10n, memo, fee: 221n }, below(253, 253));
  w.rejects('alice', { type: 'buyback', amount: 10n, memo, fee: 252n }, below(253, 253));
  const pool = w.state.buyback;
  w.block([], 'miner', w.params.targetSpacing * 10);
  assert.ok(w.state.buyback < pool);
});

test('work in progress on one copy of the state never leaks into another', () => {
  const nonceOf = (w, state, who) => state.account(w.id(who)).nonce;

  // The books of a proposal under consideration.
  {
    const w = governed({ curveLead: 0 });
    w.block([propose(w, { backing: 4n })]); // proposal 1: under consideration
    w.block([w.tx('carol', { ...passBuy(w), amount: 10n })]);
    const committed = w.state;
    const before = digest(committed);
    const start = committed.curve.round.pass.reserve - 10n;
    const order = (state, who, amount) =>
      applyTx(state, w.signed(who, { ...passBuy(w), amount, nonce: nonceOf(w, state, who) }), w.ctx());

    const a = committed.clone();
    order(a, 'carol', 5n);
    const firstCopy = a.active;
    order(a, 'bob', 7n);
    assert.equal(a.active, firstCopy, 'later orders reuse the copy instead of copying the whole book again');
    assert.equal(digest(committed), before);
    assert.equal(committed.curve.round.pass.reserve - start, 10n);
    assert.equal(a.curve.round.pass.reserve - start, 22n);

    // Cloning shares the records between both copies; a write on either side must not show on the other.
    const b = a.clone();
    const aBefore = digest(a);
    order(b, 'carol', 100n);
    assert.equal(digest(a), aBefore);
    const bBefore = digest(b);
    order(a, 'bob', 1n);
    assert.equal(digest(b), bBefore);
    assert.equal(digest(committed), before);
    assert.equal(a.curve.round.pass.reserve - start, 23n);
    assert.equal(b.curve.round.pass.reserve - start, 122n);
  }

  // The backing of a proposal that competes.
  {
    const w = governed({ curveLead: 50 });
    w.block([w.tx('bob', { type: 'propose', raise: 10n, policy: {}, burn: 10n, payments: [], backing: 20n })]); // proposal 1: competing
    const committed = w.state;
    const before = digest(committed);
    const support = (state, who, amount) =>
      applyTx(state, w.signed(who, { type: 'back', proposal: 1, key: w.key(1), amount, nonce: nonceOf(w, state, who) }), w.ctx());

    const a = committed.clone();
    support(a, 'carol', 3n);
    const firstCandidate = a.candidates.get(1);
    support(a, 'alice', 1n);
    assert.equal(a.candidates.get(1), firstCandidate, 'later backing reuses the copy');
    assert.equal(digest(committed), before);
    assert.equal(committed.candidates.get(1).backed, 20n);
    assert.equal(a.candidates.get(1).backed, 24n);

    const b = a.clone();
    const aBefore = digest(a);
    support(b, 'carol', 50n);
    assert.equal(digest(a), aBefore);
    const bBefore = digest(b);
    support(a, 'bob', 2n);
    assert.equal(digest(b), bBefore);
    assert.equal(digest(committed), before);
    assert.equal(a.candidates.get(1).backed, 26n);
    assert.equal(b.candidates.get(1).backed, 74n);
  }
});
