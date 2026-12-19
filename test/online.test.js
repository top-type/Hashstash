import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { encodeAddress, txSize, signTx, txId } from '../web/lib/hashstash.js';
import { keyFromPassphrase, makeRequest, readRequest, readAnswer, signRequest } from '../web/lib/offline.js';
import { canSignOnline, usePassphrase } from '../web/lib/online.js';
import { reviewCost } from '../web/lib/review.js';

const page = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const context = (url, isSecureContext = true) => ({ location: new URL(url), isSecureContext });
const site = context('https://node.example');
const phrase = ' Test wallet  only ';
const key = keyFromPassphrase(phrase);
const from = encodeAddress(key.id);
const chain = '11'.repeat(32);

test('browser signing requires a secure context on HTTPS or local loopback', () => {
  for (const url of ['http://127.0.0.1:8442/', 'http://[::1]/', 'http://localhost', 'https://node.example']) {
    assert.equal(canSignOnline(context(url)), true);
    assert.equal(canSignOnline(context(url, false)), false);
  }
  for (const url of ['file:///wallet.html', 'http://node.example', 'http://localhost.example', 'http://192.168.0.1']) {
    const input = { value: phrase };
    assert.equal(canSignOnline(context(url)), false);
    assert.throws(() => usePassphrase(input, {}, context(url)), /unavailable/);
    assert.equal(input.value, '');
  }
});

test('online wallet creation, opening and signing use exact cold wallet inputs, cleared even on error', () => {
  const input = { value: phrase };
  const repeat = { value: phrase.trim() };
  assert.throws(() => usePassphrase(input, { repeat }, site), /did not match/);
  assert.equal(input.value + repeat.value, '');
  input.value = repeat.value = phrase;
  assert.equal(usePassphrase(input, { repeat }, site), from);
  assert.equal(input.value + repeat.value, '');
  input.value = phrase;
  assert.equal(usePassphrase(input, {}, site), from);
  assert.equal(input.value, '');
  const text = makeRequest({ type: 'buyback', amount: 20n, nonce: 0, born: 1, fee: 1n }, from, chain);
  const request = { from, text };
  input.value = phrase.trim();
  assert.throws(() => usePassphrase(input, { request }, site), /does not match/);
  assert.equal(input.value, '');
  input.value = phrase;
  assert.equal(usePassphrase(input, { request }, site), signRequest(text, key));
  assert.equal(input.value, '');
});

test('only an address persists across reloads, changing it resets browser signing', () => {
  const load = /^function loadWallet\([\s\S]*?^}/m.exec(page)[0];
  const set = /^function setWallet\([\s\S]*?^}/m.exec(page)[0];
  const store = new Map();
  const storage = { setItem: (k, v) => store.set(k, v), getItem: (k) => store.get(k), removeItem: (k) => store.delete(k) };
  const init = new Function('app', 'localStorage', 'encodeAddress', 'decodeAddress', 'STORE_WATCH', 'STORE_OLD_KEY',
    load + '\n' + set + '\nloadWallet(); return setWallet;');
  const start = (app) => init(app, storage, encodeAddress, (address) => {
    assert.equal(address, from);
    return key.id;
  }, 'watch', 'old');
  const app = {};
  const change = start(app);
  change({ watch: from, browserSigning: true });
  assert.deepEqual([...store], [['watch', from]]);
  assert.equal(app.browserSigning, true);
  const reloaded = { browserSigning: false };
  start(reloaded);
  assert.deepEqual(reloaded, { watch: from, browserSigning: false });
  change({ watch: from });
  assert.equal(app.browserSigning, false);
  change();
  assert.equal(store.size, 0);
});

// Only the UI and node are replaced. Drive the same reviewed order through
// the page's shared validation and broadcast path with both signing options.
const proposalHex = signTx({ type: 'propose', raise: 10n, mint: 5n, burn: 10n, payments: [], backing: 2n,
  fee: 0n, born: 1, nonce: 0 }, key, chain);
const order = { type: 'bid', auction: 'mint', proposal: 1, key: txId(proposalHex), stash: 4n };
function signingFlow(change = () => {}, offline = false) {
  const state = {
    mounted: 1, watch: from,
    status: { chainId: chain, minimums: { feePerByte: '1', backing: '1' }, nextBlock: { maxTxBytes: 5000 } },
    account: { address: from, exists: true, nextNonce: 1, born: 1, pending: { exists: true, born: 1, hashes: '10000', stash: '400', locked: [] } },
    market: { id: 1, key: order.key },
  };
  const posts = [];
  const api = async (path, body) => {
    if (body) {
      posts.push([path, body]);
      return { id: 'accepted' };
    }
    if (path === 'status') return state.status;
    if (path === 'account/' + from) return state.account;
    if (path === 'proposal/1/transaction') return { proposalHex };
    if (path === 'proposals?status=open') return [state.market];
    assert.fail(path);
  };
  const env = {
    app: state, api, me: () => state.watch, txSize, makeRequest, readRequest, readAnswer, reviewCost,
    confirmReview(request, cost, minimums, text) {
      assert.deepEqual(request, readRequest(text));
      assert.equal(cost.lock.hashes, 8n);
      change(state);
      if (!offline) return usePassphrase({ value: phrase }, { request: { from, text } }, site);
    },
    signElsewhere(text, isOrder, submit) {
      assert.ok(offline && isOrder);
      return submit(signRequest(text, key));
    },
  };
  const code = /^async function send\([\s\S]*?^}/m.exec(page)[0];
  const send = new Function(...Object.keys(env), code + '\nreturn send;')(...Object.values(env));
  return { send, posts };
}

for (const offline of [false, true]) {
  test((offline ? 'offline' : 'browser') + ' signing rechecks the market and submits just the reviewed bytes once', async () => {
    const { send, posts } = signingFlow(undefined, offline);
    const { id, fee } = await send(order);
    assert.equal(id, 'accepted');
    assert.deepEqual(posts, [['tx', { hex: signTx({ ...order, fee, nonce: 1, born: 1 }, key, chain) }]]);
    for (const [change, error] of [
      [(s) => s.mounted++, /page or address/],
      [(s) => s.watch = null, /page or address/],
      [(s) => s.account.nextNonce++, /transaction number/],
      [(s) => s.status.chainId = 'new', /Network/],
      [(s) => s.status.minimums.feePerByte = '5', /fee increased/],
      [(s) => s.market.key = 'another proposal', /no longer open/],
      [(s) => s.market = null, /no longer open/],
    ]) {
      const stale = signingFlow(change, offline);
      await assert.rejects(stale.send(order), error);
      assert.deepEqual(stale.posts, []);
    }
  });
}
