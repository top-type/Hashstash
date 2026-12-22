// The library a web page signs with (web/lib/hashstash.js), held against the node's own
// code: the same hashes, keys, signatures, addresses and transaction bytes for the same
// input, and the same refusals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import * as web from '../web/lib/hashstash.js';
import { LightWallet } from '../web/lib/light.js';
import { reviewCost } from '../web/lib/review.js';
import { keyFromPassphrase, makeRequest, readRequest, describeRequest, signRequest, readAnswer } from '../web/lib/offline.js';
import { ED448_VECTORS } from '../test-support/ed448-vectors.js';
import * as reference from '../test-support/ed448-reference.js';
import { scaled } from '../test-support/scaled.js';
import { startNode } from '../src/node.js';
import { mineBlock } from '../src/mining.js';
import { displayHash } from '../src/pow.js';
import { keyFromSeed, seedFromPassphrase, signMessage, verifyMessage, encodeAddress, decodeAddress, SEED_BYTES, PUBLIC_KEY_BYTES, SIGNATURE_BYTES } from '../src/keys.js';
import { bech32Encode, convertBits } from '../src/bech32.js';
import { signTx, decodeTx, verifyTx, txSize } from '../src/tx.js';
import { sha256d, toHex, fromHex, parseAmount, exa, exaShort, human, toJson, MAX_U128 } from '../src/util.js';

const SOURCE = fs.readFileSync(new URL('../web/lib/hashstash.js', import.meta.url), 'utf8');

/** What a page holds: plain bytes, not a Node Buffer. */
const plain = (buffer) => new Uint8Array(buffer);
const random = (n) => plain(crypto.randomBytes(n));
const hex = (bytes) => Buffer.from(bytes).toString('hex');

/** The same value, or the same refusal in the same words. */
function sameOutcome(mine, theirs, what) {
  let expected;
  try {
    expected = { value: theirs() };
  } catch (e) {
    expected = { error: e };
  }
  if (expected.error) assert.throws(mine, { name: expected.error.name, message: expected.error.message }, what);
  else assert.deepEqual(mine(), expected.value, what);
}

/** The node's code refuses this, and the library must refuse it in the same words. */
function sameRefusal(mine, theirs, what) {
  assert.throws(theirs, undefined, `the node's own code was expected to refuse ${what}`);
  sameOutcome(mine, theirs, what);
}

// The chain id as GET /status shows it, and as the node holds it: the CLI turns one into
// the other with Buffer.from(status.chainId, 'hex').reverse().
const CHAIN_ID = crypto.randomBytes(32).toString('hex');
const chainIdOfNode = Buffer.from(CHAIN_ID, 'hex').reverse();

const ALICE = '00112233445566778899aabbccddeeff00112233';
const BOB = 'ffeeddccbbaa99887766554433221100ffeeddcc';
const CAROL = '0000000000000000000000000000000000000000';
const PROPOSAL_KEY = '5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b';
const WORDS = Buffer.from('for the coffee, thank you').toString('hex');
const TRANSACTIONS = {
  transfer: { type: 'transfer', to: ALICE, amount: 1500000n },
  'transfer with a memo of words': { type: 'transfer', to: ALICE, amount: 1500000n, memo: WORDS },
  'propose with payments and steps': {
    type: 'propose',
    raise: 1000n,
    mint: 250n,
    burn: 100n,
    backing: 64n,
    payments: [
      { to: ALICE, amount: 600n },
      { to: BOB, amount: 299n },
      { to: CAROL, amount: 1n },
    ],
    steps: [
      { param: 'rent', direction: 'halve' },
      { param: 'miners', direction: 'up' },
      { param: 'window', direction: 'up' },
      { param: 'blocktime', direction: 'halve' },
      { param: 'blocksize', direction: 'up' },
      { param: 'candidates', direction: 'halve' },
      { param: 'stash', direction: 'halve' },
    ],
  },
  'propose that only burns, steps left out': { type: 'propose', raise: 5n, mint: 1n, burn: 5n, backing: 1n, payments: [] },
  'propose with a memo': { type: 'propose', raise: 5n, mint: 1n, burn: 5n, backing: 1n, payments: [], memo: 'ab'.repeat(32) },
  back: { type: 'back', proposal: 7, key: PROPOSAL_KEY, amount: 4096n },
  'back with a memo of one byte': { type: 'back', proposal: 7, key: PROPOSAL_KEY, amount: 4096n, memo: '00' },
  bid: { type: 'bid', proposal: 7, key: PROPOSAL_KEY, auction: 'mint', stash: 33n },
  'bid with a memo of 252 bytes, the longest whose length takes one byte': { type: 'bid', proposal: 7, key: PROPOSAL_KEY, auction: 'mint', stash: 33n, memo: 'e1'.repeat(252) },
  'bid with a memo of 253 bytes': { type: 'bid', proposal: 7, key: PROPOSAL_KEY, auction: 'mint', stash: 33n, memo: 'e2'.repeat(253) },
  offer: { type: 'offer', proposal: 0xffffffff, key: PROPOSAL_KEY, auction: 'nonmint', stash: MAX_U128 },
  'offer with a memo of 65,535 bytes': { type: 'offer', proposal: 1, key: PROPOSAL_KEY, auction: 'nonmint', stash: 1n, memo: 'e3'.repeat(65_535) },
  'offer with a memo of 65,536 bytes': { type: 'offer', proposal: 1, key: PROPOSAL_KEY, auction: 'nonmint', stash: 1n, memo: 'e4'.repeat(65_536) },
  'buyback without a memo': { type: 'buyback', amount: 10n },
  'buyback with the memo given as null': { type: 'buyback', amount: 10n, memo: null },
  'buyback with a memo': { type: 'buyback', amount: 10n, memo: 'c0ffee' },
  'set an account memo': { type: 'setmemo', memo: 'ab'.repeat(257) },
  'clear the account memo': { type: 'setmemo', memo: null },
};
const HEADERS = [
  { nonce: 3, born: 12, fee: 77n },
  { nonce: 0, born: 0, fee: 0n },
  { nonce: Number.MAX_SAFE_INTEGER, born: Number.MAX_SAFE_INTEGER, fee: MAX_U128 },
];

test('the library offers exactly what a page needs', () => {
  assert.deepEqual(
    Object.keys(web).sort(),
    ['PUBLIC_KEY_BYTES', 'SEED_BYTES', 'SIGNATURE_BYTES', 'decodeAddress', 'encodeAddress', 'exa', 'exaShort', 'fromHex', 'generateSeed', 'human', 'keyFromSeed', 'parseAmount', 'proposalTerms', 'senderOf', 'sha256', 'sha256d', 'shake256', 'sign', 'signTx', 'toHex', 'txId', 'txSize', 'verify'],
  );
  assert.deepEqual([web.SEED_BYTES, web.PUBLIC_KEY_BYTES, web.SIGNATURE_BYTES], [SEED_BYTES, PUBLIC_KEY_BYTES, SIGNATURE_BYTES]);
  assert.deepEqual([web.SEED_BYTES, web.PUBLIC_KEY_BYTES, web.SIGNATURE_BYTES], [57, 57, 114]);
});

test('it runs on the language alone: no Node, no Buffer, no crypto.subtle', () => {
  const code = SOURCE.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(code, /\b(import|require|Buffer|process|subtle|TextEncoder|TextDecoder|atob|btoa|console)\b/);

  // Load it where nothing but the language exists, plus whatever `globals` holds. A page
  // has all of that and more, so what works here works there.
  const bare = (globals) => vm.runInNewContext(`(() => { 'use strict';\n${SOURCE.replace(/^export /gm, '')}\nreturn { ${Object.keys(web).join(', ')} };\n})()`, globals);
  let asked = 0;
  const getRandomValues = (array) => {
    asked += 1;
    array.set(crypto.randomBytes(array.length));
    return array;
  };
  const lib = bare({ crypto: { getRandomValues } });

  const seed = lib.generateSeed();
  assert.equal(seed.length, 57);
  assert.equal(asked, 1);
  const seedHex = lib.toHex(seed);
  const key = lib.keyFromSeed(seedHex);
  const theirs = keyFromSeed(Buffer.from(seedHex, 'hex'));
  assert.equal(lib.toHex(key.publicKey), toHex(theirs.publicKey));
  assert.equal(key.id, toHex(theirs.id));
  assert.equal(lib.encodeAddress(key.id), encodeAddress('hash', theirs.id));
  assert.equal(lib.decodeAddress(encodeAddress('hash', theirs.id)), key.id);

  const message = crypto.randomBytes(300);
  const signature = lib.sign(key, lib.fromHex(hex(message)));
  assert.equal(lib.toHex(signature), toHex(signMessage(theirs, message)));
  assert.equal(lib.verify(key.publicKey, lib.fromHex(hex(message)), signature), true);
  assert.equal(lib.verify(key.publicKey, lib.fromHex(hex(message) + '00'), signature), false);
  for (const name of ['sha256', 'sha256d']) {
    assert.equal(lib.toHex(lib[name](lib.fromHex(hex(message)))), web.toHex(web[name](plain(message))), name);
  }
  assert.equal(lib.toHex(lib.shake256(lib.fromHex(hex(message)), 57)), crypto.createHash('shake256', { outputLength: 57 }).update(message).digest('hex'));
  for (const [name, body] of Object.entries(TRANSACTIONS)) {
    if ((body.memo ?? '').length > 1000) continue; // the long ones are signed side by side below; once is enough for them
    const fields = { ...HEADERS[0], ...body };
    const signed = lib.signTx(fields, key, CHAIN_ID);
    assert.equal(signed, toHex(signTx(fields, theirs, chainIdOfNode)), name);
    assert.equal(lib.txId(signed), toHex(sha256d(fromHex(signed))), name);
    assert.equal(lib.txSize(body), signed.length / 2, name);
  }
  assert.equal(lib.parseAmount('1.5'), 1500000000000000000n);
  assert.equal(lib.exa(1500000000000000000n), '1.5');
  assert.equal(lib.exaShort(6046130473192248n), '0.006046');
  assert.equal(lib.human(4295032833n), '4.295G');

  // With no source of random numbers there is no new seed, and everything else still works.
  const without = bare({});
  assert.throws(() => without.generateSeed(), /getRandomValues/);
  const fields = { ...HEADERS[0], ...TRANSACTIONS.transfer };
  assert.equal(without.signTx(fields, without.keyFromSeed(seedHex), CHAIN_ID), toHex(signTx(fields, theirs, chainIdOfNode)));
});

test('SHA-256 and SHAKE256 give what node:crypto gives', () => {
  // The standards' own examples first, so the comparison does not rest on node:crypto alone.
  const abc = plain(Buffer.from('abc'));
  assert.equal(web.toHex(web.sha256(abc)), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(
    web.toHex(web.shake256(abc, 64)),
    '483366601360a8771c6863080cc4114d8db44530f8f1e1ee4f94ea37e78b5739d5a15bef186a5386c75744c0527e1faa9f8726e462a12a4feb06bd8801e751e4',
  );
  assert.equal(
    web.toHex(web.shake256(new Uint8Array(0), 64)),
    '46b9dd2b0ba88d13233b3feb743eeb243fcd52ea62b81b82b50c27646ed5762fd75dc4ddd8c0f200cb05019d67b592f6fc821c49479ab48640292eacb3b7c4be',
  );
  const shake = (input, length) => crypto.createHash('shake256', { outputLength: length }).update(input).digest('hex');

  const inputs = [0, 1, 55, 56, 63, 64, 65, 111, 112, 127, 128, 129, 1000].map((n) => random(n));
  for (let n = 0; n <= 280; n++) inputs.push(random(n)); // every length across the block edges of both hashes: 64 bytes for one, 136 for the other
  for (let i = 0; i < 100; i++) inputs.push(random(crypto.randomInt(5000)));
  inputs.push(random(70000));
  inputs.push(random(300).subarray(7, 207)); // a window into a larger buffer
  inputs.push(crypto.randomBytes(200)); // a Buffer is bytes too
  for (const input of inputs) {
    const what = `of ${input.length} bytes${input.length <= 300 ? `: ${hex(input)}` : ''}`;
    const digest = web.sha256(input);
    assert.equal(digest.constructor, Uint8Array);
    assert.equal(digest.length, 32);
    assert.equal(web.toHex(digest), crypto.createHash('sha256').update(input).digest('hex'), `sha256 ${what}`);
    assert.equal(web.toHex(web.sha256d(input)), toHex(sha256d(input)), `sha256d ${what}`);
    // SHAKE256 gives as many bytes as are asked for: the lengths the keys use, and some around its block of 136.
    for (const length of [57, 114, input.length % 3 === 0 ? 1 : input.length % 3 === 1 ? 136 : 137]) {
      const out = web.shake256(input, length);
      assert.equal(out.constructor, Uint8Array);
      assert.equal(out.length, length);
      assert.equal(web.toHex(out), shake(input, length), `shake256 ${what}, ${length} bytes out`);
    }
  }
  // Asking for more only adds to what asking for less gives.
  const long = web.shake256(abc, 1000);
  assert.equal(web.toHex(long), shake(abc, 1000));
  for (const length of [0, 1, 135, 136, 137, 272, 273, 999]) assert.equal(web.toHex(web.shake256(abc, length)), web.toHex(long.subarray(0, length)), `${length} bytes`);
  for (const notBytes of ['abc', [1, 2, 3], 5, null, undefined, new Uint16Array(4)]) {
    for (const name of ['sha256', 'sha256d']) assert.throws(() => web[name](notBytes), TypeError);
    assert.throws(() => web.shake256(notBytes, 57), TypeError);
  }
});

test('hex goes in and out as in the node', () => {
  for (let i = 0; i < 50; i++) {
    const bytes = crypto.randomBytes(crypto.randomInt(80));
    assert.equal(web.toHex(plain(bytes)), toHex(bytes));
    assert.deepEqual(web.fromHex(toHex(bytes)), plain(bytes));
    assert.deepEqual(web.fromHex(toHex(bytes).toUpperCase(), bytes.length), plain(bytes));
  }
  assert.equal(web.fromHex('00ff').constructor, Uint8Array);
  const texts = ['', '00', 'abcdef', 'ABCDEF', 'AbCd01', 'abc', 'zz', '0x12', ' 12', '12 ', '12\n', '1２', 12, null, undefined, ['12']];
  for (const text of texts) sameOutcome(() => hex(web.fromHex(text)), () => hex(fromHex(text)), `fromHex(${JSON.stringify(text)})`);
  for (const [text, size] of [['0011', 2], ['0011', 3], ['', 0], ['', 1], ['00'.repeat(33), 32], ['zz', 1]]) {
    sameOutcome(() => hex(web.fromHex(text, size)), () => hex(fromHex(text, size)), `fromHex(${JSON.stringify(text)}, ${size})`);
  }
  assert.throws(() => web.toHex('00ff'), TypeError);
});

test('Ed448 keys and signatures match the test vectors of RFC 8032', () => {
  for (const { name, secret, publicKey, message, signature } of ED448_VECTORS) {
    for (const given of [secret, web.fromHex(secret)]) {
      const key = web.keyFromSeed(given);
      assert.equal(web.toHex(key.seed), secret, name);
      assert.equal(web.toHex(key.publicKey), publicKey, name);
      assert.equal(web.toHex(web.sign(key, web.fromHex(message))), signature, name);
    }
    assert.equal(web.verify(web.fromHex(publicKey), web.fromHex(message), web.fromHex(signature)), true, name);
    assert.equal(web.verify(web.fromHex(publicKey), web.fromHex(`${message}00`), web.fromHex(signature)), false, name);
    // The node's own code agrees that these are the vectors.
    const theirs = keyFromSeed(Buffer.from(secret, 'hex'));
    assert.equal(toHex(theirs.publicKey), publicKey, name);
    assert.equal(toHex(signMessage(theirs, Buffer.from(message, 'hex'))), signature, name);
  }
});

test('a passphrase gives the same key in the page, in the cold wallet and in the node', () => {
  for (const phrase of ['preview', 'correct horse battery staple', ' spaces count ', 'café', 'café', '\u{1f511} key', 'x'.repeat(500)]) {
    const theirs = keyFromSeed(seedFromPassphrase(phrase));
    // The cold wallet: SHAKE256 of the passphrase as UTF-8, 57 bytes, as the key's seed.
    const cold = keyFromPassphrase(phrase);
    const seed = web.shake256(new TextEncoder().encode(phrase), 57);
    assert.equal(web.toHex(seed), toHex(seedFromPassphrase(phrase)), phrase);
    assert.equal(web.toHex(cold.seed), web.toHex(seed), phrase);
    assert.equal(web.toHex(cold.publicKey), toHex(theirs.publicKey), phrase);
    assert.equal(cold.id, toHex(theirs.id), phrase);
    assert.equal(web.encodeAddress(cold.id), encodeAddress('hash', theirs.id), phrase);
  }
  assert.throws(() => keyFromPassphrase(''), /passphrase/);
});

test("keys and signatures are the node's, for random seeds and messages", () => {
  for (let round = 0; round < 48; round++) {
    const seed = crypto.randomBytes(57);
    const message = crypto.randomBytes(round < 3 ? round : crypto.randomInt(400));
    const what = `seed ${hex(seed)}, message ${hex(message)}`;
    const theirs = keyFromSeed(seed);
    const mine = web.keyFromSeed(round % 2 ? plain(seed) : hex(seed));
    assert.deepEqual(Object.keys(mine), ['seed', 'publicKey', 'id'], what);
    assert.equal(mine.seed.constructor, Uint8Array);
    assert.equal(mine.publicKey.constructor, Uint8Array);
    assert.equal(web.toHex(mine.seed), hex(seed), what);
    assert.equal(web.toHex(mine.publicKey), toHex(theirs.publicKey), what);
    assert.equal(mine.publicKey.length, 57);
    assert.equal(mine.id, toHex(theirs.id), what);

    const signature = web.sign(mine, plain(message));
    const theirSignature = signMessage(theirs, message);
    assert.equal(signature.constructor, Uint8Array);
    assert.equal(signature.length, 114);
    assert.equal(web.toHex(signature), toHex(theirSignature), what);
    // Each side takes the other's signature.
    assert.equal(verifyMessage(theirs.publicKey, message, Buffer.from(signature)), true, what);
    assert.equal(web.verify(mine.publicKey, plain(message), plain(theirSignature)), true, what);

    // One flipped bit anywhere, and neither side takes it.
    const good = { publicKey: mine.publicKey, message: plain(message), signature };
    const flips = [
      ['publicKey', crypto.randomInt(456)],
      ['signature', crypto.randomInt(456)], // in R
      ['signature', 456 + crypto.randomInt(456)], // in S
    ];
    if (message.length > 0) flips.push(['message', crypto.randomInt(message.length * 8)]);
    for (const [part, bit] of flips) {
      const bad = { ...good, [part]: plain(good[part]) };
      bad[part][bit >> 3] ^= 1 << (bit & 7);
      const flipped = `${what}, bit ${bit} of the ${part} flipped`;
      assert.equal(web.verify(bad.publicKey, bad.message, bad.signature), false, flipped);
      assert.equal(verifyMessage(Buffer.from(bad.publicKey), Buffer.from(bad.message), Buffer.from(bad.signature)), false, flipped);
    }
  }
});

test('a key is its seed: the library keeps its own copy, and signs from the seed alone', () => {
  const seed = random(57);
  const key = web.keyFromSeed(seed);
  const expected = web.toHex(web.sign(key, plain(Buffer.from('message'))));
  seed.fill(0);
  assert.equal(web.toHex(web.sign(key, plain(Buffer.from('message')))), expected);
  // A wrong public key next to the seed does not get into the signature, where it would give the secret away.
  const other = web.keyFromSeed(random(57));
  assert.equal(web.toHex(web.sign({ ...key, publicKey: other.publicKey }, plain(Buffer.from('message')))), expected);

  for (const bad of [random(56), random(58), random(32), new Uint8Array(0), [...random(57)], null, undefined, 7]) {
    sameRefusal(() => web.keyFromSeed(bad), () => keyFromSeed(bad), 'a seed that is not 57 bytes');
    assert.throws(() => web.sign({ ...key, seed: bad }, random(5)), { message: 'a key seed is 57 bytes' });
  }
  // As hex, a seed is read the way the CLI reads the wallet file.
  for (const bad of ['', 'abc', 'zz'.repeat(57), '00'.repeat(56), '00'.repeat(58), '00'.repeat(32)]) {
    sameRefusal(() => web.keyFromSeed(bad), () => keyFromSeed(fromHex(bad, 57)), `the seed "${bad}"`);
  }
  assert.throws(() => web.sign(key, 'message'), TypeError);
  for (const size of [0, 32, 56, 58]) assert.equal(web.verify(random(size), random(5), random(114)), false);
  for (const size of [0, 64, 113, 115]) assert.equal(web.verify(key.publicKey, random(5), random(size)), false);
  assert.equal(web.verify(hex(key.publicKey), random(5), random(114)), false);
  assert.equal(web.verify(key.publicKey, 'message', random(114)), false);
  assert.equal(web.generateSeed().length, 57);
  assert.notEqual(web.toHex(web.generateSeed()), web.toHex(web.generateSeed()));
});

// Signatures nobody honest makes. The node reads a public key A and a point R in their
// one spelling only, turns down either if it is one of the curve's four points of small
// order, asks for an s below the order of the group, and then holds the signature to
// s*B = R + k*A up to a point of small order: both sides are taken four times before they
// are compared, which is how OpenSSL checks Ed448. The library has to give the same
// answer. The edge cases are built with the tests' own slow reckoning of the curve
// (test-support/ed448-reference.js), not with either of the two being compared. Should
// this test fail under another Node.js, then the node itself judges such signatures
// differently there, and that concerns every node on the network before it concerns this library.
const { P, L, NOTHING, ORDER_TWO, ORDER_FOUR, ORDER_FOUR_TOO, BASE: BASE_POINT } = reference;
const le57 = (n) => reference.toLE(n, 57);
const marked = (bytes) => {
  const copy = Buffer.from(bytes);
  copy[56] |= 0x80;
  return copy;
};

test('the library and the node agree about signatures nobody honest makes', () => {
  const both = (publicKey, message, signature, what) => {
    const node = verifyMessage(Buffer.from(publicKey), Buffer.from(message), Buffer.from(signature));
    assert.equal(web.verify(plain(publicKey), plain(message), plain(signature)), node, `${what}: the node (Node.js ${process.version}) says ${node}`);
    return node;
  };

  // A small-order point as public key, in every spelling. With R = s*B the equation holds
  // whenever k times the point is nothing, which takes no secret at all: such a key signs
  // for nobody. Each is tried until the hash comes out that way, and still neither takes it.
  const s = 0x1234567890abcdefn;
  const sB = reference.encode(reference.times(s, BASE_POINT));
  for (const [order, y] of [[1n, 1n], [2n, P - 1n], [4n, 0n], [1n, P + 1n], [2n, 2n * P - 1n], [4n, P], [4n, 2n * P]]) {
    for (const publicKey of [le57(y), marked(le57(y))]) {
      let message;
      do message = crypto.randomBytes(16);
      while (reference.challenge(sB, publicKey, message) % order !== 0n);
      const what = `public key ${hex(publicKey)} of order ${order}, message ${hex(message)}`;
      const forged = Buffer.concat([sB, le57(s)]);
      assert.equal(reference.holds(publicKey, message, forged, { exact: true }), true, `${what}: the equation itself holds`);
      assert.equal(both(publicKey, message, forged, what), false, what);
    }
  }

  // An honest key, and R a point of small order: then s = k * secret fits the equation, or fits it up to that point.
  for (const point of [NOTHING, ORDER_TWO, ORDER_FOUR, ORDER_FOUR_TOO]) {
    const seed = crypto.randomBytes(57);
    const { secret } = reference.expand(seed);
    const publicKey = keyFromSeed(seed).publicKey;
    const R = reference.encode(point);
    const message = crypto.randomBytes(16);
    const signature = Buffer.concat([R, le57((reference.challenge(R, publicKey, message) * secret) % L)]);
    assert.equal(reference.holds(publicKey, message, signature), true);
    assert.equal(both(publicKey, message, signature, `R of small order ${hex(R)}`), false);
  }

  // A key with a point of small order added to it is taken, and so is such an R: that is
  // the rule, both sides taken four times. Neither can be made by signing honestly.
  let apart = 0;
  for (const part of [ORDER_TWO, ORDER_FOUR, ORDER_FOUR_TOO]) {
    for (const where of ['keyPart', 'rPart']) {
      const seed = crypto.randomBytes(57);
      const message = crypto.randomBytes(24);
      const { publicKey, signature } = reference.signWithParts(seed, message, { [where]: part });
      const what = `${where} ${hex(reference.encode(part))}, seed ${hex(seed)}, message ${hex(message)}`;
      if (!reference.holds(publicKey, message, signature, { exact: true })) apart += 1;
      assert.equal(both(publicKey, message, signature, what), true, what);
      // And not for another message.
      assert.equal(both(publicKey, crypto.randomBytes(24), signature, `${what}, another message`), false);
    }
  }
  assert.ok(apart >= 3, `only ${apart} of 6 cases held up to a point of small order and not exactly`);

  for (let round = 0; round < 6; round++) {
    const key = keyFromSeed(crypto.randomBytes(57));
    const message = crypto.randomBytes(40);
    const signature = signMessage(key, message);
    const what = `seed ${hex(key.seed)}, message ${hex(message)}`;
    assert.equal(both(key.publicKey, message, signature, what), true, what);
    // s must be below the size of the group: s + L gives the same point, and is not taken.
    const sOf = reference.fromLE(signature.subarray(57));
    for (const more of [sOf + L, sOf + 2n * L, sOf + 3n * L, sOf + 1000n * L]) {
      assert.equal(both(key.publicKey, message, Buffer.concat([signature.subarray(0, 57), le57(more)]), `s + ${(more - sOf) / L} * L, ${what}`), false);
    }
    // Any other spelling of the key, of R or of s is not taken: a bit set in the last byte beside the sign of x.
    for (const [at, bit] of [[56, 0x01], [56, 0x40], [113, 0x01], [113, 0x40], [113, 0x80]]) {
      const bent = Buffer.from(signature);
      bent[at] |= bit;
      assert.equal(both(key.publicKey, message, bent, `bit ${bit} set in byte ${at} of the signature, ${what}`), false);
    }
    for (const bit of [0x01, 0x40]) {
      const bent = Buffer.from(key.publicKey);
      bent[56] |= bit;
      assert.equal(both(bent, message, signature, `bit ${bit} set in the last byte of the key, ${what}`), false);
    }
    // The other sign of x is another key and another R.
    const flipped = Buffer.from(key.publicKey);
    flipped[56] ^= 0x80;
    assert.equal(both(flipped, message, signature, `the key with the other sign, ${what}`), false);
    const flippedR = Buffer.from(signature);
    flippedR[56] ^= 0x80;
    assert.equal(both(key.publicKey, message, flippedR, `R with the other sign, ${what}`), false);
  }

  // A y at or above the prime spells a point a second time. Whatever is signed for it is not taken.
  for (let y = 2n; y < 12n; y++) {
    const key = keyFromSeed(crypto.randomBytes(57));
    const message = crypto.randomBytes(12);
    const signature = signMessage(key, message);
    both(le57(y), message, signature, `the key y = ${y}`);
    assert.equal(both(le57(y + P), message, signature, `the key y = ${y} + p`), false);
    assert.equal(both(key.publicKey, message, Buffer.concat([le57(y + P), signature.subarray(57)]), `R with y = ${y} + p`), false);
  }

  // Anything at all as key and signature: the same answer, and no crash.
  for (let round = 0; round < 300; round++) {
    const publicKey = crypto.randomBytes(57);
    const signature = crypto.randomBytes(114);
    if (round % 4) {
      // Most of them spelled the way a point and an s can be: about half of all y are on the curve.
      publicKey[56] &= 0x80;
      signature[56] &= 0x80;
      signature[113] = 0;
      signature[112] &= 0x3f;
    }
    const message = crypto.randomBytes(12);
    both(publicKey, message, signature, `random key ${hex(publicKey)}, message ${hex(message)}, signature ${hex(signature)}`);
  }
});

test("addresses are the node's, and so are the refusals", () => {
  for (let round = 0; round < 100; round++) {
    const id = crypto.randomBytes(20);
    const address = encodeAddress('hash', id);
    assert.equal(web.encodeAddress(hex(id)), address);
    assert.equal(web.encodeAddress(plain(id)), address);
    assert.equal(web.encodeAddress(hex(id), 'hash'), address);
    assert.equal(web.decodeAddress(address), hex(id));
    assert.equal(web.decodeAddress(address.toUpperCase()), toHex(decodeAddress('hash', address.toUpperCase())));
    // Another prefix is another chain.
    assert.equal(web.encodeAddress(plain(id), 'tb'), encodeAddress('tb', id));
    assert.equal(web.decodeAddress(encodeAddress('tb', id), 'tb'), hex(id));
  }
  assert.equal(web.encodeAddress(ALICE), encodeAddress('hash', ALICE));

  const id = crypto.randomBytes(20);
  const address = encodeAddress('hash', id);
  const words = convertBits(id, 8, 5, true);
  const refused = {
    'a wrong prefix': encodeAddress('bc', id),
    'a bad checksum': address.slice(0, -1) + (address.endsWith('q') ? 'p' : 'q'),
    'a typo in the middle': address.slice(0, 20) + (address[20] === 'q' ? 'p' : 'q') + address.slice(21),
    'mixed case': `H${address.slice(1)}`,
    'a character outside the alphabet': `${address.slice(0, 12)}b${address.slice(13)}`,
    'a character outside ASCII': `${address.slice(0, 12)}\u{1f600}${address.slice(13)}`,
    'no separator': 'hashqqqqqqqq',
    'nothing before the separator': address.slice(4),
    'too little after the separator': 'hash1qqqqq',
    'more than 90 characters': `hash1${'q'.repeat(86)}`,
    'the empty string': '',
    'a number': 12345,
    nothing: undefined,
    '19 bytes': bech32Encode('hash', convertBits(crypto.randomBytes(19), 8, 5, true)),
    '21 bytes': bech32Encode('hash', convertBits(crypto.randomBytes(21), 8, 5, true)),
    'a word too many': bech32Encode('hash', [...words, 0]),
    'two words too many, with bits left over': bech32Encode('hash', [...words, 0, 1]),
    'a private key seed in hex': hex(crypto.randomBytes(57)),
  };
  const messages = new Set();
  for (const [what, text] of Object.entries(refused)) {
    sameRefusal(() => web.decodeAddress(text), () => decodeAddress('hash', text), `${what}: ${text}`);
    try {
      decodeAddress('hash', text);
    } catch (e) {
      messages.add(e.message);
    }
  }
  // Every way the node's code can refuse an address has been met.
  assert.deepEqual(
    [...messages].sort(),
    [
      'address checksum does not match',
      'address contains an invalid character',
      'address has a character that is not a plain letter or digit',
      'address has the wrong length',
      'address mixes upper and lower case',
      'invalid padding',
      'malformed address',
      'not an address of this chain (expected the "hash1" prefix)',
    ],
  );
  sameRefusal(() => web.decodeAddress(address, 'bc'), () => decodeAddress('bc', address), 'an address read for another chain');

  for (const bad of ['zz'.repeat(20), ALICE.slice(2), `${ALICE}00`, '', address]) {
    sameRefusal(() => web.encodeAddress(bad), () => encodeAddress('hash', bad), `the id "${bad}"`);
  }
  for (const size of [0, 19, 21, 32]) {
    sameRefusal(() => web.encodeAddress(random(size)), () => encodeAddress('hash', crypto.randomBytes(size)), `an id of ${size} bytes`);
  }
});

/** Checks one transaction: the same bytes from both, and bytes the node's own code takes. */
function sameTransaction(fields, seed, what) {
  const mine = web.keyFromSeed(plain(seed));
  const theirs = keyFromSeed(seed);
  const signed = web.signTx(fields, mine, CHAIN_ID);
  assert.equal(typeof signed, 'string', what);
  assert.equal(signed, toHex(signTx(fields, theirs, chainIdOfNode)), what);

  const decoded = decodeTx(fromHex(signed));
  assert.equal(verifyTx(decoded, chainIdOfNode), true, what);
  assert.equal(decoded.sender, mine.id, what);
  for (const [name, value] of Object.entries(fields)) {
    if (value !== undefined) assert.deepEqual(decoded[name], value, `${what}: ${name}`);
  }
  assert.equal(web.txId(signed), toHex(decoded.id), what);
  // Its length, which the fee is counted on, is known before it is signed: the same number from both, with or without the header.
  const { nonce, born, fee, ...body } = fields;
  void nonce, born, fee;
  for (const given of [fields, body]) {
    assert.equal(web.txSize(given), signed.length / 2, what);
    assert.equal(txSize(given), signed.length / 2, what);
  }
  assert.equal(decoded.size, signed.length / 2, what);
  // It is signed for this chain only, and the id GET /status shows is the hash reversed.
  assert.equal(verifyTx(decodeTx(fromHex(signed)), Buffer.from(CHAIN_ID, 'hex')), false, what);

  // Amounts as the node's API writes them, strings of digits, sign the same.
  assert.equal(web.signTx(JSON.parse(toJson(fields)), mine, CHAIN_ID), signed, `${what}, amounts as strings`);
  return signed;
}

test('browser payment counts match CompactSize at both boundaries, without spreading a large payment list', () => {
  for (const count of [252, 253, 255, 256, 65535, 65536]) {
    const fields = {
      type: 'propose', raise: BigInt(count), burn: 0n, backing: 1n, mint: 1n,
      payments: Array(count).fill({ to: ALICE, amount: 1n }),
    };
    assert.equal(web.txSize(fields), txSize(fields));
    assert.equal(web.txSize(fields), 271 + count * 36 + (count < 253 ? 0 : count <= 65535 ? 2 : 4));
  }
});

test('every kind of transaction comes out byte for byte as the node signs it', () => {
  assert.equal(displayHash(chainIdOfNode), CHAIN_ID);
  const seed = crypto.randomBytes(57);
  const seen = new Set();
  let signed = 0;
  for (const [name, body] of Object.entries(TRANSACTIONS)) {
    // The very long memos once; everything else under every header.
    for (const header of (body.memo ?? '').length > 1000 ? HEADERS.slice(0, 1) : HEADERS) {
      seen.add(sameTransaction({ ...header, ...body }, seed, `${name}, seed ${hex(seed)}, chain ${CHAIN_ID}`));
      signed += 1;
    }
  }
  assert.equal(seen.size, signed - HEADERS.length); // no memo and a null memo are the same bytes
  // An empty memo is no memo too.
  const mine = web.keyFromSeed(plain(seed));
  const bare = { ...HEADERS[0], ...TRANSACTIONS['buyback without a memo'] };
  assert.equal(web.signTx({ ...bare, memo: '' }, mine, CHAIN_ID), web.signTx(bare, mine, CHAIN_ID));
  assert.equal(web.signTx({ ...bare, memo: '' }, mine, CHAIN_ID), toHex(signTx({ ...bare, memo: '' }, keyFromSeed(seed), chainIdOfNode)));

  // The sizes a fee is counted on, with a key of 57 bytes and a signature of 114.
  const sizes = Object.fromEntries(['transfer', 'propose that only burns, steps left out', 'back', 'bid', 'offer', 'buyback without a memo'].map((name) => [TRANSACTIONS[name].type, web.txSize(TRANSACTIONS[name])]));
  assert.deepEqual(sizes, { transfer: 241, propose: 271, back: 257, bid: 258, offer: 258, buyback: 221 });
  assert.equal(web.txSize(TRANSACTIONS['clear the account memo']), 205);
  assert.equal(web.txSize(TRANSACTIONS['set an account memo']), 205 + 2 + 257);
  assert.equal(web.txSize(TRANSACTIONS['transfer with a memo of words']), 241 + 25);
  assert.equal(web.txSize(TRANSACTIONS['bid with a memo of 252 bytes, the longest whose length takes one byte']), 258 + 252);
  assert.equal(web.txSize(TRANSACTIONS['bid with a memo of 253 bytes']), 258 + 2 + 253);
  assert.equal(web.txSize(TRANSACTIONS['offer with a memo of 65,535 bytes']), 258 + 2 + 65_535);
  assert.equal(web.txSize(TRANSACTIONS['offer with a memo of 65,536 bytes']), 258 + 4 + 65_536);

  // The fields may come in any order, as in the CLI, which spreads them over the header.
  const body = TRANSACTIONS.transfer;
  assert.equal(web.signTx({ ...body, ...HEADERS[0] }, web.keyFromSeed(plain(seed)), CHAIN_ID), web.signTx({ ...HEADERS[0], ...body }, web.keyFromSeed(plain(seed)), CHAIN_ID));
});

test('random transactions of every kind come out the same too', () => {
  const amount = () => BigInt(`0x${hex(crypto.randomBytes(crypto.randomInt(1, 17)))}`);
  const count = () => crypto.randomInt(2 ** 48 - 1) * (crypto.randomInt(2) ? 1 : 31);
  const id = () => hex(crypto.randomBytes(20));
  const key = () => hex(crypto.randomBytes(32));
  const pick = (list) => list[crypto.randomInt(list.length)];
  const proposal = () => crypto.randomInt(2 ** 32);
  // Any kind can carry a memo, of any length: none, a few bytes, a few hundred, a few thousand.
  const memo = () => pick([null, null, hex(crypto.randomBytes(crypto.randomInt(1, 40))), hex(crypto.randomBytes(crypto.randomInt(240, 270))), hex(crypto.randomBytes(crypto.randomInt(270, 4000)))]);
  const makers = {
    transfer: () => ({ to: id(), amount: amount() }),
    propose: () => ({
      raise: amount(),
      mint: amount(),
      burn: amount(),
      backing: amount(),
      payments: Array.from({ length: crypto.randomInt(33) }, () => ({ to: id(), amount: amount() })),
      steps: Array.from({ length: crypto.randomInt(7) }, () => ({ param: pick(['rent', 'fee', 'backing', 'lead', 'window', 'miners', 'stash', 'blocktime', 'blocksize', 'candidates']), direction: pick(['halve', 'up']) })),
    }),
    back: () => ({ proposal: proposal(), key: key(), amount: amount() }),
    bid: () => ({ proposal: proposal(), key: key(), auction: pick(['mint', 'nonmint']), stash: amount() }),
    offer: () => ({ proposal: proposal(), key: key(), auction: pick(['mint', 'nonmint']), stash: amount() }),
    buyback: () => ({ amount: amount() }),
    setmemo: () => ({}),
  };
  const kinds = Object.keys(makers);
  for (let round = 0; round < 48; round++) {
    const type = kinds[round % kinds.length];
    const fields = { type, nonce: count(), born: count(), fee: amount(), ...makers[type](), memo: memo() };
    const seed = crypto.randomBytes(57);
    sameTransaction(fields, seed, `seed ${hex(seed)}, chain ${CHAIN_ID}, fields ${toJson(fields).slice(0, 2000)}`);
  }
});

test("what the node's code refuses to sign, the library refuses in the same words", () => {
  const seed = crypto.randomBytes(57);
  const mine = web.keyFromSeed(plain(seed));
  const theirs = keyFromSeed(seed);
  const header = HEADERS[0];
  const refused = {
    'no type': { ...header },
    'an unknown type': { ...header, type: 'gift', to: ALICE, amount: 1n },
    'a non-string type': { ...header, type: ['setmemo'], memo: null },
    'a property name as a type': { ...header, type: 'constructor' },
    'a negative nonce': { ...header, ...TRANSACTIONS.transfer, nonce: -1 },
    'a nonce with a fraction': { ...header, ...TRANSACTIONS.transfer, nonce: 1.5 },
    'a nonce past what a number holds exactly': { ...header, ...TRANSACTIONS.transfer, nonce: 2 ** 53 },
    'a nonce as a string': { ...header, ...TRANSACTIONS.transfer, nonce: '3' },
    'a nonce as a big integer': { ...header, ...TRANSACTIONS.transfer, nonce: 3n },
    'no birth block, as for an address that holds nothing': { ...header, ...TRANSACTIONS.transfer, born: null },
    'a negative fee': { ...header, ...TRANSACTIONS.transfer, fee: -1n },
    'a fee as a number': { ...header, ...TRANSACTIONS.transfer, fee: 5 },
    'a fee of 2^128': { ...header, ...TRANSACTIONS.transfer, fee: MAX_U128 + 1n },
    'no amount': { ...header, type: 'transfer', to: ALICE },
    'an address where an account id belongs': { ...header, ...TRANSACTIONS.transfer, to: encodeAddress('hash', ALICE) },
    'an account id of 19 bytes': { ...header, ...TRANSACTIONS.transfer, to: ALICE.slice(2) },
    'an account id as bytes': { ...header, ...TRANSACTIONS.transfer, to: plain(fromHex(ALICE)) },
    'stash in a transfer': { ...header, ...TRANSACTIONS.transfer, asset: 'stash' },
    'a proposal with 256 steps': { ...header, ...TRANSACTIONS['propose that only burns, steps left out'], steps: Array.from({ length: 256 }, () => ({ param: 'rent', direction: 'up' })) },
    'a proposal without payments': { ...header, ...TRANSACTIONS['propose that only burns, steps left out'], payments: undefined },
    'a step for a parameter that does not exist': { ...header, ...TRANSACTIONS['propose that only burns, steps left out'], steps: [{ param: 'reward', direction: 'up' }] },
    'a step that is neither up nor halve': { ...header, ...TRANSACTIONS['propose that only burns, steps left out'], steps: [{ param: 'rent', direction: 'triple' }] },
    'a payment to a bad id': { ...header, ...TRANSACTIONS['propose that only burns, steps left out'], payments: [{ to: 'xyz', amount: 1n }] },
    'a proposal number below zero': { ...header, ...TRANSACTIONS.back, proposal: -1 },
    'a proposal number of 2^32': { ...header, ...TRANSACTIONS.back, proposal: 2 ** 32 },
    'a proposal number as a string': { ...header, ...TRANSACTIONS.back, proposal: '7' },
    'a proposal key of 31 bytes': { ...header, ...TRANSACTIONS.back, key: PROPOSAL_KEY.slice(2) },
    'no proposal key': { ...header, ...TRANSACTIONS.bid, key: undefined },
    'an auction that does not exist': { ...header, ...TRANSACTIONS.bid, auction: 'other' },
    'a bid without stash': { ...header, ...TRANSACTIONS.bid, stash: undefined },
    'a memo that is not hex': { ...header, type: 'buyback', amount: 1n, memo: 'hello' },
    'a memo with half a byte': { ...header, type: 'buyback', amount: 1n, memo: '0102030' },
    'a memo in capitals': { ...header, ...TRANSACTIONS.transfer, memo: 'C0FFEE' },
    'a memo with 0x in front': { ...header, ...TRANSACTIONS.back, memo: '0x1234' },
    'a memo as bytes': { ...header, ...TRANSACTIONS.bid, memo: plain(Buffer.from('ab')) },
    'a memo as a number': { ...header, ...TRANSACTIONS.offer, memo: 12 },
    'a memo as a list': { ...header, ...TRANSACTIONS['propose that only burns, steps left out'], memo: ['ab'] },
  };
  for (const [what, fields] of Object.entries(refused)) {
    sameRefusal(() => web.signTx(fields, mine, CHAIN_ID), () => signTx(fields, theirs, chainIdOfNode), what);
  }
  sameRefusal(
    () => web.signTx({ ...header, ...TRANSACTIONS.transfer }, { ...mine, publicKey: null }, CHAIN_ID),
    () => signTx({ ...header, ...TRANSACTIONS.transfer }, { ...theirs, publicKey: null }, chainIdOfNode),
    'a key without its public key',
  );

  // Only the library reads amounts from strings, and only strings of digits. Anything
  // else is refused the way the node's code refuses what is not a whole number.
  const notWhole = { name: 'RangeError', message: 'expected a non-negative integer' };
  for (const amount of ['', ' 12', '12 ', '-1', '+1', '1.5', '1.5M', '1k', '1e3', '0x10', '1_000', '1,000', '１２', 12.5, NaN, null, undefined, true, [12], { amount: 12n }]) {
    assert.throws(() => web.signTx({ ...header, type: 'transfer', to: ALICE, amount }, mine, CHAIN_ID), notWhole, `amount ${String(amount)}`);
  }
  assert.throws(() => web.signTx({ ...header, type: 'transfer', to: ALICE, amount: String(MAX_U128 + 1n) }, mine, CHAIN_ID), { name: 'RangeError', message: 'value does not fit in 16 bytes' });
  assert.equal(
    web.signTx({ ...header, type: 'transfer', to: ALICE, amount: '0012', fee: String(MAX_U128) }, mine, CHAIN_ID),
    toHex(signTx({ ...header, type: 'transfer', to: ALICE, amount: 12n, fee: MAX_U128 }, theirs, chainIdOfNode)),
  );

  // The chain id is the 64 hex characters of GET /status, nothing else.
  for (const chainId of ['', 'main', CHAIN_ID.slice(2), `${CHAIN_ID}00`, plain(chainIdOfNode), chainIdOfNode, undefined, null]) {
    assert.throws(() => web.signTx({ ...header, ...TRANSACTIONS.transfer }, mine, chainId), /invalid hex string|expected 32 bytes of hex/);
  }
  for (const text of ['abc', 'zz', undefined, null, plain(seed)]) {
    sameRefusal(() => web.txId(text), () => fromHex(text), `the id of ${String(text)}`);
  }
});

test('amounts are read and written as in the node: in exahashes', () => {
  assert.equal(web.parseAmount('1.5'), 1500000000000000000n);
  assert.equal(web.exa(6046130473192248n), '0.006046130473192248');
  assert.equal(web.exaShort(6046130473192248n), '0.006046');
  assert.equal(web.human(4295032833n), '4.295G');

  const taken = [
    '0', '1', '007', '1500000', '1.5', '1.50', '0.006', '.5', '2.', '0.000000000000000001', '0.000000000000000000', '00.10', ' 42 ', '\t7\n', '8.64',
    '340282366920938463463', '340282366920938463463.374607431768211455', 12, 5n, 1.5, 0.25, 1e20, [3], [1.5],
  ];
  for (const text of taken) {
    const expected = parseAmount(text);
    assert.equal(web.parseAmount(text), expected, `parseAmount(${String(text)})`);
    assert.equal(typeof expected, 'bigint');
  }
  const refused = [
    '', ' ', '.', 'abc', '-3', '+3', '1.5M', '1E', '2k', '1e3', '1 5', '1.5.5', '0x10', '１２', '1 000', '1,5', '0,006', '1,500', '1,000.5', '1_000', ',5', '1.5 EH', 'EH', [1, 2],
    '0.0000000000000000001', '1.0000000000000000000', '340282366920938463463.374607431768211456', '340282366920938463464', null, undefined, {}, [], NaN, Infinity, true, 1e21, 1e-7,
  ];
  for (const text of refused) sameRefusal(() => web.parseAmount(text), () => parseAmount(text), `the amount ${String(text)}`);

  const values = [0n, 1n, 9n, 999n, 9999n, 10000n, 12345n, 65537n, 99994n, 99995n, 999999n, 1000000n, 4295032833n, 10n ** 12n, 999999999999999n, 10n ** 18n - 1n, 10n ** 18n, 999950000000000000n, 123456789012345678901234567890n, MAX_U128, 10n ** 27n - 1n, 10n ** 27n, 10n ** 30n, -5n, -12345n, '4295032833', 4295032833, 0, '0x10', true];
  for (let i = 0; i < 200; i++) values.push(BigInt(`0x${hex(crypto.randomBytes(crypto.randomInt(1, 17)))}`) >> BigInt(crypto.randomInt(8)));
  for (const value of values) {
    assert.equal(web.exa(value), exa(value), `exa(${String(value)})`);
    assert.equal(web.exaShort(value), exaShort(value), `exaShort(${String(value)})`);
    assert.equal(web.exaShort(value, true), exaShort(value, true), `exaShort(${String(value)}, up)`);
    assert.equal(web.human(value), human(value), `human(${String(value)})`);
  }
  for (const value of ['abc', '1.5', 1.5, NaN, null, undefined, {}]) {
    sameRefusal(() => web.exa(value), () => exa(value), `exa(${String(value)})`);
    sameRefusal(() => web.exaShort(value), () => exaShort(value), `exaShort(${String(value)})`);
    sameRefusal(() => web.human(value), () => human(value), `human(${String(value)})`);
  }
  // What is written reads back as the same amount, and the short form never says more than there is.
  for (const value of values.filter((v) => typeof v === 'bigint' && v >= 0n && v <= MAX_U128)) {
    assert.equal(web.parseAmount(web.exa(value)), value, `exa(${value}) read back`);
    assert.ok(web.parseAmount(web.exaShort(value).replaceAll(',', '')) <= value, `the short form of ${value}`);
    // Rounded up, the largest amounts there can be would read back as more than a transaction can state.
    if (value <= MAX_U128 - 10n ** 18n) assert.ok(web.parseAmount(web.exaShort(value, true).replaceAll(',', '')) >= value, `the short form of ${value}, rounded up`);
  }
});

test('a running node takes what a page signs, fetched and posted the way a page would', async () => {
  // A block reward of 65,537 hashes, no rent, and a smallest fee of 2 hashes for each byte of a transaction.
  const params = scaled({ initialBits: 0x1f00ffff, targetSpacing: 60, asertHalflife: 600, rentDivisor: 0, minFee: 2n });
  const node = await startNode({ params, apiPort: 0, stratumPort: 0, p2pPort: 0 });
  const api = `http://127.0.0.1:${node.api.port}`;
  const get = async (pathname) => (await fetch(api + pathname)).json();
  const post = async (signed) => {
    const response = await fetch(`${api}/tx`, { method: 'POST', body: JSON.stringify({ hex: signed }) });
    return { status: response.status, ...(await response.json()) };
  };
  let clock = params.genesisTime + 500;
  const mine = (minerId) => {
    clock += 60;
    node.chain.addBlock(mineBlock(node.chain, { minerId, time: clock }));
  };
  try {
    const key = web.keyFromSeed(web.generateSeed());
    const address = web.encodeAddress(key.id);
    const friend = web.encodeAddress(web.keyFromSeed(web.generateSeed()).id);

    // An address that holds nothing has no account: no birth block, so nothing to sign for.
    const empty = await get(`/account/${address}`);
    assert.deepEqual([empty.exists, empty.born, empty.nextNonce], [false, null, 0]);
    mine(Buffer.from(key.id, 'hex')); // block 1 pays its 65,537 hashes to the page's key

    const status = await get('/status');
    assert.equal(status.chainId, displayHash(node.chain.chainId));
    const account = await get(`/account/${address}`);
    assert.deepEqual([account.exists, account.hashes, account.born, account.nextNonce], [true, '65537', 1, 0]);
    assert.deepEqual([account.stash, status.stash.supply, status.nextBlock.stash], ['0', '0', '0']);
    assert.equal(status.stashPerDay, String(params.stashPerDay));
    assert.equal(status.stashPerSecond, String(params.stashPerDay / 86_400n));
    assert.equal(status.pendingStash, String(BigInt(status.governance.clock) * params.stashPerDay / 86_400n));
    assert.equal(status.minimums.feePerByte, '2');
    // What a page pays, and the CLI unless told otherwise: the least there is, so much for each byte.
    const feeFor = (fields) => BigInt(status.minimums.feePerByte) * BigInt(web.txSize(fields));

    // 100 hashes, as a page would type them: in exahashes. A memo of words goes with them.
    const words = web.toHex(new TextEncoder().encode('thank you for the coffee'));
    const sending = { type: 'transfer', to: web.decodeAddress(friend), amount: web.parseAmount('0.0000000000000001'), memo: words };
    assert.equal(feeFor(sending), 2n * (241n + 24n));
    const transfer = web.signTx({ ...sending, fee: feeFor(sending), nonce: account.nextNonce, born: account.born }, key, status.chainId);
    assert.deepEqual(await post(transfer), { status: 200, id: web.txId(transfer) });
    // One hash less than its length asks, and the node says what it asks.
    const short = web.signTx({ ...sending, fee: feeFor(sending) - 1n, nonce: 1, born: 1 }, key, status.chainId);
    assert.deepEqual(await post(short), { status: 400, error: 'fee is below the minimum of 0.00000000000000053 EH for a transaction of 265 bytes, at 0.000000000000000002 EH a byte' });
    // What pays for the transfer alone does not pay for the transfer and its memo.
    const bare = { type: 'transfer', to: web.decodeAddress(friend), amount: 100n };
    assert.equal((await post(web.signTx({ ...sending, fee: feeFor(bare), nonce: 1, born: 1 }, key, status.chainId))).status, 400);

    // A second one while the first still waits: nextNonce has counted it, nonce has not.
    const waiting = await get(`/account/${address}`);
    assert.deepEqual([waiting.nonce, waiting.nextNonce, waiting.born], [0, 1, 1]);
    const memo = 'c5'.repeat(300); // longer than a list of transactions gives in full
    const paying = { type: 'buyback', amount: '7', memo };
    const buyback = web.signTx({ ...paying, fee: String(feeFor(paying)), nonce: waiting.nextNonce, born: waiting.born }, key, status.chainId);
    assert.deepEqual(await post(buyback), { status: 200, id: web.txId(buyback) });
    const listed = await get('/mempool');
    assert.deepEqual(listed.map((tx) => tx.id), [web.txId(transfer), web.txId(buyback)]);
    assert.deepEqual(listed.map((tx) => [tx.size, tx.fee, tx.memoBytes]), [[265, '530', 24], [221 + 2 + 300, String(2 * (221 + 2 + 300)), 300]]);
    assert.equal(listed[0].memo, words);
    assert.equal(listed[1].memo, 'c5'.repeat(256)); // the list gives the start of a long memo, and memoBytes its whole length

    // Signed for the hash as the API prints it, rather than the hash itself: no good.
    const unreversed = web.toHex(web.fromHex(status.chainId).reverse());
    const wrongChain = web.signTx({ type: 'buyback', amount: 1n, fee: 1000n, nonce: 2, born: 1 }, key, unreversed);
    assert.deepEqual(await post(wrongChain), { status: 400, error: 'bad signature' });

    mine(Buffer.alloc(20, 1)); // block 2 carries both
    const block = await get('/block/latest');
    assert.deepEqual(block.txs.map((tx) => [tx.id, tx.type, tx.from]), [[web.txId(transfer), 'transfer', address], [web.txId(buyback), 'buyback', address]]);
    assert.deepEqual(block.txs.map((tx) => [tx.memo, tx.memoBytes]), [[words, 24], [memo, 300]]); // the block's own answer has every memo whole
    assert.equal((await get(`/account/${friend}`)).hashes, '100');
    const after = await get(`/account/${address}`);
    assert.deepEqual([after.hashes, after.nonce, after.nextNonce], [String(65537n - 100n - 7n - feeFor(sending) - feeFor(paying)), 2, 2]);
  } finally {
    await node.close();
  }
});

test('the site obtains the whole signed proposal and the node accepts the resulting offline order', async () => {
  const params = scaled({ initialBits: 0x2000ffff, leadPeriod: 2, stabilityWindow: 20, minFee: 0n, rentDivisor: 0 });
  const node = await startNode({ params, apiPort: 0, stratumPort: 0, p2pPort: 0 });
  const base = `http://127.0.0.1:${node.api.port}/api/`;
  const api = async (path) => {
    const res = await fetch(base + path);
    assert.equal(res.status, 200, path);
    return res.json();
  };
  try {
    const key = web.keyFromSeed(new Uint8Array(57).fill(5));
    const minerId = Buffer.from(key.id, 'hex');
    const address = web.encodeAddress(key.id);
    const mine = () => node.chain.addBlock(mineBlock(node.chain, { minerId, time: node.chain.tip.time + params.targetSpacing }));
    const { chainId } = await api('status');
    const queue = (tx) => {
      const raw = web.signTx({ born: 1, fee: 0n, ...tx }, key, chainId);
      node.chain.addTx(Buffer.from(raw, 'hex'));
      return raw;
    };
    mine();
    const proposal = { type: 'propose', raise: 7n, mint: 3n, burn: 7n, payments: [], memo: 'ab'.repeat(510) };
    queue({ ...proposal, backing: 3n, nonce: 0 });
    const original = queue({ ...proposal, backing: 4n, nonce: 1 });
    mine();
    assert.equal((await fetch(base + 'proposal/2/transaction')).status, 404);
    queue({ type: 'back', proposal: 1, key: node.chain.proposal(1).key, amount: 1n, nonce: 2 });
    mine();
    const [leader] = await api('proposals?status=competing&limit=1');
    assert.equal(leader.id, 2);
    assert.equal(leader.leading, true);
    for (let i = 0; !node.chain.state.active && i < 10; i++) mine();
    const [p] = await api('proposals?status=open');
    assert.equal(p.id, 2);
    const scheduled = BigInt(p.baseMint);
    assert.ok(scheduled > 0n);
    const opened = await api('status');
    assert.equal(opened.pendingStash, '0');
    assert.equal(scheduled, BigInt(opened.governance.clock) * params.stashPerDay / 86_400n);
    assert.equal(p.mint, String(proposal.mint));
    for (const [market, extra] of [[p.mintAuction, proposal.mint], [p.nonmintAuction, 0n]]) {
      assert.equal(market.freshStash, String(scheduled + extra));
      assert.equal(market.offeredByHolders, '0');
      assert.equal(market.forSale, market.freshStash);
      assert.equal(market.bids, p.buybackBidsFor);
      assert.equal(market.filled, false);
    }
    assert.equal(p.leader, 'none');
    assert.equal(p.priceApproximate, true);
    assert.equal(p.memo.length, 512);
    assert.equal((await fetch(base + 'proposal/1/transaction')).status, 404);
    const { proposalHex } = await api('proposal/2/transaction');
    assert.equal(proposalHex, original);
    const fields = { type: 'bid', proposal: p.id, key: p.key, auction: 'mint', stash: 5n };
    // Drive the same request builder as the page. Substitute just the dialog and the local wallet.
    const page = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
    const sendCode = /^async function send\([\s\S]*?^}/m.exec(page)[0];
    let reviewed, request, hex;
    const calls = [];
    const submit = async (origin, path, body) => {
      assert.equal(origin + '/api/', base);
      calls.push(path);
      if (!body) return api(path);
      assert.equal(path, 'tx');
      hex = body.hex;
      assert.deepEqual(body, { hex });
      const res = await fetch(base + path, { method: 'POST', body: JSON.stringify(body) });
      assert.equal(res.status, 200);
      return res.json();
    };
    const client = new LightWallet({
      origins: [new URL(base).origin], params: { ...params, chainId: displayHash(node.chain.chainId) },
      cache: false, transport: submit,
    });
    const send = new Function('app', 'client', 'me', 'txSize', 'makeRequest', 'readRequest', 'readAnswer', 'reviewCost', 'confirmReview', 'signElsewhere', `${sendCode}\nreturn send;`)(
      { mounted: 1 }, client, () => address, web.txSize, makeRequest, readRequest, readAnswer, reviewCost,
      (request, cost) => { reviewed = cost; },
      async (text, order, broadcast) => {
        assert.equal(order, true);
        assert.equal(reviewed.lock.hashes, 12n);
        assert.equal(reviewed.total, 12n + readRequest(text).tx.fee);
        request = text;
        return broadcast(signRequest(text, key));
      },
    );
    await send(fields);
    assert.ok(calls.some((path) => path.startsWith('headers?')));
    assert.ok(calls.some((path) => path.startsWith('stateproof?')));
    assert.equal(calls.filter((path) => path === 'pending/' + address).length, 2);
    assert.ok(!calls.some((path) => path.startsWith('account/') || path.startsWith('proposal/')));
    assert.equal(calls.filter((path) => path === 'tx').length, 1);
    assert.equal(request, makeRequest({ ...fields, nonce: 3, born: 1, fee: 0n }, address, chainId, original));
    const review = describeRequest(readRequest(request)).does.join(' ');
    assert.ok(review.includes(p.price + ' EH per stash'));
    assert.ok(review.includes('0.000000000000000012 EH'));
    assert.equal(hex, readAnswer(signRequest(request, key), request));
    assert.equal(hex, web.signTx({ ...fields, nonce: 3, born: 1, fee: 0n }, key, chainId));
    mine();
    assert.equal((await api(`account/${address}`)).locked[0].hashes, '12');
    mine(); // Two early blocks can have the same median time. Let the chain clock advance.
    assert.equal((await api('proposal/2')).baseMint, p.baseMint);
    const later = await api('status');
    assert.ok(later.governance.clock > opened.governance.clock);
    assert.equal(BigInt(later.pendingStash) + scheduled, BigInt(later.governance.clock) * params.stashPerDay / 86_400n);
    await assert.rejects(send({ ...fields, key: '00'.repeat(32) }), /no longer open/);
    assert.equal(calls.filter((path) => path === 'tx').length, 1);
  } finally {
    await node.close();
  }
});

test('signing takes milliseconds', (t) => {
  const key = web.keyFromSeed(random(57));
  const fields = { ...HEADERS[0], ...TRANSACTIONS['propose with payments and steps'] };
  const runs = 20;
  const time = (work) => {
    const start = performance.now();
    for (let i = 0; i < runs; i++) work(i);
    return (performance.now() - start) / runs;
  };
  const message = random(200);
  const signing = time(() => web.sign(key, message));
  const transaction = time((i) => web.signTx({ ...fields, nonce: i }, key, CHAIN_ID));
  const checking = time(() => web.verify(key.publicKey, message, web.sign(key, message))) - signing;
  // A memo as long as a starting block has room for: the hashing is what takes the time then.
  const long = { ...HEADERS[0], ...TRANSACTIONS.transfer, memo: 'ab'.repeat(99_000) };
  const start = performance.now();
  web.signTx(long, key, CHAIN_ID);
  const longest = performance.now() - start;
  t.diagnostic(`one signature ${signing.toFixed(2)} ms, one signed transaction ${transaction.toFixed(2)} ms, one check ${checking.toFixed(2)} ms, a transaction with a memo of 99,000 bytes ${longest.toFixed(0)} ms`);
  assert.ok(signing < 200 && transaction < 200, `a signature took ${signing.toFixed(1)} ms and a signed transaction ${transaction.toFixed(1)} ms; both should be far below 200`);
  assert.ok(longest < 20_000, `a transaction with a memo of 99,000 bytes took ${longest.toFixed(0)} ms to sign`);
});

test('the site reads a memo as the signer does: whole characters, the same words or hex, and typed blanks at the ends left off', async () => {
  const { memoShown, memoWords, cutCharacter } = await import('../web/lib/offline.js');
  // The two functions as the page has them. The page itself needs a browser, so they are taken out of its text.
  const page = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const take = (name) => new RegExp(`^function ${name}\\([\\s\\S]*?^}`, 'm').exec(page)[0];
  const full = (value) => BigInt(value).toLocaleString('en-US');
  const { memoRead, memoHex, editableMemo } = new Function('fromHex', 'toHex', 'memoWords', 'cutCharacter', 'full', `${take('memoRead')}\n${take('memoHex')}\n${take('editableMemo')}\nreturn { memoRead, memoHex, editableMemo };`)(web.fromHex, web.toHex, memoWords, cutCharacter, full);
  const hexOf = (words) => Buffer.from(words, 'utf8').toString('hex');
  const halved = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/; // half of a character that takes two places in a string

  // A memo that fits its line is the line. A longer one is cut, and all of it can be opened.
  assert.deepEqual(memoRead(hexOf('rent for March')), { line: '"rent for March"', whole: null });
  assert.deepEqual(memoRead('c0ffee'), { line: 'c0ffee', whole: null });
  assert.deepEqual(memoRead(hexOf('a\nb')), { line: '"a b" (3 bytes)', whole: 'a\nb' });
  assert.deepEqual(memoRead(hexOf('w'.repeat(121))), { line: `"${'w'.repeat(120)}…" (121 bytes)`, whole: 'w'.repeat(121) });
  // The cut never falls inside a character, and counts characters, not places in a string.
  const picture = `${'w'.repeat(119)}\u{1f600}tail`;
  assert.deepEqual(memoRead(hexOf(picture)), { line: `"${'w'.repeat(119)}\u{1f600}…" (127 bytes)`, whole: picture });
  assert.deepEqual(memoRead(hexOf('\u{1f600}'.repeat(120))), { line: `"${'\u{1f600}'.repeat(120)}"`, whole: null });
  for (let length = 100; length <= 140; length++) {
    for (const words of ['\u{1f600}'.repeat(length), `${'w'.repeat(length - 3)}\u{1f600}\u{1f600}xyz`, `w${'\u{1f600}'.repeat(length)}`]) assert.equal(halved.test(memoRead(hexOf(words)).line), false, `${length}`);
  }

  // Where a list gave only the start of a memo: read up to a character the cut fell inside, and bytes stay bytes.
  assert.deepEqual(memoRead(`${'61'.repeat(253)}f09f98`, 300), { line: `"${'a'.repeat(120)}…" (300 bytes)`, whole: null });
  assert.deepEqual(memoRead(`${'61'.repeat(30)}f09f98`, 300), { line: `"${'a'.repeat(30)}…" (300 bytes)`, whole: null });
  assert.deepEqual(memoRead(`${'61'.repeat(253)}ffffff`, 306), { line: `${'61'.repeat(32)}… (306 bytes)`, whole: null });
  assert.deepEqual(memoRead(`${'61'.repeat(255)}ff`, 300), { line: `${'61'.repeat(32)}… (300 bytes)`, whole: null });

  // Words or hex: the page and the cold wallet say the same of every memo.
  const memos = [
    'rent', 'a\nb', ' x ', '"', 'naïve', 'é', 'سلام 100', '\u{1f600}', 'a b', 'a　b',
    'a\tb', 'a\rb', 'a\u0000b', 'a‮b', 'a​b', 'a­b', '﻿a', 'a b',
    'invoice 7731\u{e0080}\u{e0080}\u{e0080}', 'a͏b', 'a️b', '❤️', 'aㅤb', 'a\u{e0100}b', 'ab', 'a͸b', 'a￿b',
  ];
  const signerSaysWords = (hex) => memoShown(hex).text.startsWith('"');
  for (const words of memos) assert.equal(memoRead(hexOf(words)).line.startsWith('"'), signerSaysWords(hexOf(words)), JSON.stringify(words));
  for (const bytes of ['00', 'ff', 'c0af', 'eda080', 'f4908080', 'e282']) assert.equal(memoRead(bytes).line.startsWith('"'), false, bytes);
  for (let i = 0; i < 2000; i++) {
    const hex = Buffer.from(crypto.randomBytes(crypto.randomInt(1, 12))).toString('hex');
    assert.equal(memoRead(hex).line.startsWith('"'), signerSaysWords(hex), hex);
  }
  // What a screen draws as nothing is shown as hex on the page too, so the bytes are there to be seen.
  assert.deepEqual(memoRead(hexOf('invoice 7731\u{e0080}\u{e0080}\u{e0080}')), { line: hexOf('invoice 7731\u{e0080}\u{e0080}\u{e0080}'), whole: null });

  // What is typed into a memo field: the words, without the blanks and line ends around them; after 0x, bytes.
  assert.equal(memoHex('rent'), hexOf('rent'));
  assert.equal(memoHex(' rent '), hexOf('rent'));
  assert.equal(memoHex('a\n\nb\n'), hexOf('a\n\nb'));
  assert.equal(memoHex('two  spaces'), hexOf('two  spaces'));
  assert.equal(memoHex(''), null);
  assert.equal(memoHex(' \n '), null);
  assert.equal(memoHex('0xC0FFEE'), 'c0ffee');
  assert.equal(memoHex(' 0x c0 ff\nee '), 'c0ffee');
  assert.equal(memoHex('0x2072656e7420'), hexOf(' rent ')); // a memo that must begin or end with a blank is given as bytes
  for (const hex of [null, 'dead00ff', hexOf('test'), hexOf(' text '), hexOf('0xface'), hexOf('0Xd'), hexOf('one\ntwo'), hexOf('x\n')]) {
    assert.equal(memoHex(editableMemo(hex)), hex);
  }
  for (const wrong of ['0x', '0xabc', '0xzz']) assert.throws(() => memoHex(wrong), /After 0x a memo is hex/);
});
