// Wire agreement across the node, browser signer, and receipt verifier.
import test from 'node:test';
import assert from 'node:assert/strict';
import { genesis } from '../src/block.js';
import { keyFromSeed, SEED_BYTES, PUBLIC_KEY_BYTES } from '../src/keys.js';
import { getCurveParams, getParams } from '../src/params.js';
import { displayHash } from '../src/pow.js';
import { signTx, decodeTx, verifyTx, txSize } from '../src/tx.js';
import { MAX_BLOCK_TIME } from '../src/pow.js';
import { MIN_CURVE_BLOCK_BYTES } from '../src/block.js';
import { MAX_U128, toHex } from '../src/util.js';
import * as web from '../web/lib/hashstash.js';
import { signedTransaction, project, receipt } from '../web/lib/transactions.js';
import { makeRequest, readRequest, toBase64Url } from '../web/lib/offline.js';

const key = keyFromSeed(Buffer.alloc(SEED_BYTES, 37));
const browserKey = web.keyFromSeed(new Uint8Array(key.seed));
const local = genesis(getCurveParams()).hash;
const main = genesis(getParams()).hash;
const common = { born: 1, nonce: 2, fee: 320n, memo: 'ab00' };
const swap = { ...common, type: 'swap', side: 'buy', market: 'spot', amount: MAX_U128, minOut: 123n, expiry: 2 ** 32 + 1 };
const conditional = { ...swap, market: 'pass', proposal: 3, key: 'fb'.repeat(32) };
const policy = { lead: 0, window: 3, blocktime: MAX_BLOCK_TIME, blocksize: MIN_CURVE_BLOCK_BYTES,
  fee: MAX_U128 / 283n, backing: 0, miners: 1000000, candidates: 0xffffffff, storage: MAX_U128, reverseHalfLife: 0xffffffff, adjustment: 1, halfLife: 86400, ratio: 999999, premium: 0 };
const proposed = { ...common, type: 'propose', policy, raise: 0n, burn: 0n, backing: 5n, payments: [] };
const prefix = 1 + PUBLIC_KEY_BYTES + 8 + 8 + 16;

function roundTrip(fields, code) {
  const raw = signTx(fields, key, local);
  const hex = toHex(raw);
  assert.equal(raw[0], code);
  assert.equal(web.signTx(fields, browserKey, displayHash(local)), hex);
  assert.equal(txSize(fields), raw.length);
  assert.equal(web.txSize(fields), raw.length);
  const decoded = decodeTx(raw);
  assert.ok(verifyTx(decoded, local));
  assert.equal(verifyTx(decoded, main), false);
  const verified = signedTransaction(hex, displayHash(local), toHex(decoded.id));
  for (const [k, value] of Object.entries(fields)) {
    assert.deepEqual(decoded[k], value, k);
    assert.deepEqual(verified[k], k === 'to' ? web.encodeAddress(value) : value, k);
  }
  assert.throws(() => signedTransaction(hex, displayHash(main)));
  return raw;
}

test('a pending curve claim keeps the same account without any rent projection', () => {
  const account = { exists: true, size: 64, nonce: 4, born: 8, hashes: 0n, stash: 0n, locked: [{ hashes: 500n, stash: 0n }] };
  const status = { rent: { perBlock: 1n, perByte: true } };
  assert.equal(project(account, status, null, []).pending.exists, false);
  const curve = { round: { pass: {}, fail: {} } };
  const holder = { ...account, locked: [{ proposal: 1, passHashes: 500n, failHashes: 0n, passStash: 0n, failStash: 0n }] };
  assert.throws(() => project(holder, { ...status, curve }, { id: 1 }, []), /Missing verified next-block market/);
  const projected = project(holder, { ...status, curve, nextBlock: { curve } }, { id: 1 }, []);
  assert.equal(projected.pending.born, 8);
  assert.equal('rentOwed' in projected.pending, false);
  assert.equal(projected.pending.hashes, 0n);
  assert.deepEqual(projected.pending.locked, holder.locked);
  assert.equal(projected.nextNonce, 4);
});

test('only hashes can be sent, and transfer signatures are bound to the current fee rules', () => {
  const fields = { ...common, type: 'transfer', to: '4f'.repeat(20), amount: MAX_U128 };
  const raw = roundTrip(fields, 1);
  assert.equal(raw.length, 241 + common.memo.length / 2);
  for (const old of [
    Buffer.from('ddc276691009e2afb2c89dbe80df28c5c2072d072d5fcc7726901e3a6adc7280', 'hex').reverse().toString('hex'),
    Buffer.from('186f2653ba3a558b4c54e2abbb6901486b3bb62fa1062ad850ae4f9957e4f053', 'hex').reverse().toString('hex'),
    Buffer.from('5da4a7431226cfcf2f31c796ded3ff5800f2c4f3aafa83a1e678c52ac3cffb28', 'hex').reverse().toString('hex'),
    Buffer.from('77b0053b803a68c822917e2759365905d7839f7cca4e035ed3c5f6241701d1fd', 'hex').reverse().toString('hex'),
    'ac9fa7c4b005f48b5bba25c0126c6b2935d7380e8b24df8352332e0d1408010a',
    '321c21be8ce33389a469924ff3003c604c3e93e815f81691a3f80666c2117322',
    'ca18f581343233a3a0fb631830ce4a91104ef853a7c9ab85bd33e0a2092dd3d3',
    '61e51014f5463dc009087592b47952453d6847a8fb914ed2963518acc9443455',
    'ddc972eceea186c42b0f60e3efdfeb185c97b8c4424221cbf901549142aca9b9',
  ]) {
    const previous = signTx(fields, key, Buffer.from(old, 'hex'));
    assert.equal(verifyTx(decodeTx(previous), local), false);
    assert.throws(() => signedTransaction(toHex(previous), displayHash(local)));
  }
  for (const bad of [{ asset: 'stash' }, { type: 'transferStash' }]) {
    assert.throws(() => signTx({ ...fields, ...bad }, key, local));
    assert.throws(() => web.signTx({ ...fields, ...bad }, browserKey, displayHash(local)));
  }
  const unknown = Buffer.from(raw);
  unknown[0] = 14;
  assert.throws(() => decodeTx(unknown), /unknown transaction/);
  assert.throws(() => signedTransaction(toHex(unknown), displayHash(local)));
});

test('the transfer deadline is signed after the amount, with or without storage', () => {
  const base = { ...common, type: 'transfer', to: '51'.repeat(20), amount: 7n };
  for (const [fields, code] of [[base, 12], [{ ...base, storageFee: 3n }, 13]]) {
    const offset = prefix + (fields.storageFee ? 16 : 0) + 20 + 16;
    for (const expiry of [1, 2 ** 32 + 1, Number.MAX_SAFE_INTEGER]) {
      const raw = roundTrip({ ...fields, expiry }, code);
      assert.equal(raw.length, txSize(fields) + 8);
      assert.equal(raw.readBigUInt64LE(offset), BigInt(expiry));
      const changed = Buffer.from(raw);
      changed.writeBigUInt64LE(2n, offset);
      assert.equal(verifyTx(decodeTx(changed), local), false);
      assert.throws(() => signedTransaction(toHex(changed), displayHash(local)));
      for (const n of [0n, 2n ** 53n]) {
        changed.writeBigUInt64LE(n, offset);
        assert.throws(() => decodeTx(changed), /expiry|too large/);
        assert.throws(() => signedTransaction(toHex(changed), displayHash(local)), /expiry/);
      }
    }
  }
  for (const expiry of [null, undefined, 0, -1, '1', 1n, 0.5, NaN, Infinity, 2 ** 53]) {
    assert.throws(() => txSize({ ...base, expiry }), /expiry/);
    assert.throws(() => web.txSize({ ...base, expiry }), /expiry/);
  }
  for (const type of ['setmemo', 'buyback', 'back', 'propose']) {
    assert.throws(() => txSize({ ...common, type, expiry: 1 }), /expiry/);
    assert.throws(() => web.txSize({ ...common, type, expiry: 1 }), /expiry/);
  }
  assert.throws(() => makeRequest({ ...base, expiry: 1 }), /curve wallet/);
  const body = { tx: { type: 'transfer', expiry: 1 } };
  assert.throws(() => readRequest('hashstash:tx:' + toBase64Url(JSON.stringify(body))), /curve wallet/);
});

test('a receipt checks the transfer deadline against its inclusion block even far past expiry', () => {
  const raw = roundTrip({ ...common, type: 'transfer', to: '51'.repeat(20), amount: 7n, expiry: 15 }, 12);
  const id = decodeTx(raw).id;
  const sibling = Buffer.alloc(32);
  const header = Buffer.alloc(80);
  header.set(web.sha256d(Buffer.concat([sibling, id])), 36);
  const blockHash = web.toHex(web.sha256d(header).reverse());
  const chain = { hashAt: height => height === 100 ? 'tip' : blockHash };
  const tip = { hash: 'tip', height: 100, chainId: displayHash(local) };
  const proof = { blockHash, header: toHex(header), index: 1, branch: [toHex(sibling)], txHex: toHex(raw) };
  const check = height => receipt({ ...proof, height }, toHex(id), chain, tip);
  assert.equal(check(15).tx.expiry, 15);
  assert.throws(() => check(16), /after expiry/);
});

test('only positive storage charges extend a transfer or memo and the signature covers the exact amount', () => {
  for (const [fields, code] of [[{ type: 'transfer', amount: 13n, to: '4a'.repeat(20) }, 10], [{ type: 'setmemo' }, 11]]) {
    const base = { ...common, ...fields };
    const bytes = roundTrip({ ...base, storageFee: MAX_U128 }, code);
    assert.equal(bytes.length, txSize(base) + 16);
    for (const storageFee of [0n, -1n, 1, MAX_U128 + 1n]) {
      assert.throws(() => txSize({ ...base, storageFee }));
      assert.throws(() => web.txSize({ ...base, storageFee }));
    }
    bytes[prefix] ^= 1;
    assert.equal(verifyTx(decodeTx(bytes), local), false);
    assert.throws(() => signedTransaction(toHex(bytes), displayHash(local)));
    bytes.fill(0, prefix, prefix + 16);
    assert.throws(() => decodeTx(bytes), /zero storage/);
    assert.throws(() => signedTransaction(toHex(bytes), displayHash(local)));
  }
  assert.throws(() => txSize({ ...swap, storageFee: 5n }));
});

test('curve swaps commit to direction, book, limits, expiry and exact proposal where applicable', () => {
  for (const side of ['buy', 'sell']) {
    for (const market of ['spot', 'both', 'pass', 'fail']) {
      const raw = roundTrip({ ...(market === 'spot' ? swap : conditional), side, market }, 8);
      assert.equal(raw[prefix], side === 'buy' ? 0 : 1);
      assert.equal(raw[prefix + 1], ['spot', 'both', 'pass', 'fail'].indexOf(market));
    }
  }
  assert.equal(txSize(conditional) - txSize(swap), 4 + 32);
});

test('curve policy has fixed field order and distinguishes zero from absent and from legacy', () => {
  const raw = roundTrip(proposed, 9);
  const reverseOrder = Object.fromEntries(Object.entries(policy).reverse());
  assert.deepEqual(signTx({ ...proposed, policy: reverseOrder }, key, local), raw);
  assert.equal(raw.readUInt16LE(prefix + 2 * 16 + 1), 0x3fff);
  assert.equal(Object.hasOwn(decodeTx(raw), 'steps'), false);
  for (const [name, value] of Object.entries(policy)) roundTrip({ ...proposed, policy: { [name]: value } }, 9);
  const payment = { ...proposed, raise: 12n, burn: 2n, payments: [{ to: toHex(key.id), amount: 10n }] };
  const { policy: ignored, ...legacy } = payment;
  const plain = roundTrip({ ...payment, policy: {} }, 9);
  const zero = roundTrip({ ...payment, policy: { storage: 0n, reverseHalfLife: 0, premium: 0 } }, 9);
  assert.equal(zero.length, plain.length + 24);
  const fixed = roundTrip({ ...legacy, mint: 10n, steps: [] }, 2);
  assert.equal(fixed.length, plain.length + 31);
});

test('the signed instructions alone define the curve total, including a burn and multiple recipients', () => {
  const { raise, ...fields } = proposed;
  const pay = { ...fields, payments: [{ to: '47'.repeat(20), amount: 40n }, { to: '23'.repeat(20), amount: 10n }], burn: 3n };
  const raw = roundTrip(pay, 9);
  assert.equal(decodeTx(raw).raise, 53n);
  assert.equal(signedTransaction(toHex(raw), displayHash(local)).raise, 53n);
  assert.deepEqual(signTx({ ...pay, raise: 53n }, key, local), raw);
  assert.equal(txSize({ ...pay, policy: {}, memo: null, payments: [pay.payments[0]] }), 276);
  for (const invalid of [{ ...pay, raise: 52n }, { ...pay, burn: MAX_U128 }]) {
    assert.throws(() => txSize(invalid), /raise|amount range/);
    assert.throws(() => web.txSize(invalid), /raise|amount range/);
  }
  // The total can overflow even when every individual amount still fits.
  const overflow = Buffer.from(raw);
  overflow.fill(255, prefix, prefix + 16);
  assert.throws(() => decodeTx(overflow), /amount range/);
  assert.throws(() => signedTransaction(toHex(overflow), displayHash(local)), /amount range/);
});

test('the largest fee rate still fits the mandatory conditional trade and a fee-change proposal', () => {
  const size = BigInt(txSize({ ...conditional, memo: null }));
  assert.equal(policy.fee, MAX_U128 / size);
  const change = { ...proposed, memo: null, policy: { fee: 0n } };
  assert.ok(policy.fee * BigInt(txSize(change)) <= MAX_U128);
  const invalid = { ...proposed, policy: { fee: policy.fee + 1n } };
  assert.throws(() => txSize(invalid), /governance trade/);
  assert.throws(() => web.txSize(invalid), /governance trade/);
  assert.throws(() => getCurveParams({ minFee: invalid.policy.fee }));
});

test('malformed swap bindings, noncanonical policy and unknown mask bits are rejected', () => {
  for (const fields of [
    { ...swap, market: 'fail' }, { ...swap, proposal: 1 }, { ...swap, key: null }, { ...swap, side: 'bid' },
    { ...swap, market: 'any' }, { ...conditional, proposal: 0 }, { ...conditional, key: 'ba' },
    { ...swap, expiry: 1.5 }, { ...swap, minOut: -1n }, { ...swap, policy: {} },
    { ...proposed, steps: [{ param: 'rent', direction: 'up' }] },
    { ...proposed, steps: [{ param: 'fee', direction: 'halve' }] },
    { ...proposed, steps: [{ param: 'stash', direction: 'up' }] }, { ...proposed, mint: 1n },
    ...[null, [], { other: 1 }, { premium: -1 }, { ratio: 0 }, { ratio: 1_000_000 }, { adjustment: 0 },
      { lead: -1 }, { backing: -2 }, { window: 0 }, { candidates: 0 }, { miners: 1000001 }, { blocktime: 0 },
      { blocktime: MAX_BLOCK_TIME + 1 }, { blocksize: MIN_CURVE_BLOCK_BYTES - 1 }, { blocksize: 2 ** 32 },
      { fee: MAX_U128 + 1n }, { fee: -1n }, { storage: MAX_U128 + 1n }, { release: 86400 }, { halfLife: 0 }, { halfLife: 2 ** 32 }, { reverse: 0n },
      { reverseHalfLife: -1 }, { reverseHalfLife: 0n }, { reverseHalfLife: 2 ** 32 }].map((policy) => ({ ...proposed, policy })),
  ]) {
    assert.throws(() => txSize(fields));
    assert.throws(() => web.txSize(fields));
  }
  for (const [fields, offset, value] of [[swap, prefix, 2], [swap, prefix + 1, 4],
    [proposed, prefix + 34, 127], [proposed, prefix + 32, 255], [conditional, prefix + 42, 0]]) {
    const raw = signTx(fields, key, local);
    raw[offset] = value;
    assert.throws(() => decodeTx(raw));
    assert.throws(() => signedTransaction(toHex(raw), displayHash(local)));
  }
});
