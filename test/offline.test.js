// Watch-only requests and the cold wallet: a request written by the site, signed by the
// code the cold wallet runs, must be exactly the transaction the node's own code signs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { keyFromPassphrase, makeRequest, readRequest, describeRequest, signRequest, readSigned, readAnswer, memoWords, cutCharacter } from '../web/lib/offline.js';
import { encodeAddress as webAddress, keyFromSeed as webKey } from '../web/lib/hashstash.js';
import { keyFromSeed, seedFromPassphrase, encodeAddress, SEED_BYTES } from '../src/keys.js';
import { signTx, decodeTx, verifyTx } from '../src/tx.js';
import { sha256, sha256d, toHex } from '../src/util.js';
import { buildCold, STATED_HASH } from '../scripts/build-cold.js';
import { eh } from '../test-support/amounts.js';

const CHAIN_RAW = sha256(Buffer.from('a chain'));
const CHAIN = Buffer.from(CHAIN_RAW).reverse().toString('hex'); // as GET /status shows it
const other = (name) => toHex(keyFromSeed(seedFromPassphrase(name)).id);
const proposer = keyFromSeed(seedFromPassphrase('a proposer'));
const PROPOSAL = { type: 'propose', nonce: 0, born: 1, fee: 1n, raise: 100000n, mint: 50000n, burn: 100000n, backing: 5000n, payments: [] };
const PROPOSAL_HEX = toHex(signTx(PROPOSAL, proposer, CHAIN_RAW));
const proposalId = (hex) => toHex(sha256d(Buffer.from(hex, 'hex')));
const KEY = proposalId(PROPOSAL_HEX);
const sampleRequest = (tx, from) => makeRequest(tx, from, CHAIN, PROPOSAL_HEX);
const collateral = 'The two markets share collateral. Existing orders can reduce the extra amount locked.';
const hexOf = (words) => Buffer.from(words, 'utf8').toString('hex');
const LONG_WORDS = 'what is signed is what was shown. '.repeat(2400); // 81,600 bytes: more than fits in 16 bits

const SAMPLES = [
  { type: 'transfer', nonce: 0, born: 3, fee: 52n, to: other('bob'), amount: 123456789012345678901234567890n },
  { type: 'buyback', nonce: 1, born: 3, fee: 9n, amount: 1234n, memo: null },
  { type: 'buyback', nonce: 2, born: 3, fee: 9n, amount: 1n, memo: 'ab'.repeat(32) },
  {
    type: 'propose',
    nonce: 3,
    born: 3,
    fee: 60n,
    raise: 100000n,
    mint: 50000n,
    burn: 40000n,
    backing: 5000n,
    payments: [
      { to: other('carol'), amount: 35000n },
      { to: other('dave'), amount: 25000n },
    ],
    steps: [
      { param: 'rent', direction: 'halve' },
      { param: 'window', direction: 'up' },
      { param: 'blocktime', direction: 'halve' },
      { param: 'stash', direction: 'halve' },
    ],
  },
  { type: 'propose', nonce: 4, born: 3, fee: 60n, raise: 7n, mint: 3n, burn: 7n, backing: 1n, payments: [], steps: [], memo: 'cd'.repeat(32) },
  { type: 'back', nonce: 5, born: 3, fee: 12n, proposal: 4, key: KEY, amount: 777n },
  { type: 'bid', nonce: 6, born: 3, fee: 12n, proposal: 4, key: KEY, auction: 'mint', stash: 60000n },
  { type: 'offer', nonce: 7, born: 3, fee: 12n, proposal: 4, key: KEY, auction: 'nonmint', stash: 1n },
  // Any kind of transaction can carry a memo, of any length.
  { type: 'transfer', nonce: 8, born: 3, fee: 60n, to: other('bob'), amount: 5n, memo: hexOf('rent for March') },
  { type: 'back', nonce: 9, born: 3, fee: 12n, proposal: 4, key: KEY, amount: 777n, memo: '00' },
  { type: 'bid', nonce: 10, born: 3, fee: 12n, proposal: 4, key: KEY, auction: 'mint', stash: 60000n, memo: 'e2'.repeat(300) },
  { type: 'offer', nonce: 11, born: 3, fee: 12n, proposal: 4, key: KEY, auction: 'nonmint', stash: 1n, memo: hexOf(LONG_WORDS) },
];

test('a passphrase gives the key SHAKE256 of its exact UTF-8 text', () => {
  for (const phrase of ['correct horse battery staple', ' leading space', 'UPPER', 'upper', 'pässwörd ✓ 鍵', 'x']) {
    // The 57 bytes a key seed takes, of SHAKE256 as Node's own hashing gives it.
    const seed = createHash('shake256', { outputLength: SEED_BYTES }).update(Buffer.from(phrase, 'utf8')).digest();
    assert.equal(seed.length, 57);
    assert.equal(toHex(seedFromPassphrase(phrase)), toHex(seed), phrase);
    const theirs = keyFromSeed(seed);
    const ours = keyFromPassphrase(phrase);
    assert.equal(toHex(Buffer.from(ours.seed)), toHex(theirs.seed), phrase);
    assert.equal(toHex(Buffer.from(ours.publicKey)), toHex(theirs.publicKey), phrase);
    assert.equal(webAddress(ours.id), encodeAddress('hash', theirs.id), phrase);
  }
  // Every character counts.
  assert.notEqual(keyFromPassphrase('upper').id, keyFromPassphrase('UPPER').id);
  assert.notEqual(keyFromPassphrase('a b').id, keyFromPassphrase('a  b').id);
  assert.notEqual(keyFromPassphrase('x').id, keyFromPassphrase('x ').id);
  // The same letter written two ways (one character, or a letter and its accent) is two passphrases: nothing is tidied.
  assert.notEqual(keyFromPassphrase('ä').id, keyFromPassphrase('ä').id);
  assert.throws(() => keyFromPassphrase(''), /type a passphrase/);
  assert.throws(() => seedFromPassphrase(''), /type a passphrase/);
});

test('a request signed by the cold wallet is the transaction the node itself would sign', () => {
  const phrase = 'the cold one';
  const cold = keyFromPassphrase(phrase);
  const reference = keyFromSeed(seedFromPassphrase(phrase));
  const from = webAddress(cold.id);
  for (const fields of SAMPLES) {
    const request = sampleRequest(fields, from);
    const order = fields.type === 'bid' || fields.type === 'offer';
    assert.match(request, order ? /^hashstash:order:[A-Za-z0-9_-]+$/ : /^hashstash:tx:[A-Za-z0-9_-]+$/);
    const answer = signRequest(request, cold);
    assert.match(answer, /^hashstash:signed:[0-9a-f]+$/);
    const hex = readSigned(answer);
    assert.equal(hex, toHex(signTx(fields, reference, CHAIN_RAW)), fields.type);
    const decoded = decodeTx(Buffer.from(hex, 'hex'));
    assert.ok(verifyTx(decoded, CHAIN_RAW), fields.type);
    assert.equal(decoded.sender, toHex(reference.id));
    assert.equal(decoded.memo, fields.memo ?? null, fields.type); // the memo is in what was signed, to the byte
    assert.equal(readSigned(hex), hex); // bare hex is taken too
  }
});

test('offline signing distinguishes setting and clearing a public account memo from attaching a payment note', () => {
  const cold = keyFromPassphrase('memo signer');
  const from = webAddress(cold.id);
  const request = (memo) => makeRequest({ type: 'setmemo', nonce: 12, born: 3, fee: 50n, memo }, from, CHAIN);
  const clear = request(null);
  const set = request(hexOf(LONG_WORDS));
  const { does, memo } = describeRequest(readRequest(set));
  assert.match(does[0], /Set your public account memo.*rent/);
  assert.equal(does[1], 'New account memo (81,600 bytes)');
  assert.equal(memo, `"${LONG_WORDS}"`);
  assert.match(describeRequest(readRequest(clear)).does[0], /Clear your public account memo/);
  assert.equal(describeRequest(readRequest(request('00ff'))).memo, '00ff');
  for (const text of [set, clear]) {
    const answer = signRequest(text, cold);
    const tx = decodeTx(Buffer.from(readAnswer(answer, text), 'hex'));
    assert.ok(verifyTx(tx, CHAIN_RAW));
    assert.equal(tx.type, 'setmemo');
    assert.equal(tx.memo, text === clear ? null : hexOf(LONG_WORDS));
    assert.throws(() => readAnswer(answer, text === clear ? set : clear), /not the one/);
  }
});

test('a request reads back as what was written, and says what it does in words', () => {
  const from = webAddress(keyFromPassphrase('reader').id);
  for (const fields of SAMPLES) {
    const request = readRequest(sampleRequest(fields, from));
    assert.equal(request.chain, CHAIN);
    assert.equal(request.from, from);
    assert.equal(request.tx.type, fields.type);
    assert.equal(request.tx.nonce, fields.nonce);
    assert.equal(request.tx.fee, fields.fee);
    assert.equal(request.tx.memo, fields.memo ?? null);
    const { does, facts } = describeRequest(request);
    assert.ok(does.length >= 1);
    // Every field that gets signed is on the page: also the two that only tie the
    // transaction down, the account's own block and, where a proposal is named, its key.
    const named = ['back', 'bid', 'offer'].includes(fields.type);
    assert.deepEqual(facts.map(([name]) => name), ['Fee', 'From', 'Transaction number', 'Account created in block', ...(named ? ['Proposal entered by'] : []), 'Chain']);
    assert.deepEqual(facts.find(([name]) => name === 'Account created in block'), ['Account created in block', '3']);
    if (named) assert.deepEqual(facts.find(([name]) => name === 'Proposal entered by'), ['Proposal entered by', KEY]);
  }
  // Two requests that differ in one signed field never read the same.
  const read = (fields) => JSON.stringify(describeRequest(readRequest(sampleRequest(fields, from))));
  assert.notEqual(read(SAMPLES[0]), read({ ...SAMPLES[0], born: 4000000 }));
  assert.notEqual(read(SAMPLES[5]), read({ ...SAMPLES[5], key: '88'.repeat(32) }));
  assert.throws(() => read({ ...SAMPLES[6], key: '88'.repeat(32) }), /proposal key/);
  const words = (fields) => describeRequest(readRequest(sampleRequest(fields, from))).does;
  // Hashes are shown in exahashes (EH) and stash in stash, to the last unit: a request
  // carries them as whole numbers of single hashes, and the signer writes them as people read them.
  assert.deepEqual(words(SAMPLES[0]), [`Send 123456789012.34567890123456789 EH to ${encodeAddress('hash', other('bob'))}`]);
  assert.deepEqual(words(SAMPLES[1]), ['Pay 0.000000000000001234 EH into the buyback']);
  assert.deepEqual(words(SAMPLES[2]), ['Pay 0.000000000000000001 EH into the buyback', 'Attach the memo below (32 bytes)']);
  assert.deepEqual(words(SAMPLES[3]), [
    'If the proposal passes, raise 0.0000000000001 EH by minting 0.00000000000005 extra stash at 2 EH per stash',
    `If it passes, pay ${eh(35000)} EH to ${encodeAddress('hash', other('carol'))}`,
    `If it passes, pay ${eh(25000)} EH to ${encodeAddress('hash', other('dave'))}`,
    `If it passes, burn ${eh(40000)} EH`,
    'If it passes, halve the rent',
    'If it passes, raise the stability window by half',
    'If it passes, halve the block time',
    'If it passes, halve the scheduled stash per governance day',
    `Back it with ${eh(5000)} EH`,
  ]);
  const increase = { ...SAMPLES[3], steps: [{ param: 'stash', direction: 'up' }] };
  assert.ok(words(increase).includes('If it passes, raise the scheduled stash per governance day by half'));
  assert.match(words(SAMPLES[4])[0], /≈2\.333333333333 EH per stash/);
  // A memo is shown before it is signed, like everything else that gets signed: the last line names it, on every kind.
  assert.deepEqual(words(SAMPLES[4]).slice(1), [`If it passes, burn ${eh(7)} EH`, `Back it with ${eh(1)} EH`, 'Attach the memo below (32 bytes)']);
  assert.deepEqual(words(SAMPLES[5]), [`Back proposal 4 with ${eh(777)} EH`]);
  const quote = 'Price 2 EH per stash (0.0000000000001 EH for 0.00000000000005 stash)';
  assert.deepEqual(words(SAMPLES[6]), [`Bid for ${eh(60000)} stash in the pass market of proposal 4`, quote, `If filled in full, pay up to ${eh(120000)} EH before fees`, collateral]);
  assert.deepEqual(words(SAMPLES[7]), ['Offer 0.000000000000000001 stash for sale in the fail market of proposal 4', quote, `If filled in full, receive at least ${eh(2)} EH before fees`, collateral]);
  assert.deepEqual(words(SAMPLES[8]), [`Send 0.000000000000000005 EH to ${encodeAddress('hash', other('bob'))}`, 'Attach the memo below (14 bytes)']);
  assert.deepEqual(words(SAMPLES[9]), [`Back proposal 4 with ${eh(777)} EH`, 'Attach the memo below (1 byte)']);
  assert.deepEqual(words(SAMPLES[10]), [...words(SAMPLES[6]), 'Attach the memo below (300 bytes)']);
  assert.deepEqual(words(SAMPLES[11]), [...words(SAMPLES[7]), 'Attach the memo below (81,600 bytes)']);
  for (const fields of SAMPLES.filter((sample) => !sample.memo)) assert.ok(!words(fields).some((line) => /memo/i.test(line)), fields.type);
  // And an amount of the size people hold reads the way the site shows it.
  assert.deepEqual(words({ ...SAMPLES[0], amount: 1500000000000000000n }), [`Send 1.5 EH to ${encodeAddress('hash', other('bob'))}`]);
  assert.deepEqual(describeRequest(readRequest(makeRequest({ ...SAMPLES[0], fee: 12092260946n }, from, CHAIN))).facts[0], ['Fee', '0.000000012092260946 EH']);
});

test('the signer checks the proposal named in an order and calculates the price and full-fill amounts itself', () => {
  const from = webAddress(keyFromPassphrase('buyer').id);
  const review = (proposal, type, stash) => {
    const signed = toHex(signTx(proposal, proposer, CHAIN_RAW));
    const order = { ...SAMPLES[6], type, key: proposalId(signed), stash };
    const request = readRequest(makeRequest(order, from, CHAIN, signed));
    assert.deepEqual(request.terms, { raise: proposal.raise, mint: proposal.mint });
    const { does, facts } = describeRequest(request);
    assert.deepEqual(facts[0], ['Fee', `${eh(order.fee)} EH`]);
    return does;
  };
  const unit = 10n ** 18n;
  const human = { ...PROPOSAL, raise: 100n * unit, burn: 100n * unit, mint: 50n * unit };
  assert.deepEqual(review(human, 'bid', unit).slice(1), ['Price 2 EH per stash (100 EH for 50 stash)', 'If filled in full, pay up to 2 EH before fees', collateral]);
  const tiny = { ...PROPOSAL, raise: 1n, burn: 1n, mint: unit };
  assert.equal(review(tiny, 'offer', unit)[1], 'Price 0.000000000000000001 EH per stash (0.000000000000000001 EH for 1 stash)');
  assert.match(review({ ...tiny, mint: 2n ** 128n - 1n }, 'bid', 1n)[1], /^Price ≈0\.0+[1-9]/);
  // At 7/3, a single unit costs three hashes to buy and returns two to sell.
  assert.equal(review(SAMPLES[4], 'bid', 1n)[2], `If filled in full, pay up to ${eh(3)} EH before fees`);
  assert.equal(review(SAMPLES[4], 'offer', 1n)[2], `If filled in full, receive at least ${eh(2)} EH before fees`);
  // Include payments, steps and each size of memo prefix possible in a block.
  for (const size of [0, 252, 253, 65535, 65536]) {
    assert.match(review({ ...SAMPLES[3], memo: 'ab'.repeat(size) }, 'bid', 5n)[1], /^Price 2 EH per stash/);
  }
});

test('a many-recipient proposal can be reviewed, signed, and verified as the terms of an order', () => {
  const wallet = keyFromPassphrase('a proposer');
  const from = webAddress(wallet.id);
  const count = 300;
  const payments = Array.from({ length: count }, (_, i) => ({ to: i.toString(16).padStart(40, '0'), amount: 1n }));
  const fields = { ...PROPOSAL, raise: BigInt(count), burn: 0n, payments, steps: [{ param: 'candidates', direction: 'up' }] };
  const request = makeRequest(fields, from, CHAIN);
  const { does } = describeRequest(readRequest(request));
  assert.equal(does.filter((line) => line.startsWith('If it passes, pay ')).length, count);
  assert.ok(does.includes('If it passes, raise the competing proposal limit by half'));
  const signed = readAnswer(signRequest(request, wallet), request);
  assert.equal(signed, toHex(signTx(fields, proposer, CHAIN_RAW)));
  const bid = { ...SAMPLES[6], key: proposalId(signed) };
  const order = makeRequest(bid, from, CHAIN, signed);
  assert.deepEqual(readRequest(order).terms, { raise: fields.raise, mint: fields.mint });
  assert.equal(readAnswer(signRequest(order, wallet), order), toHex(signTx(bid, proposer, CHAIN_RAW)));
});

test('an order needs its original signed proposal, even on direct input to the offline signer', () => {
  const cold = keyFromPassphrase('trader');
  const from = webAddress(cold.id);
  const order = SAMPLES[6];
  const original = sampleRequest(order, from);
  const body = JSON.parse(Buffer.from(original.slice('hashstash:order:'.length), 'base64url'));
  assert.equal(body.proposalHex, PROPOSAL_HEX);
  const encode = (data) => 'hashstash:order:' + Buffer.from(JSON.stringify(data)).toString('base64url');
  const refuse = (proposalHex, pattern, key = KEY) => {
    const changed = encode({ ...body, proposalHex, tx: { ...body.tx, key } });
    assert.throws(() => signRequest(changed, cold), pattern);
  };
  for (const tx of [SAMPLES[6], SAMPLES[7]]) {
    assert.throws(() => makeRequest(tx, from, CHAIN), /needs the signed proposal/);
    assert.throws(() => readRequest(sampleRequest(tx, from).replace('hashstash:order:', 'hashstash:tx:')), /need a new hashstash:order:/);
  }
  assert.throws(() => readRequest(sampleRequest(SAMPLES[0], from).replace('hashstash:tx:', 'hashstash:order:')), /only bids and offers/);
  refuse(undefined, /needs the signed proposal/);
  for (const hex of [PROPOSAL_HEX.toUpperCase(), '123', 'xx']) refuse(hex, /invalid signed proposal hex/);
  refuse(toHex(signTx(SAMPLES[3], proposer, CHAIN_RAW)), /proposal key/);
  assert.throws(() => signRequest(encode({ ...body, chain: '11'.repeat(32) }), cold), /signature is invalid for this chain/);
  const altered = PROPOSAL_HEX.slice(0, -2) + 'ff';
  refuse(altered, /signature is invalid/, proposalId(altered));
  const trimmed = PROPOSAL_HEX.slice(0, -2);
  refuse(trimmed, /cut short/, proposalId(trimmed));
  const extra = PROPOSAL_HEX + '00';
  refuse(extra, /invalid proposal memo length/, proposalId(extra));
  // The base proposal has no payments, steps or memo. Replace its payment count.
  const countAt = 2 * (1 + 57 + 8 + 8 + 16 + 4 * 16);
  for (const value of ['fd0000', 'fe00000000', 'ff0000000000000000', 'feffffffff']) {
    const hex = PROPOSAL_HEX.slice(0, countAt) + value + PROPOSAL_HEX.slice(countAt + 2);
    refuse(hex, /payment count|cut short/, proposalId(hex));
  }
  const wrong = (fields, pattern) => {
    const hex = toHex(signTx(fields, proposer, CHAIN_RAW));
    refuse(hex, pattern, proposalId(hex));
  };
  wrong(SAMPLES[0], /not a proposal/);
  wrong({ ...PROPOSAL, raise: 0n }, /positive raise/);
  wrong({ ...PROPOSAL, mint: 0n }, /positive raise/);
  wrong({ ...PROPOSAL, burn: 1n }, /do not match the raise/);
  wrong({ ...PROPOSAL, payments: [{ to: other('bob'), amount: 0n }] }, /payment must be positive/);
  const step = { param: 'lead', direction: 'up' };
  wrong({ ...PROPOSAL, steps: [step, step] }, /invalid proposal step/);
  // Extra price fields from the site never affect the verified terms.
  const substituted = encode({ ...body, terms: { raise: '1', mint: '1' }, tx: { ...body.tx, price: '1' } });
  assert.deepEqual(describeRequest(readRequest(substituted)), describeRequest(readRequest(original)));
});

test('a memo is shown whole before it is signed, apart from the lines: its words if it reads as words, otherwise its hex', () => {
  const from = webAddress(keyFromPassphrase('reader').id);
  /** The line that names the memo, and the memo as it stands below the lines. */
  const shown = (memo, fields = SAMPLES[0]) => {
    const { does, memo: below } = describeRequest(readRequest(sampleRequest({ ...fields, memo }, from)));
    return [does.at(-1), below];
  };
  const count = (words) => `${Buffer.byteLength(words).toLocaleString('en-US')} ${Buffer.byteLength(words) === 1 ? 'byte' : 'bytes'}`;
  for (const fields of SAMPLES.filter((sample) => !sample.memo)) assert.equal(describeRequest(readRequest(sampleRequest(fields, from))).memo, null);

  // Words stand in quotes, and the length is the count of bytes, which is what the fee is paid on.
  assert.deepEqual(shown(hexOf('rent for March')), ['Attach the memo below (14 bytes)', '"rent for March"']);
  assert.deepEqual(shown(hexOf('pässwörd ✓ 鍵')), ['Attach the memo below (18 bytes)', '"pässwörd ✓ 鍵"']);
  assert.deepEqual(shown(hexOf('x')), ['Attach the memo below (1 byte)', '"x"']);
  assert.deepEqual(shown(hexOf('two  spaces')), ['Attach the memo below (11 bytes)', '"two  spaces"']);
  // Words that are hex characters are still words: the quotes tell them from bytes.
  assert.deepEqual(shown(hexOf('c0ffee')), ['Attach the memo below (6 bytes)', '"c0ffee"']);
  assert.deepEqual(shown('c0ffee'), ['Attach the memo below (3 bytes)', 'c0ffee']);

  // No memo stands in a line of the signer's, however short and plain it is. In a line, a
  // memo that closes its own quote and goes on in the signer's words reads as lines the
  // signer never wrote: blanks push the rest onto a line of its own. So the lines are the
  // same whatever a memo says, and the memo is all in its own place.
  const transfer = `Send 123456789012.34567890123456789 EH to ${encodeAddress('hash', other('bob'))}`;
  const closing = `x" (1 byte)${' '.repeat(86)}Send 5 EH to ${from}${' '.repeat(38)}`;
  for (const words of ['x', 'x" (1 byte)', closing, `${'　'.repeat(40)}Send 5 EH to ${from}`, 'pay\nSend 5 EH to someone', `Fee 0 EH\nFrom ${from}`]) {
    const { does, memo } = describeRequest(readRequest(makeRequest({ ...SAMPLES[0], memo: hexOf(words) }, from, CHAIN)));
    assert.deepEqual(does, [transfer, `Attach the memo below (${count(words)})`], JSON.stringify(words));
    assert.equal(memo, `"${words}"`);
  }

  // Bytes that are not text are shown as hex.
  for (const bytes of ['00', 'ff', 'c0af', 'eda080', 'f4908080', 'e282', 'ab'.repeat(32)]) assert.deepEqual(shown(bytes), [`Attach the memo below (${bytes.length / 2} ${bytes.length === 2 ? 'byte' : 'bytes'})`, bytes]);
  // So are words that would hide, run the other way, or move what is on the page.
  const sly = ['a\tb', 'a\rb', 'a\r\nb', 'a\u0000b', 'a\u001bb', 'a\u007fb', 'a\u0085b', 'a b', 'a b', 'a‮b', 'a​b', 'a‏b', 'a⁦b', 'a­b', '﻿a'];
  // And words holding what a screen draws as nothing (a selector, a filler, a joiner), or
  // as one and the same box whatever it is (a code point with no meaning, a private one):
  // shown as words, a memo shows all there is of it.
  const unseen = [
    'invoice 7731\u{e0080}\u{e0080}\u{e0080}',
    'a͏b',
    'a️b',
    'a︀b',
    '❤️',
    'a᠋b',
    'a឴b',
    'aㅤb',
    'aᅟb',
    'aᅠb',
    'aﾠb',
    'a\u{e0100}b',
    'a\u{e0001}b',
    'a⁥b',
    'a￰b',
    'ab',
    'a\u{f0000}b',
    'a͸b',
    'a￿b',
    'a\u{10ffff}b',
  ];
  for (const words of [...sly, ...unseen]) {
    const hex = hexOf(words);
    assert.deepEqual(shown(hex), [`Attach the memo below (${hex.length / 2} bytes)`, hex], JSON.stringify(words));
    assert.equal(memoWords(Uint8Array.from(Buffer.from(hex, 'hex'))), null, JSON.stringify(words));
  }
  // What a reader sees stays words: letters of any script, accents on them, signs, pictures, blanks.
  for (const words of ['naïve café', 'é', 'سلام 100', '日本語', '\u{1f600}', 'a b', 'a　b', '½ ± €', ' x ', '"']) {
    assert.deepEqual(shown(hexOf(words)), [`Attach the memo below (${count(words)})`, `"${words}"`], JSON.stringify(words));
  }

  // Words of several lines, a long memo, and bytes by the tens of thousands: all of it, as it is.
  assert.deepEqual(shown(hexOf('one\n\ntwo\n')), ['Attach the memo below (9 bytes)', '"one\n\ntwo\n"']);
  assert.deepEqual(shown('0a'), ['Attach the memo below (1 byte)', '"\n"']);
  assert.deepEqual(shown(hexOf('w'.repeat(199))), ['Attach the memo below (199 bytes)', `"${'w'.repeat(199)}"`]);
  assert.deepEqual(shown(hexOf(LONG_WORDS)), ['Attach the memo below (81,600 bytes)', `"${LONG_WORDS}"`]);
  const bytes = createHash('shake256', { outputLength: 70000 }).update('not words').digest('hex');
  assert.deepEqual(shown(bytes), ['Attach the memo below (70,000 bytes)', bytes]);
  // The same on every kind of transaction.
  for (const fields of SAMPLES) {
    assert.deepEqual(shown(hexOf('a memo'), fields), ['Attach the memo below (6 bytes)', '"a memo"'], fields.type);
    assert.deepEqual(shown(bytes, fields), ['Attach the memo below (70,000 bytes)', bytes], fields.type);
  }
});

test('where only the start of a memo is at hand, it is read up to a character that was cut, and no further', () => {
  const bytesOf = (hex) => Uint8Array.from(Buffer.from(hex, 'hex'));
  // How many bytes at the end begin a character that is not all there.
  const cuts = [
    ['', 0],
    ['61', 0],
    ['61c3', 1], // the first of two
    ['61c3a9', 0],
    ['61e2', 1], // the first of three
    ['61e282', 2],
    ['61e282ac', 0],
    ['61f0', 1], // the first of four
    ['61f09f', 2],
    ['61f09f98', 3],
    ['61f09f9880', 0],
    // Bytes that could never begin a character are not a cut: they are not text.
    ['61ff', 0],
    ['61ffffff', 0],
    ['61c0', 0],
    ['61f5', 0],
    ['80', 0],
    ['808080', 0],
  ];
  for (const [hex, drop] of cuts) assert.equal(cutCharacter(bytesOf(hex)), drop, hex);
  // So the start of words reads as words, and the start of bytes as bytes.
  const start = (hex) => {
    const bytes = bytesOf(hex);
    return memoWords(bytes.subarray(0, bytes.length - cutCharacter(bytes)));
  };
  assert.equal(start(`${'61'.repeat(253)}f09f98`), 'a'.repeat(253));
  assert.equal(start(`${'61'.repeat(253)}ffffff`), null);
  assert.equal(start(`${'61'.repeat(255)}c3`), 'a'.repeat(255));
  assert.equal(start(`${'61'.repeat(255)}ff`), null);
});

test('an answer is taken for a request only if it is that request, signed', () => {
  const cold = keyFromPassphrase('the cold one');
  const from = webAddress(cold.id);
  for (const fields of SAMPLES) {
    const request = sampleRequest(fields, from);
    const answer = signRequest(request, cold);
    assert.equal(readAnswer(answer, request), readSigned(answer), fields.type);
    assert.equal(readAnswer(readSigned(answer), request), readSigned(answer), fields.type); // bare hex is taken too
    // The answer to any other request is not: one field apart is enough.
    for (const change of [{ fee: fields.fee + 1n }, { nonce: fields.nonce + 1 }, { born: fields.born + 1 }, { memo: fields.memo ? null : '00' }]) {
      assert.throws(() => readAnswer(signRequest(sampleRequest({ ...fields, ...change }, from), cold), request), /not the one this request asks for/, `${fields.type} ${Object.keys(change)[0]}`);
    }
    for (const sample of SAMPLES.filter((sample) => sample !== fields)) {
      assert.throws(() => readAnswer(signRequest(sampleRequest(sample, from), cold), request), /not the one this request asks for/, `${fields.type} for ${sample.type}`);
    }
    // Nor the same fields signed by another key: the request names who sends.
    const stranger = keyFromPassphrase('a stranger');
    assert.throws(() => readAnswer(signRequest(sampleRequest(fields, webAddress(stranger.id)), stranger), request), /not the one this request asks for/, fields.type);
    // Nor a piece of it, nor anything that is no transaction.
    assert.throws(() => readAnswer(readSigned(answer).slice(0, -2), request), /not the one this request asks for/);
    assert.throws(() => readAnswer(`${readSigned(answer)}00`, request), /not the one this request asks for/);
    assert.throws(() => readAnswer('00', request), /not the one this request asks for/);
    assert.throws(() => readAnswer('hashstash:signed:xyz', request), /not a signed transaction/);
  }
});

test('answers are verified against the requested chain and signature before broadcast', () => {
  const cold = keyFromPassphrase('the cold one');
  const from = webAddress(cold.id);
  const request = makeRequest(SAMPLES[0], from, CHAIN);
  const answer = signRequest(request, cold);
  const otherChain = makeRequest(SAMPLES[0], from, '44'.repeat(32));
  assert.throws(() => readAnswer(answer, otherChain), /not the one this request asks for/);
  assert.throws(() => readAnswer(answer.slice(0, -2) + 'ff', request), /not the one this request asks for/);
});

test('the signer refuses a request for another address, and anything that is not a sound request', () => {
  const mine = keyFromPassphrase('mine');
  const theirs = webAddress(keyFromPassphrase('theirs').id);
  assert.throws(() => signRequest(makeRequest(SAMPLES[0], theirs, CHAIN), mine), /this request is for hash1.*this key belongs to hash1/);

  const encode = (body) => `hashstash:tx:${Buffer.from(JSON.stringify(body)).toString('base64url')}`;
  const good = { chain: CHAIN, from: theirs, tx: { type: 'transfer', nonce: 0, born: 1, fee: '5', to: theirs, amount: '10' } };
  assert.equal(readRequest(encode(good)).tx.amount, 10n);
  const broken = (change, pattern) => {
    const body = structuredClone(good);
    change(body);
    assert.throws(() => readRequest(encode(body)), pattern);
  };
  broken((b) => (b.tx.amount = '1.5'), /amount is not a whole number/);
  broken((b) => (b.tx.amount = 10), /amount is not a whole number/);
  broken((b) => (b.tx.amount = '-1'), /amount is not a whole number/);
  broken((b) => (b.tx.fee = '01'), /fee is not a whole number/);
  broken((b) => (b.tx.nonce = 1.5), /transaction number is not a whole number/);
  broken((b) => (b.tx.to = `${theirs.slice(0, -1)}${theirs.endsWith('q') ? 'p' : 'q'}`), /recipient is not an address/);
  broken((b) => (b.tx.type = 'mint'), /does not know/);
  broken((b) => (b.chain = 'abc'), /chain is not 64 hex/);
  broken((b) => delete b.tx, /damaged/);
  assert.throws(() => readRequest('hello'), /not a signing request/);
  assert.throws(() => readRequest('hashstash:tx:%%%'), /damaged/);
  assert.throws(() => readSigned('hashstash:signed:xyz'), /not a signed transaction/);
  assert.throws(() => makeRequest({ ...SAMPLES[6], auction: 'sideways' }, theirs, CHAIN), /market is unknown/);

  // A memo is hex in small letters, two characters for every byte. None at all is null, or left out.
  assert.equal(readRequest(encode(good)).tx.memo, null);
  assert.equal(readRequest(encode({ ...good, tx: { ...good.tx, memo: null } })).tx.memo, null);
  assert.equal(readRequest(encode({ ...good, tx: { ...good.tx, memo: 'c0ffee' } })).tx.memo, 'c0ffee');
  for (const memo of ['', 'abc', 'AB', 'Ab', '0x00', 'zz', ' 00', '00 ', '00\n\n', 12, 0, false, true, ['00'], { hex: '00' }]) broken((b) => (b.tx.memo = memo), /the request's memo is not hex/);
  assert.throws(() => makeRequest({ ...SAMPLES[0], memo: 'AB' }, theirs, CHAIN), /the request's memo is not hex/);
  assert.throws(() => makeRequest({ ...SAMPLES[0], memo: '' }, theirs, CHAIN), /the request's memo is not hex/);

  // What no transaction can hold is refused here, in words, and not shown as something to sign.
  broken((b) => (b.tx.amount = String(2n ** 128n)), /amount is more than a transaction can state/);
  assert.equal(readRequest(encode({ ...good, tx: { ...good.tx, amount: String(2n ** 128n - 1n) } })).tx.amount, 2n ** 128n - 1n);
  const backing = { chain: CHAIN, from: theirs, tx: { type: 'back', nonce: 0, born: 1, fee: '5', proposal: 2 ** 32, key: KEY, amount: '10' } };
  assert.throws(() => readRequest(encode(backing)), /proposal number is more than a transaction can state/);
  assert.equal(readRequest(encode({ ...backing, tx: { ...backing.tx, proposal: 2 ** 32 - 1 } })).tx.proposal, 2 ** 32 - 1);
  const payments = (count) => Array.from({ length: count }, () => ({ to: theirs, amount: '1' }));
  const proposal = (count) => ({ chain: CHAIN, from: theirs, tx: { type: 'propose', nonce: 0, born: 1, fee: '5', raise: String(count), mint: '1', burn: '0', backing: '1', payments: payments(count), steps: [] } });
  for (const count of [32, 33, 252, 253, 256]) assert.equal(readRequest(encode(proposal(count))).tx.payments.length, count);
});

test('an address has one spelling to the signer, however a request wrote it', () => {
  const cold = keyFromPassphrase('the cold one');
  const from = webAddress(cold.id);
  const bob = webAddress(Buffer.from(other('bob'), 'hex'));
  const encode = (body) => `hashstash:tx:${Buffer.from(JSON.stringify(body)).toString('base64url')}`;
  const shouted = encode({ chain: CHAIN, from: from.toUpperCase(), tx: { type: 'transfer', nonce: 0, born: 1, fee: '5', to: bob.toUpperCase(), amount: '10' } });
  const read = readRequest(shouted);
  assert.equal(read.from, from);
  assert.equal(read.tx.to, bob);
  // So a request written for this key's address in capitals is one this key signs.
  const plain = encode({ chain: CHAIN, from, tx: { type: 'transfer', nonce: 0, born: 1, fee: '5', to: bob, amount: '10' } });
  assert.equal(signRequest(shouted, cold), signRequest(plain, cold));
  assert.throws(() => readRequest(encode({ chain: CHAIN, from: `${from.slice(0, 10).toUpperCase()}${from.slice(10)}`, tx: { type: 'transfer', nonce: 0, born: 1, fee: '5', to: bob, amount: '10' } })), /sender is not an address/);
});

test('web/cold.html is the cold wallet the sources build: one file, its own script only, no connections', async () => {
  const built = buildCold();
  const file = fileURLToPath(new URL('../web/cold.html', import.meta.url));
  assert.equal(fs.readFileSync(file, 'utf8'), built, 'web/cold.html is out of date: run node scripts/build-cold.js');
  assert.match(built, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-[A-Za-z0-9+\/=]+'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">/);
  // Nothing in it is fetched from anywhere: every picture is inside the file, and there is one script, inline.
  assert.equal(/(?:src|href)="(?!data:)[^"]*"/.test(built), false);
  assert.doesNotMatch(built, /<img\b/i);
  assert.doesNotMatch(/<style>([\s\S]*)<\/style>/.exec(built)[1], /@import\b|\burl\(/i);
  assert.match(built, /<div class="brand">hash<span>stash<\/span><\/div>/);
  assert.equal(built.match(/<script/g).length, 1);
  const code = built.split('\n').filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line)).join('\n'); // comments aside
  assert.equal(/\bfetch\(|XMLHttpRequest|WebSocket|\bimport\(/.test(code), false);
  // It says what a passphrase stands for, in the words the code keeps.
  assert.match(built, /The key is SHAKE256 of the passphrase, exactly as typed\./);

  // The script in the page signs like the modules do: run it with a stand-in page.
  const script = /<script>([\s\S]*)<\/script>/.exec(built)[1];
  const elements = new Map();
  let focused;
  const element = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        value: '',
        textContent: '',
        hidden: false,
        disabled: false,
        type: 'password',
        listeners: {},
        focus() { focused = id; },
        children: [],
        classList: { toggle() {} },
        addEventListener(name, fn) {
          this.listeners[name] = fn;
        },
        replaceChildren(...nodes) {
          this.children = nodes;
        },
        append(...nodes) {
          this.children.push(...nodes);
        },
      });
    }
    return elements.get(id);
  };
  const downloads = [];
  const document = {
    getElementById: element,
    createElement: (tag) => ({
      tag, className: '', textContent: '', children: [],
      append(...nodes) { this.children.push(...nodes); },
      click() { downloads.push({ name: this.download, blob: this.href }); },
    }),
  };
  const timers = [];
  const urls = { createObjectURL: (blob) => blob, revokeObjectURL() {} };
  const run = new Function('document', 'window', 'navigator', 'setTimeout', 'clearTimeout', 'URL', script);
  const network = {};
  const handlers = {};
  const location = { protocol: 'file:' };
  run(document, { location, addEventListener(name, fn) { handlers[name] = fn; } }, network, (fn) => timers.push(fn), () => {}, urls);
  assert.match(built, /<h1>Wallet<\/h1>/);
  assert.match(built, /id="offline" role="status" aria-atomic="true">Connection unknown/);
  const guidance = /<p id="air-gap">([\s\S]*?)<\/p>/.exec(built)[1];
  assert.match(guidance, /dedicated computer that never connects to any network/);
  assert.match(guidance, /send it later if you reconnect/);
  assert.match(built, /id="phrase"[^>]*aria-describedby="offline air-gap phrase-note"/);
  assert.match(element('offline').textContent, /Connection unknown/);
  const onlineWarning = 'Online mode — Use only small amounts. Never enter your cold-storage passphrase here.';
  network.onLine = true;
  handlers.online();
  assert.equal(element('offline').textContent, onlineWarning);
  network.onLine = false;
  handlers.offline();
  assert.match(element('offline').textContent, /Browser reports offline\. This does not confirm an air gap/);
  for (const protocol of ['https:', 'http:']) {
    location.protocol = protocol;
    handlers.offline();
    assert.equal(element('offline').textContent, onlineWarning);
  }
  location.protocol = 'file:';
  handlers.offline();

  const phrase = 'frozen solid';
  const reference = keyFromSeed(seedFromPassphrase(phrase));
  const from = encodeAddress('hash', reference.id);
  element('phrase').value = phrase;
  element('phrase').listeners.input();
  timers.pop()(); // the short wait after typing
  assert.equal(element('address').textContent, from);
  assert.equal(element('sign').disabled, true);

  const fields = SAMPLES[0];
  element('request').value = makeRequest(fields, from, CHAIN);
  element('request').listeners.input();
  assert.equal(element('sign').disabled, false);
  assert.equal(element('review').children[0].textContent, `Send 123456789012.34567890123456789 EH to ${encodeAddress('hash', other('bob'))}`);
  assert.equal(element('review').children.some((node) => node.className === 'memo'), false);
  // A connectivity change updates the warning without changing what can be signed.
  network.onLine = true;
  handlers.online();
  assert.equal(element('offline').textContent, onlineWarning);
  assert.equal(element('phrase').disabled, false);
  assert.equal(element('sign').disabled, false);
  element('sign').listeners.click();
  assert.equal(focused, 'signed');
  assert.equal(element('signed').textContent, `hashstash:signed:${toHex(signTx(fields, reference, CHAIN_RAW))}`);
  network.onLine = false;
  handlers.offline();

  // No old address or signed reply remains usable during the delay after a keystroke.
  element('phrase').value = phrase + ' ';
  element('phrase').listeners.input();
  assert.equal(element('sign').disabled, true);
  assert.equal(element('address-box').hidden, true);
  assert.equal(element('signed-box').hidden, true);
  assert.equal(element('signed').textContent, '');
  timers.pop()();
  assert.equal(element('sign').disabled, true);
  element('phrase').value = phrase;
  element('phrase').listeners.input();
  timers.pop()();
  assert.equal(element('sign').disabled, false);

  // A memo is on the page whole, short or long, in a place of its own below the lines and above the fee, and it is what gets signed.
  const lines = () => element('review').children.map((node) => [node.className, node.textContent || node.children.map((part) => part.textContent).join(': ')]);
  element('request').value = makeRequest(SAMPLES[8], from, CHAIN);
  element('request').listeners.input();
  assert.deepEqual(lines().slice(0, 4), [
    ['does', `Send 0.000000000000000005 EH to ${encodeAddress('hash', other('bob'))}`],
    ['does', 'Attach the memo below (14 bytes)'],
    ['memo', '"rent for March"'],
    ['fact', 'Fee: 0.00000000000000006 EH'],
  ]);
  assert.equal(element('review').children[2].tag, 'pre');
  // The two fields that only tie a transaction down are on the page as well.
  assert.deepEqual(lines().slice(4), [['fact', `From: ${from}`], ['fact', 'Transaction number: 8'], ['fact', 'Account created in block: 3'], ['fact', `Chain: ${CHAIN}`]]);
  element('request').value = makeRequest(SAMPLES[9], from, CHAIN);
  element('request').listeners.input();
  assert.deepEqual(lines().slice(-3), [['fact', 'Account created in block: 3'], ['fact', `Proposal entered by: ${KEY}`], ['fact', `Chain: ${CHAIN}`]]);
  // Opening a file must clear the previous signing state and review the same fields as pasting.
  const request = sampleRequest(SAMPLES[11], from);
  element('request-file').files = [new Blob([request, '\r\n'])];
  const opening = element('request-file').listeners.change();
  assert.equal(element('sign').disabled, true);
  await opening;
  assert.equal(element('request').value, request);
  assert.deepEqual(lines().slice(0, 7), [
    ['does', 'Offer 0.000000000000000001 stash for sale in the fail market of proposal 4'],
    ['does', 'Price 2 EH per stash (0.0000000000001 EH for 0.00000000000005 stash)'],
    ['does', 'If filled in full, receive at least 0.000000000000000002 EH before fees'],
    ['does', collateral],
    ['does', 'Attach the memo below (81,600 bytes)'],
    ['memo', `"${LONG_WORDS}"`],
    ['fact', 'Fee: 0.000000000000000012 EH'],
  ]);
  assert.equal(element('review').children[5].tag, 'pre');
  assert.equal(element('sign').disabled, false);
  element('sign').listeners.click();
  assert.equal(element('signed').textContent, `hashstash:signed:${toHex(signTx(SAMPLES[11], reference, CHAIN_RAW))}`);
  assert.equal(decodeTx(Buffer.from(readSigned(element('signed').textContent), 'hex')).memo, hexOf(LONG_WORDS));
  element('save-signed').listeners.click();
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0].name, 'hashstash-signed.txt');
  const reply = await downloads[0].blob.text();
  assert.equal(reply, element('signed').textContent);
  assert.equal(readAnswer(reply, request), toHex(signTx(SAMPLES[11], reference, CHAIN_RAW)));
  // Trying to load a reply as a request leaves neither a signable request nor a stale answer.
  element('request-file').files = [downloads[0].blob];
  await element('request-file').listeners.change();
  assert.equal(element('sign').disabled, true);
  assert.equal(element('signed-box').hidden, true);
  assert.equal(element('signed').textContent, '');
  assert.match(element('review').children[0].textContent, /Choose the request file/);

  // A request for someone else's address cannot be signed.
  element('request').value = makeRequest(fields, webAddress(webKey('11'.repeat(57)).id), CHAIN);
  element('request').listeners.input();
  assert.equal(element('sign').disabled, true);
  assert.match(element('review').children.at(-1).textContent, /another address/);
});

test('the README states the SHA-256 of web/cold.html, byte for byte as it is kept, and the cold wallet says where to find it', () => {
  const kept = fs.readFileSync(fileURLToPath(new URL('../web/cold.html', import.meta.url)));
  const readme = fs.readFileSync(fileURLToPath(new URL('../README.md', import.meta.url)), 'utf8');
  const stated = STATED_HASH.exec(readme);
  assert.ok(stated, 'README.md no longer states the SHA-256 of the cold wallet');
  assert.equal(stated[2], createHash('sha256').update(kept).digest('hex'), 'README.md states another SHA-256 than web/cold.html has: run node scripts/build-cold.js');
  // A checkout that changed the file's line endings would change its hash.
  assert.equal(kept.includes(13), false);
  assert.match(kept.toString('utf8'), /Before entering your passphrase, check this file’s SHA-256 against the README at <code>github\.com\/top-type\/Hashstash<\/code>/);
});
