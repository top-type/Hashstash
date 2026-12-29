import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildPublicWallets } from '../scripts/build-curve-wallets.js';
import { decodeAddress, encodeAddress, keyFromSeed, signTx, txId } from '../web/lib/hashstash.js';
import { makeRequest, readRequest, signRequest, openFile, readAnswer } from '../web/curve/handoff.js';
import { signingContext, validate } from '../web/curve/wallet.js';
import { CURVE_ID, CURVE_NETWORK } from '../web/curve/network.js';
import { LightWallet } from '../web/lib/light.js';
import { onlineSession, IDLE_MS } from '../web/curve/online.js';
import { keyFromPassphrase } from '../web/lib/offline.js';
import { TipChanged } from '../web/lib/stateproof.js';

const testPhrase = ' disposable signing test Ω ';
const key = keyFromPassphrase(testPhrase);
const from = encodeAddress(key.id);
const fields = { type: 'buyback', amount: 100n, nonce: 0, born: 2, fee: 221n, memo: null };
const requestFor = amount => makeRequest({ ...fields, amount }, key.id);
const page = fs.readFileSync(new URL('../web/curve/app.js', import.meta.url), 'utf8');

test('first watch returns to the draft without preparing a transaction or bypassing later validation', async () => {
  const handlers = ['reviewAction', 'action', 'useAddress'].map(name =>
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
      const online = { lock: noop };
      const refresh = noop, preview = noop, walletLinks = noop, errorText = String;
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

test('cold download matches the signed file and online entry is separate and inactive by default', () => {
  const { light, cold } = buildPublicWallets();
  const setup = light.match(/<section id="wallet"[^>]*>([\s\S]*?)<\/section>/)[1];
  assert.match(setup, /Create or open a wallet[\s\S]*class="wallet-choices"/);
  assert.doesNotMatch(setup, /Choose where to run the signer|Paste the public address/);
  assert.match(setup, /id="download-cold"[^>]*>Download offline signer[\s\S]*dedicated computer that stays offline/);
  assert.match(setup, /id="choose-online"[\s\S]*id="online-setup"[^>]*hidden/);
  assert.match(setup, /Never enter your cold wallet passphrase here/);
  assert.match(setup, /id="online-phrase" type="password"[^>]*disabled/);
  assert.match(cold, /Wallet → Watch address[\s\S]*Never paste your passphrase there/);
  assert.doesNotMatch(light, /watch-existing|Watch existing address/);
  assert.doesNotMatch(light, /<a [^>]*href="[^"]*cold\.html"/);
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
  const setup = 'function unlockReview() {}\n' + page.slice(page.indexOf('function passphraseEntry'), page.indexOf("for (const name of ['pointerdown'"));
  const show = new Function('$', 'document', 'let address = ""; const phrase = $("online-phrase"), allowed = true, online = {check:()=>null,lock() {}}; ' + setup + '\nreturn next => { address = next; showAddress(); };')(
    $, { querySelectorAll: () => [] });
  assert.equal($('watch').hidden, false);
  assert.equal($('start').hidden, false);
  assert.equal($('wallet-actions').hidden, true);
  assert.equal($('online-phrase').disabled, true);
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
function dialogFixture(online = null, allowed = true) {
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
  const review = { request: readRequest(text), text, signer: online?.check(), clear() {} };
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
    $, dialog, wallet, online, address: from, review, openFile, readAnswer, signingContext, validate,
    saveFile: (data, kind) => { assert.equal(data, text); assert.equal(kind, 'request'); },
    errorText: e => e.message ?? e, refresh() {}, receiptId: null, allowed, showAddress() {}, IDLE_MS,
  };
  const input = page.slice(page.indexOf('function passphraseEntry'), page.indexOf('const clearPhrase =')) +
    page.slice(page.indexOf('const clearReviewPhrase ='), page.indexOf('function chooseMode'));
  const handlers = page.slice(page.indexOf('function showOnlineEntry'), page.indexOf('async function poll()'));
  new Function(...Object.keys(env), input + handlers + '\nshowOnlineEntry(false);')(...Object.values(env));
  return { $, state, dialog, posts, text, signed: signRequest(text, key),
    direct: () => $('sign-broadcast').onclick(),
    submit: () => $('handoff').onsubmit({ preventDefault() {} }) };
}

test('a watched address can resume signing without switching the sender or sending on Enter', async t => {
  const session = onlineSession(() => {});
  t.after(() => session.lock());
  const { $, dialog, posts, direct, submit } = dialogFixture(session);
  const field = $('review-phrase');
  const enter = value => {
    field.value = value;
    field.oninput();
    field.onkeydown({ key: 'Enter', preventDefault() {} });
    assert.equal(field.value, '');
    assert.equal($('review-unlock').disabled, true);
  };
  $('sign-online').click();
  enter(testPhrase.trim());
  assert.match($('sign-error').textContent, /match this address/);
  assert.equal(session.check(), null);
  assert.equal(dialog.open, true);
  await direct();
  enter(testPhrase);
  assert.equal(session.check().address, from);
  assert.equal(field.disabled, true);
  assert.equal($('sign-broadcast').hidden, false);
  assert.equal($('sign-options').hidden, true);
  await submit();
  assert.deepEqual(posts, []);
  await Promise.all([direct(), direct()]);
  assert.deepEqual(posts, [signTx(fields, key, CURVE_ID)]);
  assert.equal(dialog.open, false);
  assert.equal(session.check().address, from);
});

test('review clears unfinished secrets on offline selection or cancellation and refuses insecure unlocks', t => {
  const session = onlineSession(() => {});
  t.after(() => session.lock());
  for (const route of ['sign-offline', 'cancel', 'insecure']) {
    const { $, posts } = dialogFixture(session, route !== 'insecure');
    const field = $('review-phrase');
    $('sign-online').click();
    assert.equal(field.disabled, route === 'insecure');
    field.value = testPhrase;
    field.oninput();
    if (route !== 'insecure') $(route).click();
    $('review-unlock').click();
    assert.equal(field.value, '');
    assert.equal(field.disabled, true);
    assert.equal(session.check(), null);
    assert.deepEqual(posts, []);
  }
});

test('online session signs only for its address and old handles stay revoked after lock, reopen or idle', t => {
  let time = 10, locks = 0;
  const session = onlineSession(() => { locks++; }, () => time);
  t.after(() => session.lock());
  const phrase = '  temporary fixture Ω  ';
  const expected = keyFromPassphrase(phrase);
  const text = makeRequest(fields, expected.id);
  assert.equal(session.check(), null);
  assert.equal(session.open(phrase), encodeAddress(expected.id));
  const first = session.check();
  assert.equal(first.sign(text), signRequest(text, expected));
  assert.throws(() => first.sign(requestFor(1n)), /different address/);
  assert.deepEqual(Object.keys(first), ['address', 'sign']);
  session.lock();
  assert.equal(session.check(), null);
  session.open(phrase);
  assert.throws(() => first.sign(text), /locked/);
  time += IDLE_MS - 1;
  session.touch();
  const second = session.check();
  time += 2;
  assert.equal(second.sign(text), signRequest(text, expected));
  time += IDLE_MS;
  session.touch();
  assert.throws(() => second.sign(text), /locked/);
  assert.equal(locks, 2);
});

test('direct signing checks the fresh state and session before signing exactly once', async () => {
  for (const scenario of ['confirmed', 'stale', 'cancelled', 'locked', 'replaced', 'wrong signer']) {
    let count = 0;
    let active = { sign(text) {
      count++;
      return signRequest(text, scenario === 'wrong signer' ? keyFromSeed('05'.repeat(57)) : key);
    } };
    const { $, state, posts, direct, submit, dialog } = dialogFixture({ check: () => active });
    await submit();
    assert.equal(count, 0);
    if (scenario === 'stale') state.account.nextNonce++;
    const pending = direct();
    if (scenario === 'cancelled') $('cancel').onclick();
    if (scenario === 'locked') active = null;
    if (scenario === 'replaced') active = { ...active };
    await Promise.all([pending, direct()]);
    assert.equal(count, ['confirmed', 'wrong signer'].includes(scenario) ? 1 : 0, scenario);
    assert.deepEqual(posts, scenario === 'confirmed' ? [signTx(fields, key, CURVE_ID)] : [], scenario);
    if (scenario === 'confirmed') assert.equal(dialog.open, false);
  }
  const watch = dialogFixture();
  await watch.direct();
  assert.deepEqual(watch.posts, []);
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
