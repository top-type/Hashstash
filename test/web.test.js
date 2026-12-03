// The library a web page signs with (web/lib/hashstash.js), held against the node's own
// code: the same hashes, keys, signatures, addresses and transaction bytes for the same
// input, and the same refusals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import * as web from '../web/lib/hashstash.js';
import { scaled } from '../test-support/scaled.js';
import { startNode } from '../src/node.js';
import { mineBlock } from '../src/mining.js';
import { displayHash } from '../src/pow.js';
import { keyFromSeed, signMessage, verifyMessage, encodeAddress, decodeAddress } from '../src/keys.js';
import { bech32Encode, convertBits } from '../src/bech32.js';
import { signTx, decodeTx, verifyTx } from '../src/tx.js';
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
const TRANSACTIONS = {
  transfer: { type: 'transfer', to: ALICE, amount: 1500000n },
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
      { param: 'stash', direction: 'halve' },
    ],
  },
  'propose that only burns, steps left out': { type: 'propose', raise: 5n, mint: 1n, burn: 5n, backing: 1n, payments: [] },
  'propose with a memo': { type: 'propose', raise: 5n, mint: 1n, burn: 5n, backing: 1n, payments: [], memo: 'ab'.repeat(32) },
  back: { type: 'back', proposal: 7, key: PROPOSAL_KEY, amount: 4096n },
  bid: { type: 'bid', proposal: 7, key: PROPOSAL_KEY, auction: 'mint', stash: 33n },
  offer: { type: 'offer', proposal: 0xffffffff, key: PROPOSAL_KEY, auction: 'nonmint', stash: MAX_U128 },
  'buyback without a memo': { type: 'buyback', amount: 10n },
  'buyback with the memo given as null': { type: 'buyback', amount: 10n, memo: null },
  'buyback with a memo': { type: 'buyback', amount: 10n, memo: 'c0ffee'.padEnd(64, '0') },
};
const HEADERS = [
  { nonce: 3, born: 12, fee: 77n },
  { nonce: 0, born: 0, fee: 0n },
  { nonce: Number.MAX_SAFE_INTEGER, born: Number.MAX_SAFE_INTEGER, fee: MAX_U128 },
];

test('the library offers exactly what a page needs', () => {
  assert.deepEqual(
    Object.keys(web).sort(),
    ['decodeAddress', 'encodeAddress', 'exa', 'exaShort', 'fromHex', 'generateSeed', 'human', 'keyFromSeed', 'parseAmount', 'sha256', 'sha256d', 'sha512', 'sign', 'signTx', 'toHex', 'txId', 'verify'],
  );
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
  assert.equal(seed.length, 32);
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
  for (const name of ['sha256', 'sha512', 'sha256d']) {
    assert.equal(lib.toHex(lib[name](lib.fromHex(hex(message)))), web.toHex(web[name](plain(message))), name);
  }
  for (const [name, body] of Object.entries(TRANSACTIONS)) {
    const fields = { ...HEADERS[0], ...body };
    const signed = lib.signTx(fields, key, CHAIN_ID);
    assert.equal(signed, toHex(signTx(fields, theirs, chainIdOfNode)), name);
    assert.equal(lib.txId(signed), toHex(sha256d(fromHex(signed))), name);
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

test('SHA-256 and SHA-512 give what node:crypto gives', () => {
  // The standard's own example first, so the comparison does not rest on node:crypto alone.
  const abc = plain(Buffer.from('abc'));
  assert.equal(web.toHex(web.sha256(abc)), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(
    web.toHex(web.sha512(abc)),
    'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f',
  );

  const inputs = [0, 1, 55, 56, 63, 64, 65, 111, 112, 127, 128, 129, 1000].map((n) => random(n));
  for (let n = 0; n <= 270; n++) inputs.push(random(n)); // every length across the block edges of both hashes
  for (let i = 0; i < 100; i++) inputs.push(random(crypto.randomInt(5000)));
  inputs.push(random(70000));
  inputs.push(random(300).subarray(7, 207)); // a window into a larger buffer
  inputs.push(crypto.randomBytes(200)); // a Buffer is bytes too
  for (const input of inputs) {
    const what = `of ${input.length} bytes${input.length <= 300 ? `: ${hex(input)}` : ''}`;
    for (const [name, size] of [['sha256', 32], ['sha512', 64]]) {
      const digest = web[name](input);
      assert.equal(digest.constructor, Uint8Array);
      assert.equal(digest.length, size);
      assert.equal(web.toHex(digest), crypto.createHash(name).update(input).digest('hex'), `${name} ${what}`);
    }
    assert.equal(web.toHex(web.sha256d(input)), toHex(sha256d(input)), `sha256d ${what}`);
  }
  for (const notBytes of ['abc', [1, 2, 3], 5, null, undefined, new Uint16Array(4)]) {
    for (const name of ['sha256', 'sha512', 'sha256d']) assert.throws(() => web[name](notBytes), TypeError);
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

// RFC 8032, section 7.1, tests 1 to 3: seed, public key, message, signature.
const RFC8032 = [
  [
    '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
    'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
    '',
    'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
  ],
  [
    '4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb',
    '3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c',
    '72',
    '92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00',
  ],
  [
    'c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7',
    'fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025',
    'af82',
    '6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a',
  ],
];

test('Ed25519 keys and signatures match the RFC 8032 test vectors', () => {
  for (const [seed, publicKey, message, signature] of RFC8032) {
    for (const given of [seed, web.fromHex(seed)]) {
      const key = web.keyFromSeed(given);
      assert.equal(web.toHex(key.seed), seed);
      assert.equal(web.toHex(key.publicKey), publicKey);
      assert.equal(web.toHex(web.sign(key, web.fromHex(message))), signature);
    }
    assert.equal(web.verify(web.fromHex(publicKey), web.fromHex(message), web.fromHex(signature)), true);
    assert.equal(web.verify(web.fromHex(publicKey), web.fromHex(`${message}00`), web.fromHex(signature)), false);
    // The node's own code agrees that these are the vectors.
    const theirs = keyFromSeed(fromHex(seed));
    assert.equal(toHex(theirs.publicKey), publicKey);
    assert.equal(toHex(signMessage(theirs, fromHex(message))), signature);
  }
});

test("keys and signatures are the node's, for random seeds and messages", () => {
  for (let round = 0; round < 64; round++) {
    const seed = crypto.randomBytes(32);
    const message = crypto.randomBytes(round < 3 ? round : crypto.randomInt(400));
    const what = `seed ${hex(seed)}, message ${hex(message)}`;
    const theirs = keyFromSeed(seed);
    const mine = web.keyFromSeed(round % 2 ? plain(seed) : hex(seed));
    assert.deepEqual(Object.keys(mine), ['seed', 'publicKey', 'id'], what);
    assert.equal(mine.seed.constructor, Uint8Array);
    assert.equal(mine.publicKey.constructor, Uint8Array);
    assert.equal(web.toHex(mine.seed), hex(seed), what);
    assert.equal(web.toHex(mine.publicKey), toHex(theirs.publicKey), what);
    assert.equal(mine.id, toHex(theirs.id), what);

    const signature = web.sign(mine, plain(message));
    const theirSignature = signMessage(theirs, message);
    assert.equal(signature.constructor, Uint8Array);
    assert.equal(web.toHex(signature), toHex(theirSignature), what);
    // Each side takes the other's signature.
    assert.equal(verifyMessage(theirs.publicKey, message, Buffer.from(signature)), true, what);
    assert.equal(web.verify(mine.publicKey, plain(message), plain(theirSignature)), true, what);

    // One flipped bit anywhere, and neither side takes it.
    const good = { publicKey: mine.publicKey, message: plain(message), signature };
    const flips = [
      ['publicKey', crypto.randomInt(256)],
      ['signature', crypto.randomInt(256)], // in R
      ['signature', 256 + crypto.randomInt(256)], // in S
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
  const seed = random(32);
  const key = web.keyFromSeed(seed);
  const expected = web.toHex(web.sign(key, plain(Buffer.from('message'))));
  seed.fill(0);
  assert.equal(web.toHex(web.sign(key, plain(Buffer.from('message')))), expected);
  // A wrong public key next to the seed does not get into the signature, where it would give the secret away.
  const other = web.keyFromSeed(random(32));
  assert.equal(web.toHex(web.sign({ ...key, publicKey: other.publicKey }, plain(Buffer.from('message')))), expected);

  for (const bad of [random(31), random(33), new Uint8Array(0), [...random(32)], null, undefined, 7]) {
    sameRefusal(() => web.keyFromSeed(bad), () => keyFromSeed(bad), 'a seed that is not 32 bytes');
    assert.throws(() => web.sign({ ...key, seed: bad }, random(5)), { message: 'a key seed is 32 bytes' });
  }
  // As hex, a seed is read the way the CLI reads the wallet file.
  for (const bad of ['', 'abc', 'zz'.repeat(32), '00'.repeat(31), '00'.repeat(33)]) {
    sameRefusal(() => web.keyFromSeed(bad), () => keyFromSeed(fromHex(bad, 32)), `the seed "${bad}"`);
  }
  assert.throws(() => web.sign(key, 'message'), TypeError);
  for (const size of [0, 31, 33]) assert.equal(web.verify(random(size), random(5), random(64)), false);
  for (const size of [0, 63, 65]) assert.equal(web.verify(key.publicKey, random(5), random(size)), false);
  assert.equal(web.verify(hex(key.publicKey), random(5), random(64)), false);
  assert.equal(web.verify(key.publicKey, 'message', random(64)), false);
  assert.equal(web.generateSeed().length, 32);
  assert.notEqual(web.toHex(web.generateSeed()), web.toHex(web.generateSeed()));
});

// Signatures nobody honest makes. The node holds a signature to s*B = R + k*A exactly, and
// besides turns down any public key A or any R that is one of the curve's eight points
// of small order. The library has to give the same answer. The small-order rule is
// Node.js's own, on top of OpenSSL, which by itself takes such signatures: should this
// test fail under another Node.js, then the node itself judges them differently there,
// and that concerns every node on the network before it concerns this library.
const L = 2n ** 252n + 27742317777372353535851937790883648493n;
const littleEndian = (bytes) => BigInt(`0x${hex(Buffer.from(bytes).reverse())}`);
const scalarBytes = (n) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex').reverse();
const sha512 = (...parts) => crypto.createHash('sha512').update(Buffer.concat(parts)).digest();
/** The secret number behind a seed, and the point it gives: any s with its s*B. */
function scalarAndPoint() {
  const seed = crypto.randomBytes(32);
  const s = ((littleEndian(sha512(seed).subarray(0, 32)) & ((1n << 254n) - 8n)) | (1n << 254n)) % L;
  return { seed, s, point: keyFromSeed(seed).publicKey };
}
const filled = (first, last) => first + 'ff'.repeat(30) + last;
const SMALL_ORDER = [
  // [how many times the point must be added to itself to give nothing, its encodings]
  [1, ['01'.padEnd(64, '0'), '01'.padEnd(62, '0') + '80', filled('ee', '7f'), filled('ee', 'ff')]],
  [2, [filled('ec', '7f'), filled('ec', 'ff')]],
  [4, ['00'.repeat(32), '00'.repeat(31) + '80', filled('ed', '7f'), filled('ed', 'ff')]],
  [
    8,
    [
      'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
      'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa',
      '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
      '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85',
    ],
  ],
];
// A public key of mixed order (an honest key plus a point of order 8) and signatures for
// it: [what, whether it is taken, message, signature]. In all but the second the equation
// holds exactly; there it holds only when both sides are multiplied by 8.
const MIXED_KEY = '39bc9ebccf43ef08d4c84362985ceada9ca9cdbb08a12bcc0586468630a7b71c';
const MIXED = [
  ['signed as usual, k a multiple of 8', true, 'signed as usual, k a multiple of 8 0', '7e9ded84de3a8df82ac2b95f04e8c736dea7608f9c4913aab1940a2619176add81dc6de1a8d742ac5522075c8246b1aa0f89030d891b738300c2c320642aed05'],
  ['signed as usual, k not a multiple of 8', false, 'signed as usual, k not a multiple of 8 0', '225d097791082cd1b4ec2172763a7263900635b6de8ed6f4b2f04e2859386e22dccc8b72008f0cafa757c92355e52e67993d55f7f707ba4c899bca3b6647db02'],
  ['R of order 2', false, 'R of order 2 1', 'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f58d8ab1b845316502a42750b6207f00beae7bef935ea9d70df8d60be63272f08'],
  ['R of order 4', false, 'R of order 4 22', '0000000000000000000000000000000000000000000000000000000000000000a74e9716f512b33889a228f5018d1e4b1621f6082f1fcbad34b32230f288870f'],
  ['R of order 8', false, 'R of order 8 7', 'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a74826c39f5e93e3b1cb79eff7dce26f24ca414eedcf660455531f60f0f93df0a'],
  ['R of mixed order', true, 'R of mixed order 8', '7ad0c0ee7e2437b223e5f68c726f2cb56c889073c955b4c454e0cbcc9a11bc509d0ae231bffe6c38a2841aedb403ab6d3a3267780156d688816e090eb20b140b'],
];

test('the library and the node agree about signatures nobody honest makes', () => {
  const both = (publicKey, message, signature, what) => {
    const node = verifyMessage(Buffer.from(publicKey), Buffer.from(message), Buffer.from(signature));
    assert.equal(web.verify(plain(publicKey), plain(message), plain(signature)), node, `${what}: the node (Node.js ${process.version}) says ${node}`);
    return node;
  };

  // A small-order point as public key. With R = s*B the equation holds whenever k times
  // the point is nothing, which takes no secret at all: such a key signs for nobody.
  for (const [order, encodings] of SMALL_ORDER) {
    for (const encoding of encodings) {
      const publicKey = Buffer.from(encoding, 'hex');
      const { s, point } = scalarAndPoint();
      let message;
      do message = crypto.randomBytes(16);
      while (littleEndian(sha512(point, publicKey, message)) % L % BigInt(order) !== 0n);
      const what = `public key ${encoding} of order ${order}, message ${hex(message)}, R ${hex(point)}`;
      assert.equal(both(publicKey, message, Buffer.concat([point, scalarBytes(s)]), what), false, what);
    }
  }

  // An honest key, and R the point that adds nothing: then s = k * secret fits the equation.
  for (let round = 0; round < 3; round++) {
    const { s: secret, point: publicKey } = scalarAndPoint();
    const R = Buffer.from(SMALL_ORDER[0][1][0], 'hex');
    const message = crypto.randomBytes(16);
    const s = (littleEndian(sha512(R, publicKey, message)) % L) * secret % L;
    assert.equal(both(publicKey, message, Buffer.concat([R, scalarBytes(s)]), 'R that adds nothing'), false);
  }

  // A key of mixed order is taken, and so is an R of mixed order, but never an R of small
  // order. Where only the looser equation 8*s*B = 8*R + 8*k*A holds, the answer is no.
  for (const [what, taken, message, signature] of MIXED) {
    assert.equal(both(Buffer.from(MIXED_KEY, 'hex'), Buffer.from(message), Buffer.from(signature, 'hex'), what), taken, what);
  }

  // s must be below the size of the group: s + L gives the same point, and is not taken.
  for (let round = 0; round < 8; round++) {
    const key = keyFromSeed(crypto.randomBytes(32));
    const message = crypto.randomBytes(40);
    const signature = signMessage(key, message);
    const s = littleEndian(signature.subarray(32));
    for (const more of [s + L, s + 2n * L, s + 14n * L].filter((n) => n < 1n << 256n)) {
      const what = `s + ${(more - s) / L} * L, seed ${hex(key.seed)}, message ${hex(message)}`;
      assert.equal(both(key.publicKey, message, Buffer.concat([signature.subarray(0, 32), scalarBytes(more)]), what), false, what);
    }
  }

  // Anything at all as key and signature: the same answer, and no crash.
  for (let round = 0; round < 200; round++) {
    const publicKey = crypto.randomBytes(32);
    const signature = crypto.randomBytes(64);
    if (round % 2) signature[63] &= 0x0f; // half of them with s in range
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
    'a private key seed in hex': hex(crypto.randomBytes(32)),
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
  // It is signed for this chain only, and the id GET /status shows is the hash reversed.
  assert.equal(verifyTx(decodeTx(fromHex(signed)), Buffer.from(CHAIN_ID, 'hex')), false, what);

  // Amounts as the node's API writes them, strings of digits, sign the same.
  assert.equal(web.signTx(JSON.parse(toJson(fields)), mine, CHAIN_ID), signed, `${what}, amounts as strings`);
  return signed;
}

test('every kind of transaction comes out byte for byte as the node signs it', () => {
  assert.equal(displayHash(chainIdOfNode), CHAIN_ID);
  const seed = crypto.randomBytes(32);
  const seen = new Set();
  for (const [name, body] of Object.entries(TRANSACTIONS)) {
    for (const header of HEADERS) {
      seen.add(sameTransaction({ ...header, ...body }, seed, `${name}, seed ${hex(seed)}, chain ${CHAIN_ID}`));
    }
  }
  assert.equal(seen.size, Object.keys(TRANSACTIONS).length * HEADERS.length - HEADERS.length); // no memo and a null memo are the same bytes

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
  const makers = {
    transfer: () => ({ to: id(), amount: amount() }),
    propose: () => ({
      raise: amount(),
      mint: amount(),
      burn: amount(),
      backing: amount(),
      payments: Array.from({ length: crypto.randomInt(33) }, () => ({ to: id(), amount: amount() })),
      steps: Array.from({ length: crypto.randomInt(7) }, () => ({ param: pick(['rent', 'fee', 'backing', 'lead', 'window', 'miners', 'stash', 'blocktime', 'blocksize']), direction: pick(['halve', 'up']) })),
      memo: crypto.randomInt(2) ? key() : null,
    }),
    back: () => ({ proposal: proposal(), key: key(), amount: amount() }),
    bid: () => ({ proposal: proposal(), key: key(), auction: pick(['mint', 'nonmint']), stash: amount() }),
    offer: () => ({ proposal: proposal(), key: key(), auction: pick(['mint', 'nonmint']), stash: amount() }),
    buyback: () => ({ amount: amount(), memo: crypto.randomInt(2) ? key() : null }),
  };
  for (let round = 0; round < 48; round++) {
    const type = Object.keys(makers)[round % 6];
    const fields = { type, nonce: count(), born: count(), fee: amount(), ...makers[type]() };
    const seed = crypto.randomBytes(32);
    sameTransaction(fields, seed, `seed ${hex(seed)}, chain ${CHAIN_ID}, fields ${toJson(fields)}`);
  }
});

test("what the node's code refuses to sign, the library refuses in the same words", () => {
  const seed = crypto.randomBytes(32);
  const mine = web.keyFromSeed(plain(seed));
  const theirs = keyFromSeed(seed);
  const header = HEADERS[0];
  const refused = {
    'no type': { ...header },
    'an unknown type': { ...header, type: 'gift', to: ALICE, amount: 1n },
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
    'a proposal with 256 payments': { ...header, ...TRANSACTIONS['propose that only burns, steps left out'], payments: Array.from({ length: 256 }, () => ({ to: ALICE, amount: 1n })) },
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
    'a memo of 5 bytes': { ...header, type: 'buyback', amount: 1n, memo: '0102030405' },
    'a memo that is not hex': { ...header, type: 'buyback', amount: 1n, memo: 'hello' },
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
  // A 256-hash block reward, no rent, and a smallest fee of 4 hashes.
  const params = scaled({ initialBits: 0x2000ffff, targetSpacing: 60, asertHalflife: 600, rentDivisor: 0, minFee: 4n });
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
    mine(Buffer.from(key.id, 'hex')); // block 1 pays its 256 hashes to the page's key

    const status = await get('/status');
    assert.equal(status.chainId, displayHash(node.chain.chainId));
    const account = await get(`/account/${address}`);
    assert.deepEqual([account.exists, account.hashes, account.born, account.nextNonce], [true, '256', 1, 0]);
    assert.equal(status.minimums.fee, '4');
    const fee = BigInt(status.minimums.fee) * 2n; // what the CLI pays unless told otherwise

    const transfer = web.signTx({ type: 'transfer', to: web.decodeAddress(friend), amount: web.parseAmount('0.0000000000000001'), fee, nonce: account.nextNonce, born: account.born }, key, status.chainId); // 100 hashes, as a page would type them: in exahashes
    assert.deepEqual(await post(transfer), { status: 200, id: web.txId(transfer) });

    // A second one while the first still waits: nextNonce has counted it, nonce has not.
    const waiting = await get(`/account/${address}`);
    assert.deepEqual([waiting.nonce, waiting.nextNonce, waiting.born], [0, 1, 1]);
    const memo = web.toHex(web.sha256(web.fromHex('c0ffee')));
    const buyback = web.signTx({ type: 'buyback', amount: '7', memo, fee: String(fee), nonce: waiting.nextNonce, born: waiting.born }, key, status.chainId);
    assert.deepEqual(await post(buyback), { status: 200, id: web.txId(buyback) });
    assert.deepEqual((await get('/mempool')).map((tx) => tx.id), [web.txId(transfer), web.txId(buyback)]);

    // Signed for the hash as the API prints it, rather than the hash itself: no good.
    const unreversed = web.toHex(web.fromHex(status.chainId).reverse());
    const wrongChain = web.signTx({ type: 'buyback', amount: 1n, fee, nonce: 2, born: 1 }, key, unreversed);
    assert.deepEqual(await post(wrongChain), { status: 400, error: 'bad signature' });

    mine(Buffer.alloc(20, 1)); // block 2 carries both
    const block = await get('/block/latest');
    assert.deepEqual(block.txs.map((tx) => [tx.id, tx.type, tx.from]), [[web.txId(transfer), 'transfer', address], [web.txId(buyback), 'buyback', address]]);
    assert.equal(block.txs[1].memo, memo);
    assert.equal((await get(`/account/${friend}`)).hashes, '100');
    const after = await get(`/account/${address}`);
    assert.deepEqual([after.hashes, after.nonce, after.nextNonce], [String(256n - 100n - 7n - 2n * fee), 2, 2]);
  } finally {
    await node.close();
  }
});

test('signing takes milliseconds', (t) => {
  const key = web.keyFromSeed(random(32));
  const fields = { ...HEADERS[0], ...TRANSACTIONS['propose with payments and steps'] };
  const runs = 40;
  const time = (work) => {
    const start = performance.now();
    for (let i = 0; i < runs; i++) work(i);
    return (performance.now() - start) / runs;
  };
  const message = random(200);
  const signing = time(() => web.sign(key, message));
  const transaction = time((i) => web.signTx({ ...fields, nonce: i }, key, CHAIN_ID));
  const checking = time(() => web.verify(key.publicKey, message, web.sign(key, message))) - signing;
  t.diagnostic(`one signature ${signing.toFixed(2)} ms, one signed transaction ${transaction.toFixed(2)} ms, one check ${checking.toFixed(2)} ms`);
  assert.ok(signing < 100 && transaction < 100, `a signature took ${signing.toFixed(1)} ms and a signed transaction ${transaction.toFixed(1)} ms; both should be far below 100`);
});
