import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildPublicWallets } from '../scripts/build-curve-wallets.js';
import { decodeAddress, encodeAddress, keyFromSeed, signTx, txId } from '../web/lib/hashstash.js';
import { makeRequest, readRequest, signRequest, openFile, readAnswer } from '../web/curve/handoff.js';
import { signingContext, validate } from '../web/curve/wallet.js';
import { CURVE_ID, CURVE_NETWORK } from '../web/curve/network.js';
import { LightWallet } from '../web/lib/light.js';
import { TipChanged } from '../web/lib/stateproof.js';

const key = keyFromSeed('04'.repeat(57));
const from = encodeAddress(key.id);
const fields = { type: 'buyback', amount: 100n, nonce: 0, born: 2, fee: 221n, memo: null };
const requestFor = amount => makeRequest({ ...fields, amount }, key.id);
const page = fs.readFileSync(new URL('../web/curve/app.js', import.meta.url), 'utf8');

test('first watch returns to the draft without preparing a transaction or bypassing later validation', async () => {
  const handlers = ['reviewAction', 'action'].map(name =>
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
      const refresh = noop, preview = noop, walletLinks = noop, errorText = String;
      const localStorage = { setItem: noop }, storageKey = 'watch';
      ${handlers}
      ${watch}
      action(form, draft);
    `)($, form, button, location, () => { calls++; }, encodeAddress, decodeAddress);
    const submit = { preventDefault() {} };
    assert.equal(button.formNoValidate, true);
    assert.match(button.textContent, /Set up wallet to review/);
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

test('Wallet offers one signer for offline or browser use and exports its exact bytes', () => {
  const { light, cold } = buildPublicWallets();
  const setup = light.match(/<section id="wallet"[^>]*>([\s\S]*?)<\/section>/)[1];
  assert.match(setup, /Create or open a wallet[\s\S]*Choose where to run the signer/);
  assert.match(setup, /id="download-cold"[^>]*>Download for offline use[\s\S]*dedicated computer that stays offline/);
  assert.match(setup, /id="create-wallet" href="\/cold\.html"[^>]*>Open in browser[\s\S]*separate passphrase/);
  assert.match(setup, /Never enter your cold wallet passphrase online/);
  assert.match(cold, /Wallet → Watch an address[\s\S]*Watch address[\s\S]*Never paste your passphrase there/);
  assert.doesNotMatch(light, /watch-existing|Watch existing address/);
  assert.doesNotMatch(light, /<input[^>]+type="password"/);
  const content = light.match(/<template id="signer">([^<]+)<\/template>/)[1];
  let saved;
  const link = { click() { saved = this; } };
  const elements = { signer: { content: { textContent: content } }, 'save-signer': {} };
  const save = /^\$\('save-signer'\)\.onclick = [\s\S]+?^};/m.exec(page)[0];
  new Function('$', 'el', 'signerName', save)(id => elements[id], () => link, 'cold.html');
  elements['save-signer'].onclick();
  assert.equal(saved.download, 'cold.html');
  assert.ok(saved.href.startsWith('data:text/html;base64,'));
  assert.ok(Buffer.from(saved.href.split(',')[1], 'base64').toString('utf8') === cold);
});

test('watching a public address needs no setup click and changing it can be cancelled', () => {
  const controls = new Map();
  function $(id) {
    if (!controls.has(id)) controls.set(id, { setAttribute(k, v) { this[k] = v; }, select() { this.selected = true; } });
    return controls.get(id);
  }
  $('wallet-title').textContent = 'Create or open a wallet';
  const setup = page.slice(page.indexOf('const setupTitle ='), page.indexOf('function navigate()'));
  const show = new Function('$', 'document', 'let address = ""; ' + setup + '\nreturn next => { address = next; showAddress(); };')(
    $, { querySelectorAll: () => [] });
  assert.equal($('watch').hidden, false);
  assert.equal($('start').hidden, false);
  assert.equal($('wallet-actions').hidden, true);
  assert.equal($('create-wallet').onclick, undefined);
  show(from);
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
function dialogFixture() {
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
    if (!elements.has(id)) elements.set(id, { value: '', querySelector: () => $('error') });
    return elements.get(id);
  };
  const dialog = { open: true, close() { this.open = false; this.onclose(); } };
  const env = {
    $, dialog, wallet, address: from, review, openFile, readAnswer, signingContext, validate,
    saveFile: (data, kind) => { assert.equal(data, text); assert.equal(kind, 'request'); },
    errorText: e => e.message ?? e, refresh() {}, receiptId: null,
  };
  const handlers = page.slice(page.indexOf('dialog.onclose ='), page.indexOf('async function poll()'));
  new Function(...Object.keys(env), handlers)(...Object.values(env));
  return { $, state, dialog, posts, text, signed: signRequest(text, key),
    submit: () => $('handoff').onsubmit({ preventDefault() {} }) };
}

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
