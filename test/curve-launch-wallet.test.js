import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Script, runInNewContext } from 'node:vm';
import { buildCurveWallets, buildLaunchWallets, buildPublicWallets } from '../scripts/build-curve-wallets.js';
import { genesis } from '../src/block.js';
import { getLaunchParams, getPublicParams } from '../src/params.js';
import { setupNodeControls, walletNodes } from '../web/curve/public.js';
import { PUBLIC_NODES } from '../web/lib/light.js';
import { displayHash } from '../src/pow.js';
import { keyFromPassphrase, toBase64Url } from '../web/lib/offline.js';
import { signTx, txSize } from '../web/lib/hashstash.js';
import { CURVE_ID, CURVE_NETWORK } from '../web/curve/network.js';

const params = getLaunchParams();
const launchId = displayHash(genesis(params).hash);
const launch = buildLaunchWallets();
const publicWallet = buildPublicWallets();
const publicId = displayHash(genesis(getPublicParams()).hash);
const script = html => html.match(/<script>([\s\S]*?)<\/script>/)[1];

test('test networks without Overview still open on Trade with Wallet second', () => {
  for (const { light } of [buildCurveWallets(), launch]) {
    const nav = light.match(/<nav [^>]*>([\s\S]*?)<\/nav>/)[1];
    assert.deepEqual(Array.from(nav.matchAll(/href="#([^"]+)"/g), m => m[1]), ['trade', 'wallet', 'governance']);
  }
});

test('launch rehearsal wallets pin the launch genesis and rates without public fallback peers', () => {
  const { light, cold } = launch;
  assert.notEqual(launchId, CURVE_ID);
  assert.ok(light.includes("connect-src 'self' http://127.0.0.1:" + params.apiPort));
  assert.ok(light.includes('data-origin="http://127.0.0.1:' + params.apiPort + '" data-signer="signer.html"'));
  assert.ok(light.includes('href="/light.html" download="light.html"'));
  for (const id of ['open-signer', 'download-signer', 'review-signer', 'broadcast']) assert.ok(light.includes('id="' + id + '"'));
  assert.ok(light.includes('id="transfer-expiry"'));
  assert.equal(Buffer.from(light.match(/<template id="signer">([^<]+)<\/template>/)[1], 'base64').toString(), cold);
  assert.ok(!cold.includes('connect-src'));
  for (const html of [light, cold]) {
    assert.ok(html.includes('Launch rehearsal · test funds only'));
    assert.ok(html.includes('Any excess stays in the pool for later.'));
    assert.ok(!html.includes(CURVE_ID));
    assert.ok(!/https:\/\/(?:hashstash\.org|45\.76\.33\.157)|\{\{[A-Z]+\}\}/.test(html));
    const source = script(html);
    new Script(source);
    const digest = createHash('sha256').update(source).digest('base64');
    assert.ok(html.includes("script-src 'sha256-" + digest + "'"));
    const pins = source.match(/const CURVE_ID = [^;]+;\s*const CURVE_NETWORK = [^;]+;/)[0];
    const network = runInNewContext(pins + '\nCURVE_NETWORK');
    assert.equal(network.launch, true);
    assert.equal(network.chainId, launchId);
    for (const field of Object.keys(CURVE_NETWORK)) {
      if (field !== 'chainId') assert.equal(network[field], params[field], field);
    }
  }
});

test('public files share a verified network and contain no rehearsal pins or data dependencies', () => {
  const { light, cold } = publicWallet;
  assert.equal(Buffer.from(light.match(/<template id="signer">([^<]+)<\/template>/)[1], 'base64').toString(), cold);
  assert.ok(light.includes('id="download-signer"'));
  assert.ok(light.includes('data-signer="signer.html"'));
  assert.ok(light.includes('href="/light.html" download="light.html"'));
  assert.ok(light.includes('id="node-list"'));
  assert.ok(light.includes('Both public mining endpoints are offline.'));
  assert.ok(light.includes('id="transfer-expiry"'));
  for (const origin of PUBLIC_NODES) assert.ok(light.includes(origin));
  assert.match(light, /connect-src 'self' https: http:\/\/localhost:\* http:\/\/127\.0\.0\.1:\*/);
  assert.doesNotMatch(cold, /connect-src|(?:src|href)="(?!data:)/);
  const signerCode = script(cold).replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(signerCode, /\bfetch\(|XMLHttpRequest|WebSocket|\bimport\(/);
  assert.match(cold, /dedicated computer that never connects to any network/);
  assert.match(cold, /Running online\. Use a separate passphrase for small amounts only/);
  for (const html of [light, cold]) {
    assert.ok(html.includes(publicId));
    assert.ok(!html.includes(CURVE_ID) && !html.includes(launchId));
    assert.ok(!/rehearsal|test funds|test passphrase|send test hashes|\.mp4|\{\{[A-Z]+\}\}/i.test(html));
    const source = script(html);
    new Script(source);
    assert.ok(html.includes("script-src 'sha256-" + createHash('sha256').update(source).digest('base64') + "'"));
    const pins = source.match(/const CURVE_ID = [^;]+;\s*const CURVE_NETWORK = [^;]+;/)[0];
    const network = runInNewContext(pins + '\nCURVE_NETWORK');
    assert.equal(network.publicCurve, true);
    assert.equal(network.launch, false);
    assert.equal(network.chainId, publicId);
    const params = getPublicParams();
    for (const field of Object.keys(CURVE_NETWORK)) if (field !== 'chainId') assert.equal(network[field], params[field], field);
  }
});

test('public wallets use both peers, custom endpoints persist, and desktop traffic stays local', () => {
  const saved = new URL('file:///test/light.html');
  const [primary, secondary] = PUBLIC_NODES;
  assert.deepEqual(walletNodes(saved).origins, PUBLIC_NODES);
  assert.deepEqual(walletNodes(new URL(primary)).origins, PUBLIC_NODES);
  assert.deepEqual(walletNodes(new URL(secondary)).origins, [secondary, primary]);
  assert.deepEqual(walletNodes(new URL('https://www.hashstash.org')).origins, ['https://www.hashstash.org', secondary]);
  const custom = 'https://private.example/api\nhttp://127.0.0.1:8442';
  assert.deepEqual(walletNodes(saved, custom).origins, ['https://private.example', 'http://127.0.0.1:8442']);
  assert.deepEqual(walletNodes(saved, 'http://example.org').origins, PUBLIC_NODES);
  assert.deepEqual(walletNodes(new URL('https://private.example/')).origins, ['https://private.example']);
  for (const endpoint of ['http://127.0.0.1:8442', 'http://localhost:9444', 'http://[::1]:8442']) {
    assert.deepEqual(walletNodes(new URL(endpoint), primary).origins, [endpoint]);
  }
});

function nodeControls(url, fetch) {
  const fields = new Map();
  function $(id) {
    if (!fields.has(id)) fields.set(id, { hidden: id === 'node-settings' });
    return fields.get(id);
  }
  const values = new Map();
  const browser = {
    location: new URL(url), fetch, reloads: 0,
    localStorage: {
      getItem: key => values.get(key),
      setItem: (key, value) => values.set(key, value),
      removeItem: key => values.delete(key),
    },
  };
  browser.location.reload = () => browser.reloads++;
  const open = () => setupNodeControls($, browser);
  return { $, browser, open };
}

test('restore defaults clears a saved override and reconnects immediately even with an empty input', () => {
  for (const url of [...PUBLIC_NODES, 'file:///test/light.html']) {
    const { $, browser, open } = nodeControls(url);
    const { defaults } = open();
    $('node-list').value = 'https://private.example/api';
    $('node-form').onsubmit({ preventDefault() {} });
    assert.equal(browser.reloads, 1);
    assert.deepEqual(open().origins, ['https://private.example']);
    $('node-list').value = '';
    $('reset-nodes').onclick();
    assert.equal(browser.reloads, 2);
    assert.equal($('node-list').value, defaults.join('\n'));
    assert.deepEqual(open().origins, defaults);
  }
});

test('a failed node reset leaves the saved preference intact and reports the error', () => {
  const { $, browser, open } = nodeControls(PUBLIC_NODES[0]);
  open();
  $('node-list').value = 'https://private.example';
  $('node-form').onsubmit({ preventDefault() {} });
  browser.localStorage.removeItem = () => { throw new Error('Storage unavailable'); };
  $('reset-nodes').onclick();
  assert.equal($('node-error').textContent, 'Storage unavailable');
  assert.equal(browser.reloads, 1);
  assert.deepEqual(open().origins, ['https://private.example']);
});

test('only the local desktop can reveal settings before a wallet snapshot', async () => {
  const requests = [];
  const fetch = async (path, options) => {
    requests.push({ path, options });
    return new Response(null, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  };
  for (const url of [...PUBLIC_NODES, 'file:///test/light.html', 'http://localhost:8442', 'https://127.0.0.1']) {
    nodeControls(url, fetch).open();
  }
  assert.equal(requests.length, 0);
  const desktop = 'http://127.0.0.1:8442';
  const { $, open } = nodeControls(desktop, fetch);
  open();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 1);
  const [{ path, options }] = requests;
  assert.equal(path, '/node');
  assert.equal(options.method, 'HEAD');
  assert.equal(options.mode, 'same-origin');
  assert.equal(options.redirect, 'error');
  assert.equal($('node-settings').hidden, false);
  assert.equal($('node-form').hidden, true);
  for (const response of [new Response(null, { status: 404 }), new Response(null, { headers: { 'Content-Type': 'application/json' } }), null]) {
    const cli = nodeControls(desktop, async () => {
      if (!response) throw new Error('Offline');
      return response;
    });
    cli.open();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cli.$('node-settings').hidden, true);
  }
});

// Exercise the signer from each built HTML page, with only its UI stubbed.
function signer(html) {
  const fields = new Map();
  const element = () => ({
    value: '', children: [], classList: { toggle() {} },
    focus() {}, replaceChildren() { this.children = []; },
    append(...items) { this.children.push(...items); },
    addEventListener(event, handle) { this[event] = handle; },
  });
  function get(id) {
    if (!fields.has(id)) fields.set(id, element());
    return fields.get(id);
  }
  runInNewContext(script(html), {
    TextEncoder, TextDecoder, Uint8Array, atob, btoa, clearTimeout() {}, setTimeout(fn) { fn(); },
    document: { getElementById: get, createElement: element },
    window: { location: { protocol: 'file:' }, addEventListener(event, handle) { get('window')[event] = handle; } },
    navigator: { onLine: false },
  });
  return get;
}

test('optional fields are collapsed while recipient and amount stay available', () => {
  for (const { light } of [buildCurveWallets(), launch, publicWallet]) {
    const send = light.match(/<form id="send"[^>]*>([\s\S]*?)<\/form>/)[1];
    const options = send.match(/<details id="send-advanced">([\s\S]*?)<\/details>/)[1];
    for (const id of ['route', 'transfer-expiry', 'transfer-memo']) assert.ok(options.includes('id="' + id + '"'));
    for (const id of ['recipient', 'transfer-amount', 'send-review']) {
      assert.ok(send.replace(options, '').includes('id="' + id + '"'));
    }
    for (const [summary, ids] of [['advanced', ['memo', 'burn']], ['trade-options', ['minimum', 'expiry']]]) {
      const block = light.split('<summary id="' + summary + '">Advanced</summary>')[1].split('</details>')[0];
      for (const id of ids) assert.ok(block.includes('id="' + id + '"'));
    }
  }
});

test('passphrases stay out of submitted forms and opt out of login handling', () => {
  for (const { light, cold } of [buildCurveWallets(), launch, publicWallet]) {
    for (const html of [light, cold]) {
      const fields = html.match(/<input[^>]*type="password"[^>]*>/g) ?? [];
      assert.equal(fields.length, html === light ? 0 : 1);
      assert.doesNotMatch(html, /<form[^>]*>(?:(?!<\/form>)[\s\S])*type="password"/);
      for (const field of fields) assert.doesNotMatch(field, /\s(?:form|name|value)=/);
      // Browsers can ignore autocomplete="off" for password fields.
      for (const attr of ['autocomplete="one-time-code"', 'inputmode="text"', 'spellcheck="false"',
        'autocorrect="off"', 'autocapitalize="off"', 'data-1p-ignore', 'data-lpignore="true"', 'data-bwignore', 'data-form-type="other"']) {
        assert.ok(fields.every(field => field.includes(attr)), attr);
      }
    }
    const digest = html => "'sha256-" + createHash('sha256').update(script(html)).digest('base64') + "'";
    assert.equal(light.match(/script-src ([^;]+)/)[1], digest(light) + ' ' + digest(cold));
    assert.equal(cold.match(/script-src ([^;]+)/)[1], digest(cold));
    const get = signer(cold);
    get('phrase').value = 'temporary test passphrase';
    get('phrase').input();
    assert.equal(get('address-box').hidden, false);
    get('phrase').type = 'text';
    get('window').pagehide();
    assert.equal(get('phrase').value, '');
    assert.equal(get('phrase').type, 'password');
    assert.equal(get('address-box').hidden, true);
    assert.equal(get('sign').disabled, true);
  }
});

test('launch signer explicitly reviews the transfer deadline on both ordinary and storage-paid transfers', () => {
  const phrase = 'disposable launch transfer test fixture';
  const key = keyFromPassphrase(phrase);
  const get = signer(launch.cold);
  get('phrase').value = phrase;
  get('phrase').input();
  for (const storage of [{}, { storageFee: params.curveStorage * 43n }]) {
    for (const limit of [{}, { expiry: 1234567 }]) {
      const tx = { type: 'transfer', amount: 123n, nonce: 0, born: 1, memo: null, to: '24'.repeat(20), ...storage, ...limit };
      tx.fee = params.minFee * BigInt(txSize(tx));
      const body = { chain: launchId, from: key.id, tx };
      get('request').value = 'hashstash:curve:' + toBase64Url(JSON.stringify(body, (_, n) => typeof n === 'bigint' ? String(n) : n));
      get('request').input();
      assert.equal(get('sign').disabled, false);
      assert.equal(get('review').children[1].textContent, limit.expiry ? 'Valid through block 1234567' : 'No expiry');
      get('sign').click();
      assert.equal(get('signed').textContent, 'hashstash:curve-signed:' + signTx(tx, key, launchId));
    }
  }
});

test('each saved signer accepts its own requests and clears its signature on another network', () => {
  const phrase = 'disposable wallet test fixture';
  const key = keyFromPassphrase(phrase);
  const tx = { type: 'buyback', amount: 200n, nonce: 0, born: 1, memo: null, fee: 221n * params.minFee };
  function envelope(chain) {
    const request = { chain, from: key.id, tx };
    return 'hashstash:curve:' + toBase64Url(JSON.stringify(request, (_, n) => typeof n === 'bigint' ? String(n) : n));
  }
  for (const [html, own, other] of [[launch.cold, launchId, CURVE_ID], [buildCurveWallets().cold, CURVE_ID, launchId],
    [publicWallet.cold, publicId, launchId], [launch.cold, launchId, publicId], [publicWallet.cold, publicId, CURVE_ID]]) {
    const get = signer(html);
    get('phrase').value = phrase;
    get('phrase').input();
    get('request').value = envelope(own);
    get('request').input();
    assert.equal(get('sign').disabled, false);
    get('sign').click();
    assert.equal(get('signed').textContent, 'hashstash:curve-signed:' + signTx(tx, key, own));
    get('request').value = envelope(other);
    get('request').input();
    assert.equal(get('sign').disabled, true);
    assert.match(get('review').children[0].textContent, /Wrong chain/);
    assert.equal(get('signed').textContent, '');
  }
});
