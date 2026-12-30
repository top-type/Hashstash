import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildPublicWallets } from '../scripts/build-curve-wallets.js';
import { decodeAddress, encodeAddress, signTx, txId } from '../web/lib/hashstash.js';
import { makeRequest, readRequest, signRequest, openFile, readAnswer } from '../web/curve/handoff.js';
import { signingContext, validate } from '../web/curve/wallet.js';
import { CURVE_ID, CURVE_NETWORK } from '../web/curve/network.js';
import { LightWallet } from '../web/lib/light.js';
import { keyFromPassphrase } from '../web/lib/offline.js';
import { TipChanged } from '../web/lib/stateproof.js';

const testPhrase = ' disposable signing test Ω ';
const key = keyFromPassphrase(testPhrase);
const from = encodeAddress(key.id);
const fields = { type: 'buyback', amount: 100n, nonce: 0, born: 2, fee: 221n, memo: null };
const requestFor = amount => makeRequest({ ...fields, amount }, key.id);
const page = fs.readFileSync(new URL('../web/curve/app.js', import.meta.url), 'utf8');

test('first watch returns to the draft without preparing a transaction or bypassing later validation', async () => {
  const handlers = ['reviewAction', 'action', 'useAddress', 'headerBalance'].map(name =>
    page.match(new RegExp('^function ' + name + '\\([\\s\\S]*?^}', 'm'))[0]).join('\n');
  const watch = /^\$\('watch'\)\.onsubmit = [\s\S]+?^};/m.exec(page)[0];
  for (const [id, target] of [['swap', 'trade'], ['propose', 'governance'], ['', 'governance']]) {
    const button = { textContent: 'Review', dataset: {} };
    const note = { textContent: 'old error' };
    const form = { id, addEventListener() {}, querySelector: selector => selector.startsWith('button') ? button : note };
    const elements = { [id]: form };
    const $ = key => elements[key] ??= { replaceChildren() {} };
    const location = { replace(hash) { this.hash = hash; } };
    let calls = 0;
    new Function('$', 'form', 'button', 'location', 'draft', 'encodeAddress', 'decodeAddress', `
      let address = '', setupReturn, account, lastHistory, receiptId;
      const showAddress = () => reviewAction(button);
      const noop = () => {};
      const refresh = noop, preview = noop, errorText = String;
      const localStorage = { setItem: noop }, storageKey = 'watch';
      ${handlers}
      ${watch}
      action(form, draft);
    `)($, form, button, location, () => { calls++; }, encodeAddress, decodeAddress);
    const submit = { preventDefault() {} };
    assert.equal(button.formNoValidate, true);
    assert.equal(button.textContent, 'Set up wallet →');
    await form.onsubmit(submit);
    assert.equal(location.hash, 'wallet');
    assert.equal(note.textContent, '');
    $('address').value = 'invalid';
    $('watch').onsubmit(submit);
    assert.equal(location.hash, 'wallet');
    assert.ok($('watch-error').textContent);
    $('address').value = from;
    $('watch').onsubmit(submit);
    assert.equal(location.hash, '#' + target);
    assert.equal($('wallet-balance').hidden, true);
    assert.equal(button.textContent, 'Review');
    assert.equal(button.formNoValidate, false);
    assert.equal(calls, 0);
  }
});

test('handoff files reject the wrong kind, unreadable files and oversized files before decoding', async () => {
  const request = requestFor(100n);
  const signed = signRequest(request, key);
  assert.equal(await openFile(new Blob([request, '\r\n']), 'request'), request);
  assert.equal(await openFile(new Blob([signed]), 'signed'), signed);
  await assert.rejects(openFile(new Blob([request]), 'signed'), /Choose the signed reply/);
  await assert.rejects(openFile(new Blob([signed]), 'request'), /Choose the request file/);
  await assert.rejects(openFile(new Blob(), 'request'), /empty/);
  await assert.rejects(openFile({ size: 1, text: async () => { throw new Error('removed'); } }, 'request'), /Could not read/);
  let reads = 0;
  for (const kind of ['request', 'signed']) {
    await assert.rejects(openFile({ size: 2 ** 29, text: () => { reads++; } }, kind), /too large for the browser wallet/);
    const wrongKind = { size: 70 * 1024 * 1024, slice: () => new Blob(['unrelated file']), text: () => { reads++; } };
    await assert.rejects(openFile(wrongKind, kind), /Choose the/);
  }
  assert.equal(reads, 0);
});

test('one signer opens separately or downloads byte-for-byte, with no passphrase entry in the wallet', () => {
  const { light, cold } = buildPublicWallets();
  for (const id of ['open-signer', 'review-signer']) {
    assert.ok(light.includes('id="' + id + '" href="signer.html" target="_blank" rel="noopener noreferrer"'));
  }
  assert.match(light, /id="signer-tools" open>[\s\S]*<summary>Signer<\/summary>[\s\S]*Create an address and sign transactions/);
  assert.match(light, /id="download-signer"[^>]*>Download signer[\s\S]*dedicated computer that stays offline/);
  assert.match(light, /id="watcher-title">Watcher<\/h2>[\s\S]*View balances, prepare transactions and broadcast them once signed[\s\S]*Watch address/);
  assert.match(light, /In the Signer, paste the request or open its file[\s\S]*id="request"[\s\S]*Return the signed reply here[\s\S]*id="reply"[\s\S]*id="broadcast"/);
  assert.match(cold, /Wallet → Watcher and select Watch address[\s\S]*Never paste your passphrase there/);
  assert.match(cold, /Paste a request from the Watcher[\s\S]*Return the reply to the Watcher/);
  assert.doesNotMatch(light, /type="password"|onlineSession|sign-broadcast|review-phrase/);
  const content = light.match(/<template id="signer">([^<]+)<\/template>/)[1];
  let saved;
  const link = { click() { saved = this; } };
  const elements = { signer: { content: { textContent: content } }, 'save-signer': {} };
  const save = /^\$\('save-signer'\)\.onclick = [\s\S]+?^};/m.exec(page)[0];
  new Function('$', 'el', 'signerName', save)(id => elements[id], () => link, 'signer.html');
  elements['save-signer'].onclick();
  assert.equal(saved.download, 'signer.html');
  assert.ok(saved.href.startsWith('data:text/html;base64,'));
  assert.ok(Buffer.from(saved.href.split(',')[1], 'base64').toString('utf8') === cold);
});

test('watching a public address needs no setup click and changing it can be cancelled', () => {
  const controls = new Map();
  function $(id) {
    if (!controls.has(id)) controls.set(id, { setAttribute(k, v) { this[k] = v; }, select() { this.selected = true; } });
    return controls.get(id);
  }
  const setup = page.slice(page.indexOf('function showAddress'), page.indexOf('let copyTimer'));
  const show = new Function('$', 'document', 'let address = ""; ' + setup + '\nreturn next => { address = next; showAddress(); };')(
    $, { querySelectorAll: () => [] });
  assert.equal($('watch').hidden, false);
  assert.equal($('start').hidden, false);
  assert.equal($('wallet-actions').hidden, true);
  assert.equal($('signer-tools').open, true);
  show(from);
  assert.equal($('signer-tools').open, false);
  assert.equal($('watch').hidden, true);
  assert.equal($('start').hidden, true);
  assert.equal($('wallet-actions').hidden, false);
  $('change-address').onclick();
  assert.equal($('watch').hidden, false);
  assert.equal($('change-address')['aria-expanded'], 'true');
  assert.equal($('address').value, from);
  $('address').value = 'partial';
  $('change-address').onclick();
  assert.equal($('watch').hidden, true);
  assert.equal($('change-address')['aria-expanded'], 'false');
  assert.equal($('address').value, from);
});

// Exercise the real submit handler and snapshot checks. Substitute display
// elements and the account that the node would prove after the offline step.
function dialogFixture(clipboard) {
  const state = {
    status: { chainId: CURVE_ID, governance: {}, curve: { storage: 0n }, minimums: { feePerByte: 1n },
      nextBlock: { maxTxBytes: 5000 } },
    account: { address: from, exists: true, nextNonce: 0,
      pending: { exists: true, born: 2, hashes: 10000n, stash: 0n, locked: [] } },
  };
  const posts = [];
  const light = new LightWallet({
    origins: ['test'], params: CURVE_NETWORK, cache: false,
    async transport(origin, path, body) {
      if (path === 'status') return { height: 0, tip: CURVE_ID, chainId: CURVE_ID };
      assert.equal(path, 'tx');
      posts.push(body.hex);
      return { id: txId(body.hex) };
    },
  });
  const wallet = {
    signing: LightWallet.prototype.signing,
    async sync() {
      const snapshot = await light.sync();
      snapshot.status = state.status;
      snapshot.account = async address => {
        assert.equal(address, from);
        if (state.advance) {
          state.advance = false;
          throw new TipChanged('A new block arrived');
        }
        return state.account;
      };
      return snapshot;
    },
  };
  const text = requestFor(fields.amount);
  const review = { request: readRequest(text), text, clear() {} };
  const elements = new Map();
  const $ = id => {
    if (!elements.has(id)) elements.set(id, {
      value: '', querySelector: () => $('error'), setAttribute() {}, focus() {}, select() {}, scrollIntoView() {},
      click() { if (!this.disabled) this.onclick(); },
    });
    return elements.get(id);
  };
  const dialog = { open: true, close() { this.open = false; this.onclose(); } };
  const env = {
    $, dialog, wallet, address: from, review, openFile, readAnswer, signingContext, validate,
    navigator: { clipboard },
    saveFile: (data, kind) => { assert.equal(data, text); assert.equal(kind, 'request'); },
    errorText: e => e.message ?? e, refresh() {}, receiptId: null,
  };
  const handlers = page.slice(page.indexOf('dialog.onclose ='), page.indexOf('async function poll()'));
  new Function(...Object.keys(env), handlers)(...Object.values(env));
  return { $, state, dialog, posts, text, signed: signRequest(text, key),
    submit: () => $('handoff').onsubmit({ preventDefault() {} }) };
}

test('the request stays collapsed unless manual copying is needed', async () => {
  const copies = [];
  const ready = dialogFixture({ writeText: async text => copies.push(text) });
  await ready.$('copy').onclick();
  assert.deepEqual(copies, [ready.text]);
  assert.equal(ready.$('copy').textContent, 'Copied');
  assert.ok(!ready.$('request-source').open);

  const { $ } = dialogFixture();
  const calls = [];
  $('request').focus = () => calls.push(['focus', $('request-source').open]);
  $('request').select = () => calls.push(['select', $('request-source').open]);
  await $('copy').onclick();
  assert.deepEqual(calls, [['focus', true], ['select', true]]);
  assert.equal($('copy').textContent, 'Selected');
});

test('a late clipboard result cannot reveal a request after cancellation', async () => {
  for (const success of [true, false]) {
    const pending = Promise.withResolvers();
    const { $, dialog } = dialogFixture({ writeText: () => pending.promise });
    $('copy').textContent = 'Copy request';
    const copy = $('copy').onclick();
    dialog.close();
    if (success) pending.resolve();
    else pending.reject(new Error('Clipboard access denied'));
    await copy;
    assert.ok(!$('request-source').open);
    assert.equal($('copy').textContent, 'Copy request');
  }
});

test('signed replies still require explicit broadcast and cannot submit twice', async () => {
  const { $, posts, signed, submit } = dialogFixture();
  $('reply').value = signed;
  assert.equal(posts.length, 0);
  await Promise.all([submit(), submit()]);
  assert.deepEqual(posts, [signTx(fields, key, CURVE_ID)]);
});

test('import never broadcasts and the dialog checks pasted edits against the original request', async () => {
  const { $, posts, signed, dialog, submit } = dialogFixture();
  $('save').onclick();
  $('file').files = [new Blob([signed])];
  await $('file').onchange();
  assert.equal($('reply').value, signed);
  assert.equal(posts.length, 0);
  $('reply').value = signRequest(requestFor(101n), key);
  await submit();
  assert.match($('error').textContent, /does not match/);
  assert.equal(dialog.open, true);
  assert.equal(posts.length, 0);
  $('reply').value = signed;
  await submit();
  assert.equal(dialog.open, false);
  assert.deepEqual(posts, [signTx(fields, key, CURVE_ID)]);
  assert.equal($('reply').value, '');
});

test('a new tip permits a fresh read, but no stale or cancelled review is broadcast', async () => {
  for (const [change, expected] of [
    [s => { s.advance = true; }, null],
    [s => { s.advance = true; s.account.nextNonce++; }, /updated account/],
    [s => { s.account.pending.born++; }, /updated account/],
    [s => { s.account.waiting = 1; }, /pending transaction/],
    [s => { s.status.chainId = 'new'; }, /Network/],
    [s => { s.status.minimums.feePerByte = 5n; }, /fee increased/],
    [s => { s.status.nextBlock.maxTxBytes = 100; }, /block size/],
  ]) {
    const { $, state, posts, signed, submit } = dialogFixture();
    change(state);
    $('reply').value = signed;
    await submit();
    if (expected) {
      assert.match($('error').textContent, expected);
      assert.deepEqual(posts, []);
    } else {
      assert.deepEqual(posts, [signTx(fields, key, CURVE_ID)]);
    }
  }
  const { $, posts, signed, submit } = dialogFixture();
  $('reply').value = signed;
  const pending = submit();
  $('cancel').onclick();
  await pending;
  assert.deepEqual(posts, []);
});
