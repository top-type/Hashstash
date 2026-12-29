import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { keyFromPassphrase, memoWords, memoShown, toBase64Url } from '../web/lib/offline.js';
import { PUBLIC_CHAIN_ID } from '../src/public-genesis.js';
import { encodeAddress as webAddress, keyFromSeed as webKey } from '../web/lib/hashstash.js';
import { keyFromSeed, seedFromPassphrase, encodeAddress, SEED_BYTES } from '../src/keys.js';
import { signTx, decodeTx } from '../src/tx.js';
import { toHex } from '../src/util.js';
import { buildPublicWallets } from '../scripts/build-curve-wallets.js';

const CHAIN_RAW = Buffer.from(PUBLIC_CHAIN_ID, 'hex').reverse();
const hexOf = text => Buffer.from(text).toString('hex');
function publicRequest(tx, from) {
  const body = { chain: PUBLIC_CHAIN_ID, from, tx };
  return 'hashstash:curve:' + toBase64Url(JSON.stringify(body, (_, v) => typeof v === 'bigint' ? String(v) : v));
}

const LONG_WORDS = 'what is signed is what was shown. '.repeat(2400); // 81,600 bytes: more than fits in 16 bits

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

test('memos display all bytes, including invisible or invalid text', () => {
  const shown = hex => {
    const { text, length } = memoShown(hex);
    return [length, text];
  };
  const count = (words) => `${Buffer.byteLength(words).toLocaleString('en-US')} ${Buffer.byteLength(words) === 1 ? 'byte' : 'bytes'}`;
  // Words stand in quotes, and the length is the count of bytes, which is what the fee is paid on.
  assert.deepEqual(shown(hexOf('paid for March')), ['14 bytes', '"paid for March"']);
  assert.deepEqual(shown(hexOf('pässwörd ✓ 鍵')), ['18 bytes', '"pässwörd ✓ 鍵"']);
  assert.deepEqual(shown(hexOf('x')), ['1 byte', '"x"']);
  assert.deepEqual(shown(hexOf('two  spaces')), ['11 bytes', '"two  spaces"']);
  // Words that are hex characters are still words: the quotes tell them from bytes.
  assert.deepEqual(shown(hexOf('c0ffee')), ['6 bytes', '"c0ffee"']);
  assert.deepEqual(shown('c0ffee'), ['3 bytes', 'c0ffee']);

  // Bytes that are not text are shown as hex.
  for (const bytes of ['00', 'ff', 'c0af', 'eda080', 'f4908080', 'e282', 'ab'.repeat(32)]) assert.deepEqual(shown(bytes), [`${bytes.length / 2} ${bytes.length === 2 ? 'byte' : 'bytes'}`, bytes]);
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
    assert.deepEqual(shown(hex), [`${hex.length / 2} bytes`, hex], JSON.stringify(words));
    assert.equal(memoWords(Uint8Array.from(Buffer.from(hex, 'hex'))), null, JSON.stringify(words));
  }
  // What a reader sees stays words: letters of any script, accents on them, signs, pictures, blanks.
  for (const words of ['naïve café', 'é', 'سلام 100', '日本語', '\u{1f600}', 'a b', 'a　b', '½ ± €', ' x ', '"']) {
    assert.deepEqual(shown(hexOf(words)), [`${count(words)}`, `"${words}"`], JSON.stringify(words));
  }

  // Words of several lines, a long memo, and bytes by the tens of thousands: all of it, as it is.
  assert.deepEqual(shown(hexOf('one\n\ntwo\n')), ['9 bytes', '"one\n\ntwo\n"']);
  assert.deepEqual(shown('0a'), ['1 byte', '"\n"']);
  assert.deepEqual(shown(hexOf('w'.repeat(199))), ['199 bytes', `"${'w'.repeat(199)}"`]);
  assert.deepEqual(shown(hexOf(LONG_WORDS)), ['81,600 bytes', '"' + LONG_WORDS + '"']);
  const bytes = createHash('shake256', { outputLength: 70000 }).update('not words').digest('hex');
  assert.deepEqual(shown(bytes), ['70,000 bytes', bytes]);
});

test('the public signer works offline, invalidates stale signatures and downloads the exact reviewed bytes', async () => {
  const built = buildPublicWallets().cold;
  assert.match(built, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-[A-Za-z0-9+\/=]+'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'">/);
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
  assert.match(built, /<h1><svg aria-hidden="true"[\s\S]*?<\/svg>Signer<\/h1>/);
  assert.match(built, /id="offline" class="bad" role="status" aria-atomic="true">Connection unknown/);
  const main = /<main[^>]*>([\s\S]*?)<\/main>/.exec(built)[1];
  const help = /<details>([\s\S]*?)<\/details>/.exec(main)[1];
  const visible = main.replace(/<details>[\s\S]*?<\/details>/, '');
  const guidance = /<p id="air-gap">([\s\S]*?)<\/p>/.exec(visible)[1];
  assert.match(guidance, /dedicated computer that never connects to any network/);
  assert.match(help, /Malware can record your passphrase offline and send it later if you reconnect/);
  assert.match(help, /retype the passphrase and compare the full address/);
  assert.match(visible, /id="air-gap"[\s\S]*id="offline"[\s\S]*id="phrase"[^>]*aria-describedby="offline air-gap phrase-note"/);
  assert.match(visible, /id="phrase-note">[^<]*long, unique passphrase[^<]*Spaces count[^<]*backup offline/);
  assert.match(visible, /Anyone with it can broadcast the transaction/);
  assert.match(element('offline').textContent, /Connection unknown/);
  const onlineWarning = 'Running online. Use a separate passphrase for small amounts only. Never enter your cold wallet passphrase here.';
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

  const fields = { type: 'transfer', to: '22'.repeat(20), amount: 5n, memo: null, nonce: 8, born: 3, fee: 60n };
  const id = toHex(reference.id);
  element('request').value = publicRequest(fields, id);
  element('request').listeners.input();
  assert.equal(element('sign').disabled, false);
  assert.equal(element('review').children[0].textContent, 'Send 0.000000000000000005 EH to ' + webAddress(fields.to));
  assert.equal(element('review').children.some((node) => node.className === 'memo'), false);
  // A connectivity change updates the warning without changing what can be signed.
  network.onLine = true;
  handlers.online();
  assert.equal(element('offline').textContent, onlineWarning);
  assert.equal(element('phrase').disabled, false);
  assert.equal(element('sign').disabled, false);
  element('sign').listeners.click();
  assert.equal(focused, 'signed');
  assert.equal(element('signed').textContent, `hashstash:curve-signed:${toHex(signTx(fields, reference, CHAIN_RAW))}`);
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
  const transfer = { ...fields, memo: hexOf(LONG_WORDS) };
  const request = publicRequest(transfer, id);
  element('request-file').files = [new Blob([request, '\r\n'])];
  const opening = element('request-file').listeners.change();
  assert.equal(element('sign').disabled, true);
  await opening;
  assert.equal(element('request').value, request);
  assert.deepEqual(lines().slice(0, 4), [
    ['does', 'Send 0.000000000000000005 EH to ' + webAddress(fields.to)],
    ['does', 'No expiry'],
    ['memo', '"' + LONG_WORDS + '"'],
    ['fact', 'Network fee: 0.00000000000000006 EH'],
  ]);
  assert.equal(element('review').children[2].tag, 'pre');
  assert.deepEqual(lines().at(-2), ['fact', 'From: ' + from]);
  const details = element('review').children.at(-1);
  assert.equal(details.tag, 'details');
  assert.equal(details.children[0].textContent, 'Chain and nonce');
  assert.deepEqual(details.children.slice(1).map(row => row.children.map(item => item.textContent)),
    [['Nonce', '8'], ['Account born at', '3'], ['Chain', PUBLIC_CHAIN_ID]]);
  assert.equal(element('sign').disabled, false);
  element('sign').listeners.click();
  const raw = signTx(transfer, reference, CHAIN_RAW);
  assert.equal(element('signed').textContent, 'hashstash:curve-signed:' + toHex(raw));
  assert.equal(decodeTx(raw).memo, hexOf(LONG_WORDS));
  element('save-signed').listeners.click();
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0].name, 'hashstash-curve-signed.txt');
  const reply = await downloads[0].blob.text();
  assert.equal(reply, element('signed').textContent);
  // Trying to load a reply as a request leaves neither a signable request nor a stale answer.
  element('request-file').files = [downloads[0].blob];
  await element('request-file').listeners.change();
  assert.equal(element('sign').disabled, true);
  assert.equal(element('signed-box').hidden, true);
  assert.equal(element('signed').textContent, '');
  assert.match(element('review').children[0].textContent, /Choose the request file/);

  // A request for someone else's address cannot be signed.
  element('request').value = publicRequest(fields, webKey('11'.repeat(57)).id);
  element('request').listeners.input();
  assert.equal(element('sign').disabled, true);
  assert.match(element('review').children.at(-1).textContent, /another address/);
});

test('the README matches the cold wallet and the signer directs users to verify signed checksums', () => {
  const kept = fs.readFileSync(fileURLToPath(new URL('../web/signer.html', import.meta.url)));
  assert.ok(kept.equals(Buffer.from(buildPublicWallets().cold)), 'regenerate with node scripts/build-curve-wallets.js --public');
  const readme = fs.readFileSync(fileURLToPath(new URL('../README.md', import.meta.url)), 'utf8');
  const stated = /(\*\*Its SHA-256\*\* is `)([0-9a-f]{64})(`)/.exec(readme);
  assert.ok(stated, 'README.md no longer states the SHA-256 of the cold wallet');
  assert.equal(stated[2], createHash('sha256').update(kept).digest('hex'), 'README.md states another SHA-256 than web/signer.html has');
  // A checkout that changed the file's line endings would change its hash.
  assert.equal(kept.includes(13), false);
  assert.match(kept.toString('utf8'), /verify the signature on <code>SHA256SUMS<\/code>.*independently confirmed.*SHA-256.*<code>signer\.html<\/code>/);
  assert.doesNotMatch(kept.toString('utf8'), /hashstash\.org\/verify\.html|fingerprint\.txt/);
});
