import assert from 'node:assert/strict';
import test from 'node:test';
import { Chain } from '../src/chain.js';
import { audit } from '../src/consensus.js';
import { keyFromSeed } from '../src/keys.js';
import { mineBlock } from '../src/mining.js';
import { getCurveParams, getLaunchParams, getParams } from '../src/params.js';
import { decodeTx, signTx, txSize } from '../src/tx.js';
import { toHex } from '../src/util.js';

const [alice, bob, miner, fresh] = [61, 62, 63, 64].map(n => keyFromSeed(Buffer.alloc(57, n)));
const id = user => toHex(user.id);
const easy = { initialBits: 0x2000ffff, easiestBits: 0x2000ffff, minFee: 1n };
const curve = getCurveParams({ ...easy, curveStorage: 1n });

function node(t, params = curve) {
  const chain = new Chain({ params, clock: () => params.genesisTime + 1_000_000 });
  t.after(() => chain.close());
  return chain;
}

function mine(chain, who = miner) {
  const raw = mineBlock(chain, { time: chain.tip.time + 60, minerId: who.id });
  chain.addBlock(raw);
  return raw;
}

function payment(chain, to, extra = {}, sender = alice) {
  const { nonce, born } = chain.pendingState().account(id(sender));
  const fields = { type: 'transfer', amount: 7n, to: id(to), nonce, born, memo: 'deadbeef', ...extra };
  return signTx({ fee: BigInt(txSize(fields)), ...fields }, sender, chain.chainId);
}

for (const params of [curve, getLaunchParams({ ...easy, curveStorage: 1n })]) {
  test(`${params.launch ? 'launch' : 'curve'} transfers can confirm in the signed last block, including an account opening`, t => {
    const chain = node(t, params);
    for (const user of [alice, alice, alice, bob]) mine(chain, user);
    const expiry = chain.tip.height + 1;
    const transactions = [];
    for (const recipient of [bob, fresh]) {
      const storage = recipient === fresh ? { storageFee: 43n } : {};
      const ordinary = payment(chain, recipient, storage);
      const expiring = payment(chain, recipient, { ...storage, expiry });
      assert.equal(ordinary[0], recipient === fresh ? 10 : 1);
      assert.equal(expiring[0], recipient === fresh ? 13 : 12);
      assert.ok(!Object.hasOwn(decodeTx(ordinary), 'expiry'));
      assert.equal(expiring.length, ordinary.length + 8);
      assert.equal(decodeTx(expiring).expiry, expiry);
      assert.equal(decodeTx(expiring).memo, 'deadbeef');
      const late = payment(chain, recipient, { ...storage, expiry: expiry - 1 });
      assert.throws(() => chain.addTx(late), /expir/i);
      assert.throws(() => chain.stateRootAfter([...transactions, late], miner.id), /expir/i);
      const cheap = payment(chain, recipient, { ...storage, expiry, fee: BigInt(ordinary.length) });
      assert.throws(() => chain.addTx(cheap), /fee is below/);
      chain.addTx(expiring);
      transactions.push(expiring);
    }
    const before = chain.state.account(id(bob)).hashes;
    const root = chain.stateRootAfter(transactions, miner.id);
    assert.deepEqual(chain.template().txs, transactions);
    mine(chain);
    assert.equal(chain.tip.height, expiry);
    assert.deepEqual(chain.stateRoot, root);
    assert.equal(chain.state.account(id(bob)).hashes, before + 7n);
    assert.equal(chain.state.account(id(fresh)).born, expiry);
    assert.equal(chain.state.account(id(alice)).nonce, 2);
    audit(chain.state);
  });
}

test('the fixed-price chain still accepts an ordinary transfer but rejects both expiring forms', t => {
  const chain = node(t, getParams({ ...easy, rentDivisor: 0 }));
  for (const user of [alice, alice, bob]) mine(chain, user);
  for (const raw of [payment(chain, bob, { expiry: 9 }), payment(chain, fresh, { expiry: 9, storageFee: 43n })]) {
    assert.throws(() => chain.addTx(raw), /transfer expiry is disabled/);
    assert.throws(() => chain.stateRootAfter([raw], miner.id), /transfer expiry is disabled/);
  }
  assert.equal(chain.mempoolBytes, 0);
  chain.addTx(payment(chain, bob));
  mine(chain);
  assert.equal(chain.state.account(id(alice)).nonce, 1);
  audit(chain.state);
});

test('an intervening block evicts an expired transfer and its dependent nonce, preserving independent transfers', t => {
  const local = node(t), peer = node(t);
  for (const user of [alice, alice, alice, bob, bob]) peer.receive(mine(local, user));
  const expiring = payment(local, fresh, { expiry: local.tip.height + 1, storageFee: 43n });
  local.addTx(expiring);
  local.addTx(payment(local, bob));
  const independent = payment(local, alice, {}, bob);
  const keep = local.addTx(independent);
  assert.equal(local.pendingState().account(id(alice)).nonce, 2);
  assert.ok(local.pendingState().accounts.has(id(fresh)));
  local.receive(mine(peer));
  assert.equal(local.mempoolBytes, independent.length);
  assert.deepEqual([...local.mempoolIds], [keep]);
  assert.deepEqual(local.template().txs, [independent]);
  assert.equal(local.pendingState().account(id(alice)).nonce, 0);
  assert.ok(!local.pendingState().accounts.has(id(fresh)));
  assert.throws(() => local.addTx(expiring), /expir/i);
  assert.throws(() => local.stateRootAfter([expiring], miner.id), /expir/i);
  assert.deepEqual(local.stateRoot, peer.stateRoot);
  mine(local);
  audit(local.state);
});

test('a displaced transfer only returns to the mempool if still valid at the new next height', t => {
  for (const deadline of ['past', 'exact', 'omitted']) {
    const local = node(t), fork = node(t);
    for (let i = 0; i < 3; i++) fork.receive(mine(local, alice));
    const height = local.tip.height;
    const terms = deadline === 'omitted' ? {} : { expiry: height + (deadline === 'past' ? 1 : 3) };
    const raw = payment(local, fresh, { ...terms, storageFee: 43n });
    local.addTx(raw);
    mine(local);
    assert.equal(local.state.account(id(fresh)).born, height + 1);
    local.receive(mine(fork, bob));
    local.receive(mine(fork, bob));
    assert.equal(local.tip.hex, fork.tip.hex);
    assert.equal(local.tip.height, height + 2);
    assert.deepEqual(local.stateRoot, fork.stateRoot);
    assert.ok(!local.state.accounts.has(id(fresh)));
    if (deadline === 'past') {
      assert.equal(local.mempoolBytes, 0);
      assert.deepEqual(local.template().txs, []);
      assert.throws(() => local.addTx(raw), /expir/i);
      assert.throws(() => local.stateRootAfter([raw], miner.id), /expir/i);
    } else {
      assert.deepEqual(local.template().txs, [raw]);
      assert.equal(local.pendingState().account(id(fresh)).born, height + 3);
      mine(local);
      assert.equal(local.state.account(id(fresh)).hashes, 7n);
      assert.equal(local.state.account(id(alice)).nonce, 1);
    }
    audit(local.state);
  }
});
