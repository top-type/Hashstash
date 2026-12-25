// Ledger and governance rules, driven block by block without proof of work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountKey, accountValue, accountSize } from '../src/statetree.js';
import { getParams } from '../src/params.js';
import { ledgerFromText, ledgerText } from '../src/ledgerfile.js';
import { scaled } from '../test-support/scaled.js';
import { eh, said } from '../test-support/amounts.js';
import {
  State,
  processBlock,
  startBlock,
  finishBlock,
  rewardEffect,
  applyTx,
  audit,
  digest,
  standing,
  costOf,
  proceedsOf,
  priceString,
  priceQuote,
  feePerByte,
  minimumBacking,
  rentPerBlock,
  stashPerDay,
  stashPerSecond,
  leadPeriod,
  stabilityWindow,
  leadSeconds,
  windowSeconds,
  MAX_GAP_BLOCK_TIMES,
  blockTime,
  blockBytes,
  candidateLimit,
  feeSplit,
  minersPart,
  TxError,
} from '../src/consensus.js';
import { signTx, decodeTx, txSize, STEP_PARAMS, MIN_TX_BYTES } from '../src/tx.js';
import { keyFromSeed, seedFromPassphrase } from '../src/keys.js';
import { bitsToTarget, work, MAX_BLOCK_TIME } from '../src/pow.js';
import { MIN_BLOCK_BYTES, MAX_BLOCK_BYTES } from '../src/block.js';
import { MAX_U128, sha256, toHex } from '../src/util.js';

const TARGET = bitsToTarget(0x1f00ffff);
const REWARD = work(TARGET); // 65537 hashes per block

/**
 * Unless a test says otherwise, a proposal is taken under consideration in the block
 * that creates it (no lead period), so the auction tests can get straight to the
 * auctions, and rent and the minimum fee are off, so balances only move when a test
 * moves them. Where a test switches the minimum fee on, a transaction pays exactly that
 * for its length unless the test names a fee.
 *
 * The scaled issuance schedule is on unless a test explicitly disables it. No
 * block changes parameters just to supply a test account with stash.
 */
function world(overrides = {}) {
  const params = scaled({ leadPeriod: 0, stabilityWindow: 3, rentDivisor: 0, minFee: 0n, ...overrides });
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
  /** The state as the next block's transactions meet it: that block begun, its rent charged. */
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

/** Set up existing holders for tests of resale, liquidation and trading limits. */
function seedStash(w, balances) {
  for (const [name, amount] of Object.entries(balances)) {
    w.state.credit(w.id(name), 'stash', amount);
    w.state.stashSupply += amount;
  }
  w.state.changed.add('g');
  audit(w.state);
}

/** Isolate the older order-book scenarios from scheduled issuance. */
function governed(overrides) {
  const w = world({ stashPerDay: 0n, ...overrides });
  w.block([], 'alice');
  w.block([], 'bob');
  w.block([], 'carol');
  w.block([], 'carol');
  seedStash(w, { alice: REWARD, bob: REWARD });
  return w;
}

/** Alice's standard proposal: raise 1000 hashes at 2 per stash, pay 600 to dave, burn 400. */
const propose = (w, extra = {}) =>
  w.tx('alice', {
    type: 'propose',
    raise: 1000n,
    mint: 500n,
    burn: 400n,
    payments: [{ to: w.id('dave'), amount: 600n }],
    backing: 1n, // too little to buy even 1 stash, so the buyback stays out of the auctions
    ...extra,
  });
/**
 * Takes a proposal carrying these parameter steps through to a mint, and returns it.
 * Needs alice to hold stash and carol to hold hashes.
 */
function mintWith(w, proposer, steps) {
  const number = w.state.nextProposalId;
  const terms = { type: 'propose', raise: 1000n, mint: 500n, burn: 1000n, payments: [], steps };
  w.block([w.tx(proposer, { ...terms, backing: minimumBacking(w.state, REWARD, w.params) })]);
  while (w.state.active?.id !== number) w.block(); // it leads, then is taken up
  // Holders offer more into non-mint than the buyback bids for there, and carol covers the mint.
  const p = w.state.active;
  w.block([
    w.tx('alice', { type: 'offer', proposal: number, key: p.key, auction: 'nonmint', stash: p.buybackStash + 1n }),
    w.tx('carol', { type: 'bid', proposal: number, key: p.key, auction: 'mint', stash: p.mint + p.baseMint }),
  ]);
  assert.equal(w.state.active.leader, 'mint');
  while (w.state.active?.id === number) w.block();
  return w.proposal(number);
}
const back = (w, who, amount, proposal = 1) => w.tx(who, { type: 'back', proposal, key: w.key(proposal), amount });
const bid = (w, who, auction, stash, proposal = 1) => w.tx(who, { type: 'bid', proposal, key: w.key(proposal), auction, stash });
const offer = (w, who, auction, stash, proposal = 1) => w.tx(who, { type: 'offer', proposal, key: w.key(proposal), auction, stash });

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

test('miners earn only hashes while stash accrues for the elapsed interval supplied to the ledger', () => {
  const w = world({ stashPerSecond: 3n });
  assert.equal(stashPerSecond(w.state, w.params), 3n);
  assert.equal(w.state.pendingStash, 0n);
  const first = w.block([], 'alice');
  assert.equal(first.reward, REWARD);
  assert.equal(first.stash, 0n);
  assert.deepEqual(w.account('alice'), { hashes: REWARD, stash: 0n, nonce: 0, born: 1 });
  assert.equal(w.state.pendingStash, 15n);

  const tx = w.tx('alice', { type: 'transfer', to: w.id('erin'), amount: 37n, fee: 10n });
  assert.equal(w.block([tx], 'bob', 0).stash, 0n);
  assert.deepEqual(w.account('bob'), { hashes: REWARD + 5n, stash: 0n, nonce: 0, born: 2 });
  assert.equal(w.state.pendingStash, 15n);
  w.block([], 'alice', 7);
  assert.equal(w.state.pendingStash, 36n);
  w.block([], 'carol', 86_400);
  assert.equal(w.state.clock, 5 + 7 + MAX_GAP_BLOCK_TIMES * 5);
  assert.equal(w.state.pendingStash, 3n * BigInt(w.state.clock));
  assert.equal(w.state.stashSupply, 0n);
  assert.equal(w.state.minted, 4n * REWARD);

  // Known and deferred miners must agree, regardless of who mined and at what difficulty.
  for (const miner of ['alice', 'frank']) {
    for (const target of [TARGET, TARGET / 2n]) {
      const direct = w.state.clone();
      const shared = w.state.clone();
      const block = { height: w.state.height + 1, target, txs: [] };
      processBlock(direct, { ...block, minerId: w.id(miner) }, w);
      startBlock(shared, block, w.params);
      const { pending, stash } = finishBlock(shared, { ...block, minerId: null, fees: 0n }, w.params);
      assert.deepEqual(pending, { hashes: work(target), stash: 0n });
      assert.equal(stash, 0n);
      assert.deepEqual(direct.accounts.get(w.id(miner)), rewardEffect(shared, w.id(miner), pending).record);
      assert.equal(direct.pendingStash, w.state.pendingStash + 15n);
      assert.equal(shared.pendingStash, direct.pendingStash);
      assert.equal(shared.stashSupply, 0n);
      assert.equal(direct.stashSupply, 0n);
    }
  }
});

test('a governance day schedules exactly 1,000 stash even with uneven intervals and a restart', () => {
  const params = getParams();
  const target = bitsToTarget(params.initialBits);
  const minerId = 'ab'.repeat(20);
  const unit = 10n ** 18n;
  let state = new State();
  const advance = (elapsed) => processBlock(state, { height: state.height + 1, target, minerId, txs: [], elapsed }, { params });
  assert.equal(stashPerDay(state, params), 1_000n * unit);
  assert.equal(stashPerSecond(state, params), 1_000n * unit / 86_400n);
  for (let i = 0; i < 360; i++) {
    advance(1);
    if (i === 90) state = ledgerFromText(ledgerText(state));
    advance(0);
    advance(73);
    advance(166);
    if (i === 89) assert.equal(state.pendingStash, 250n * unit);
  }
  assert.equal(state.clock, 86_400);
  assert.equal(state.pendingStash, 1_000n * unit);
  assert.equal(state.stashSupply, 0n);
  audit(state);
});

test('the daily issuance accepts one atomic unit per day, with an initial zero for off', () => {
  for (const stashPerDay of [1, -1n, MAX_U128 * 86_400n + 1n]) {
    assert.throws(() => getParams({ stashPerDay }), /stashPerDay/);
  }
  const slow = world({ stashPerDay: 1n, targetSpacing: 3600 });
  slow.blocks(23);
  assert.equal(slow.state.pendingStash, 0n);
  slow.block();
  assert.equal(slow.state.pendingStash, 1n);
  assert.throws(() => getParams({ stashPerSecond: 1n }), /stashPerDay/);
  const off = world({ stashPerSecond: 0n });
  off.block([], 'alice');
  assert.equal(stashPerSecond(off.state, off.params), 0n);
  assert.equal(off.state.pendingStash, 0n);
  assert.equal(off.account('alice').stash, 0n);
});

test('issuance above 128 bits can roll over, sell and burn in full', () => {
  const w = world({ stashPerSecond: MAX_U128, stabilityWindow: 1 });
  w.block([], 'alice');
  assert.equal(w.state.pendingStash, 5n * MAX_U128);
  // Each hash buys MAX_U128 units. Nine cannot cover the first ten seconds.
  const terms = { raise: 1n, mint: MAX_U128, burn: 1n, payments: [] };
  w.block([propose(w, { ...terms, backing: 9n })]);
  assert.equal(w.state.active.baseMint, 10n * MAX_U128);
  assert.equal(w.state.active.leader, 'none');
  w.block([], 'miner', 4);
  const restored = ledgerFromText(ledgerText(w.state));
  audit(restored);
  assert.equal(restored.active.baseMint, 10n * MAX_U128);
  assert.equal(restored.pendingStash, 4n * MAX_U128);
  assert.deepEqual(restored.root(), w.state.root());
  w.block([], 'miner', 1);
  assert.equal(w.proposal().status, 'unfilled');
  assert.equal(w.state.pendingStash, 15n * MAX_U128);
  assert.equal(w.state.stashSupply, 0n);

  w.block([propose(w, { ...terms, backing: 15n })], 'miner', 0);
  assert.equal(w.state.active.baseMint, 15n * MAX_U128);
  assert.equal(w.state.active.leader, 'nonmint');
  w.block();
  const { result } = w.proposal(2);
  assert.equal(result.baseMinted, 15n * MAX_U128);
  assert.equal(result.stashBurned, result.baseMinted);
  assert.equal(result.baseBurned, 15n);
  assert.equal(w.state.burned, 15n);
  assert.equal(w.state.buyback, 9n);
  assert.equal(w.state.stashSupply, 0n);
  assert.equal(w.state.pendingStash, 5n * MAX_U128);
});

test('the ledger rejects negative or non-bigint amounts of scheduled stash', () => {
  const w = world();
  w.block([], 'alice');
  w.block([propose(w)]);
  for (const invalid of [-1n, 1]) {
    const pending = w.state.clone();
    pending.pendingStash = invalid;
    assert.throws(() => audit(pending), /invalid pending stash/);
    const frozen = w.state.clone();
    frozen.active = { ...frozen.active, baseMint: invalid };
    assert.throws(() => audit(frozen), /invalid scheduled auction supply/);
  }
});

test('both auctions can bootstrap from zero stash, but only the winning side issues its supply', () => {
  for (const pass of [true, false]) {
    const w = world({ stabilityWindow: 1 });
    w.block([], 'alice');
    w.block([], 'carol');
    w.block([propose(w)]);
    const p = w.state.active;
    assert.equal(p.baseMint, 15n); // includes the opening block
    assert.equal(w.state.pendingStash, 0n);
    assert.equal(w.state.stashSupply, 0n);
    assert.deepEqual(standing(p), { mintFilled: false, nonmintFilled: false, leader: 'none' });

    // Both markets are one unit short. A block with no elapsed time leaves the window open.
    w.block([bid(w, 'carol', 'mint', 514n), bid(w, 'carol', 'nonmint', 14n)], 'miner', 0);
    assert.deepEqual(standing(w.proposal()), { mintFilled: false, nonmintFilled: false, leader: 'none' });
    w.block([bid(w, 'carol', 'mint', 1n)]);
    assert.equal(w.proposal().leader, 'mint');
    assert.equal(w.proposal().baseMint, 15n);
    assert.equal(w.state.pendingStash, 5n); // reserved for the next proposal
    if (!pass) {
      w.block([bid(w, 'carol', 'nonmint', 1n)]);
      assert.deepEqual(standing(w.proposal()), { mintFilled: true, nonmintFilled: true, leader: 'nonmint' });
    }
    assert.equal(w.state.stashSupply, 0n);
    w.block();

    const done = w.proposal();
    const issued = pass ? 515n : 15n;
    assert.equal(done.status, pass ? 'minted' : 'rejected');
    assert.equal(done.result.baseMinted, 15n);
    assert.equal(done.result.baseBurned, 30n);
    assert.equal(done.result.stashMinted, issued);
    assert.equal(done.result.stashSold, issued);
    assert.equal(done.result.dustBurned, 0n);
    assert.equal(w.account('carol').stash, issued);
    assert.equal(w.account('carol').hashes, REWARD - 2n * issued);
    assert.equal(w.account('dave').hashes, pass ? 600n : 0n);
    assert.equal(w.state.burned, 30n + (pass ? 400n : 0n)); // scheduled sale and instruction
    assert.equal(w.state.buyback, 1n);
    assert.equal(w.state.stashSupply, issued);
    assert.equal(w.state.pendingStash, pass ? 10n : 15n);
  }
});

test('scheduled proceeds and holder proceeds round down independently in either auction', () => {
  for (const side of ['mint', 'nonmint']) {
    const w = world({ stabilityWindow: 1 });
    w.block([], 'alice');
    w.block([], 'carol');
    seedStash(w, { alice: 2n });
    w.block([propose(w, { raise: 7n, mint: 3n, payments: [], burn: 7n })], 'miner', 1);
    assert.equal(w.state.active.baseMint, 11n);
    const extra = side === 'mint' ? 3n : 0n;
    w.block([offer(w, 'alice', side, 2n), bid(w, 'carol', side, 13n + extra)]);
    w.block();
    const r = w.proposal().result;
    assert.equal(r.baseMinted, 11n);
    assert.equal(r.baseBurned, 25n); // floor(11 * 7/3)
    assert.equal(r.paidToSellers, 4n); // floor(2 * 7/3)
    assert.equal(r.burnedByInstruction, extra ? 7n : 0n);
    assert.equal(r.paidByBuyers, 31n + r.burnedByInstruction);
    assert.equal(r.dustBurned, 2n);
    assert.equal(w.state.burned, 25n + 2n + r.burnedByInstruction);
    assert.equal(w.state.buyback, 1n);
    assert.equal(w.state.stashSupply, 13n + extra);
  }
});

test('repeated unfilled rounds carry all scheduled issuance and accumulated backing forward', () => {
  const w = world({ targetSpacing: 3600, stabilityWindow: 1 });
  w.block([], 'alice');
  w.block([], 'carol');
  w.blocks(46);
  assert.equal(w.state.clock, 2 * 86_400);
  assert.equal(w.state.pendingStash, 172_800n);
  for (let round = 1; round <= 3; round++) {
    const frozen = BigInt(w.state.clock);
    w.block([propose(w)], 'miner', 0);
    assert.equal(w.state.active.baseMint, frozen);
    assert.equal(w.state.pendingStash, 0n);
    w.block([bid(w, 'carol', 'nonmint', 14n, round)]);
    const p = w.proposal(round);
    assert.equal(p.status, 'unfilled');
    assert.equal(p.result.baseMinted, 0n);
    assert.equal(p.result.baseBurned, 0n);
    assert.equal(p.result.stashMinted, 0n);
    assert.equal(w.state.stashSupply, 0n);
    assert.equal(w.account('carol').hashes, REWARD);
    assert.equal(p.collected, BigInt(round - 1));
    assert.equal(p.result.buybackCarried, BigInt(round));
    assert.equal(w.state.buyback, BigInt(round));
    assert.equal(w.state.burned, 0n);
    assert.equal(w.state.pendingStash, frozen + 3600n);
  }
});

test('a payment during trading joins the unfilled buyback for the next scheduled sale', () => {
  const w = world({ stabilityWindow: 1 });
  w.block([], 'alice');
  w.block([propose(w, { backing: 17n })]);
  assert.equal(w.state.active.baseMint, 10n);
  assert.equal(w.state.active.buybackStash, 8n);
  // This deposit would fill the market if it were included in the current bid.
  w.block([w.tx('alice', { type: 'buyback', amount: 9n })]);
  assert.equal(w.proposal().status, 'unfilled');
  assert.equal(w.proposal().result.buybackCarried, 17n);
  assert.equal(w.state.buyback, 26n);
  assert.equal(w.state.pendingStash, 15n);
  const restored = ledgerFromText(ledgerText(w.state));
  audit(restored);
  assert.equal(restored.buyback, 26n);
  assert.deepEqual(restored.root(), w.state.root());

  w.block([propose(w, { backing: 14n })]);
  assert.equal(w.state.active.buyback, 40n);
  assert.equal(w.state.active.baseMint, 20n);
  assert.equal(w.state.active.leader, 'nonmint');
  w.block();
  const r = w.proposal(2).result;
  assert.equal(r.buybackSpent, 40n);
  assert.equal(r.buybackCarried, 0n);
  assert.equal(w.state.buyback, 0n);
  assert.equal(w.state.burned, 40n);
  assert.equal(w.state.stashSupply, 0n);
});

test('a buyback can buy and burn the entire scheduled sale without creating a private holder', () => {
  const w = world({ stabilityWindow: 1 });
  w.block([], 'alice');
  w.block([propose(w, { backing: 20n })]);
  assert.equal(w.proposal().leader, 'nonmint');
  w.block();
  const p = w.proposal();
  assert.equal(p.status, 'rejected');
  assert.equal(p.result.baseMinted, 10n);
  assert.equal(p.result.stashBurned, 10n);
  assert.equal(p.result.buybackSpent, 20n);
  assert.equal(p.result.buybackCarried, 0n);
  assert.equal(w.state.buyback, 0n);
  assert.equal(p.result.baseBurned, 20n);
  assert.equal(w.state.stashSupply, 0n);
  assert.equal(w.state.burned, 20n);
});

test('governance changes the rate prospectively, preserving the opening lot and the old rate through settlement', () => {
  const w = governed({ stashPerSecond: 65n, minBackingDivisor: 100, leadPeriod: 1, stabilityWindow: 1 });
  const rate = () => stashPerSecond(w.state, w.params);
  const step = (direction) => [{ param: 'stash', direction }];
  assert.equal(rate(), 65n);
  const first = mintWith(w, 'alice', step('up'));
  assert.equal(first.status, 'minted');
  assert.deepEqual(first.result.steps, [{ param: 'stash', direction: 'up', applied: true }]);
  assert.equal(first.result.baseMinted, 65n * 30n);
  assert.equal(w.state.pendingStash, 65n * 10n); // bid and settlement blocks
  assert.equal(rate(), 97n);
  const supply = w.state.stashSupply;
  const out = w.block([], 'erin');
  assert.equal(out.stash, 0n);
  assert.equal(w.account('erin').hashes, REWARD);
  assert.equal(w.account('erin').stash, 0n);
  assert.equal(w.state.stashSupply, supply);
  assert.equal(w.state.pendingStash, 65n * 10n + (195n * 5n) / 2n);

  const second = mintWith(w, 'bob', step('halve'));
  assert.equal(second.result.baseMinted, 65n * 10n + (195n * 15n) / 2n);
  assert.equal(w.state.pendingStash, 975n);
  assert.equal(rate(), (65n * 3n) / 4n);
  // Keep exact step counts instead of compounding the rounding on each change.
  for (const [direction, numerator, denominator] of [['up', 9n, 8n], ['halve', 9n, 16n], ['up', 27n, 32n], ['up', 81n, 64n]]) {
    mintWith(w, 'alice', step(direction));
    assert.equal(rate(), (65n * numerator) / denominator);
  }
  assert.deepEqual(w.state.steps.stash, { up: 4, halve: 2 });
});

test('a rate cut leaves all issuance accrued during a long-running auction intact', () => {
  const w = world({ stashPerSecond: 8n, targetSpacing: 3600, stabilityWindow: 24 });
  // Open after three seconds so one buyer can cover the lot, then wait a full day.
  w.block([], 'alice', 1);
  w.block([], 'carol', 1);
  w.block([propose(w, { steps: [{ param: 'stash', direction: 'halve' }] })], 'miner', 1);
  w.block([bid(w, 'carol', 'mint', 524n)]);
  w.blocks(24);
  const p = w.proposal();
  assert.equal(p.result.baseMinted, 24n);
  assert.equal(p.result.baseBurned, 48n);
  assert.equal(stashPerSecond(w.state, w.params), 4n);
  const accrued = 25n * 3600n * 8n; // the bid block and the stability window at the old rate
  assert.equal(w.state.pendingStash, accrued);
  w.block([propose(w)]);
  assert.equal(w.proposal(2).baseMint, accrued + 3600n * 4n);
});

test('the daily schedule can reach zero and grow again through passed steps without rounding drift', () => {
  const w = governed({ stashPerDay: 2n, targetSpacing: 3600, stabilityWindow: 1 });
  const step = (direction) => mintWith(w, 'alice', [{ param: 'stash', direction }]).result.steps[0].applied;
  assert.equal(step('halve'), true);
  assert.equal(stashPerDay(w.state, w.params), 1n);
  w.blocks(24);
  assert.equal(w.state.pendingStash, 1n);
  assert.equal(step('halve'), true);
  assert.equal(stashPerDay(w.state, w.params), 0n);
  w.blocks(24);
  assert.equal(w.state.pendingStash, 0n);
  assert.equal(step('halve'), false);
  assert.deepEqual(w.state.steps.stash, { up: 0, halve: 2 });
  assert.equal(step('up'), true); // 3/4 still rounds down to zero
  assert.equal(stashPerDay(w.state, w.params), 0n);
  const restored = ledgerFromText(ledgerText(w.state));
  assert.deepEqual(restored.steps.stash, { up: 1, halve: 2 });
  assert.equal(stashPerDay(restored, w.params), 0n);
  assert.equal(step('up'), true); // 9/8 rounds down to one unit per day
  assert.equal(stashPerDay(w.state, w.params), 1n);
  w.blocks(24);
  assert.equal(w.state.pendingStash, 1n);

  const off = governed({ stashPerDay: 0n, stabilityWindow: 1 });
  assert.equal(mintWith(off, 'alice', [{ param: 'stash', direction: 'up' }]).result.steps[0].applied, false);
  assert.deepEqual(off.state.steps.stash, { up: 0, halve: 0 });
});

test('after issuance reaches zero and the last stash burns, an empty Fail market still wins', () => {
  const w = world({ stashPerDay: 1n, stabilityWindow: 1 });
  w.block([], 'alice');
  w.block([], 'carol');
  seedStash(w, { alice: 1n });
  mintWith(w, 'alice', [{ param: 'stash', direction: 'halve' }]);
  assert.equal(stashPerDay(w.state, w.params), 0n);
  assert.equal(w.state.stashSupply, 501n);
  // Buy back all 501 units at two hashes each.
  w.block([propose(w, { backing: 1002n })]);
  w.block([offer(w, 'alice', 'nonmint', 1n, 2), offer(w, 'carol', 'nonmint', 500n, 2)]);
  assert.equal(w.proposal(2).result.stashBurned, 501n);
  assert.equal(w.state.stashSupply, 0n);
  w.block([propose(w, { steps: [{ param: 'stash', direction: 'up' }] })]);
  assert.equal(w.state.active.baseMint, 0n);
  w.block([bid(w, 'carol', 'mint', 500n, 3)]);
  assert.equal(w.proposal(3).status, 'rejected');
  assert.deepEqual(w.state.steps.stash, { up: 0, halve: 1 });
  assert.equal(w.state.pendingStash, 0n);
  assert.equal(stashPerDay(w.state, w.params), 0n);
});

test('the governed issuance rate steps below one unit per second and retains its upper bound', () => {
  const least = governed({ stashPerSecond: 1n, stabilityWindow: 1 });
  const halve = [{ param: 'stash', direction: 'halve' }];
  assert.equal(mintWith(least, 'bob', halve).result.steps[0].applied, true);
  assert.equal(stashPerSecond(least.state, least.params), 0n);
  assert.equal(stashPerDay(least.state, least.params), 43_200n);
  const withSteps = (stash) => ({ ...least.state, steps: { ...least.state.steps, stash } });
  assert.equal(stashPerDay(withSteps({ up: 0, halve: 3 }), least.params), 10_800n);
  assert.equal(stashPerSecond(withSteps({ up: 2, halve: 0 }), least.params), 2n);
  assert.equal(stashPerSecond(withSteps({ up: 400, halve: 0 }), least.params), 2n ** 128n - 1n);

  // The starting rate raised by half 191 times still fits, but a 192nd raise cannot.
  for (const direction of ['up', 'halve']) {
    const w = world({ stashPerSecond: REWARD, stabilityWindow: 1 });
    w.state.steps = { ...w.state.steps, stash: { up: 191, halve: 0 } };
    const highDaily = (REWARD * 86_400n * 3n ** 191n) >> 191n;
    const high = highDaily / 86_400n;
    assert.equal(stashPerSecond(w.state, w.params), high);
    // Hold the clock still until opening to keep this auction small.
    w.block([], 'alice', 0);
    w.block([], 'carol', 0);
    seedStash(w, { alice: 1n });
    w.block([propose(w, { steps: [{ param: 'stash', direction }] })], 'miner', 0);
    assert.equal(w.proposal().baseMint, 0n);
    w.block([offer(w, 'alice', 'nonmint', 1n), bid(w, 'carol', 'mint', 500n)]);
    w.block();
    assert.equal(w.proposal().result.steps[0].applied, direction === 'halve');
    assert.equal(stashPerSecond(w.state, w.params), direction === 'halve' ? high / 2n : high);
    assert.equal(w.state.pendingStash, (highDaily * 10n) / 86_400n);
  }
});

test('transfers move hashes, their fees are split between the miner and the buyback, and stash cannot be transferred', () => {
  const w = governed();
  w.block(
    [
      w.tx('alice', { type: 'transfer', to: w.id('dave'), amount: 1000n, fee: 7n }),
      w.tx('alice', { type: 'transfer', to: w.id('dave'), amount: 50n, fee: 3n }),
    ],
    'erin',
  );
  assert.equal(w.account('alice').hashes, REWARD - 1060n);
  assert.equal(w.account('alice').stash, REWARD); // her stash is where it was
  assert.deepEqual(w.account('dave'), { hashes: 1050n, stash: 0n, nonce: 0, born: 5 }); // created by the transfer in block 5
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
  assert.equal(w.state.stashSupply, 2n * REWARD);
});

// ---------------------------------------------------------------------------
// The competition: which proposal gets under consideration

test('restoring a candidate map in a different order cannot change a tied election or the next root', () => {
  const w = governed({ leadPeriod: 10 });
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

test('quoted prices stay positive across the amount range and mark inexact decimals', () => {
  assert.deepEqual(priceQuote({ raise: 100n, mint: 50n }), { price: '2', priceApproximate: false });
  assert.deepEqual(priceQuote({ raise: 1n, mint: 10n ** 13n }), { price: '0.0000000000001', priceApproximate: false });
  const tiny = priceQuote({ raise: 1n, mint: 2n ** 128n - 1n });
  assert.match(tiny.price, /^0\.0{38}2/);
  assert.ok(tiny.priceApproximate);
  assert.deepEqual(priceQuote({ raise: 7n, mint: 3n }), { price: '2.333333333333', priceApproximate: true });
});

test('the best-backed proposal is taken under consideration once it has held the lead', () => {
  const w = governed({ leadPeriod: 3 });
  w.block([
    propose(w, { backing: 100n }), // proposal 1, alice
    w.tx('bob', { type: 'propose', raise: 500n, mint: 100n, burn: 500n, payments: [], backing: 150n }), // proposal 2
  ]); // height 5
  assert.equal(w.proposal(1).status, 'competing');
  assert.deepEqual(w.state.lead, { id: 2, since: 5, at: 5 * 5 });
  assert.equal(w.account('bob').hashes, REWARD - 150n); // backing leaves the backer's balance

  w.block([back(w, 'carol', 100n, 1)]); // height 6: anyone can back; proposal 1 now has 200
  assert.equal(w.proposal(1).backed, 200n);
  assert.deepEqual(w.state.lead, { id: 1, since: 6, at: 6 * 5 });
  w.blocks(2); // heights 7, 8: leading, but not for long enough yet
  assert.equal(w.state.active, null);
  assert.equal(w.proposal(1).status, 'competing');

  const out = w.block(); // height 9 = 6 + lead period of 3
  const p = w.state.active;
  assert.equal(p.id, 1);
  assert.equal(p.status, 'open');
  assert.equal(p.takenUp, 9);
  assert.equal(p.buyback, 200n); // all of its backing is now the buyback
  assert.equal(p.buybackStash, 100n); // which buys 100 stash at 2 hashes each
  assert.deepEqual([...p.backing], [[w.id('alice'), 100n], [w.id('carol'), 100n]]);
  // The other proposal is out of this round and its backer has the hashes back.
  assert.equal(w.proposal(2).status, 'dropped');
  assert.deepEqual(out.resolved.map((x) => [x.id, x.status]), [[2, 'dropped']]);
  assert.equal(w.account('bob').hashes, REWARD);
  assert.equal(w.state.candidates.size, 0);
  assert.equal(w.state.lead, null);
  assert.equal(w.account('alice').hashes, REWARD - 100n);
  assert.equal(w.account('carol').hashes, 2n * REWARD - 100n);
});

test('one proposal at a time: while one is under consideration no new one is taken, and the block after the one that decides it takes proposals again', () => {
  const w = governed();
  w.block([propose(w, { backing: 1000n })]); // height 5: taken up straight away
  assert.equal(w.state.active.id, 1);

  const next = { type: 'propose', raise: 500n, mint: 100n, burn: 500n, payments: [], backing: 50n };
  w.rejects('bob', next, /^proposal 1 is under consideration: new proposals are taken once it is decided$/);
  // So nothing competes meanwhile, and there is nothing to back.
  w.rejects('carol', { type: 'back', proposal: 1, key: w.key(1), amount: 5n }, /not competing/);
  w.blocks(2); // heights 6 and 7
  assert.equal(w.state.active.id, 1);
  assert.equal(w.state.candidates.size, 0);
  assert.equal(w.state.lead, null);
  // Height 8 decides it, at its end: a proposal in that very block still comes too early.
  w.rejects('bob', next, /under consideration/);
  w.block();
  assert.equal(w.proposal(1).status, 'rejected');
  assert.equal(w.state.active, null);
  w.block([w.tx('bob', next)]); // height 9: proposals are taken again, and with no lead period this one is taken up at once
  assert.equal(w.state.active.id, 2);
  assert.equal(w.state.active.takenUp, 9);
});

test('orders go to the proposal under consideration, and a proposal that still competes takes none', () => {
  const w = governed({ leadPeriod: 50 });
  w.block([propose(w, { backing: 100n })]); // height 5: it competes
  assert.equal(w.proposal(1).status, 'competing');
  w.rejects('carol', { type: 'bid', proposal: 1, key: w.key(1), auction: 'mint', stash: 1n }, /not under consideration/);
  w.rejects('bob', { type: 'offer', proposal: 1, key: w.key(1), auction: 'nonmint', stash: 1n }, /not under consideration/);
});

test('a tie does not take the lead away', () => {
  const w = governed({ leadPeriod: 50 });
  w.block([propose(w, { backing: 100n })]); // height 5
  assert.deepEqual(w.state.lead, { id: 1, since: 5, at: 5 * 5 });
  w.block([w.tx('bob', { type: 'propose', raise: 10n, mint: 5n, burn: 10n, payments: [], backing: 100n })]); // height 6: equal backing
  assert.deepEqual(w.state.lead, { id: 1, since: 5, at: 5 * 5 });
  w.block([back(w, 'bob', 1n, 2)]); // height 7: now ahead
  assert.deepEqual(w.state.lead, { id: 2, since: 7, at: 7 * 5 });
  w.block([back(w, 'alice', 1n, 1)]); // height 8: level again, the leader stays
  assert.deepEqual(w.state.lead, { id: 2, since: 7, at: 7 * 5 });
  w.block([back(w, 'alice', 1n, 1)]); // height 9
  assert.deepEqual(w.state.lead, { id: 1, since: 9, at: 9 * 5 });
});

test('a new proposal needs a minimum backing, and backing is checked for what it is', () => {
  const w = governed({ minBackingDivisor: 10, maxCandidates: 2, leadPeriod: 50 });
  assert.equal(minimumBacking(w.state, REWARD, w.params), 6553n);
  assert.equal(minimumBacking(w.state, REWARD, scaled()), 1n); // never zero
  assert.equal(minimumBacking(w.state, 10n ** 24n, w.params), 10n ** 23n); // keeps pace with difficulty
  const tiny = { type: 'propose', raise: 10n, mint: 5n, burn: 10n, payments: [] };
  w.rejects('alice', { ...tiny, backing: 6552n }, said(`backed with at least ${eh(6553)} EH`));
  w.rejects('alice', { ...tiny, backing: REWARD + 1n }, /not enough hashes/);
  w.block([w.tx('alice', { ...tiny, backing: 6553n }), w.tx('bob', { ...tiny, backing: 7000n })]);
  assert.equal(w.state.candidates.size, 2);

  w.rejects('carol', { type: 'back', proposal: 1, key: w.key(1), amount: 0n }, /positive/);
  w.rejects('carol', { type: 'back', proposal: 9, key: w.key(9), amount: 5n }, /not competing/);
  w.rejects('carol', { type: 'back', proposal: 1, key: w.key(2), amount: 5n }, /not the proposal this transaction was signed for/);
  w.rejects('carol', { type: 'back', proposal: 1, key: w.key(1), amount: 3n * REWARD }, /not enough hashes/);
});

test('a passing proposal changes how many competitors can enter the next competition', () => {
  const step = (w, direction) => mintWith(w, 'alice', [{ param: 'candidates', direction }]).result.steps[0].applied;
  const w = governed({ leadPeriod: 2, stabilityWindow: 1 });
  assert.equal(candidateLimit(w.state, w.params), 10);
  assert.equal(step(w, 'up'), true);
  assert.equal(candidateLimit(w.state, w.params), 15);
  w.block(Array.from({ length: 15 }, () => propose(w)));
  assert.equal(w.state.candidates.size, 15);
  const restored = ledgerFromText(ledgerText(w.state));
  assert.equal(candidateLimit(restored, w.params), 15);
  assert.deepEqual(restored.root(), w.state.root());
  w.rejects('bob', { type: 'propose', raise: 1n, mint: 1n, burn: 1n, payments: [], backing: 1n }, /competition is full/);
  w.block([propose(w, { backing: 2n })]);
  assert.equal(w.state.candidates.size, 15);
  assert.equal(w.proposal(16).status, 'dropped');

  const small = governed({ maxCandidates: 3, stabilityWindow: 1 });
  assert.equal(step(small, 'halve'), true);
  assert.equal(candidateLimit(small.state, small.params), 1);
  assert.equal(step(small, 'halve'), false);
  assert.equal(step(small, 'up'), true); // (3 × 3) / 4 rounds down to two
  assert.equal(candidateLimit(small.state, small.params), 2);
  const big = governed({ maxCandidates: 0xffffffff, stabilityWindow: 1 });
  assert.equal(step(big, 'up'), false);
  assert.equal(candidateLimit(big.state, big.params), 0xffffffff);
  for (const maxCandidates of [0, 1.5, 0x100000000]) assert.throws(() => getParams({ maxCandidates }), /maxCandidates/);
});

test('when the competition is full, a new proposal gets in by bringing more backing than the least-backed one, which leaves', () => {
  // Room for two proposals here. The lead period is long, so nothing is taken up meanwhile.
  const w = governed({ maxCandidates: 2, leadPeriod: 50 });
  const tiny = { type: 'propose', raise: 10n, mint: 5n, burn: 10n, payments: [] };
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
  const one = governed({ maxCandidates: 1, leadPeriod: 50 });
  one.block([one.tx('alice', { ...tiny, backing: 10n })]); // 5
  assert.deepEqual(one.state.lead, { id: 1, since: 5, at: 5 * 5 });
  one.rejects('bob', { ...tiny, backing: 10n }, /the competition is full/);
  one.block([one.tx('bob', { ...tiny, backing: 11n })]); // 6
  assert.deepEqual([...one.state.candidates.keys()], [2]);
  assert.deepEqual(one.state.lead, { id: 2, since: 6, at: 6 * 5 });
  assert.equal(one.account('alice').hashes, REWARD);
});

test('backing and orders can only attach to the proposal they were signed for', () => {
  const w = governed({ leadPeriod: 50 });
  // Alice's proposal is still waiting to be mined. Carol signs backing for it, expecting it to be number 1.
  const alices = propose(w, { backing: 10n });
  const carols = w.signed('carol', { type: 'back', proposal: 1, key: toHex(alices.id), amount: 100n, nonce: 0 });
  // Someone else's proposal is mined first and takes number 1.
  const other = w.tx('bob', { type: 'propose', raise: 10000n, mint: 500n, burn: 10000n, payments: [], backing: 10n });
  const scratch = w.scratch();
  applyTx(scratch, other, w.ctx());
  applyTx(scratch, alices, w.ctx());
  assert.equal(scratch.candidates.get(1).key, toHex(other.id));
  assert.throws(() => applyTx(scratch, carols, w.ctx()), /not the proposal this transaction was signed for/);
  assert.equal(scratch.candidates.get(1).backed, 10n);
  // The same backing aimed at number 2, which is where Alice's proposal landed, is accepted.
  const aimed = w.signed('carol', { type: 'back', proposal: 2, key: toHex(alices.id), amount: 100n, nonce: 0 });
  applyTx(scratch, aimed, w.ctx());
  assert.equal(scratch.candidates.get(2).backed, 110n);
  assert.equal(scratch.account(w.id('carol')).hashes, 2n * REWARD - 100n);
});

// ---------------------------------------------------------------------------
// The clock the periods are counted on

test('a period is a length of time: blocks that come fast do not rush it, and a stop counts as ten block times', () => {
  // A block every 5 seconds on these numbers, so a lead period of 20 block times is 100 seconds.
  const w = governed({ leadPeriod: 20 });
  assert.equal(leadSeconds(w.state, w.params), 100);
  assert.equal(w.state.clock, 4 * 5); // four blocks so far, each counted as on schedule
  w.block([propose(w, { backing: 100n })]); // height 5
  assert.deepEqual(w.state.lead, { id: 1, since: 5, at: 25 });

  // Thirty blocks that came a second apart are thirty seconds. Counted in blocks, the lead
  // period would have been over with the twentieth.
  for (let i = 0; i < 30; i++) w.block([], 'miner', 1);
  assert.equal(w.state.clock, 25 + 30);
  assert.equal(w.proposal(1).status, 'competing');
  // Blocks that carry no later date than the ones before them add nothing.
  for (let i = 0; i < 5; i++) w.block([], 'miner', 0);
  assert.equal(w.state.clock, 55);

  // Mining stands still for a week. The block that follows counts as ten block times.
  w.block([], 'miner', 7 * 86_400);
  assert.equal(w.state.clock, 55 + MAX_GAP_BLOCK_TIMES * 5);
  assert.equal(w.proposal(1).status, 'competing'); // it has led for 80 of the 100 seconds

  w.blocks(3); // on schedule: 95 seconds
  assert.equal(w.proposal(1).status, 'competing');
  w.block(); // 100
  assert.equal(w.state.active.id, 1);

  // The stability window is counted the same way, from the clock's reading when the
  // outcome took the lead. Here that is non-mint, at the moment the proposal was taken up.
  assert.deepEqual([w.state.active.leader, w.state.active.leaderAt], ['nonmint', w.state.clock]);
  assert.equal(windowSeconds(w.state, w.params), 3 * 5);
  for (let i = 0; i < 10; i++) w.block([], 'miner', 1);
  assert.equal(w.proposal(1).status, 'open'); // ten of the fifteen seconds
  w.block([], 'miner', 2);
  w.block([], 'miner', 2);
  assert.equal(w.proposal(1).status, 'open'); // fourteen
  w.block([], 'miner', 1);
  assert.equal(w.proposal(1).status, 'rejected');
});

test('no block adds more to the clock than ten of the block times in force, and the time before a block is a whole number of seconds', () => {
  const w = world({ targetSpacing: 60 });
  w.block([], 'miner', 599);
  assert.equal(w.state.clock, 599);
  w.block([], 'miner', 601);
  assert.equal(w.state.clock, 599 + 600);
  w.block(); // on schedule
  assert.equal(w.state.clock, 599 + 600 + 60);
  for (const elapsed of [-1, 1.5, NaN, Infinity, 2 ** 53, '60', null]) {
    assert.throws(() => startBlock(w.state.clone(), { height: w.state.height + 1, target: TARGET, elapsed }, w.params), /whole number of seconds/, String(elapsed));
  }
  // The clock is part of what a block commits to: two ledgers that differ only in it differ.
  const other = w.state.clone();
  other.clock += 1;
  assert.notEqual(digest(other), digest(w.state));
});

// ---------------------------------------------------------------------------
// The two conditional auctions (with a fee too small to take part)

test('mint wins when only the mint auction fills, and buyers are filled pro rata', () => {
  const w = governed();
  w.block([propose(w)]); // height 5: taken under consideration
  assert.equal(w.state.active.id, 1);
  assert.equal(priceString(w.proposal()), '2');
  w.block([offer(w, 'alice', 'nonmint', 100n), bid(w, 'carol', 'mint', 800n), bid(w, 'bob', 'mint', 200n)]); // height 6
  assert.deepEqual(standing(w.proposal()), { mintFilled: true, nonmintFilled: false, leader: 'mint' });
  assert.equal(w.proposal().leaderSince, 6);
  // While it runs, the hashes and the stash are locked.
  assert.equal(w.account('carol').hashes, 2n * REWARD - 1600n);
  assert.equal(w.account('bob').hashes, REWARD - 400n);
  assert.equal(w.account('alice').stash, REWARD - 100n);

  w.blocks(2); // heights 7 and 8: the stability window has not passed yet
  assert.equal(w.proposal().status, 'open');
  w.block(); // height 9 = 6 + stability window of 3
  const p = w.proposal();
  assert.equal(p.status, 'minted');
  assert.equal(p.resolved, 9);
  assert.equal(w.state.active, null);
  // Bids were for 1000 stash with 500 on sale: everyone gets half of what they asked for.
  assert.deepEqual(w.account('carol'), { hashes: 2n * REWARD - 800n, stash: 400n, nonce: 1, born: 3 });
  assert.equal(w.account('bob').hashes, REWARD - 200n);
  assert.equal(w.account('bob').stash, REWARD + 100n);
  assert.equal(w.account('alice').stash, REWARD); // her non-mint offer never traded
  // The instruction ran against the 1000 raised hashes: 600 paid, 400 burned.
  assert.equal(w.account('dave').hashes, 600n);
  assert.equal(w.state.stashSupply, 2n * REWARD + 500n);
  assert.equal(p.result.stashMinted, 500n);
  assert.equal(p.result.dustBurned, 0n);
  assert.equal(p.result.buybackCarried, 1n); // too little for a bid at this price
  assert.equal(w.state.burned, 400n);
  w.rejects('carol', { type: 'bid', proposal: 1, key: w.key(1), auction: 'mint', stash: 1n }, /not under consideration/);
});

test('holders who offer into the mint auction raise the bar and get paid when it wins', () => {
  const w = governed();
  w.block([propose(w)]);
  // Bob offers one stash into non-mint that nobody bids for, so the status quo is not what leads.
  w.block([offer(w, 'alice', 'mint', 100n), bid(w, 'carol', 'mint', 500n), offer(w, 'bob', 'nonmint', 1n)]);
  // 500 fresh + 100 offered = 600 on sale, only 500 bid for: not filled.
  assert.equal(standing(w.proposal()).leader, 'none');
  w.block([bid(w, 'carol', 'mint', 100n)]); // height 7: now covered
  assert.equal(w.proposal().leader, 'mint');
  w.blocks(3); // height 10
  assert.equal(w.proposal().status, 'minted');
  assert.deepEqual(w.account('carol'), { hashes: 2n * REWARD - 1200n, stash: 600n, nonce: 2, born: 3 });
  assert.equal(w.account('alice').hashes, REWARD - 1n + 200n); // paid 2 hashes each for her 100 stash
  assert.equal(w.account('alice').stash, REWARD - 100n);
  assert.equal(w.account('dave').hashes, 600n);
  assert.equal(w.state.stashSupply, 2n * REWARD + 500n);
});

test('non-mint wins when both auctions fill: status quo bias', () => {
  const w = governed();
  w.block([propose(w)]);
  w.block([bid(w, 'carol', 'mint', 500n), offer(w, 'alice', 'nonmint', 100n), bid(w, 'bob', 'nonmint', 100n)]);
  assert.deepEqual(standing(w.proposal()), { mintFilled: true, nonmintFilled: true, leader: 'nonmint' });
  w.blocks(3);
  const p = w.proposal();
  assert.equal(p.status, 'rejected');
  // Bob bought Alice's 100 stash at the proposal price. Nothing was minted, nothing was paid out.
  assert.equal(w.account('bob').hashes, REWARD - 200n);
  assert.equal(w.account('bob').stash, REWARD + 100n);
  assert.equal(w.account('alice').hashes, REWARD - 1n + 200n);
  assert.equal(w.account('alice').stash, REWARD - 100n);
  assert.equal(w.account('carol').hashes, 2n * REWARD);
  assert.equal(w.account('carol').stash, 0n);
  assert.equal(w.account('dave').hashes, 0n);
  assert.equal(w.state.stashSupply, 2n * REWARD);
  assert.equal(w.state.burned, 0n);
  assert.equal(w.state.buyback, 1n);
});

test('a non-mint bid with nothing offered keeps the status quo and trades nothing', () => {
  const w = governed();
  w.block([propose(w)]);
  w.block([bid(w, 'carol', 'mint', 500n), bid(w, 'bob', 'nonmint', 10n)]);
  assert.equal(w.proposal().leader, 'nonmint');
  w.blocks(3);
  assert.equal(w.proposal().status, 'rejected');
  assert.equal(w.proposal().result.stashSold, 0n);
  assert.equal(w.account('bob').hashes, REWARD);
  assert.equal(w.account('carol').hashes, 2n * REWARD);
});

test('with nothing offered there the non-mint auction is filled, bids or no bids: covering the mint is not enough to pass a proposal', () => {
  const w = governed();
  w.block([propose(w)]); // 5
  // The backing is too small to buy one stash at this price, so not even the buyback bids.
  assert.equal(w.proposal().buybackStash, 0n);
  assert.deepEqual(standing(w.proposal()), { mintFilled: false, nonmintFilled: true, leader: 'nonmint' });
  w.block([bid(w, 'carol', 'mint', 500n)]); // 6: the mint is covered, and the status quo still leads
  assert.deepEqual(standing(w.proposal()), { mintFilled: true, nonmintFilled: true, leader: 'nonmint' });
  assert.deepEqual([w.proposal().leader, w.proposal().leaderSince], ['nonmint', 5]);
  // It takes holders offering stash that nobody will buy at that price without the mint.
  const other = governed();
  other.block([propose(other)]);
  other.block([bid(other, 'carol', 'mint', 500n), offer(other, 'alice', 'nonmint', 5n)]);
  assert.deepEqual(standing(other.proposal()), { mintFilled: true, nonmintFilled: false, leader: 'mint' });

  // Left to its proposer and the buyers of the mint, the proposal is rejected and nothing is traded.
  w.blocks(2); // 7, 8 = 5 + the stability window of 3
  const p = w.proposal();
  assert.equal(p.status, 'rejected');
  assert.equal(p.result.stashSold, 0n);
  assert.equal(p.result.stashMinted, 0n);
  assert.equal(w.account('carol').hashes, 2n * REWARD);
  assert.equal(w.account('dave').hashes, 0n);
  assert.equal(w.state.stashSupply, 2n * REWARD);
  assert.equal(p.result.buybackCarried, 1n);
});

test('a flip restarts the stability window', () => {
  const w = governed();
  w.block([propose(w)]); // 5
  w.block([bid(w, 'carol', 'mint', 500n), offer(w, 'alice', 'nonmint', 1n)]); // 6: the mint is covered and a holder offers stash nobody bids for: mint leads
  assert.equal(w.proposal().leader, 'mint');
  w.block(); // 7
  w.block([bid(w, 'bob', 'nonmint', 1n)]); // 8: non-mint takes the lead one block before mint would lock
  assert.equal(w.proposal().leader, 'nonmint');
  assert.equal(w.proposal().leaderSince, 8);
  w.block([offer(w, 'alice', 'nonmint', 2n)]); // 9: holders offer more than is bid for, mint leads again
  assert.equal(w.proposal().leader, 'mint');
  assert.equal(w.proposal().leaderSince, 9);
  w.blocks(2); // 10, 11
  assert.equal(w.proposal().status, 'open');
  w.block(); // 12 = 9 + 3
  assert.equal(w.proposal().status, 'minted');
  assert.equal(w.proposal().resolved, 12);
});

test('if neither auction is filled through the window, nothing happens: orders are refunded, the buyback is not', () => {
  const w = governed();
  w.block([propose(w, { backing: 1n })]); // taken up at 5. Nothing is offered in non-mint yet, so the status quo leads.
  assert.equal(w.proposal().leader, 'nonmint');
  // 6: holders offer into non-mint and nobody bids there, and the mint is not covered either: neither is filled.
  w.block([bid(w, 'carol', 'mint', 100n), offer(w, 'alice', 'nonmint', 40n), offer(w, 'bob', 'mint', 7n)]);
  assert.equal(w.account('carol').hashes, 2n * REWARD - 200n);
  assert.deepEqual([w.proposal().leader, w.proposal().leaderSince], ['none', 6]);
  w.blocks(2); // 7, 8
  assert.equal(w.proposal().status, 'open');
  w.block(); // 9 = 6 + stability window of 3
  assert.equal(w.proposal().status, 'unfilled');
  assert.equal(w.proposal().resolved, 9);
  assert.equal(w.state.active, null);
  assert.equal(w.account('carol').hashes, 2n * REWARD);
  assert.equal(w.account('alice').stash, REWARD);
  assert.equal(w.account('bob').stash, REWARD);
  assert.equal(w.state.stashSupply, 2n * REWARD);
  assert.equal(w.account('dave').hashes, 0n);
  assert.equal(w.account('alice').hashes, REWARD - 1n);
  assert.equal(w.state.burned, 0n);
  assert.equal(w.proposal().result.buybackCarried, 1n);
});

test('an auction filling late restarts the window instead of closing with nothing', () => {
  const w = governed();
  w.block([propose(w)]); // taken up at 5
  w.block([offer(w, 'alice', 'nonmint', 1n)]); // 6: a holder offers stash nobody bids for, and the mint is not covered: neither is filled
  assert.deepEqual([w.proposal().leader, w.proposal().leaderSince], ['none', 6]);
  w.block(); // 7
  w.block([bid(w, 'carol', 'mint', 500n)]); // 8: mint fills one block before it would have closed
  assert.deepEqual([w.proposal().leader, w.proposal().leaderSince], ['mint', 8]);
  w.blocks(2); // 9, 10
  assert.equal(w.proposal().status, 'open');
  w.block(); // 11 = 8 + 3
  assert.equal(w.proposal().status, 'minted');
});

test('the same hashes back bids in both auctions', () => {
  const w = governed();
  w.block([propose(w)]);
  w.block([bid(w, 'carol', 'mint', 300n), bid(w, 'carol', 'nonmint', 300n)]);
  assert.equal(w.account('carol').hashes, 2n * REWARD - 600n); // locked once, not twice
  w.block([bid(w, 'carol', 'nonmint', 50n), offer(w, 'alice', 'mint', 10n), offer(w, 'alice', 'nonmint', 25n)]);
  assert.equal(w.account('carol').hashes, 2n * REWARD - 700n);
  assert.equal(w.account('alice').stash, REWARD - 25n);
});

test('prices that do not divide evenly never create or lose value', () => {
  const w = governed();
  // 1000 hashes for 3 stash: 333.33... hashes each.
  w.block([propose(w, { raise: 1000n, mint: 3n, burn: 0n, payments: [{ to: w.id('dave'), amount: 1000n }] })]);
  const p0 = w.proposal();
  assert.equal(priceString(p0), '333.333333333333');
  assert.equal(costOf(p0, 1n), 334n);
  assert.equal(costOf(p0, 3n), 1000n);
  assert.equal(proceedsOf(p0, 2n), 666n);
  // Alice also offers one stash into non-mint, where nobody bids: without that the status quo would lead.
  w.block([offer(w, 'alice', 'mint', 2n), offer(w, 'alice', 'nonmint', 1n), bid(w, 'carol', 'mint', 4n), bid(w, 'bob', 'mint', 3n)]);
  assert.equal(w.proposal().leader, 'mint');
  w.blocks(3);
  const p = w.proposal();
  assert.equal(p.status, 'minted');
  assert.equal(p.result.stashSold, 5n);
  assert.equal(p.result.paidToSellers, 666n);
  assert.equal(w.account('dave').hashes, 1000n);
  assert.equal(p.result.paidByBuyers - 1000n - 666n, p.result.dustBurned);
  assert.ok(p.result.dustBurned >= 0n && p.result.dustBurned <= 2n);
  assert.equal(w.state.burned, p.result.dustBurned);
  assert.equal(w.state.buyback, p.result.buybackCarried);
  assert.equal(w.account('carol').stash + (w.account('bob').stash - REWARD), 5n);
});

// ---------------------------------------------------------------------------
// The buyback bids in both auctions and burns only the stash it buys.

test('when the status quo wins with nothing offered, the buyback carries forward in full', () => {
  const w = governed();
  w.block([propose(w, { backing: 1000n })]); // height 5: 1000 hashes of fee = a bid for 500 stash
  const p0 = w.proposal();
  assert.equal(p0.buyback, 1000n);
  assert.equal(p0.buybackStash, 500n);
  // Mint: 500 bid for 500 fresh stash. Non-mint: 500 bid, nothing offered. Both filled.
  assert.deepEqual(standing(p0), { mintFilled: true, nonmintFilled: true, leader: 'nonmint' });
  assert.equal(p0.leaderSince, 5);
  w.blocks(3); // height 8
  const p = w.proposal();
  assert.equal(p.status, 'rejected');
  assert.equal(p.result.stashSold, 0n);
  assert.equal(p.result.buybackSpent, 0n);
  assert.equal(p.result.buybackCarried, 1000n);
  assert.equal(w.state.buyback, 1000n);
  assert.equal(w.state.burned, 0n);
  assert.equal(w.account('alice').hashes, REWARD - 1000n);
  assert.equal(w.state.stashSupply, 2n * REWARD);
  assert.equal(w.account('dave').hashes, 0n);
});

test('when non-mint wins, the buyback buys the stash holders offered and burns it', () => {
  const w = governed();
  w.block([propose(w, { backing: 1000n })]); // the buyback bids for 500 stash
  w.block([offer(w, 'bob', 'nonmint', 300n)]); // a holder would rather have 2 hashes per stash
  assert.equal(w.proposal().leader, 'nonmint');
  w.blocks(2); // height 8 = 5 + 3
  const p = w.proposal();
  assert.equal(p.status, 'rejected');
  assert.equal(p.result.stashSold, 300n);
  assert.equal(p.result.stashBurned, 300n);
  assert.equal(p.result.buybackSpent, 600n);
  assert.equal(p.result.buybackCarried, 400n);
  assert.deepEqual(p.result.allocations, {}); // no one received stash
  assert.equal(w.account('bob').hashes, REWARD + 600n); // paid out of the buyback
  assert.equal(w.account('bob').stash, REWARD - 300n);
  assert.equal(w.state.stashSupply, 2n * REWARD - 300n); // bought and burned
  assert.equal(w.state.buyback, 400n);
  assert.equal(w.state.burned, 0n);
});

test('the buyback shares the non-mint auction pro rata with other buyers', () => {
  const w = governed();
  w.block([propose(w, { backing: 1000n })]);
  w.block([offer(w, 'bob', 'nonmint', 300n), bid(w, 'carol', 'nonmint', 500n)]); // 1000 bid for 300 offered
  w.blocks(2);
  const p = w.proposal();
  assert.equal(p.status, 'rejected');
  assert.equal(p.result.stashBurned, 150n); // the buyback's half
  assert.deepEqual(p.result.allocations, { [w.id('carol')]: 150n });
  assert.deepEqual(w.account('carol'), { hashes: 2n * REWARD - 300n, stash: 150n, nonce: 1, born: 3 });
  assert.equal(w.account('bob').hashes, REWARD + 600n);
  assert.equal(w.state.stashSupply, 2n * REWARD - 150n);
  assert.equal(p.result.buybackSpent, 300n);
  assert.equal(p.result.buybackCarried, 700n);
  assert.equal(w.state.buyback, 700n);
  assert.equal(w.state.burned, 0n);
});

test('when mint wins, the buyback buys its share of the sale and that stash is burned', () => {
  const w = governed();
  w.block([propose(w, { backing: 1000n })]); // height 5: non-mint leads by default
  // Holders offer more into non-mint than is bid for there, so it is no longer filled.
  w.block([offer(w, 'alice', 'nonmint', 501n), bid(w, 'carol', 'mint', 500n)]); // height 6
  assert.deepEqual(standing(w.proposal()), { mintFilled: true, nonmintFilled: false, leader: 'mint' });
  w.blocks(3); // height 9
  const p = w.proposal();
  assert.equal(p.status, 'minted');
  // Bids for 1000 stash (fee 500, carol 500) with 500 fresh on sale: half each.
  assert.equal(p.result.stashMinted, 500n);
  assert.equal(p.result.stashBurned, 250n);
  assert.deepEqual(p.result.allocations, { [w.id('carol')]: 250n });
  assert.deepEqual(w.account('carol'), { hashes: 2n * REWARD - 500n, stash: 250n, nonce: 1, born: 3 });
  assert.equal(w.state.stashSupply, 2n * REWARD + 250n); // 500 minted, 250 of it burned
  // The raise is complete: 500 from carol and 500 from the buyback.
  assert.equal(p.result.paidByBuyers, 1000n);
  assert.equal(w.account('dave').hashes, 600n);
  assert.equal(p.result.buybackSpent, 500n);
  assert.equal(p.result.buybackCarried, 500n);
  assert.equal(w.state.buyback, 500n);
  assert.equal(w.state.burned, 400n); // the instruction's burn
  assert.equal(w.account('alice').stash, REWARD); // her non-mint offer did not trade
  assert.equal(w.account('alice').hashes, REWARD - 1000n);
});

// ---------------------------------------------------------------------------
// Rent: every account pays every block, and one that cannot pay is deleted

test('byte rent charges the exact key and value once, even through memo edits and a miner credit', () => {
  const w = world({ byteRentHeight: 1, rentDivisor: 65_536, minFee: 1n });
  const alice = w.id('alice');
  const bytes = () => {
    const value = w.state.accounts.get(alice);
    const size = accountKey(alice).length + accountValue(value).length;
    assert.equal(accountSize(value), size);
    return BigInt(size);
  };
  w.block([], 'alice');
  const initial = w.state.accounts.get(alice);
  const firstSize = bytes();
  const memo = '00ff'.repeat(500);
  const edit = w.tx('alice', { type: 'setmemo', memo });
  assert.equal(edit.fee, BigInt(edit.size));
  const posted = w.block([edit], 'bob');
  assert.equal(posted.rent.perByte, 1n);
  assert.equal(posted.rent.collected, firstSize);
  assert.equal(w.account('alice').hashes, REWARD - firstSize - edit.fee);
  assert.equal(w.account('alice').memo, memo);
  const enlarged = bytes();
  assert.equal(enlarged, firstSize + 999n); // the balance became one byte shorter
  assert.equal(initial.memo, null);
  const before = w.account('alice').hashes;
  const bob = w.state.accounts.get(w.id('bob'));
  const tx = w.tx('bob', { type: 'transfer', to: alice, amount: 741n, memo: 'bad0' });
  const received = w.block([tx], 'alice');
  assert.equal(received.rent.collected, enlarged + BigInt(accountSize(bob)));
  assert.equal(w.account('alice').memo, memo);
  assert.equal(w.account('bob').memo, null);
  assert.equal(w.account('alice').hashes, before - enlarged + 741n + REWARD + received.fees);
  const replace = w.tx('alice', { type: 'setmemo', memo: 'ff' });
  const clear = w.tx('alice', { type: 'setmemo', memo: null });
  const prior = w.account('alice').hashes;
  const lastSize = bytes();
  w.block([replace, clear]);
  assert.equal(w.account('alice').hashes, prior - lastSize - replace.fee - clear.fee);
  assert.equal(w.account('alice').memo, null);
  assert.equal(w.account('alice').nonce, 3);
  assert.equal(bytes(), firstSize);
  w.rejects('alice', { type: 'setmemo', memo: 'aa', fee: 0n }, /below the minimum/);
  w.rejects('alice', { type: 'setmemo', memo, nonce: 1 }, /nonce/);
});

test('an unaffordable memo expires before base rent, account deletion or stash debt', () => {
  const w = world({ byteRentHeight: 1, rentDivisor: 65_536 });
  w.block([], 'alice');
  const to = w.id('bob');
  w.block([w.tx('alice', { type: 'transfer', to, amount: 189n })]);
  const memo = '77'.repeat(300);
  w.block([w.tx('bob', { type: 'setmemo', memo })]);
  const before = w.account('bob').hashes;
  const base = BigInt(accountSize(w.state.accounts.get(to)) - 300);
  assert.ok(before > base && before < base + 300n);
  const old = w.state;
  const out = w.block();
  assert.equal(old.account(to).memo, memo);
  assert.equal(w.account('bob').memo, null);
  assert.equal(w.account('bob').hashes, before - base);
  assert.equal(out.rent.collected, old.payingUnits - 300n);
  assert.equal(w.state.buyback - old.buyback, out.rent.collected);
  w.blocks(4);
  assert.equal(w.state.accounts.has(to), false);
  w.block([w.tx('alice', { type: 'transfer', to, amount: 55n })]);
  seedStash(w, { bob: 99n });
  w.block([w.tx('bob', { type: 'setmemo', memo })]);
  const last = w.account('bob').hashes;
  const basic = BigInt(accountSize(w.state.accounts.get(to)) - 300);
  w.block();
  assert.equal(w.state.owed(to), basic - last);
  assert.equal(w.account('bob').memo, null);
  assert.equal(w.account('bob').stash, 99n);
  w.rejects('bob', { type: 'setmemo', memo }, /owes/);
  const currentSize = BigInt(accountSize(w.state.accounts.get(to)));
  w.block([w.tx('alice', { type: 'transfer', to, amount: 3n })]);
  assert.equal(w.state.owed(to), basic - last + currentSize - 3n);
  const debt = w.scratch().owed(to);
  w.block([], 'bob');
  assert.equal(w.account('bob').hashes, REWARD - debt);
  assert.equal(w.state.owed(to), 0n);
});

test('changing the rent price moves the meter without repricing previous blocks', () => {
  const w = governed({ byteRentHeight: 1, rentDivisor: 16_384, stabilityWindow: 1 });
  w.block([w.tx('bob', { type: 'setmemo', memo: '00'.repeat(320) })]);
  const stored = w.state.accounts.get(w.id('bob'));
  const opening = w.account('bob').hashes;
  const height = w.state.height;
  mintWith(w, 'alice', [{ param: 'rent', direction: 'halve' }]);
  const charged = 4n * BigInt(w.state.height - height);
  assert.equal(rentPerBlock(w.state, REWARD, w.params), 2n);
  w.blocks(3);
  assert.equal(w.state.accounts.get(w.id('bob')), stored);
  assert.equal(w.account('bob').hashes, opening - (charged + 6n) * BigInt(accountSize(stored)));
  const copy = ledgerFromText(ledgerText(w.state));
  audit(copy);
  assert.equal(digest(copy), digest(w.state));
});

const RENT = 65n; // with rentDivisor 1000: a thousandth of the 65537-hash reward

test('every account pays the same rent every block, and the rent collects in the buyback', () => {
  const w = world({ rentDivisor: 1000 });
  assert.equal(rentPerBlock(w.state, REWARD, w.params), RENT);
  assert.equal(rentPerBlock(w.state, 10n ** 24n, w.params), 10n ** 21n); // keeps pace with difficulty
  assert.equal(rentPerBlock(w.state, 5n, w.params), 1n); // switched on, it is never less than one hash
  assert.equal(rentPerBlock(w.state, REWARD, world().params), 0n); // switched off

  w.block([], 'alice'); // block 1: no account existed when it began, so nobody pays
  assert.equal(w.account('alice').hashes, REWARD);
  assert.equal(w.state.buyback, 0n);
  w.block([], 'bob'); // block 2: alice pays. Bob's account is created by this block's reward and first pays in block 3.
  assert.equal(w.account('alice').hashes, REWARD - RENT);
  assert.equal(w.account('bob').hashes, REWARD);
  assert.equal(w.state.buyback, RENT);
  const out = w.block([], 'bob'); // block 3
  assert.deepEqual(out.rent, { perAccount: RENT, collected: 2n * RENT, deleted: 0 });
  assert.equal(w.account('alice').hashes, REWARD - 2n * RENT);
  assert.equal(w.account('bob').hashes, 2n * REWARD - RENT);
  assert.equal(w.state.buyback, 3n * RENT);
  // Rent only moves hashes: nothing was created or destroyed.
  assert.equal(w.state.minted, 3n * REWARD);
  assert.equal(w.state.burned, 0n);

  // What the ledger stores is not a balance but a level: the running total at which the hashes run out.
  assert.equal(w.state.rentTotal, 3n * RENT);
  const stored = w.state.accounts.get(w.id('alice'));
  assert.equal(stored.level, RENT + REWARD); // funded when the total stood at 65
  assert.equal(stored.level - w.state.rentTotal, w.account('alice').hashes);
});

test('an account without stash is deleted in the block its hashes cannot cover the rent, and what is left goes to the buyback', () => {
  const w = governed({ rentDivisor: 1000 });
  w.block([w.tx('alice', { type: 'transfer', to: w.id('dave'), amount: 150n })]); // block 5
  assert.deepEqual(w.account('dave'), { hashes: 150n, stash: 0n, nonce: 0, born: 5 });
  w.block(); // 6
  assert.equal(w.account('dave').hashes, 85n);
  w.block(); // 7
  assert.equal(w.account('dave').hashes, 20n);
  const before = { buyback: w.state.buyback, accounts: w.state.accounts.size, supply: w.state.stashSupply, burned: w.state.burned };

  const out = w.block(); // 8: 20 hashes do not cover a rent of 65
  assert.equal(w.state.accounts.has(w.id('dave')), false);
  assert.deepEqual(w.account('dave'), { hashes: 0n, stash: 0n, nonce: 0, born: 0 }); // reads as holding nothing
  const paid = BigInt(before.accounts - 1); // everyone else paid in full
  assert.deepEqual(out.rent, { perAccount: RENT, collected: 20n + RENT * paid, deleted: 1 });
  assert.equal(w.state.buyback, before.buyback + 20n + RENT * paid); // his last 20 hashes went where rent goes
  assert.equal(w.state.stashSupply, before.supply);
  assert.equal(w.state.burned, before.burned); // no hashes were destroyed

  // An account holding an exact number of rents pays the last one in full and goes the block after.
  w.block([w.tx('alice', { type: 'transfer', to: w.id('erin'), amount: 2n * RENT })]); // 9
  w.blocks(2); // 10, 11
  assert.equal(w.state.accounts.has(w.id('erin')), true);
  assert.equal(w.account('erin').hashes, 0n);
  w.block(); // 12
  assert.equal(w.state.accounts.has(w.id('erin')), false);
});

test('an account that holds stash is never deleted: out of hashes it stays, and the rent it cannot pay is owed and comes out of the first hashes it gets', () => {
  const w = governed({ rentDivisor: 1000 });
  const bob = w.id('bob');
  const stash = w.account('bob').stash;
  assert.ok(stash > 0n);
  // Bob gives away all his hashes but 100.
  const bobs = w.scratch().account(bob).hashes;
  w.block([w.tx('bob', { type: 'transfer', to: w.id('alice'), amount: bobs - 100n })]); // block 5
  assert.equal(w.account('bob').hashes, 100n);
  w.block(); // 6
  assert.equal(w.account('bob').hashes, 35n);
  assert.equal(w.state.owed(bob), 0n);
  const before = { buyback: w.state.buyback, accounts: w.state.accounts.size, supply: w.state.stashSupply };

  let out = w.block(); // 7: 35 hashes do not cover a rent of 65
  assert.equal(out.rent.deleted, 0);
  assert.deepEqual(w.account('bob'), { hashes: 0n, stash: stash, nonce: 1, born: 2 }); // still there, stash and all
  assert.equal(w.state.outOfHashes, 1);
  assert.equal(w.state.stashSupply, before.supply); // rent never touches stash
  // His last 35 hashes went to the buyback, and everyone else paid in full. The other 30 he owes.
  assert.equal(out.rent.collected, 35n + RENT * BigInt(before.accounts - 1));
  assert.equal(w.state.buyback, before.buyback + out.rent.collected);
  assert.equal(w.state.owed(bob), RENT - 35n);

  // He is charged like everyone else from here on. He cannot pay, so it adds to what he owes.
  out = w.block(); // 8
  assert.equal(out.rent.collected, RENT * BigInt(w.state.accounts.size - 1));
  assert.equal(w.state.owed(bob), 2n * RENT - 35n);
  w.blocks(20); // 9 to 28
  assert.deepEqual(w.account('bob'), { hashes: 0n, stash: stash, nonce: 1, born: 2 });
  assert.equal(w.state.owed(bob), 22n * RENT - 35n);
  // The ledger keeps no separate debt: his level never moved, and the total has run past it.
  assert.equal(w.state.rentTotal - w.state.accounts.get(bob).level, 22n * RENT - 35n);
  // Without hashes he cannot pay for anything, and is told why.
  w.rejects('bob', { type: 'transfer', to: w.id('alice'), amount: 1n }, said(`not enough hashes: the account owes ${eh(1460)} EH of rent`));

  // Someone sends him less than he owes. All of it goes to the buyback, and he still has no hashes.
  let owed = 23n * RENT - 35n; // what he owes once block 29 has charged its rent
  let buyback = w.state.buyback;
  out = w.block([w.tx('alice', { type: 'transfer', to: bob, amount: 500n })]); // 29
  assert.equal(w.account('bob').hashes, 0n);
  assert.equal(w.state.owed(bob), owed - 500n);
  assert.equal(w.state.buyback, buyback + out.rent.collected + 500n);
  assert.equal(w.state.outOfHashes, 1);

  // Then more than he owes. What he owes is paid first, and the rest is his.
  owed = owed - 500n + RENT; // block 30 charges him again before the transfer arrives
  buyback = w.state.buyback;
  out = w.block([w.tx('alice', { type: 'transfer', to: bob, amount: 2000n })]); // 30
  assert.deepEqual(w.account('bob'), { hashes: 2000n - owed, stash: stash, nonce: 1, born: 2 }); // the same account as before
  assert.equal(w.state.owed(bob), 0n);
  assert.equal(w.state.buyback, buyback + out.rent.collected + owed);
  assert.equal(w.state.outOfHashes, 0);
  // Nothing was let off: for blocks 7 to 30 he has paid 24 rents, the same as every other account.
  assert.equal(35n + 500n + owed, 24n * RENT);
  out = w.block(); // 31: and he pays as he goes again
  assert.equal(w.account('bob').hashes, 2000n - owed - RENT);
  assert.equal(out.rent.collected, RENT * BigInt(w.state.accounts.size));

  // Stash won in an auction keeps an account too. Carol bids with every hash she has, at 1 hash per stash,
  // and the buyback alone cannot cover the mint, so she is filled in full.
  w.block([w.tx('alice', { type: 'propose', raise: 5000n, mint: 5000n, burn: 5000n, payments: [], steps: [], backing: 1n })]);
  const number = w.state.active.id;
  const p = w.state.active;
  const carols = w.scratch().account(w.id('carol')).hashes;
  w.block([
    w.tx('alice', { type: 'offer', proposal: number, key: p.key, auction: 'nonmint', stash: p.buybackStash + 1n }),
    w.tx('carol', { type: 'bid', proposal: number, key: p.key, auction: 'mint', stash: carols }),
  ]);
  assert.equal(w.state.active.leader, 'mint');
  assert.equal(w.account('carol').hashes, 0n);
  while (w.state.active) w.block();
  const done = w.proposal(number);
  assert.equal(done.status, 'minted');
  const won = done.result.allocations[w.id('carol')];
  assert.ok(won > 0n);
  // The stash she won stays hers whatever happens to her hashes.
  w.blocks(3);
  assert.equal(w.account('carol').stash, won);
  audit(w.state);
});

// ---------------------------------------------------------------------------
// Forced liquidation: an account that owes rent sells stash to cover it at the next proposal

/** Bob gives away all his hashes but 100 in block 5, and three blocks later he owes 95. */
test('a step on the lead period counts for the next proposal', () => {
  // Proposal 1 changes the lead period, from 4 block times to 2 or to 6, and its mint locks
  // in. Nothing could compete while it was under consideration, so the next proposal is
  // the first to meet the new period: it is taken up once it has led for that long.
  const scene = (direction) => {
    const w = governed({ leadPeriod: 4, stabilityWindow: 9 });
    w.block([w.tx('alice', { type: 'propose', raise: 1000n, mint: 500n, burn: 1000n, payments: [], steps: [{ param: 'lead', direction }], backing: 10n })]);
    while (!w.state.active) w.block();
    const first = w.state.active;
    assert.equal(first.takenUp - first.created, 4); // on the period it began with
    w.block([offer(w, 'alice', 'nonmint', first.buybackStash + 1n, first.id), bid(w, 'carol', 'mint', 500n, first.id)]);
    while (w.state.active) w.block();
    assert.equal(w.proposal(first.id).status, 'minted');
    assert.equal(w.state.candidates.size, 0);
    w.block([w.tx('bob', { type: 'propose', raise: 10n, mint: 5n, burn: 10n, payments: [], steps: [], backing: 10n })]);
    const entered = w.state.height;
    while (!w.state.active) w.block();
    return w.state.active.takenUp - entered;
  };
  assert.equal(scene('halve'), 2);
  assert.equal(scene('up'), 6);
});

function bobOwes(w) {
  const bobs = w.scratch().account(w.id('bob')).hashes;
  w.block([w.tx('bob', { type: 'transfer', to: w.id('alice'), amount: bobs - 100n })]); // 5: 100 left
  w.blocks(3); // 6: 35 left. 7: he is 30 short. 8: he owes 95.
  assert.equal(w.state.owed(w.id('bob')), 95n);
}
const proposeAt = (w, raise, mint) => w.tx('alice', { type: 'propose', raise, mint, burn: raise, payments: [], steps: [], backing: 1n });

test('forced liquidation requires the buyback alone to cover scheduled issuance in non-mint', () => {
  for (const short of [1n, 0n]) {
    const w = governed({ rentDivisor: 1000, stashPerSecond: 20n, stabilityWindow: 1 });
    bobOwes(w);
    const bob = w.id('bob');
    // At two hashes per stash, include the opening block's rent and backing.
    const scheduled = 9n * 5n * 20n;
    const backing = (scheduled - short) * 2n - w.scratch().buyback;
    w.block([propose(w, { backing })]);
    const p = w.state.active;
    assert.equal(p.baseMint, scheduled);
    assert.equal(p.buybackStash, scheduled - short);
    assert.equal(w.state.owed(bob), 160n);
    assert.equal(p.offers.nonmint.size, 0);
    if (short) {
      // Mint can win without any holder volunteering to sell. Bob's stash must be safe.
      assert.equal(p.leader, 'none');
      assert.equal(p.locks.has(bob), false);
      assert.equal(p.totals.offerMint, 0n);
      w.block([bid(w, 'carol', 'mint', p.mint + short)]);
      w.block();
      assert.equal(w.proposal().status, 'minted');
      assert.equal(w.proposal().result.paidToSellers, 0n);
      assert.equal(w.account('bob').stash, REWARD);
      assert.equal(w.state.owed(bob), 160n + 2n * RENT);
    } else {
      assert.equal(p.leader, 'nonmint');
      assert.equal(p.offers.mint.get(bob), 80n);
      assert.equal(w.account('bob').stash, REWARD - 80n);
      w.block([bid(w, 'carol', 'mint', p.mint + 80n)]);
      assert.equal(w.proposal().status, 'rejected'); // both filled, so non-mint wins
      assert.equal(w.account('bob').stash, REWARD);
    }
  }
});

test('forced liquidation: when a proposal is taken up, an account that owes rent has just enough stash offered in the mint auction, and a mint sells it', () => {
  const w = governed({ rentDivisor: 1000 });
  const bob = w.id('bob');
  const stash = w.account('bob').stash;
  bobOwes(w);

  // Block 9: a proposal at 2 hashes per stash is taken up. By then he owes 160: 80 stash at that price.
  w.block([proposeAt(w, 1000n, 500n)]);
  const p = w.state.active;
  assert.equal(w.state.owed(bob), 160n);
  assert.equal(p.offers.mint.get(bob), 80n); // in the mint auction, and only there
  assert.equal(p.offers.nonmint.size, 0);
  assert.deepEqual(p.locks.get(bob), { hashes: 0n, stash: 80n });
  assert.deepEqual(p.totals, { bidMint: 0n, offerMint: 80n, bidNonmint: 0n, offerNonmint: 0n });
  assert.equal(w.account('bob').stash, stash - 80n); // the rest of his stash is not touched
  assert.equal(p.locks.size, 1); // nobody else owes anything, so nothing of theirs is offered
  // Nothing is offered in non-mint, so the status quo leads.
  assert.equal(p.leader, 'nonmint');

  // Block 10: alice offers more stash into non-mint than the buyback bids for there, so the
  // mint leads. The buyback bids for more than the 500 new stash and his 80 together.
  assert.ok(p.buybackStash >= 580n);
  w.block([offer(w, 'alice', 'nonmint', p.buybackStash + 1n, p.id)]);
  assert.equal(w.state.active.leader, 'mint');
  const supply = w.state.stashSupply;
  w.blocks(2); // 11, 12
  const buyback = w.state.buyback;
  const out = w.block(); // 13: the mint locks in
  const done = w.proposal(p.id);
  assert.equal(done.status, 'minted');
  // The buyback bought the 500 new stash and his 80, at 2 hashes each, and burned them.
  assert.equal(done.result.stashSold, 580n);
  assert.equal(done.result.stashBurned, 580n);
  assert.equal(done.result.buybackSpent, 1160n);
  assert.equal(done.result.paidToSellers, 160n);
  assert.equal(w.state.stashSupply, supply - 80n);
  // The 160 paid the rent he owed when the proposal was taken up. Four blocks have gone by since.
  assert.equal(w.state.buyback, buyback + out.rent.collected + 160n + done.result.buybackCarried);
  assert.deepEqual(w.account('bob'), { hashes: 0n, stash: stash - 80n, nonce: 1, born: 2 });
  assert.equal(w.state.owed(bob), 4n * RENT);

  // Someone sends him hashes. He pays what he owes out of them, and at the next proposal nothing of his is offered.
  w.block([w.tx('alice', { type: 'transfer', to: bob, amount: 1000n })]); // 14
  assert.equal(w.account('bob').hashes, 1000n - 5n * RENT);
  w.block([proposeAt(w, 1000n, 500n)]); // 15
  assert.equal(w.state.active.locks.size, 0);
  assert.equal(w.account('bob').stash, stash - 80n);
});

test('forced liquidation: a proposal at an absurdly low price sells none of the stash of an account that owes rent', () => {
  const w = world({ rentDivisor: 1000, stashPerSecond: 0n });
  const dave = w.id('dave');
  w.block([], 'alice');
  w.block([], 'dave');
  seedStash(w, { dave: REWARD });
  // 3: he pays 65 in rent and sends away all but 200 of what is left.
  w.block([w.tx('dave', { type: 'transfer', to: w.id('alice'), amount: REWARD - 65n - 200n })]);
  assert.deepEqual(w.account('dave'), { hashes: 200n, stash: REWARD, nonce: 1, born: 2 });
  w.blocks(4); // 4: 135 left. 5: 70. 6: 5. 7: he owes 60.
  assert.equal(w.state.owed(dave), 60n);

  // Block 8: alice gets a proposal taken up at a thousandth of a hash per stash. The 125 he owes
  // would take 125,000 stash at that price, and he has 65,537: all of it is offered.
  w.block([proposeAt(w, 1n, 1000n)]);
  const p = w.state.active;
  assert.equal(p.offers.mint.get(dave), REWARD);
  assert.equal(p.offers.nonmint.size, 0); // but not where a price that low finds buyers
  // His stash is on offer, out of the account, but it still counts as his: the account stays.
  assert.deepEqual(w.account('dave'), { hashes: 0n, stash: 0n, nonce: 1, born: 2 });
  assert.equal(w.state.accounts.has(dave), true);
  // At that price the buyback alone bids for more stash than exists. Nobody can offer more
  // than that into non-mint, so the mint cannot win here, and the status quo leads.
  assert.ok(p.buybackStash > w.state.stashSupply);
  assert.equal(p.leader, 'nonmint');

  // Block 9: she bids for all his stash in non-mint, where it would cost her 66 hashes.
  const hers = w.scratch().account(w.id('alice')).hashes;
  w.block([bid(w, 'alice', 'nonmint', REWARD, p.id)]);
  assert.equal(w.account('alice').hashes, hers - 66n);
  const supply = w.state.stashSupply;
  w.blocks(2); // 10, 11: the status quo locks in
  const done = w.proposal(p.id);
  assert.equal(done.status, 'rejected');
  // Nothing was for sale there. Both buyers keep their hashes.
  assert.equal(done.result.stashSold, 0n);
  assert.equal(done.result.stashBurned, 0n);
  assert.equal(done.result.paidToSellers, 0n);
  assert.deepEqual(done.result.allocations, {});
  assert.equal(done.result.buybackCarried, p.buyback);
  assert.equal(w.account('alice').hashes, hers - 2n * RENT); // her hashes are back
  assert.equal(w.state.stashSupply, supply);
  // So is his stash, all of it. He owes the rent as before, and the account stays.
  assert.deepEqual(w.account('dave'), { hashes: 0n, stash: REWARD, nonce: 1, born: 2 });
  assert.equal(w.state.owed(dave), 125n + 3n * RENT);
  assert.equal(w.state.outOfHashes, 1);
});

test('forced liquidation: when a mint locks in at a price too low to cover what is owed, all the stash is sold, and an account left with nothing is deleted', () => {
  const w = world({ stashPerSecond: 0n, rentDivisor: 1000 });
  const dave = w.id('dave');
  const block = (txs = []) => w.block(txs, 'alice');
  for (let i = 0; i < 3; i++) block();
  w.block([], 'dave');
  seedStash(w, { alice: 3n * REWARD, dave: REWARD });
  // 5: he pays 65 in rent and sends away all but 5 of what is left.
  block([w.tx('dave', { type: 'transfer', to: w.id('alice'), amount: REWARD - 65n - 5n })]);
  while (w.state.height < 15) block(); // 6: he is 60 short. Every block after that he owes 65 more.
  assert.equal(w.state.owed(dave), 60n + 9n * RENT);

  // Block 16: a proposal at a hundredth of a hash per stash. He owes 710 by then, and all his
  // stash brings in 655 at that price: all of it is offered.
  block([proposeAt(w, 10n, 1000n)]);
  const p = w.state.active;
  assert.equal(w.state.owed(dave), 710n);
  assert.equal(p.offers.mint.get(dave), REWARD);
  // Block 17: alice offers more stash into non-mint than the buyback bids for there, so the
  // mint leads. The buyback bids for more than the 1000 new stash and his 65,537 together.
  assert.ok(p.buybackStash >= 1000n + REWARD);
  block([offer(w, 'alice', 'nonmint', p.buybackStash + 1n, p.id)]);
  assert.equal(w.state.active.leader, 'mint');
  const supply = w.state.stashSupply;
  while (w.state.active) block(); // 20: the mint locks in
  const done = w.proposal(p.id);
  assert.equal(done.status, 'minted');
  assert.equal(done.resolved, 20);
  // The buyback bought the new stash and all of his, and burned it. His brought him 655 hashes.
  assert.equal(done.result.stashBurned, 1000n + REWARD);
  assert.equal(done.result.paidToSellers, 655n);
  assert.equal(w.state.stashSupply, supply - REWARD);
  // He owes 970 by then. With that paid in part and no stash left he holds nothing, so the account is gone.
  assert.equal(w.state.accounts.has(dave), false);
  assert.equal(w.state.outOfHashes, 0);
});

test('forced liquidation: when the mint does not lock in, the stash comes back unsold, and is offered again at the next proposal for what is owed by then', () => {
  const w = governed({ rentDivisor: 1000 });
  const bob = w.id('bob');
  const stash = w.account('bob').stash;
  bobOwes(w);
  // Block 9: a proposal at 2 hashes per stash, with 80 of his stash on offer. Nobody places an order.
  w.block([proposeAt(w, 1000n, 500n)]);
  let p = w.state.active;
  assert.equal(p.offers.mint.get(bob), 80n);
  const supply = w.state.stashSupply;
  w.blocks(3); // 12: the status quo locks in
  assert.equal(w.proposal(p.id).status, 'rejected');
  assert.equal(w.proposal(p.id).result.stashSold, 0n); // the buyback bought nothing of his
  assert.equal(w.state.stashSupply, supply);
  assert.equal(w.account('bob').stash, stash); // his 80 stash is back
  assert.equal(w.state.owed(bob), 95n + 4n * RENT); // and nothing was paid

  // Block 13: a proposal to mint far more than anyone bids for, at half a hash per stash.
  // He owes 420 by then: 840 stash at that price.
  w.block([proposeAt(w, 500000n, 1000000n)]);
  p = w.state.active;
  assert.equal(w.state.owed(bob), 420n);
  assert.equal(p.offers.mint.get(bob), 840n);
  // Block 14: alice offers more stash into non-mint than the buyback bids for. Neither auction is filled.
  w.block([offer(w, 'alice', 'nonmint', p.buybackStash + 1n, p.id)]);
  assert.equal(w.state.active.leader, 'none');
  w.blocks(3); // 17: nothing happens
  assert.equal(w.proposal(p.id).status, 'unfilled');
  assert.equal(w.account('bob').stash, stash);
  assert.equal(w.state.owed(bob), 95n + 9n * RENT);

  // Block 18: the next proposal, again at 2 hashes per stash. He owes 745 by then: 373 stash.
  w.block([proposeAt(w, 1000n, 500n)]);
  assert.equal(w.state.owed(bob), 745n);
  assert.equal(w.state.active.offers.mint.get(bob), 373n);
  assert.equal(w.state.active.offers.nonmint.size, 0);
});

test('stash on offer still counts as stash the account holds: it stays when its hashes run out, and what the sale brings in pays the rent first', () => {
  const w = governed({ rentDivisor: 1000 });
  const bob = w.id('bob');
  const stash = w.account('bob').stash;
  const bobs = w.scratch().account(bob).hashes;
  // Block 5: bob keeps 100 hashes, and a proposal at half a hash per stash is taken up.
  w.block([w.tx('bob', { type: 'transfer', to: w.id('alice'), amount: bobs - 100n }), proposeAt(w, 500n, 1000n)]);
  const p = w.state.active;
  // Block 6: bob offers all the stash he has into non-mint, and carol bids for as much.
  w.block([offer(w, 'bob', 'nonmint', stash, p.id), bid(w, 'carol', 'nonmint', stash, p.id)]);
  assert.deepEqual(w.account('bob'), { hashes: 35n, stash: 0n, nonce: 2, born: 2 });
  w.block(); // 7: his hashes run out. With nothing in the account, it would be deleted if the stash on offer did not count.
  assert.equal(w.state.accounts.has(bob), true);
  assert.equal(w.state.owed(bob), RENT - 35n);
  const buyback = w.state.buyback;
  const out = w.block(); // 8: non-mint locks in, and his stash is sold
  assert.equal(w.proposal(p.id).status, 'rejected');
  const owed = 2n * RENT - 35n;
  assert.deepEqual(w.account('bob'), { hashes: proceedsOf(p, stash) - owed, stash: 0n, nonce: 2, born: 2 }); // the same account
  assert.equal(w.state.buyback, buyback + out.rent.collected + owed + w.proposal(p.id).result.buybackCarried);
  assert.equal(w.state.owed(bob), 0n);
});

test('a payment from the instruction to an account that owes rent, with its stash on offer, pays the rent and wipes nothing', () => {
  const w = governed({ rentDivisor: 1000 });
  const bob = w.id('bob');
  const stash = w.account('bob').stash;
  const bobs = w.scratch().account(bob).hashes;
  // Block 5: bob keeps 100 hashes. A proposal is taken up whose instruction pays him 1 hash if it mints.
  w.block([
    w.tx('bob', { type: 'transfer', to: w.id('alice'), amount: bobs - 100n }),
    w.tx('alice', { type: 'propose', raise: 1000n, mint: 500n, burn: 999n, payments: [{ to: bob, amount: 1n }], steps: [], backing: 1n }),
  ]);
  const p = w.state.active;
  // Block 6: bob offers all his stash into non-mint, where nobody bids, and carol covers the mint.
  w.block([offer(w, 'bob', 'nonmint', stash, p.id), bid(w, 'carol', 'mint', 500n, p.id)]);
  assert.equal(w.state.active.leader, 'mint');
  assert.deepEqual(w.account('bob'), { hashes: 35n, stash: 0n, nonce: 2, born: 2 });
  w.blocks(2); // 7, 8: his hashes run out. He stays for the stash he has on offer, and owes.
  const owed = w.state.owed(bob);
  assert.equal(owed, 2n * RENT - 35n);
  const buyback = w.state.buyback;
  const out = w.block(); // 9: the mint locks in. The instruction pays him 1 hash, and his stash comes back unsold.
  assert.equal(w.proposal(p.id).status, 'minted');
  // The same account as before, one hash less in debt.
  assert.deepEqual(w.account('bob'), { hashes: 0n, stash, nonce: 2, born: 2 });
  assert.equal(w.state.owed(bob), owed + RENT - 1n);
  assert.equal(w.state.buyback, buyback + out.rent.collected + 1n + w.proposal(p.id).result.buybackCarried);
});

test('an account that never sent a transaction, with all its stash in a forced sale, stays when it is paid exactly what it owes', () => {
  // Rent is half a block reward, so a miner who never does anything owes within a few blocks.
  const w = world({ stashPerSecond: 0n, rentDivisor: 2, stabilityWindow: 20 });
  const sil = w.id('sil');
  const rent = rentPerBlock(w.state, REWARD, w.params);
  w.block([], 'alice');
  w.block([], 'sil');
  seedStash(w, { sil: REWARD });
  for (let i = 0; i < 3; i++) w.block([], 'alice'); // 3, 4, 5: the rent uses his hashes up, and he owes
  assert.ok(w.state.owed(sil) > 0n);
  // Block 6: a proposal at a thousandth of a hash per stash is taken up. What he owes would
  // take far more stash than he has at that price, so all of it goes on offer.
  w.block([proposeAt(w, 1n, 1000n)], 'alice');
  const p = w.state.active;
  assert.deepEqual(p.locks.get(sil), { hashes: 0n, stash: REWARD });
  assert.deepEqual(w.account('sil'), { hashes: 0n, stash: 0n, nonce: 0, born: 2 });

  // Block 7: alice sends him exactly what he owes. The account now holds nothing itself
  // and has never sent a transaction, but its stash is on offer: it stays.
  w.block([w.tx('alice', { type: 'transfer', to: sil, amount: w.scratch().owed(sil) })], 'alice');
  assert.equal(w.state.accounts.has(sil), true);
  assert.deepEqual(w.account('sil'), { hashes: 0n, stash: 0n, nonce: 0, born: 2 });
  assert.equal(w.state.owed(sil), 0n);
  assert.deepEqual(w.state.active.locks.get(sil), { hashes: 0n, stash: REWARD });
  w.block([], 'alice'); // 8: it is charged rent like every account, and owes again
  assert.equal(w.state.owed(sil), rent);

  // The same when the exact amount is his own block reward. A block's state is built two
  // ways, for a known miner and for nobody plus that miner's reward, and both must agree,
  // or the node would refuse the block it handed out the work for.
  w.block([], 'alice'); // 9
  const short = w.scratch().owed(sil) - REWARD; // what he would still owe after a block reward
  assert.ok(short > 0n);
  const tx = w.tx('alice', { type: 'transfer', to: sil, amount: short });
  const direct = w.state.clone();
  processBlock(direct, { height: w.state.height + 1, minerId: sil, target: TARGET, txs: [tx] }, { params: w.params, chainId: w.chainId });
  const shared = w.scratch();
  applyTx(shared, tx, w.ctx());
  const { pending } = finishBlock(shared, { height: shared.height, minerId: null, target: TARGET, fees: 0n }, w.params);
  const { record, repaid } = rewardEffect(shared, sil, pending);
  assert.equal(repaid, REWARD); // the whole reward pays rent
  assert.deepEqual(direct.accounts.get(sil), record);
  assert.equal(direct.buyback, shared.buyback + repaid);
  w.block([tx], 'sil'); // 10
  assert.deepEqual(w.account('sil'), { hashes: 0n, stash: 0n, nonce: 0, born: 2 });
  assert.equal(w.state.owed(sil), 0n);
  while (w.state.active) w.block([], 'alice'); // the books balance through to the end of the sale
});

test('a bidder who comes to owe rent while the hashes are locked still pays for the stash in full; only what comes back pays the rent', () => {
  const w = governed({ rentDivisor: 1000 });
  const bob = w.id('bob');
  // Block 5: a proposal to mint 100,000 stash at 1 hash each, taken up at once.
  w.block([w.tx('alice', { type: 'propose', raise: 100000n, mint: 100000n, burn: 100000n, payments: [], steps: [], backing: 1n })]);
  const p = w.state.active;
  // Block 6: bob bids with every hash he has, and carol with exactly what is left to cover the mint,
  // so every bid is filled in full. Alice offers more into non-mint than the buyback bids for, so mint leads.
  const bobs = w.scratch().account(bob).hashes;
  w.block([
    w.tx('alice', { type: 'offer', proposal: p.id, key: p.key, auction: 'nonmint', stash: p.buybackStash + 1n }),
    w.tx('bob', { type: 'bid', proposal: p.id, key: p.key, auction: 'mint', stash: bobs }),
    w.tx('carol', { type: 'bid', proposal: p.id, key: p.key, auction: 'mint', stash: 100000n - bobs - p.buybackStash }),
  ]);
  assert.equal(w.state.active.leader, 'mint');
  assert.equal(w.account('bob').hashes, 0n);
  const stash = w.account('bob').stash;
  w.blocks(2); // 7, 8: bob has stash, so he stays, and owes the rent
  assert.equal(w.state.owed(bob), 2n * RENT);
  const buyback = w.state.buyback;
  const out = w.block(); // 9: the mint locks in
  assert.equal(w.proposal(p.id).status, 'minted');
  // He was filled in full: all the hashes he locked paid for stash, so none came back to pay the rent.
  assert.equal(w.proposal(p.id).result.allocations[bob], bobs);
  assert.deepEqual(w.account('bob'), { hashes: 0n, stash: stash + bobs, nonce: 1, born: 2 });
  assert.equal(w.state.owed(bob), 3n * RENT);
  assert.equal(w.state.buyback, buyback + out.rent.collected);
});

test('a miner who owes rent pays it out of the reward first, whichever way the block is put together', () => {
  const w = governed({ rentDivisor: 2 }); // rent is half a block reward, so what is owed soon passes a whole one
  const bob = w.id('bob');
  const rent = rentPerBlock(w.state, REWARD, w.params);
  while (w.state.owed(bob) <= REWARD) w.block([], 'carol'); // bob holds stash, so he stays
  assert.ok(w.account('bob').stash > 0n);

  // A block's state is built two ways: for a known miner (checking a block), and for
  // nobody plus that miner's reward (handing out work). Both must give the same ledger.
  const twoWays = () => {
    const direct = w.state.clone();
    processBlock(direct, { height: w.state.height + 1, minerId: bob, target: TARGET, txs: [] }, { params: w.params, chainId: w.chainId });
    const shared = w.scratch();
    const { pending } = finishBlock(shared, { height: shared.height, minerId: null, target: TARGET, fees: 0n }, w.params);
    const { record, repaid } = rewardEffect(shared, bob, pending);
    assert.deepEqual(direct.accounts.get(bob), record);
    assert.equal(direct.buyback, shared.buyback + repaid);
    return repaid;
  };

  // The reward is smaller than what he owes: all of it goes to the buyback.
  let owed = w.state.owed(bob) + rent; // the block charges him once more before it pays him
  let buyback = w.state.buyback;
  assert.equal(twoWays(), REWARD);
  let out = w.block([], 'bob');
  assert.equal(w.account('bob').hashes, 0n);
  assert.equal(w.state.owed(bob), owed - REWARD);
  assert.equal(w.state.buyback, buyback + out.rent.collected + REWARD);
  assert.equal(w.state.outOfHashes > 0, true);

  // He keeps mining until a reward covers the rest, and from then on the reward is his.
  while (w.state.owed(bob) + rent > REWARD) w.block([], 'bob');
  owed = w.state.owed(bob) + rent;
  buyback = w.state.buyback;
  assert.equal(twoWays(), owed);
  out = w.block([], 'bob');
  assert.equal(w.account('bob').hashes, REWARD - owed);
  assert.equal(w.state.owed(bob), 0n);
  assert.equal(w.state.buyback, buyback + out.rent.collected + owed);
  // If what is left does not cover the next block's rent, he owes the difference by the
  // time that block pays him, and it comes out of that reward in turn.
  const left = w.account('bob').hashes;
  assert.equal(twoWays(), left < rent ? rent - left : 0n);
});

test('an address funded again is a new account: nothing signed for its earlier life can be replayed', () => {
  const w = governed({ rentDivisor: 1000 });
  w.block([w.tx('alice', { type: 'transfer', to: w.id('dave'), amount: 200n })]); // 5: dave's account is created
  const first = w.tx('dave', { type: 'transfer', to: w.id('alice'), amount: 10n });
  assert.equal(first.born, 5);
  w.block([first]); // 6: the rent comes off first (135 left), then the transfer
  assert.deepEqual(w.account('dave'), { hashes: 125n, stash: 0n, nonce: 1, born: 5 });
  w.block(); // 7: 60 left
  w.block(); // 8: cannot pay. Deleted, nonce and all.
  assert.equal(w.state.accounts.has(w.id('dave')), false);
  w.rejects('dave', { type: 'transfer', to: w.id('alice'), amount: 1n }, /holds nothing/);

  w.block([w.tx('alice', { type: 'transfer', to: w.id('dave'), amount: 500n })]); // 9: funded again
  assert.deepEqual(w.account('dave'), { hashes: 500n, stash: 0n, nonce: 0, born: 9 });
  // The old transaction carries the nonce the new account expects, but it names the old birth block.
  assert.equal(first.nonce, w.account('dave').nonce);
  assert.throws(() => applyTx(w.scratch(), first, w.ctx()), /created in block 9; this transaction was signed for one created in block 5/);
  // One signed for the new account goes through.
  w.block([w.tx('dave', { type: 'transfer', to: w.id('alice'), amount: 10n })]); // 10
  assert.deepEqual(w.account('dave'), { hashes: 500n - RENT - 10n, stash: 0n, nonce: 1, born: 9 });
});

test('hashes backing a proposal or locked in an order pay no rent, and bring the account back when they are released', () => {
  const w = governed({ rentDivisor: 1000, leadPeriod: 2 });
  w.block([w.tx('alice', { type: 'transfer', to: w.id('erin'), amount: 1000n })]); // 5

  // Block 6: erin puts everything she has behind a proposal of her own. Bob's is better backed.
  const erins = w.scratch().account(w.id('erin')).hashes;
  assert.equal(erins, 1000n - RENT);
  w.block([
    w.tx('erin', { type: 'propose', raise: 10n, mint: 10n, burn: 10n, payments: [], backing: erins }),
    w.tx('bob', { type: 'propose', raise: 5000n, mint: 5000n, burn: 5000n, payments: [], backing: 2000n }),
  ]);
  assert.deepEqual(w.account('erin'), { hashes: 0n, stash: 0n, nonce: 1, born: 5 });
  w.block(); // 7: with no hashes left her account cannot pay, and is deleted
  assert.equal(w.state.accounts.has(w.id('erin')), false);
  assert.equal(w.proposal(1).backing.get(w.id('erin')), erins); // the backing itself is untouched
  w.block(); // 8: bob's proposal has led for two blocks and is taken up; erin's is dropped and refunded
  assert.equal(w.proposal(1).status, 'dropped');
  assert.equal(w.state.active.id, 2);
  assert.deepEqual(w.account('erin'), { hashes: erins, stash: 0n, nonce: 0, born: 8 }); // a new account at the same address

  // The same with an order. The price is 1 hash per stash, and carol bids with everything she has.
  const carols = w.scratch().account(w.id('carol')).hashes;
  w.block([bid(w, 'carol', 'mint', carols, 2)]); // 9
  assert.equal(w.account('carol').hashes, 0n);
  w.block(); // 10
  assert.equal(w.state.accounts.has(w.id('carol')), false);
  assert.deepEqual(w.state.active.locks.get(w.id('carol')), { hashes: carols, stash: 0n });
  w.block(); // 11 = 8 + 3: the buyback has kept non-mint filled, nobody sold, so nothing trades and the lock is released
  assert.equal(w.proposal(2).status, 'rejected');
  assert.deepEqual(w.account('carol'), { hashes: carols, stash: 0n, nonce: 0, born: 11 });
});

test('the index of who runs out next stays right however often balances change', () => {
  const w = governed({ rentDivisor: 1000 });
  // Two accounts pass hashes back and forth: every transfer moves two levels.
  for (let i = 0; i < 12; i++) {
    const txs = [];
    for (let j = 0; j < 10; j++) {
      txs.push(w.tx('alice', { type: 'transfer', to: w.id('bob'), amount: 3n }));
      txs.push(w.tx('bob', { type: 'transfer', to: w.id('alice'), amount: 2n }));
    }
    w.block(txs); // audit() checks the index against every account after each block
  }
  // 480 levels changed. Entries for levels nobody has any more are cleared out in bulk, not kept.
  assert.ok(w.state.queued < 150, `${w.state.queued} entries for ${w.state.accounts.size} accounts`);
  // And deletion is still exact afterwards.
  w.block([w.tx('alice', { type: 'transfer', to: w.id('dave'), amount: RENT + 1n })]);
  w.block();
  assert.equal(w.account('dave').hashes, 1n);
  w.block();
  assert.equal(w.state.accounts.has(w.id('dave')), false);
});

// ---------------------------------------------------------------------------
// The buyback: fees and rent wait in it for the next proposal

test('unspent buyback joins fresh fees and backing at the next price, including after no trade', () => {
  const w = governed();
  const FLOOR = 500n; // what a transfer pays here: 250 of it goes to the buyback, 250 to the miner
  const pay = { type: 'transfer', amount: 1n, fee: FLOOR };
  w.block([
    w.tx('alice', { ...pay, to: w.id('bob') }),
    w.tx('bob', { ...pay, to: w.id('alice') }),
    w.tx('alice', { ...pay, to: w.id('bob') }),
    w.tx('bob', { ...pay, to: w.id('alice') }),
  ]); // 5
  assert.equal(w.state.buyback, 1000n);

  w.block([propose(w, { backing: 300n, fee: 2n * FLOOR })]); // 6: taken up at once, and the buyback (1500 by now) with it
  let p = w.proposal(1);
  assert.equal(p.buyback, 1800n); // its backing of 300 has joined the 1500 collected before
  assert.equal(p.collected, 1500n);
  assert.equal(p.buybackStash, 900n); // 1800 hashes at 2 per stash, bid in both auctions
  assert.equal(w.state.buyback, 0n);
  w.block([w.tx('bob', { type: 'offer', proposal: 1, key: w.key(1), auction: 'nonmint', stash: 400n, fee: 2n * FLOOR })]); // 7
  assert.equal(w.state.buyback, FLOOR); // already collecting for the proposal after this one
  w.blocks(2); // 8, 9 = 6 + 3
  p = w.proposal(1);
  assert.equal(p.status, 'rejected');
  // The buyback burns Bob's 400 stash. The remaining hashes join the fees collected while trading.
  assert.equal(p.result.stashBurned, 400n);
  assert.equal(p.result.buybackSpent, 800n);
  assert.equal(p.result.buybackCarried, 1000n);
  assert.equal(w.state.burned, 0n);
  assert.equal(w.state.buyback, 1000n + FLOOR);
  assert.equal(w.state.stashSupply, 2n * REWARD - 400n);
  assert.equal(w.account('bob').hashes, REWARD - 4n * FLOOR + 800n);

  // The next proposal takes up the buyback as it stands by then.
  w.block([w.tx('carol', { type: 'propose', raise: 100n, mint: 100n, burn: 100n, payments: [], backing: 1000n, fee: 2n * FLOOR })]); // 10
  p = w.proposal(2);
  assert.equal(p.buyback, 3000n); // 1000 carried, 1000 from fees, 1000 from backing
  assert.equal(p.collected, 2000n);
  assert.equal(p.buybackStash, 3000n);
  assert.equal(w.state.buyback, 0n);
  // Holders offer more than the buyback bids for in both markets, so neither is filled.
  w.block([
    w.tx('alice', { type: 'offer', proposal: 2, key: w.key(2), auction: 'nonmint', stash: 3001n, fee: 2n * FLOOR }),
    w.tx('bob', { type: 'offer', proposal: 2, key: w.key(2), auction: 'mint', stash: 3000n, fee: 2n * FLOOR }),
  ]); // 11
  assert.equal(w.proposal(2).leader, 'none');
  w.blocks(3); // 12, 13, 14 = 11 + 3
  p = w.proposal(2);
  assert.equal(p.status, 'unfilled');
  assert.equal(p.result.buybackSpent, 0n);
  assert.equal(p.result.buybackCarried, 3000n);
  assert.equal(w.state.burned, 0n);
  assert.equal(w.state.buyback, 3000n + 2n * FLOOR);

  // After a no-trade round the entire balance can be spent at a new price.
  w.block([propose(w, { backing: 2n })]);
  const next = w.state.active;
  assert.equal(next.collected, 4000n);
  assert.equal(next.buybackStash, 2001n);
  const before = w.account('bob').hashes;
  w.block([offer(w, 'bob', 'nonmint', 2001n, next.id)]);
  w.blocks(2);
  assert.equal(w.proposal(next.id).result.buybackSpent, 4002n);
  assert.equal(w.account('bob').hashes, before + 4002n);
  assert.equal(w.state.buyback, 0n);
  assert.equal(w.state.burned, 0n);
});

test('every transaction fee is split between the miner and the buyback: half each to start, and a proposal can move the split', () => {
  // No minimum fee and no rent here: the buyback only gets its part of what transactions choose to pay.
  const w = governed({ leadPeriod: 1, stabilityWindow: 1 });
  assert.deepEqual(feeSplit(w.state, w.params), { miners: 1n, buyback: 1n });
  const pay = (fee) => w.tx('alice', { type: 'transfer', to: w.id('bob'), amount: 1n, fee });
  let out = w.block([pay(10n), pay(9n), pay(1n)], 'erin');
  // 10 splits 5 and 5. 9 splits 4 and 5, and 1 splits 0 and 1: the odd hash goes to the buyback.
  assert.equal(out.fees, 9n);
  assert.equal(w.account('erin').hashes, REWARD + 9n);
  assert.equal(w.state.buyback, 11n);
  assert.equal(w.account('alice').hashes, REWARD - 3n - 20n); // the sender pays the same either way

  // A proposal raises the miners' side of the ratio by half: 3 : 2, three fifths to the miner.
  const first = mintWith(w, 'bob', [{ param: 'miners', direction: 'up' }]);
  assert.equal(first.status, 'minted');
  assert.deepEqual(first.result.steps, [{ param: 'miners', direction: 'up', applied: true }]);
  assert.deepEqual(feeSplit(w.state, w.params), { miners: 3n, buyback: 2n });
  let buyback = w.state.buyback;
  out = w.block([pay(9n)], 'erin');
  assert.equal(out.fees, 5n);
  assert.equal(w.state.buyback, buyback + 4n);

  // A halving does not undo the raise: 3 : 4. Another makes it 3 : 8, three elevenths to the miner.
  mintWith(w, 'bob', [{ param: 'miners', direction: 'halve' }]);
  assert.deepEqual(feeSplit(w.state, w.params), { miners: 3n, buyback: 4n });
  mintWith(w, 'bob', [{ param: 'miners', direction: 'halve' }]);
  assert.deepEqual(feeSplit(w.state, w.params), { miners: 3n, buyback: 8n });
  assert.deepEqual(w.state.steps.miners, { up: 1, halve: 2 });
  buyback = w.state.buyback;
  out = w.block([pay(9n)], 'erin');
  assert.equal(out.fees, 2n);
  assert.equal(w.state.buyback, buyback + 7n);

  // The ratio stops where a further step would change no fee's split: amounts are below 2^128.
  const edge = governed({ leadPeriod: 1, stabilityWindow: 1 });
  edge.state.steps = { ...edge.state.steps, miners: { up: 218, halve: 0 } }; // one and a half to the 218th is just under 2^128
  edge.state.changed.add('g');
  assert.equal(minersPart(edge.state, 1000n, edge.params), 999n); // the buyback is left with the odd hash
  const over = mintWith(edge, 'bob', [{ param: 'miners', direction: 'up' }]);
  assert.deepEqual(over.result.steps, [{ param: 'miners', direction: 'up', applied: false }]);
  assert.deepEqual(edge.state.steps.miners, { up: 218, halve: 0 });
  const under = governed({ leadPeriod: 1, stabilityWindow: 1 });
  under.state.steps = { ...under.state.steps, miners: { up: 0, halve: 128 } };
  under.state.changed.add('g');
  assert.equal(minersPart(under.state, 1000n, under.params), 0n);
  assert.equal(mintWith(under, 'bob', [{ param: 'miners', direction: 'halve' }]).result.steps[0].applied, false);

  // A network can start with everything on one side. Then there is no ratio for a proposal to move.
  const fixed = governed({ leadPeriod: 1, stabilityWindow: 1, feeSplit: { miners: 1, buyback: 0 } });
  out = fixed.block([fixed.tx('alice', { type: 'transfer', to: fixed.id('bob'), amount: 1n, fee: 9n })], 'erin');
  assert.equal(out.fees, 9n);
  assert.equal(fixed.state.buyback, 0n);
  const refused = mintWith(fixed, 'bob', [{ param: 'miners', direction: 'halve' }]);
  assert.deepEqual(refused.result.steps, [{ param: 'miners', direction: 'halve', applied: false }]);
  assert.deepEqual(feeSplit(fixed.state, fixed.params), { miners: 1n, buyback: 0n });
  assert.throws(() => scaled({ feeSplit: { miners: 0, buyback: 0 } }), /feeSplit/);
});

// ---------------------------------------------------------------------------
// Parameters a proposal can halve or raise by half

test('a proposal whose mint locks in can halve the governed parameters or raise them by half, and the two do not undo each other', () => {
  const w = governed({ rentDivisor: 1000, minFee: 32n, minBackingDivisor: 100, leadPeriod: 2, stabilityWindow: 2 });
  const values = () => ({
    rent: rentPerBlock(w.state, REWARD, w.params),
    fee: feePerByte(w.state, REWARD, w.params),
    backing: minimumBacking(w.state, REWARD, w.params),
    lead: leadPeriod(w.state, w.params),
    window: stabilityWindow(w.state, w.params),
  });
  const untouched = { miners: { up: 0, halve: 0 }, stash: { up: 0, halve: 0 }, blocktime: { up: 0, halve: 0 }, blocksize: { up: 0, halve: 0 }, candidates: { up: 0, halve: 0 } };
  const start = { rent: 65n, fee: 32n, backing: 655n, lead: 2, window: 2 };
  assert.deepEqual(values(), start);

  // Dave only holds hashes: watch what the rent does to him.
  w.block([w.tx('alice', { type: 'transfer', to: w.id('dave'), amount: 5000n })]);
  const level = w.state.accounts.get(w.id('dave')).level;
  w.block();
  assert.equal(w.account('dave').hashes, 5000n - 65n);

  const first = mintWith(w, 'alice', [
    { param: 'rent', direction: 'up' },
    { param: 'fee', direction: 'halve' },
    { param: 'backing', direction: 'up' },
    { param: 'lead', direction: 'halve' },
    { param: 'window', direction: 'up' },
  ]);
  assert.equal(first.status, 'minted');
  assert.deepEqual(first.result.steps.map((s) => s.applied), [true, true, true, true, true]);
  const raised = { up: 1, halve: 0 };
  const halved = { up: 0, halve: 1 };
  assert.deepEqual(w.state.steps, { rent: raised, fee: halved, backing: raised, lead: halved, window: raised, ...untouched });
  // One and a half times, or half, of the block reward's fraction: worked out from the reward, then rounded down.
  assert.deepEqual(values(), { rent: 98n, fee: 16n, backing: 983n, lead: 1, window: 3 });

  // A change of rate recalculates nothing: dave's level is where it was, and the total climbs faster.
  const daves = w.account('dave').hashes;
  w.block();
  assert.equal(w.account('dave').hashes, daves - 98n);
  assert.equal(w.state.accounts.get(w.id('dave')).level, level);

  const second = mintWith(w, 'bob', [
    { param: 'rent', direction: 'halve' },
    { param: 'fee', direction: 'up' },
    { param: 'backing', direction: 'halve' },
    { param: 'lead', direction: 'up' },
    { param: 'window', direction: 'halve' },
  ]);
  assert.equal(second.status, 'minted');
  assert.equal(second.resolved - second.takenUp, 1 + 3); // it ran under the window of 3
  const both = { up: 1, halve: 1 };
  assert.deepEqual(w.state.steps, { rent: both, fee: both, backing: both, lead: both, window: both, ...untouched });
  // Half of one and a half is three quarters: every number is at three quarters of where it began.
  assert.deepEqual(values(), { rent: 49n, fee: 24n, backing: 491n, lead: 1, window: 1 });
  assert.equal(values().rent, (REWARD * 3n) / 4000n);

  // Steps belong to the mint: a proposal that loses to the status quo changes nothing.
  const number = w.state.nextProposalId;
  w.block([w.tx('carol', { type: 'propose', raise: 1000n, mint: 500n, burn: 1000n, payments: [], steps: [{ param: 'rent', direction: 'up' }], backing: 655n })]);
  while (['competing', 'open'].includes(w.proposal(number).status)) w.block();
  assert.equal(w.proposal(number).status, 'rejected'); // the buyback bids in non-mint and nobody offers
  assert.deepEqual(w.proposal(number).result.steps, []);
  assert.deepEqual(values(), { rent: 49n, fee: 24n, backing: 491n, lead: 1, window: 1 });
});

test('the block time and the block size are governed too, each inside its range', () => {
  // 5 seconds a block and 100,000 bytes to begin with, in this world.
  const w = governed({ minBackingDivisor: 100, leadPeriod: 1, stabilityWindow: 1 });
  assert.equal(blockTime(w.state, w.params), 5);
  assert.equal(blockBytes(w.state, w.params), 100_000);
  let p = mintWith(w, 'alice', [
    { param: 'blocktime', direction: 'up' },
    { param: 'blocksize', direction: 'halve' },
  ]);
  assert.deepEqual(p.result.steps.map((s) => s.applied), [true, true]);
  assert.equal(blockTime(w.state, w.params), 7); // seven and a half seconds, in whole seconds
  assert.equal(blockBytes(w.state, w.params), 50_000);
  p = mintWith(w, 'bob', [
    { param: 'blocktime', direction: 'halve' },
    { param: 'blocksize', direction: 'up' },
  ]);
  assert.equal(blockTime(w.state, w.params), 3); // three quarters of five
  assert.equal(blockBytes(w.state, w.params), 75_000);

  // Never less than a second, never more than a header can state.
  const at = (steps) => ({ ...w.state, steps: { ...w.state.steps, ...steps } });
  assert.equal(blockTime(at({ blocktime: { up: 0, halve: 2 } }), w.params), 1);
  const fast = governed({ minBackingDivisor: 100, leadPeriod: 1, stabilityWindow: 1 });
  fast.state.steps = { ...fast.state.steps, blocktime: { up: 0, halve: 2 } };
  fast.state.changed.add('g');
  assert.equal(mintWith(fast, 'alice', [{ param: 'blocktime', direction: 'halve' }]).result.steps[0].applied, false);
  assert.equal(blockTime(fast.state, fast.params), 1);
  const slow = governed({ targetSpacing: MAX_BLOCK_TIME - 1, minBackingDivisor: 100, leadPeriod: 1, stabilityWindow: 1 });
  assert.equal(mintWith(slow, 'alice', [{ param: 'blocktime', direction: 'up' }]).result.steps[0].applied, false);
  assert.equal(blockTime(slow.state, slow.params), MAX_BLOCK_TIME - 1);

  // Always room for a proposal to raise capacity, within the block format.
  const small = governed({ maxBlockBytes: MIN_BLOCK_BYTES * 2 - 1, minBackingDivisor: 100, leadPeriod: 1, stabilityWindow: 1 });
  assert.equal(mintWith(small, 'alice', [{ param: 'blocksize', direction: 'halve' }]).result.steps[0].applied, false);
  assert.equal(blockBytes(small.state, small.params), MIN_BLOCK_BYTES * 2 - 1);
  const big = governed({ maxBlockBytes: MAX_BLOCK_BYTES, minBackingDivisor: 100, leadPeriod: 1, stabilityWindow: 1 });
  assert.equal(mintWith(big, 'alice', [{ param: 'blocksize', direction: 'up' }]).result.steps[0].applied, false);
  assert.equal(mintWith(big, 'bob', [{ param: 'blocksize', direction: 'halve' }]).result.steps[0].applied, true);
  assert.equal(blockBytes(big.state, big.params), Math.floor(MAX_BLOCK_BYTES / 2));
  assert.throws(() => scaled({ targetSpacing: 0 }), /targetSpacing/);
  assert.throws(() => scaled({ targetSpacing: MAX_BLOCK_TIME + 1 }), /targetSpacing/);
  assert.throws(() => scaled({ maxBlockBytes: MIN_BLOCK_BYTES - 1 }), /maxBlockBytes/);
});

test('no parameter leaves its range, and a step that cannot apply leaves the rest of the proposal standing', () => {
  // Minimum fee 1 hash a byte, minimum backing a whole block reward, both periods 1 block, rent switched off.
  const w = governed({ rentDivisor: 0, minFee: 1n, minBackingDivisor: 1, leadPeriod: 1, stabilityWindow: 1 });
  assert.equal(feePerByte(w.state, REWARD, w.params), 1n);
  assert.equal(minimumBacking(w.state, REWARD, w.params), REWARD);
  const steps = [
    { param: 'rent', direction: 'up' }, // switched off on this network
    { param: 'fee', direction: 'halve' }, // already one hash a byte
    { param: 'backing', direction: 'up' }, // a whole block reward already, and an amount has no ceiling: one and a half of them
    { param: 'window', direction: 'halve' }, // already one block
    { param: 'stash', direction: 'halve' }, // scheduled issuance is switched off here
    { param: 'lead', direction: 'up' }, // possible, though one and a half blocks is still one block
  ];
  w.block([w.tx('carol', { type: 'propose', raise: 10n, mint: 10n, burn: 10n, payments: [], steps, backing: REWARD })]); // 5
  w.block(); // 6: it has led for a block and is taken up
  const p = w.state.active;
  assert.equal(p.id, 1);
  // The buyback covers the mint by itself. Holders offer more into non-mint than it bids for there.
  w.block([
    w.tx('alice', { type: 'offer', proposal: 1, key: p.key, auction: 'nonmint', stash: REWARD }),
    w.tx('bob', { type: 'offer', proposal: 1, key: p.key, auction: 'nonmint', stash: REWARD }),
  ]); // 7: mint leads
  assert.equal(w.state.active.leader, 'mint');
  w.block(); // 8: it has held for one block and locks in
  const done = w.proposal(1);
  assert.equal(done.status, 'minted');
  assert.equal(done.result.burnedByInstruction, 10n); // the pay-or-burn part ran as usual
  assert.deepEqual(done.result.steps.map((s) => [s.param, s.direction, s.applied]), [
    ['rent', 'up', false],
    ['fee', 'halve', false],
    ['backing', 'up', true],
    ['window', 'halve', false],
    ['stash', 'halve', false],
    ['lead', 'up', true],
  ]);
  const none = { up: 0, halve: 0 };
  assert.deepEqual(w.state.steps, { rent: none, fee: none, backing: { up: 1, halve: 0 }, lead: { up: 1, halve: 0 }, window: none, miners: none, stash: none, blocktime: none, blocksize: none, candidates: none });
  assert.equal(leadPeriod(w.state, w.params), 1);
  // The count is kept, so a second raise shows: two and a quarter blocks is two.
  assert.equal(leadPeriod({ ...w.state, steps: { ...w.state.steps, lead: { up: 2, halve: 0 } } }, w.params), 2);
  assert.equal(stabilityWindow(w.state, w.params), 1);
  assert.equal(feePerByte(w.state, REWARD, w.params), 1n);
  assert.equal(minimumBacking(w.state, REWARD, w.params), 98305n); // one and a half block rewards
  assert.equal(rentPerBlock(w.state, REWARD, w.params), 0n);
});

// ---------------------------------------------------------------------------
// Robustness

test('invalid transactions are rejected without side effects', () => {
  const w = world({ stashPerSecond: 0n });
  w.block([], 'alice');
  const tiny = { type: 'propose', raise: 10n, mint: 5n, burn: 10n, payments: [], backing: 1n };
  w.block([], 'bob');
  seedStash(w, { alice: REWARD, bob: REWARD });
  w.rejects('alice', { ...tiny, burn: 9n }, /add up/);
  w.rejects('alice', { ...tiny, raise: 0n }, /raise/);
  w.rejects('alice', { ...tiny, mint: 0n }, /mint/);
  w.rejects('alice', { ...tiny, backing: 0n }, said(`backed with at least ${eh(1)} EH`));
  w.rejects('alice', { ...tiny, payments: [{ to: w.id('dave'), amount: 0n }] }, /positive/);
  w.rejects('alice', { type: 'bid', proposal: 1, key: w.key(1), auction: 'mint', stash: 1n }, /not under consideration/);
  w.rejects('alice', { ...tiny, steps: [{ param: 'rent', direction: 'up' }, { param: 'rent', direction: 'halve' }] }, /more than once/);
  w.block([w.tx('alice', tiny)]); // taken under consideration
  w.rejects('alice', tiny, /under consideration: new proposals are taken once it is decided/);
  w.rejects('alice', { type: 'bid', proposal: 1, key: w.key(1), auction: 'mint', stash: REWARD }, /not enough hashes/);
  w.rejects('alice', { type: 'offer', proposal: 1, key: w.key(1), auction: 'mint', stash: REWARD + 1n }, /not enough stash/);
  w.rejects('bob', { type: 'offer', proposal: 1, key: w.key(1), auction: 'nonmint', stash: REWARD + 1n }, /not enough stash/);
  w.rejects('dave', { type: 'offer', proposal: 1, key: w.key(1), auction: 'nonmint', stash: 1n }, /holds nothing/); // no account at all
  w.rejects('alice', { type: 'bid', proposal: 1, key: w.key(1), auction: 'mint', stash: 0n }, /positive/);
  w.rejects('alice', { type: 'bid', proposal: 1, key: '22'.repeat(32), auction: 'mint', stash: 1n }, /signed for/);
  w.rejects('alice', { type: 'transfer', to: w.id('bob'), amount: 1n, fee: REWARD }, /not enough hashes/);

  // Wrong nonce and a signature made for another chain.
  const key = keyFromSeed(seedFromPassphrase('seed:alice'));
  const ctx = w.ctx();
  const transfer = { type: 'transfer', to: w.id('bob'), amount: 1n, fee: 0n, born: 1 };
  const wrongNonce = decodeTx(signTx({ ...transfer, nonce: 9 }, key, w.chainId));
  assert.throws(() => applyTx(w.scratch(), wrongNonce, ctx), /nonce must be 1/);
  const otherChain = decodeTx(signTx({ ...transfer, nonce: 1 }, key, sha256(Buffer.from('other'))));
  assert.throws(() => applyTx(w.scratch(), otherChain, ctx), /bad signature/);
  const tampered = Buffer.from(signTx({ ...transfer, nonce: 1 }, key, w.chainId));
  tampered[1 + 57 + 8 + 8 + 16 + 3] ^= 1; // inside the address that is paid, after the type, the public key, the nonce, the birth block and the fee
  assert.throws(() => applyTx(w.scratch(), decodeTx(tampered), ctx), /bad signature/);
  // Signed for an account created in some other block than alice's, which was block 1.
  const otherLife = decodeTx(signTx({ ...transfer, nonce: 1, born: 2 }, key, w.chainId));
  assert.throws(() => applyTx(w.scratch(), otherLife, ctx), /created in block 1; this transaction was signed for one created in block 2/);
  applyTx(w.scratch(), decodeTx(signTx({ ...transfer, nonce: 1 }, key, w.chainId)), ctx);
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
  const another = { type: 'propose', raise: 10n, mint: 5n, burn: 10n, payments: [] };

  // A proposal competes and nothing is under consideration: proposals and backing are taken, orders are not.
  const a = governed({ minFee: 1n, leadPeriod: 50 }); // a hash for every byte, so that a fee can be too low
  const backing = minimumBacking(a.state, REWARD, a.params);
  a.block([propose(a, { backing })]);
  assert.equal(a.proposal(1).status, 'competing');
  const pay = { type: 'transfer', to: a.id('bob'), amount: 1n };
  let from = signedIn(a);
  check(
    a,
    [
      [from('dave', pay), /holds nothing/], // no account to send from
      [from('alice', { ...pay, born: 99 }), /created in block 1; this transaction was signed for one created in block 99/],
      [from('alice', { ...pay, nonce: a.account('alice').nonce + 5 }), /nonce must be/],
      [from('alice', { ...pay, fee: 0n }), /fee is below the minimum/],
      [from('alice', { ...pay, amount: 0n }), /positive/],
      [from('alice', { ...pay, amount: 10n * REWARD }), /not enough hashes/],
      [from('alice', { type: 'buyback', amount: 10n * REWARD }), /not enough hashes/],
      [from('carol', { ...another, burn: 9n, backing }), /add up/],
      [from('carol', { type: 'back', proposal: 2, key: a.key(1), amount: 5n }), /not competing/],
      [from('carol', { type: 'bid', proposal: 1, key: a.key(1), auction: 'mint', stash: 1n }), /not under consideration/],
      [from('bob', { type: 'offer', proposal: 1, key: a.key(1), auction: 'nonmint', stash: 1n }), /not under consideration/],
    ],
    [from('alice', pay), from('alice', { type: 'buyback', amount: 7n }), from('carol', { ...another, backing }), from('carol', { type: 'back', proposal: 1, key: a.key(1), amount: 5n })],
  );

  // A proposal is under consideration: orders are taken, and neither a new proposal nor backing is.
  const b = governed({ minFee: 1n });
  b.block([propose(b, { backing })]); // taken up straight away
  assert.equal(b.state.active.id, 1);
  from = signedIn(b);
  check(
    b,
    [
      [from('carol', { ...another, backing }), /under consideration: new proposals are taken once it is decided/],
      [from('carol', { type: 'back', proposal: 1, key: b.key(1), amount: 5n }), /not competing/],
      [from('bob', { type: 'offer', proposal: 1, key: b.key(1), auction: 'nonmint', stash: 10n * REWARD }), /not enough stash/],
    ],
    [from('carol', { type: 'bid', proposal: 1, key: b.key(1), auction: 'mint', stash: 3n }), from('bob', { type: 'offer', proposal: 1, key: b.key(1), auction: 'nonmint', stash: 3n })],
  );
  assert.deepEqual(sound, ['transfer', 'buyback', 'propose', 'back', 'bid', 'offer']);

  // Signed for another chain is not signed for this one.
  const elsewhere = decodeTx(signTx({ ...pay, fee: b.least(pay), nonce: b.account('alice').nonce, born: b.account('alice').born }, keyFromSeed(seedFromPassphrase('seed:alice')), sha256(Buffer.from('other'))));
  turnedDown(b, elsewhere, /^bad signature$/, 'bad-signature');
});

test('the minimum fee is so many hashes for each byte of a transaction, an amount the block reward does not move, and whatever is paid is split between the miner and the buyback', () => {
  const w = governed({ minFee: 3n });
  assert.equal(feePerByte(w.state, REWARD, w.params), 3n);
  // The launch rate of 5 TH per byte makes a 241-byte transfer cost 0.001205 EH.
  assert.equal(feePerByte(w.state, 4295032833n, getParams()), 5_000_000_000_000n);
  assert.equal(feePerByte(w.state, 4295032833n, getParams()) * 241n, 1_205_000_000_000_000n);
  assert.equal(feePerByte(w.state, REWARD, scaled()), 1n);
  assert.equal(feePerByte(w.state, REWARD, scaled({ minFee: 0n })), 0n); // switched off, there is none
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

  // Every kind of transaction pays by the same count: its own length, signature and all.
  const kinds = {
    setmemo: { type: 'setmemo', memo: null },
    buyback: { type: 'buyback', amount: 5n },
    transfer,
    back: { type: 'back', proposal: 1, key: '11'.repeat(32), amount: 5n },
    bid: { type: 'bid', proposal: 1, key: '11'.repeat(32), auction: 'mint', stash: 5n },
    offer: { type: 'offer', proposal: 1, key: '11'.repeat(32), auction: 'nonmint', stash: 5n },
    propose: { type: 'propose', raise: 10n, mint: 5n, burn: 10n, payments: [], backing: 5n },
  };
  const sizes = Object.fromEntries(Object.entries(kinds).map(([kind, fields]) => [kind, txSize(fields)]));
  assert.deepEqual(sizes, { setmemo: 205, buyback: 221, transfer: 241, back: 257, bid: 258, offer: 258, propose: 271 });
  assert.equal(sizes.setmemo, MIN_TX_BYTES); // nothing is shorter
  for (const [kind, fields] of Object.entries(kinds)) {
    const signed = w.signed('alice', { ...fields, nonce: 1 });
    assert.equal(signed.size, sizes[kind], kind); // what was worked out beforehand is what gets signed
    assert.equal(signed.raw.length, sizes[kind], kind);
    assert.equal(signed.fee, 3n * BigInt(sizes[kind]), kind);
  }
  w.rejects('alice', { ...kinds.propose, fee: 812n }, below(813, 271));
  // A payment line is 36 bytes more and a parameter step 2: a longer proposal pays for them.
  const longer = { ...kinds.propose, burn: 4n, payments: [{ to: w.id('dave'), amount: 6n }], steps: [{ param: 'rent', direction: 'up' }] };
  assert.equal(txSize(longer), 271 + 36 + 2);
  w.rejects('alice', { ...longer, fee: 926n }, below(927, 309));

  // A memo is paid for like every other byte. Up to 252 bytes its length takes one byte, from 253 on three.
  const noted = (bytes) => ({ ...transfer, memo: 'ab'.repeat(bytes) });
  assert.equal(txSize(noted(1)), 242);
  assert.equal(txSize(noted(100)), 341);
  assert.equal(txSize(noted(252)), 493);
  assert.equal(txSize(noted(253)), 496);
  assert.equal(txSize(noted(70_000)), 241 + 4 + 70_000); // and five from 65,536 on
  w.rejects('alice', { ...noted(100), fee: 1022n }, below(1023, 341));
  w.rejects('alice', { ...noted(100), fee: 723n }, below(1023, 341)); // what the bare transfer pays is not enough
  w.block([w.tx('alice', { ...noted(100), fee: 1023n })], 'erin');
  assert.equal(w.account('alice').hashes, REWARD - 5n - 723n - 5n - 1023n);
  // The fee itself takes 16 bytes whatever it is, so the length does not depend on it.
  assert.equal(txSize({ ...transfer, fee: 0n }), txSize({ ...transfer, fee: (1n << 128n) - 1n }));

  // A proposal that halves the rate or raises it by half moves what every byte costs from then on.
  const stepped = (steps) => ({ ...w.state, steps: { ...w.state.steps, fee: steps } });
  assert.equal(feePerByte(stepped({ up: 1, halve: 0 }), REWARD, w.params), 4n); // four and a half, rounded down
  assert.equal(feePerByte(stepped({ up: 0, halve: 1 }), REWARD, w.params), 1n); // one and a half, rounded down
  assert.equal(feePerByte(stepped({ up: 0, halve: 5 }), REWARD, w.params), 1n); // never less than a hash a byte
});

test('payment counts use canonical CompactSize and must fit in the remaining signed bytes', () => {
  const w = governed();
  const to = w.id('dave');
  const offset = 1 + 57 + 8 + 8 + 16 + 4 * 16; // common fields and proposal amounts
  for (const [count, prefix] of [[32, '20'], [33, '21'], [252, 'fc'], [253, 'fdfd00'], [255, 'fdff00'], [256, 'fd0001']]) {
    const payments = Array.from({ length: count }, () => ({ to, amount: 1n }));
    const tx = propose(w, { payments, burn: 1_000n - BigInt(count) });
    assert.equal(tx.raw.subarray(offset, offset + prefix.length / 2).toString('hex'), prefix);
    assert.equal(tx.size, 270 + prefix.length / 2 + count * 36);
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
  const w = governed({ stabilityWindow: 1, maxBlockBytes: getParams().maxBlockBytes });
  const payments = Array.from({ length: 436 }, (_, n) => ({ to: n.toString(16).padStart(40, '0'), amount: 1n }));
  const steps = [{ param: 'candidates', direction: 'up' }];
  const tx = propose(w, { payments, steps, burn: 564n });
  assert.deepEqual(tx.steps, steps);
  assert.deepEqual(tx.payments, payments);
  w.block([tx]);
  const restored = ledgerFromText(ledgerText(w.state));
  assert.deepEqual(restored.root(), w.state.root());
  assert.deepEqual(restored.active.payments, payments);
  // Moving only the last payment must alter the commitment.
  restored.active.payments.at(-1).to = w.id('dave');
  restored.changed.add('p');
  assert.notDeepEqual(restored.root(), w.state.root());
  w.block([offer(w, 'alice', 'nonmint', 1n), bid(w, 'carol', 'mint', 500n)]);
  w.block();
  assert.equal(w.proposal().result.paidByInstruction, 436n);
  assert.equal(candidateLimit(w.state, w.params), 15);
  for (const { to, amount } of payments) assert.equal(w.state.account(to).hashes, amount);
});

test('a proposal can carry a memo, which stays with it and changes nothing it does', () => {
  const memo = Buffer.from('fund the explorer').toString('hex');
  const run = (extra) => {
    const w = governed({ leadPeriod: 2 });
    w.block([propose(w, extra)]); // 5: it competes
    const competing = w.proposal(1).memo;
    w.blocks(2); // 7: it has led for two blocks and is taken up
    const open = w.state.active.memo;
    w.block([offer(w, 'bob', 'nonmint', 1n), bid(w, 'carol', 'mint', 500n)]); // 8: mint leads
    while (w.state.active) w.block();
    return { w, seen: [competing, open, w.proposal(1).memo] };
  };
  const withMemo = run({ memo });
  const without = run({});
  // It is there while the proposal competes, while it is under consideration, and in its history.
  assert.deepEqual(withMemo.seen, [memo, memo, memo]);
  assert.deepEqual(without.seen, [null, null, null]);
  // No rule reads it: both proposals did exactly the same.
  for (const w of [withMemo.w, without.w]) assert.equal(w.proposal(1).status, 'minted');
  for (const name of ['alice', 'bob', 'carol', 'dave']) assert.deepEqual(withMemo.w.account(name), without.w.account(name), name);
  assert.equal(withMemo.w.state.stashSupply, without.w.state.stashSupply);
  assert.equal(withMemo.w.state.burned, without.w.state.burned);
  assert.notEqual(withMemo.w.proposal(1).key, without.w.proposal(1).key); // it is part of what was signed
});

test('transactions survive an encode/decode round trip', () => {
  const w = governed();
  const samples = [
    w.tx('alice', { type: 'transfer', to: w.id('bob'), amount: (1n << 127n) + 3n, fee: 12n }),
    propose(w, { backing: (1n << 100n) + 9n }),
    propose(w, { steps: [{ param: 'window', direction: 'halve' }, { param: 'rent', direction: 'up' }] }),
    propose(w, { memo: 'ab'.repeat(32) }),
    back(w, 'carol', 12345n, 77),
    bid(w, 'carol', 'nonmint', 77n, 4000000000),
    offer(w, 'bob', 'mint', 1n, 2),
    w.tx('alice', { type: 'buyback', amount: 9n }),
    w.tx('alice', { type: 'buyback', amount: (1n << 120n) + 1n, memo: '00'.repeat(32) }), // a memo of all zeros is still a memo
    w.tx('alice', { type: 'buyback', amount: 9n, memo: 'c0ffee' }),
    // Every kind can carry one, of any length: a byte, a line of words, more than a length byte can count.
    w.tx('alice', { type: 'transfer', to: w.id('bob'), amount: 1n, memo: '00' }),
    w.tx('alice', { type: 'transfer', to: w.id('bob'), amount: 1n, memo: Buffer.from('for the coffee, thank you').toString('hex') }),
    w.tx('carol', { type: 'back', proposal: 3, key: '5a'.repeat(32), amount: 2n, memo: 'ee'.repeat(252) }),
    w.tx('carol', { type: 'bid', proposal: 3, key: '5a'.repeat(32), auction: 'mint', stash: 2n, memo: 'ee'.repeat(253) }),
    w.tx('bob', { type: 'offer', proposal: 3, key: '5a'.repeat(32), auction: 'nonmint', stash: 2n, memo: '0123456789abcdef'.repeat(9000) }),
    propose(w, { steps: [{ param: 'fee', direction: 'up' }], memo: 'f00d'.repeat(40_000) }),
  ];
  for (const tx of samples) {
    const again = decodeTx(tx.raw);
    for (const field of ['type', 'nonce', 'born', 'fee', 'to', 'amount', 'raise', 'mint', 'burn', 'backing', 'payments', 'steps', 'proposal', 'key', 'auction', 'stash', 'memo', 'sender', 'size']) {
      assert.deepEqual(again[field], tx[field], field);
    }
    assert.equal(toHex(again.id), toHex(tx.id));
    assert.equal(again.size, tx.raw.length);
    assert.throws(() => decodeTx(Buffer.concat([tx.raw, Buffer.from([0])])));
    assert.throws(() => decodeTx(tx.raw.subarray(0, tx.raw.length - 1)));
  }
  assert.equal(samples[1].memo, null); // a proposal without one
  assert.equal(samples[3].memo, 'ab'.repeat(32)); // and one with
  assert.equal(samples[7].memo, null);
  assert.equal(samples[8].memo, '00'.repeat(32));
  assert.equal(samples[9].memo, 'c0ffee');
  assert.equal(samples[10].memo, '00');
  assert.equal(Buffer.from(samples[11].memo, 'hex').toString(), 'for the coffee, thank you');
  assert.equal(samples.at(-2).memo.length, 2 * 72_000);
  assert.equal(samples.at(-1).memo.length, 2 * 80_000);
  // A transaction with no memo and one with an empty memo are the same bytes: there is one way to say "none".
  const bare = { type: 'buyback', amount: 1n, nonce: 0 };
  assert.equal(toHex(w.signed('alice', bare).raw), toHex(w.signed('alice', { ...bare, memo: '' }).raw));
  assert.equal(toHex(w.signed('alice', bare).raw), toHex(w.signed('alice', { ...bare, memo: null }).raw));
  assert.equal(w.signed('alice', { ...bare, memo: '' }).memo, null);
  // A memo is written in hex, whole bytes, lower case: one spelling for one memo.
  for (const memo of ['abc', 'zz', 'AB', '0x12', ' 12', 12, Buffer.from('12'), ['12']]) {
    assert.throws(() => w.signed('alice', { ...bare, memo }), /a memo is written in hex/, String(memo));
  }

  // The memo is the last thing before the signature: its length, then its bytes.
  const lengthAt = 1 + 57 + 8 + 8 + 16 + 16; // type, public key, nonce, birth block, fee, amount
  const plain = samples[7].raw;
  assert.equal(plain.length, lengthAt + 1 + 114);
  assert.equal(plain[lengthAt], 0);
  assert.equal(samples[9].raw[lengthAt], 3);
  assert.equal(toHex(samples[9].raw.subarray(lengthAt + 1, lengthAt + 4)), 'c0ffee');
  // A length that says more or less than is there leaves a transaction of the wrong size.
  for (const claimed of [1, 2, 0xfc]) {
    const tampered = Buffer.from(plain);
    tampered[lengthAt] = claimed;
    assert.throws(() => decodeTx(tampered), /unexpected end of data/);
  }
  const shorter = Buffer.from(samples[9].raw);
  shorter[lengthAt] = 2;
  assert.throws(() => decodeTx(shorter), /unexpected trailing data/);
  // A length is written the one shortest way. Three bytes for a length that fits in one is no transaction.
  const padded = Buffer.concat([plain.subarray(0, lengthAt), Buffer.from([0xfd, 0x00, 0x00]), plain.subarray(lengthAt + 1)]);
  assert.throws(() => decodeTx(padded), /non-canonical varint/);
  const padded3 = Buffer.concat([samples[9].raw.subarray(0, lengthAt), Buffer.from([0xfd, 0x03, 0x00]), samples[9].raw.subarray(lengthAt + 1)]);
  assert.throws(() => decodeTx(padded3), /non-canonical varint/);
  // A length far beyond the bytes that follow is refused before anything is set aside for it.
  const huge = Buffer.concat([plain.subarray(0, lengthAt), Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x1f, 0x00]), plain.subarray(lengthAt + 1)]);
  assert.throws(() => decodeTx(huge), /unexpected end of data/);
  const huge32 = Buffer.concat([plain.subarray(0, lengthAt), Buffer.from([0xfe, 0xff, 0xff, 0xff, 0xff]), plain.subarray(lengthAt + 1)]);
  assert.throws(() => decodeTx(huge32), /unexpected end of data/);

  // The memo is signed like everything else: changing a byte of it, or its length, breaks the signature.
  // (Of a transaction that is in order otherwise: the signature is the last thing looked at.)
  const next = w.signed('alice', { type: 'buyback', amount: 9n, memo: 'c0ffee', nonce: w.account('alice').nonce });
  applyTx(w.scratch(), next, w.ctx());
  const signed = Buffer.from(next.raw);
  signed[lengthAt + 2] ^= 1;
  const altered = decodeTx(signed);
  assert.equal(altered.memo, 'c0feee'); // it still reads as a transaction with a memo
  assert.throws(() => applyTx(w.scratch(), altered, w.ctx()), /bad signature/);
  // Cutting the memo out and putting the old signature behind what is left does not pass either.
  const cut = decodeTx(Buffer.concat([next.raw.subarray(0, lengthAt), Buffer.from([0]), next.raw.subarray(lengthAt + 4)]));
  assert.equal(cut.memo, null);
  assert.throws(() => applyTx(w.scratch(), cut, w.ctx()), /bad signature/);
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

  // What was paid in is part of the buyback like any other hash in it: all of it bids for the next proposal taken up.
  const buyback = w.state.buyback;
  w.block([w.tx('alice', { type: 'propose', raise: 1000n, mint: 500n, burn: 1000n, payments: [], steps: [], backing: 10n, fee: 300n })]);
  assert.equal(w.state.active.buyback, 10n + buyback + 150n);
  assert.equal(w.state.active.collected, buyback + 150n);
  assert.equal(w.state.buyback, 0n);
});

test('any kind of transaction can carry a memo: the ledger does with it exactly what it does without, and keeps none of it', () => {
  // Minimum fees and rent are off, so the two runs can be compared hash for hash.
  const words = Buffer.from('if this key is ever broken, the account is to answer to the key whose hash is in this memo').toString('hex');
  const memos = [null, 'ff', words, '00'.repeat(5_000)];
  const run = (memo) => {
    const w = governed({ leadPeriod: 1 });
    const note = memo === null ? {} : { memo };
    w.block([w.tx('alice', { type: 'transfer', to: w.id('dave'), amount: 300n, ...note }), w.tx('bob', { type: 'buyback', amount: 40n, ...note })]); // 5
    w.block([propose(w, { backing: 50n, ...note })]); // 6: it competes
    w.block([w.tx('carol', { type: 'back', proposal: 1, key: w.key(1), amount: 25n, ...note })]); // 7: it has led for a block, and is taken up
    assert.equal(w.state.active.id, 1);
    w.block([
      w.tx('bob', { type: 'offer', proposal: 1, key: w.key(1), auction: 'nonmint', stash: 60n, ...note }),
      w.tx('carol', { type: 'bid', proposal: 1, key: w.key(1), auction: 'mint', stash: 500n, ...note }),
    ]); // 8
    while (w.state.active) w.block();
    return w;
  };
  const runs = memos.map(run);
  const plain = runs[0];
  assert.equal(plain.proposal(1).status, 'minted');
  for (const [i, w] of runs.entries()) {
    assert.equal(w.proposal(1).status, 'minted');
    // The proposal's own memo is shown with it, as before. Nothing else of any memo is in the ledger.
    assert.equal(w.proposal(1).memo, memos[i]);
    for (const name of ['alice', 'bob', 'carol', 'dave']) assert.deepEqual(w.account(name), plain.account(name), name);
    for (const total of ['minted', 'burned', 'buyback', 'stashSupply', 'height']) assert.equal(w.state[total], plain.state[total], total);
  }
  // The state a memo leaves behind is the state without it: only the proposal's key (the id of the
  // transaction that made it) differs, and that is in the ledger for a proposal with no memo too.
  const size = (w) => JSON.stringify(digest(w.state)).length;
  for (const w of runs) assert.equal(size(w), size(plain));
});

test('work in progress on one copy of the state never leaks into another', () => {
  const nonceOf = (w, state, who) => state.account(w.id(who)).nonce;

  // The books of a proposal under consideration.
  {
    const w = governed({ leadPeriod: 0 });
    w.block([propose(w, { backing: 4n })]); // proposal 1: under consideration
    w.block([bid(w, 'carol', 'mint', 10n)]);
    const committed = w.state;
    const before = digest(committed);
    const order = (state, who, stash) =>
      applyTx(state, w.signed(who, { type: 'bid', proposal: 1, key: w.key(1), auction: 'mint', stash, nonce: nonceOf(w, state, who) }), w.ctx());

    const a = committed.clone();
    order(a, 'carol', 5n);
    const firstCopy = a.active;
    order(a, 'bob', 7n);
    assert.equal(a.active, firstCopy, 'later orders reuse the copy instead of copying the whole book again');
    assert.equal(digest(committed), before);
    assert.equal(committed.active.totals.bidMint, 10n);
    assert.equal(a.active.totals.bidMint, 22n);

    // Cloning shares the records between both copies; a write on either side must not show on the other.
    const b = a.clone();
    const aBefore = digest(a);
    order(b, 'carol', 100n);
    assert.equal(digest(a), aBefore);
    const bBefore = digest(b);
    order(a, 'bob', 1n);
    assert.equal(digest(b), bBefore);
    assert.equal(digest(committed), before);
    assert.equal(a.active.totals.bidMint, 23n);
    assert.equal(b.active.totals.bidMint, 122n);
  }

  // The backing of a proposal that competes.
  {
    const w = governed({ leadPeriod: 50 });
    w.block([w.tx('bob', { type: 'propose', raise: 10n, mint: 5n, burn: 10n, payments: [], backing: 20n })]); // proposal 1: competing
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

/**
 * Six people do random things for 600 blocks: propose (with random terms, and random
 * parameter steps when `withSteps`), transfer, back, bid and offer. `extras` are more
 * addresses that never mine: they only get what others send them, often very little.
 * The harness audits the whole ledger after every block. Returns what happened along the way.
 */
function randomised(overrides, { withSteps = false, extras = [], stepParams = ['rent', 'fee', 'backing', 'lead', 'window', 'miners'] } = {}) {
  // Small deterministic generator so failures are reproducible. It starts where every case
  // the tests below look for comes up in its run: change it, and they say which one is missing.
  let seed = 0xaabb7526;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const amount = (max) => BigInt(1 + Math.floor(rand() * max));
  const names = ['alice', 'bob', 'carol', 'dave', 'erin', 'frank'];
  const actors = [...names, ...extras];

  const w = world({ stashPerSecond: 0n, leadPeriod: 1, stabilityWindow: 2, maxCandidates: 4, ...overrides });
  // During bootstrap, sample larger raises too. At low prices the accumulating
  // buyback can cover the entire scheduled sale on its own every round.
  const maxRaise = w.params.stashPerDay ? Number(REWARD) : 5000;
  for (let i = 0; i < 6; i++) w.block([], names[i % 3]);
  if (!w.params.stashPerDay) seedStash(w, { alice: 2n * REWARD, bob: REWARD, carol: REWARD });
  const stats = { outcomes: { minted: 0, rejected: 0, unfilled: 0, dropped: 0 }, accepted: 0, deleted: 0, keptForStash: 0, reborn: 0, stepsApplied: 0, stepsRefused: 0, buybackSpent: 0n, rates: new Set(), baseMinted: 0n };
  const lastBorn = {};
  let scheduled = BigInt(w.state.clock) * stashPerDay(w.state, w.params) / 86_400n;

  for (let round = 0; round < 600; round++) {
    const txs = [];
    const scratch = w.scratch();
    const ctx = w.ctx();
    const attempts = Math.floor(rand() * 6);
    for (let i = 0; i < attempts; i++) {
      const who = pick(actors);
      const roll = rand();
      let fields;
      if (roll < 0.14) {
        const raise = amount(roll < 0.05 ? 50 : maxRaise);
        const burn = BigInt(Math.floor(rand() * (Number(raise) + 1)));
        const rest = raise - burn;
        const payments = [];
        if (rest > 0n) {
          const first = BigInt(Math.floor(rand() * (Number(rest) + 1)));
          if (first > 0n) payments.push({ to: w.id(pick(names)), amount: first });
          if (rest - first > 0n) payments.push({ to: w.id(pick(names)), amount: rest - first });
        }
        // Backing ranges from too small to buy one stash up to several times the raise.
        fields = { type: 'propose', raise, mint: amount(roll < 0.09 ? 20 : 3000), burn, payments, backing: amount(roll < 0.03 ? 3 : 4000) };
        if (withSteps) {
          // The issuance scenario needs a random rate change on every passing proposal.
          fields.steps = stepParams.filter((param) => rand() < 0.3 || param === 'stash').map((param) => ({ param, direction: rand() < 0.5 ? 'up' : 'halve' }));
        }
      } else if (roll < 0.22) {
        // With extras around, half the transfers are small change: enough for a few blocks of rent at most.
        fields = { type: 'transfer', to: w.id(pick(actors)), amount: amount(extras.length && rand() < 0.5 ? 300 : 20000) };
      } else if (roll < 0.34) {
        const candidates = [...scratch.candidates.keys()];
        const proposal = candidates.length ? pick(candidates) : 1;
        fields = { type: 'back', proposal, key: scratch.proposal(proposal)?.key ?? '00'.repeat(32), amount: amount(1500) };
      } else {
        const p = scratch.active;
        fields = {
          type: roll < 0.62 ? 'bid' : 'offer',
          proposal: p ? p.id : 1,
          key: p ? p.key : '00'.repeat(32),
          auction: pick(['mint', 'nonmint']),
          stash: amount(roll < 0.45 || roll > 0.85 ? 5000 : 60),
        };
      }
      // Sign against the scratch state, so a rejected attempt does not leave a nonce gap.
      const sender = scratch.account(w.id(who));
      const fee = feePerByte(scratch, REWARD, w.params) * BigInt(txSize(fields)) + BigInt(Math.floor(rand() * 3));
      const tx = w.signed(who, { fee, nonce: sender.nonce, born: sender.born, ...fields });
      try {
        applyTx(scratch, tx, ctx);
        txs.push(tx);
        stats.accepted += 1;
      } catch (e) {
        if (!(e instanceof TxError)) throw e; // anything else is a bug in the rules
      }
    }
    const before = w.state.clock;
    const daily = stashPerDay(w.state, w.params);
    const out = w.block(txs, pick(names));
    const remainder = (BigInt(before) * daily) % 86_400n;
    scheduled += (BigInt(w.state.clock - before) * daily + remainder) / 86_400n;
    stats.deleted += out.rent.deleted;
    assert.equal(out.stash, 0n);
    stats.rates.add(stashPerDay(w.state, w.params));
    stats.keptForStash = Math.max(stats.keptForStash, w.state.outOfHashes);
    for (const p of out.resolved) {
      stats.outcomes[p.status] += 1;
      if (!p.result) continue;
      assert.equal(p.result.buybackSpent + p.result.buybackCarried, p.buyback);
      stats.buybackSpent += p.result.buybackSpent;
      stats.baseMinted += p.result.baseMinted;
      assert.equal(p.result.baseMinted, p.status === 'unfilled' ? 0n : p.baseMint);
      for (const step of p.result.steps) stats[step.applied ? 'stepsApplied' : 'stepsRefused'] += 1;
    }
    assert.equal(w.state.pendingStash + (w.state.active?.baseMint ?? 0n) + stats.baseMinted, scheduled);
    for (const name of actors) {
      const record = w.state.accounts.get(w.id(name));
      if (!record) continue;
      if (lastBorn[name] !== undefined && lastBorn[name] !== record.born) stats.reborn += 1;
      lastBorn[name] = record.born;
    }
  }
  // Let whatever is under consideration run to its end.
  for (let i = 0; i < 400 && w.state.active; i++) w.block();
  audit(w.state);
  assert.equal(w.state.active, null);
  return stats;
}

test('randomised proposals, backing, bids and offers never create or lose any hashes or stash', () => {
  const stats = randomised({});
  assert.ok(stats.accepted > 600, `only ${stats.accepted} transactions were accepted`);
  for (const kind of ['minted', 'rejected', 'unfilled', 'dropped']) assert.ok(stats.outcomes[kind] > 0, JSON.stringify(stats.outcomes));
  assert.equal(stats.deleted, 0); // rent is off in this run
});

test('the same with rent, minimum fees and parameter steps: accounts are deleted and come back, and the books still balance', () => {
  const stats = randomised({ rentDivisor: 1000, minFee: 3n, minBackingDivisor: 65537 }, { withSteps: true, extras: ['gus', 'hana', 'ivo', 'jun'] });
  const seen = JSON.stringify(stats, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  assert.ok(stats.accepted > 300, seen);
  assert.ok(stats.deleted > 10, seen); // accounts ran out of rent...
  assert.ok(stats.reborn > 5, seen); // ...and addresses were funded again
  assert.ok(stats.keptForStash > 0, seen); // some ran out of hashes while holding stash, and stayed
  assert.ok(stats.buybackSpent > 0n, seen); // the buyback bought stash that was burned
  assert.ok(stats.stepsApplied > 0 && stats.stepsRefused > 0, seen);
  assert.ok(stats.outcomes.minted > 0 && stats.outcomes.rejected > 0, seen);
});

test('randomised governance bootstraps stash in the markets and changes the scheduled rate', () => {
  const stats = randomised(
    { stashPerSecond: 1n, rentDivisor: 1000, minFee: 3n, minBackingDivisor: 65537 },
    { withSteps: true, extras: ['gus', 'hana', 'ivo', 'jun'], stepParams: STEP_PARAMS },
  );
  const seen = JSON.stringify(stats, (_k, v) => (typeof v === 'bigint' ? v.toString() : v instanceof Set ? [...v].map(String) : v));
  assert.ok(stats.accepted > 300, seen);
  assert.ok(stats.outcomes.minted > 0 && stats.outcomes.rejected > 0, seen);
  assert.ok(stats.stepsApplied > 0 && stats.stepsRefused > 0, seen);
  assert.ok(stats.deleted > 10, seen);
  assert.ok(stats.buybackSpent > 0n, seen);
  assert.ok(stats.baseMinted > 0n, seen);
  assert.ok(stats.rates.has(86_400n) && stats.rates.size > 1, seen);
  for (const rate of stats.rates) assert.ok(rate >= 1n, seen);
});

test('every account comes out of an auction with exactly what the rules give it', () => {
  // Three hundred resale scenarios, then another hundred with scheduled issuance.
  // For each small proposal with random orders, what every account
  // should end up with is worked out here from the rules alone (which auction is filled,
  // shares in proportion to bids, cost rounded up, proceeds rounded down) and compared
  // with the ledger, unit for unit.
  let seed = 20261130;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const int = (n) => Math.floor(rnd() * n);
  const pick = (list) => list[int(list.length)];
  const people = ['ann', 'ben', 'cat', 'dan', 'eve', 'fay'];
  const kinds = ['bidMint', 'bidNonmint', 'offerMint', 'offerNonmint'];
  const seen = new Set();
  for (let trial = 0; trial < 400; trial++) {
    const rate = trial < 300 ? 0n : 1n;
    const w = world({ stashPerSecond: rate, leadPeriod: 0, stabilityWindow: 2 });
    for (const name of [...people, 'prop']) w.block([], name);
    seedStash(w, Object.fromEntries(people.map((name) => [name, REWARD])));
    const start = Object.fromEntries([...people, 'prop', 'payee'].map((name) => [name, w.account(name)]));
    const R = BigInt(pick([1, 1, 2, 3, 5, 7, 10, 12, 30, 50, 97]));
    const M = BigInt(pick([1, 1, 2, 3, 4, 5, 8, 10, 25, 50, 64]));
    const backing = BigInt(pick([1, 1, 2, 5, 10, 20, 60, 150, 400])); // the whole buyback: nothing was collected before
    const paid = BigInt(int(Number(R) + 1));
    w.block([w.tx('prop', { type: 'propose', raise: R, mint: M, burn: R - paid, payments: paid > 0n ? [{ to: w.id('payee'), amount: paid }] : [], steps: [], backing })]);
    const p = w.state.active;
    const buybackStash = (backing * M) / R;
    const scheduled = rate * 8n * 5n;
    assert.equal(p.baseMint, scheduled);
    assert.deepEqual([p.buyback, p.buybackStash], [backing, buybackStash]);
    const cost = (stash) => (stash === 0n ? 0n : (stash * R + M - 1n) / M);
    const proceeds = (stash) => (stash * R) / M;
    const larger = (a, b) => (a > b ? a : b);
    const supplyBefore = w.state.stashSupply;
    const burnedBefore = w.state.burned;

    // One or two rounds of orders.
    const book = Object.fromEntries(people.map((name) => [name, { bidMint: 0n, bidNonmint: 0n, offerMint: 0n, offerNonmint: 0n }]));
    for (let round = 1 + int(2); round > 0 && w.state.active; round--) {
      const txs = [];
      for (const name of people) {
        for (const kind of kinds) {
          if (int(100) >= 22) continue;
          const stash = BigInt(1 + int(pick([1, 2, 3, 6, 15, 60])));
          book[name][kind] += stash;
          txs.push(w.tx(name, { type: kind.startsWith('bid') ? 'bid' : 'offer', proposal: p.id, key: p.key, auction: kind.endsWith('Nonmint') ? 'nonmint' : 'mint', stash }));
        }
      }
      w.block(txs);
      // While it is open, each account is down by its lock: the larger of its two commitments.
      for (const name of people) {
        if (!w.state.active) break;
        const b = book[name];
        assert.equal(w.account(name).hashes, start[name].hashes - larger(cost(b.bidMint), cost(b.bidNonmint)));
        assert.equal(w.account(name).stash, start[name].stash - larger(b.offerMint, b.offerNonmint));
      }
    }
    while (w.state.active) w.block();

    const sum = (kind) => people.reduce((total, name) => total + book[name][kind], 0n);
    const mintFilled = sum('bidMint') + buybackStash >= scheduled + M + sum('offerMint');
    const nonmintFilled = sum('bidNonmint') + buybackStash >= scheduled + sum('offerNonmint');
    const outcome = nonmintFilled ? 'rejected' : mintFilled ? 'minted' : 'unfilled';
    const done = w.proposal(p.id);
    assert.equal(done.status, outcome, `trial ${trial}`);
    seen.add(outcome);

    // Shares: each bidder's part of what is on sale in proportion to its bid, rounded
    // down, and the units left over one each in name order.
    const side = outcome === 'minted' ? 'Mint' : outcome === 'rejected' ? 'Nonmint' : null;
    const bought = Object.fromEntries(people.map((name) => [name, 0n]));
    let buybackBought = 0n;
    let sold = 0n;
    if (side) {
      sold = scheduled + (side === 'Mint' ? M : 0n) + sum(`offer${side}`);
      const bids = people.filter((name) => book[name][`bid${side}`] > 0n).map((name) => [w.id(name), name, book[name][`bid${side}`]]);
      if (buybackStash > 0n) bids.push(['buyback', null, buybackStash]);
      bids.sort((a, b) => (a[0] < b[0] ? -1 : 1));
      const total = bids.reduce((t, bid) => t + bid[2], 0n);
      if (sold > 0n) {
        const got = bids.map((bid) => (bid[2] * sold) / total);
        let left = sold - got.reduce((t, g) => t + g, 0n);
        for (let i = 0; i < bids.length && left > 0n; i++) {
          if (got[i] < bids[i][2]) {
            got[i] += 1n;
            left -= 1n;
          }
        }
        assert.equal(left, 0n);
        bids.forEach(([, name, bid], i) => {
          // Never more than was bid for, and within one unit of the exact share.
          assert.ok(got[i] <= bid && got[i] * total >= bid * sold - (total - 1n) && got[i] * total <= bid * sold + total);
          if (name === null) buybackBought = got[i];
          else bought[name] = got[i];
        });
        seen.add(total === sold ? 'bids equal to what is on sale' : 'more bid for than is on sale');
        if (bids.length === 1 && bids[0][1] === null) seen.add('the buyback is the only buyer');
      } else seen.add('nothing on sale');
    }
    let paidByBuyers = cost(buybackBought);
    let paidToSellers = 0n;
    let orders = buybackBought > 0n ? 1 : 0;
    for (const name of people) {
      const sells = side ? book[name][`offer${side}`] : 0n;
      paidByBuyers += cost(bought[name]);
      paidToSellers += proceeds(sells);
      orders += (bought[name] > 0n ? 1 : 0) + (sells > 0n ? 1 : 0);
      assert.deepEqual(
        [w.account(name).hashes, w.account(name).stash],
        [start[name].hashes - cost(bought[name]) + proceeds(sells), start[name].stash + bought[name] - sells],
        `trial ${trial}, ${name}`,
      );
      assert.equal(done.result.allocations[w.id(name)] ?? 0n, bought[name]);
      if (bought[name] > 0n && sells > 0n) seen.add('bought and sold in one auction');
    }
    const minted = outcome === 'minted';
    const base = side ? scheduled : 0n;
    const issued = base + (minted ? M : 0n);
    // Like a holder's offer, the scheduled sale receives whole hashes only.
    if (base > 0n) orders++;
    const dust = paidByBuyers - paidToSellers - proceeds(base) - (minted ? R : 0n);
    assert.ok(dust >= 0n && dust < BigInt(Math.max(orders, 1)), `trial ${trial}: ${dust} lost to rounding over ${orders} orders`);
    const r = done.result;
    assert.deepEqual([r.baseMinted, r.baseBurned], [base, proceeds(base)]);
    assert.deepEqual(
      [r.stashSold, r.stashMinted, r.stashBurned, r.buybackSpent, r.buybackCarried, r.dustBurned, r.paidByBuyers, r.paidToSellers],
      [sold, issued, buybackBought, cost(buybackBought), backing - cost(buybackBought), dust, paidByBuyers, paidToSellers],
      `trial ${trial}`,
    );
    assert.equal(w.account('payee').hashes - start.payee.hashes, minted ? paid : 0n);
    assert.equal(w.account('prop').hashes, start.prop.hashes - backing); // the backing is never returned
    assert.equal(w.state.stashSupply, supplyBefore + issued - buybackBought);
    assert.equal(w.state.buyback, backing - cost(buybackBought));
    assert.equal(w.state.burned, burnedBefore + dust + proceeds(base) + (minted ? R - paid : 0n));
  }
  // The run met every kind of ending.
  const wanted = ['minted', 'rejected', 'unfilled', 'more bid for than is on sale', 'bids equal to what is on sale', 'the buyback is the only buyer', 'nothing on sale', 'bought and sold in one auction'];
  assert.deepEqual(wanted.filter((kind) => !seen.has(kind)), []);
});
