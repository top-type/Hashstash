import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { encodeAddress, keyFromSeed } from '../web/lib/hashstash.js';
import { makeRequest, signRequest, readHandoffFile, readAnswer, readSigned } from '../web/lib/offline.js';

const key = keyFromSeed('04'.repeat(57));
const from = encodeAddress(key.id);
const requestFor = (amount) => makeRequest({ type: 'buyback', amount, nonce: 0, born: 2, fee: 10n }, from, '01'.repeat(32));

test('handoff files reject the wrong kind, unreadable files and oversized files before decoding', async () => {
  const request = requestFor(100n);
  const signed = signRequest(request, key);
  assert.equal(await readHandoffFile(new Blob([request, '\r\n']), 'request'), request);
  assert.equal(await readHandoffFile(new Blob([signed]), 'signed'), signed);
  await assert.rejects(readHandoffFile(new Blob([request]), 'signed'), /Choose the signed reply/);
  await assert.rejects(readHandoffFile(new Blob([signed]), 'request'), /Choose the request file/);
  await assert.rejects(readHandoffFile(new Blob(), 'request'), /empty/);
  await assert.rejects(readHandoffFile({ size: 1, text: async () => { throw new Error('removed'); } }, 'request'), /Could not read/);
  let reads = 0;
  for (const kind of ['request', 'signed']) {
    await assert.rejects(readHandoffFile({ size: 256 * 1024 * 1024, text: () => { reads++; } }, kind), /too large/);
  }
  assert.equal(reads, 0);
});

test('the online dialog checks the imported reply, requires Broadcast and rechecks pasted edits before posting', async () => {
  // Exercise the page's dialog without an actual browser, file system or node.
  const source = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const dialogCode = /^function signElsewhere\([\s\S]*?^}/m.exec(source)[0];
  const elements = [];
  const h = (tag, props, text) => {
    const element = {
      tag, ...props, text, value: '', listeners: {},
      addEventListener(name, fn) { this.listeners[name] = fn; },
      append() {}, showModal() {}, remove() {}, close() { this.listeners.close(); },
    };
    elements.push(element);
    return element;
  };
  const find = (tag, text) => elements.find((el) => el.tag === tag && el.text === text);
  const calls = [];
  const env = {
    document: { body: { append() {} } },
    h, label: String, copyBox() {}, coldWalletButton() {},
    fill(el, text) { el.content = text; },
    sentence: String, message: (_, text) => text,
    saveHandoffFile: (text, kind) => calls.push([kind, text]),
    readHandoffFile, readAnswer,
  };
  const open = new Function(...Object.keys(env), dialogCode + '\nreturn signElsewhere;')(...Object.values(env));
  const request = requestFor(100n);
  const signed = signRequest(request, key);
  const result = open(request, false, async (answer) => {
    const hex = readAnswer(answer, request);
    calls.push('checked', ['tx', hex]);
    return { id: 'accepted', fee: 10n };
  });
  const button = (text) => find('button', text);
  const file = find('input');
  const answer = find('textarea');
  const load = (text) => {
    file.files = [new Blob([text])];
    return file.listeners.change();
  };
  button('Save request').listeners.click();
  assert.deepEqual(calls, [['request', request]]);
  await load(signRequest(requestFor(101n), key));
  assert.equal(answer.value, '');
  assert.equal(button('Broadcast').disabled, true);
  await load(signed);
  assert.equal(answer.value, signed);
  assert.equal(button('Broadcast').disabled, false);
  assert.equal(calls.length, 1); // Import never broadcasts.
  answer.value = signRequest(requestFor(102n), key);
  answer.listeners.input();
  await button('Broadcast').listeners.click();
  assert.equal(calls.length, 1);
  assert.equal(button('Cancel').disabled, false);
  answer.value = signed;
  answer.listeners.input();
  const submitting = button('Broadcast').listeners.click();
  assert.equal(button('Cancel').disabled, true);
  let blocked = false;
  find('dialog').listeners.cancel({ preventDefault() { blocked = true; } });
  assert.equal(blocked, true);
  await submitting;
  assert.deepEqual(await result, { id: 'accepted', fee: 10n });
  assert.deepEqual(calls.slice(1), ['checked', ['tx', readSigned(signed)]]);
});
