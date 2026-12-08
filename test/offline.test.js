// Watch-only requests and the cold signer: a request written by the site, signed by the
// code the cold signer runs, must be exactly the transaction the node's own code signs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { keyFromPassphrase, makeRequest, readRequest, describeRequest, signRequest, readSigned } from '../web/lib/offline.js';
import { encodeAddress as webAddress, keyFromSeed as webKey } from '../web/lib/hashstash.js';
import { keyFromSeed, seedFromPassphrase, encodeAddress, SEED_BYTES } from '../src/keys.js';
import { signTx, decodeTx, verifyTx } from '../src/tx.js';
import { sha256, toHex } from '../src/util.js';
import { buildCold } from '../scripts/build-cold.js';
import { eh } from '../test-support/amounts.js';

const CHAIN_RAW = sha256(Buffer.from('a chain'));
const CHAIN = Buffer.from(CHAIN_RAW).reverse().toString('hex'); // as GET /status shows it
const other = (name) => toHex(keyFromSeed(seedFromPassphrase(name)).id);
const KEY = '77'.repeat(32);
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

test('a request signed by the cold signer is the transaction the node itself would sign', () => {
  const phrase = 'the cold one';
  const cold = keyFromPassphrase(phrase);
  const reference = keyFromSeed(seedFromPassphrase(phrase));
  const from = webAddress(cold.id);
  for (const fields of SAMPLES) {
    const request = makeRequest(fields, from, CHAIN);
    assert.match(request, /^hashstash:tx:[A-Za-z0-9_-]+$/);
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

test('a request reads back as what was written, and says what it does in words', () => {
  const from = webAddress(keyFromPassphrase('reader').id);
  for (const fields of SAMPLES) {
    const request = readRequest(makeRequest(fields, from, CHAIN));
    assert.equal(request.chain, CHAIN);
    assert.equal(request.from, from);
    assert.equal(request.tx.type, fields.type);
    assert.equal(request.tx.nonce, fields.nonce);
    assert.equal(request.tx.fee, fields.fee);
    assert.equal(request.tx.memo, fields.memo ?? null);
    const { does, facts } = describeRequest(request);
    assert.ok(does.length >= 1);
    assert.deepEqual(facts.map(([name]) => name), ['Fee', 'From', 'Transaction number', 'Chain']);
  }
  const words = (fields) => describeRequest(readRequest(makeRequest(fields, from, CHAIN))).does;
  // Hashes are shown in exahashes (EH) and stash in stash, to the last unit: a request
  // carries them as whole numbers of single hashes, and the signer writes them as people read them.
  assert.deepEqual(words(SAMPLES[0]), [`Send 123456789012.34567890123456789 EH to ${encodeAddress('hash', other('bob'))}`]);
  assert.deepEqual(words(SAMPLES[1]), ['Pay 0.000000000000001234 EH into the buyback']);
  assert.deepEqual(words(SAMPLES[2]), ['Pay 0.000000000000000001 EH into the buyback', `Attach the memo ${'ab'.repeat(32)} (32 bytes)`]);
  assert.deepEqual(words(SAMPLES[3]), [
    'Enter a proposal: raise 0.0000000000001 EH by minting 0.00000000000005 stash, 2 hashes per stash',
    `If the mint wins, pay ${eh(35000)} EH to ${encodeAddress('hash', other('carol'))}`,
    `If the mint wins, pay ${eh(25000)} EH to ${encodeAddress('hash', other('dave'))}`,
    `If the mint wins, burn ${eh(40000)} EH`,
    'If the mint wins, halve the rent',
    'If the mint wins, raise the stability window by half',
    'If the mint wins, halve the block time',
    "If the mint wins, halve the miners' stash per block",
    `Back it with ${eh(5000)} EH`,
  ]);
  assert.match(words(SAMPLES[4])[0], /2\.333333 hashes per stash/);
  // A memo is shown before it is signed, like everything else that gets signed: the last line, on every kind.
  assert.deepEqual(words(SAMPLES[4]).slice(1), [`If the mint wins, burn ${eh(7)} EH`, `Back it with ${eh(1)} EH`, `Attach the memo ${'cd'.repeat(32)} (32 bytes)`]);
  assert.deepEqual(words(SAMPLES[5]), [`Back proposal 4 with ${eh(777)} EH`]);
  assert.deepEqual(words(SAMPLES[6]), [`Bid for ${eh(60000)} stash in the mint market of proposal 4`]);
  assert.deepEqual(words(SAMPLES[7]), ['Offer 0.000000000000000001 stash for sale in the non-mint market of proposal 4']);
  assert.deepEqual(words(SAMPLES[8]), [`Send 0.000000000000000005 EH to ${encodeAddress('hash', other('bob'))}`, 'Attach the memo "rent for March" (14 bytes)']);
  assert.deepEqual(words(SAMPLES[9]), [`Back proposal 4 with ${eh(777)} EH`, 'Attach the memo 00 (1 byte)']);
  assert.deepEqual(words(SAMPLES[10]), [`Bid for ${eh(60000)} stash in the mint market of proposal 4`, 'Attach the memo below (300 bytes)']);
  assert.deepEqual(words(SAMPLES[11]), ['Offer 0.000000000000000001 stash for sale in the non-mint market of proposal 4', 'Attach the memo below (81,600 bytes)']);
  for (const fields of SAMPLES.filter((sample) => !sample.memo)) assert.ok(!words(fields).some((line) => /memo/i.test(line)), fields.type);
  // And an amount of the size people hold reads the way the site shows it.
  assert.deepEqual(words({ ...SAMPLES[0], amount: 1500000000000000000n }), [`Send 1.5 EH to ${encodeAddress('hash', other('bob'))}`]);
  assert.deepEqual(describeRequest(readRequest(makeRequest({ ...SAMPLES[0], fee: 12092260946n }, from, CHAIN))).facts[0], ['Fee', '0.000000012092260946 EH']);
});

test('a memo is shown whole before it is signed: its words if it reads as words, otherwise its hex', () => {
  const from = webAddress(keyFromPassphrase('reader').id);
  /** The line that names the memo, and what is shown below the lines. */
  const shown = (memo, fields = SAMPLES[0]) => {
    const { does, memo: below } = describeRequest(readRequest(makeRequest({ ...fields, memo }, from, CHAIN)));
    return [does.at(-1), below];
  };
  for (const fields of SAMPLES.filter((sample) => !sample.memo)) assert.equal(describeRequest(readRequest(makeRequest(fields, from, CHAIN))).memo, null);

  // Words stand in quotes, and the length is the count of bytes, which is what the fee is paid on.
  assert.deepEqual(shown(hexOf('rent for March')), ['Attach the memo "rent for March" (14 bytes)', null]);
  assert.deepEqual(shown(hexOf('pässwörd ✓ 鍵')), ['Attach the memo "pässwörd ✓ 鍵" (18 bytes)', null]);
  assert.deepEqual(shown(hexOf('x')), ['Attach the memo "x" (1 byte)', null]);
  assert.deepEqual(shown(hexOf('two  spaces')), ['Attach the memo "two  spaces" (11 bytes)', null]);
  // Words that are hex characters are still words: the quotes tell them from bytes.
  assert.deepEqual(shown(hexOf('c0ffee')), ['Attach the memo "c0ffee" (6 bytes)', null]);
  assert.deepEqual(shown('c0ffee'), ['Attach the memo c0ffee (3 bytes)', null]);
  // A memo that quotes cannot pass for the end of its line: the length after it is the signer's own.
  assert.deepEqual(shown(hexOf('x" (1 byte)')), ['Attach the memo "x" (1 byte)" (11 bytes)', null]);

  // Bytes that are not text are shown as hex.
  for (const bytes of ['00', 'ff', 'c0af', 'eda080', 'f4908080', 'e282', 'ab'.repeat(32)]) assert.deepEqual(shown(bytes), [`Attach the memo ${bytes} (${bytes.length / 2} ${bytes.length === 2 ? 'byte' : 'bytes'})`, null]);
  // So are words that would hide, run the other way, or move what is on the page.
  const sly = ['a\tb', 'a\rb', 'a\r\nb', 'a\u0000b', 'a\u001bb', 'a\u007fb', 'a\u0085b', 'a\u2028b', 'a\u2029b', 'a\u202eb', 'a\u200bb', 'a\u200fb', 'a\u2066b', 'a\u00adb', '\ufeffa'];
  for (const words of sly) {
    const hex = hexOf(words);
    assert.deepEqual(shown(hex), [`Attach the memo ${hex} (${hex.length / 2} bytes)`, null], JSON.stringify(words));
  }

  // Words of several lines are words too. They never stand in the line that names the memo,
  // where a line of their own could pass for one of the signer's: they are shown below it, as they are.
  assert.deepEqual(shown(hexOf('pay\nSend 5 EH to someone')), ['Attach the memo below (24 bytes)', '"pay\nSend 5 EH to someone"']);
  assert.deepEqual(shown(hexOf('one\n\ntwo\n')), ['Attach the memo below (9 bytes)', '"one\n\ntwo\n"']);
  assert.deepEqual(shown('0a'), ['Attach the memo below (1 byte)', '"\n"']);

  // A memo too long for its line is shown below the lines, all of it, and its line says how long it is.
  assert.deepEqual(shown(hexOf('w'.repeat(198))), [`Attach the memo "${'w'.repeat(198)}" (198 bytes)`, null]);
  assert.deepEqual(shown(hexOf('w'.repeat(199))), ['Attach the memo below (199 bytes)', `"${'w'.repeat(199)}"`]);
  assert.deepEqual(shown('ab'.repeat(100)), [`Attach the memo ${'ab'.repeat(100)} (100 bytes)`, null]);
  assert.deepEqual(shown('ab'.repeat(101)), ['Attach the memo below (101 bytes)', 'ab'.repeat(101)]);
  assert.deepEqual(shown(hexOf(LONG_WORDS)), ['Attach the memo below (81,600 bytes)', `"${LONG_WORDS}"`]);
  const bytes = createHash('shake256', { outputLength: 70000 }).update('not words').digest('hex');
  assert.deepEqual(shown(bytes), ['Attach the memo below (70,000 bytes)', bytes]);
  // The same on every kind of transaction.
  for (const fields of SAMPLES) {
    assert.deepEqual(shown(hexOf('a memo')), ['Attach the memo "a memo" (6 bytes)', null], fields.type);
    assert.deepEqual(shown(bytes, fields), ['Attach the memo below (70,000 bytes)', bytes], fields.type);
  }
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
  assert.equal(readRequest(encode(proposal(32))).tx.payments.length, 32);
  assert.throws(() => readRequest(encode(proposal(33))), /longer than the chain takes/);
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

test('web/cold.html is the cold signer the sources build: one file, its own script only, no connections', () => {
  const built = buildCold();
  const file = fileURLToPath(new URL('../web/cold.html', import.meta.url));
  assert.equal(fs.readFileSync(file, 'utf8'), built, 'web/cold.html is out of date: run node scripts/build-cold.js');
  assert.match(built, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-[A-Za-z0-9+\/=]+'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">/);
  // Nothing in it is fetched from anywhere: every picture is inside the file, and there is one script, inline.
  assert.equal(/(?:src|href)="(?!data:)[^"]*"/.test(built), false);
  assert.equal(built.match(/<script/g).length, 1);
  const code = built.split('\n').filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line)).join('\n'); // comments aside
  assert.equal(/\bfetch\(|XMLHttpRequest|WebSocket|\bimport\(/.test(code), false);
  // It says what a passphrase stands for, in the words the code keeps.
  assert.match(built, /The key is SHAKE256 of the passphrase, exactly as typed\./);

  // The script in the page signs like the modules do: run it with a stand-in page.
  const script = /<script>([\s\S]*)<\/script>/.exec(built)[1];
  const elements = new Map();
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
  const document = { getElementById: element, createElement: (tag) => ({ tag, className: '', textContent: '', children: [], append(...nodes) { this.children.push(...nodes); } }) };
  const timers = [];
  const run = new Function('document', 'window', 'navigator', 'setTimeout', 'clearTimeout', script);
  run(document, { addEventListener() {} }, { onLine: false }, (fn) => timers.push(fn), () => {});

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
  element('sign').listeners.click();
  assert.equal(element('signed').textContent, `hashstash:signed:${toHex(signTx(fields, reference, CHAIN_RAW))}`);

  // A short memo stands in its line. A long one is on the page whole, below the lines and above the fee, and it is what gets signed.
  const lines = () => element('review').children.map((node) => [node.className, node.textContent || node.children.map((part) => part.textContent).join(': ')]);
  element('request').value = makeRequest(SAMPLES[8], from, CHAIN);
  element('request').listeners.input();
  assert.deepEqual(lines().slice(0, 3), [['does', `Send 0.000000000000000005 EH to ${encodeAddress('hash', other('bob'))}`], ['does', 'Attach the memo "rent for March" (14 bytes)'], ['fact', 'Fee: 0.00000000000000006 EH']]);
  element('request').value = makeRequest(SAMPLES[11], from, CHAIN);
  element('request').listeners.input();
  assert.deepEqual(lines().slice(0, 4), [
    ['does', 'Offer 0.000000000000000001 stash for sale in the non-mint market of proposal 4'],
    ['does', 'Attach the memo below (81,600 bytes)'],
    ['memo', `"${LONG_WORDS}"`],
    ['fact', 'Fee: 0.000000000000000012 EH'],
  ]);
  assert.equal(element('review').children[2].tag, 'pre');
  assert.equal(element('sign').disabled, false);
  element('sign').listeners.click();
  assert.equal(element('signed').textContent, `hashstash:signed:${toHex(signTx(SAMPLES[11], reference, CHAIN_RAW))}`);
  assert.equal(decodeTx(Buffer.from(readSigned(element('signed').textContent), 'hex')).memo, hexOf(LONG_WORDS));

  // A request for someone else's address cannot be signed.
  element('request').value = makeRequest(fields, webAddress(webKey('11'.repeat(57)).id), CHAIN);
  element('request').listeners.input();
  assert.equal(element('sign').disabled, true);
  assert.match(element('review').children.at(-1).textContent, /another address/);
});
