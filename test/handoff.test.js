import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildLight } from '../scripts/build-light.js';
import { encodeAddress, keyFromSeed, txSize, signTx, txId } from '../web/lib/hashstash.js';
import { makeRequest, readRequest, signRequest, readHandoffFile, readAnswer, readSigned } from '../web/lib/offline.js';
import { reviewCost } from '../web/lib/review.js';
import { LightWallet } from '../web/lib/light.js';
import { TipChanged } from '../web/lib/stateproof.js';
import { NETWORK } from '../web/lib/wallet-state.js';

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
    await assert.rejects(readHandoffFile({ size: 2 ** 29, text: () => { reads++; } }, kind), /too large for the browser wallet/);
    const wrongKind = { size: 70 * 1024 * 1024, slice: () => new Blob(['unrelated file']), text: () => { reads++; } };
    await assert.rejects(readHandoffFile(wrongKind, kind), /Choose the/);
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
    h, label: String, copyBox() {},
    walletLinks(view) {
      assert.equal(view, 'sign', 'the signing dialog should only offer the signer');
    },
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

const page = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
function walletViews(t, standalone) {
  // Exercise the saved app after the build has removed the site-only controls.
  const source = standalone ? buildLight() : page;
  const code = [
    /^const signer = [\s\S]*?^function walletHint\([\s\S]*?^}/m.exec(source)[0],
    /^function walletSetup\([\s\S]*?^}/m.exec(source)[0],
    'return { signer, walletLinks, walletSetup };',
  ].join('\n');
  if (standalone) assert.doesNotMatch(code, /Save app locally|Open signer in browser/);
  const env = {
    h: (tag, props, ...children) => ({ tag, ...props, children: children.flat().filter(Boolean) }),
    icon: String, banner: String, field: (_, input) => input, lightControls() {}, standalone,
    document: {
      getElementById(name) {
        assert.equal(name, 'signer');
        return { content: { textContent: source.match(/<template id="signer">([^<]+)<\/template>/)[1] } };
      },
    },
  };
  const views = new Function(...Object.keys(env), code)(...Object.values(env));
  if (standalone) t.after(() => URL.revokeObjectURL(views.signer));
  return views;
}

test('wallet setup orders the two address steps before the optional site download', (t) => {
  const flatten = (node) => node.children ? [node, ...node.children.flatMap(flatten)] : [node];
  const byClass = (nodes, name) => nodes.find((el) => el.class?.split(' ').includes(name));
  for (const standalone of [false, true]) {
    const { walletSetup, walletLinks } = walletViews(t, standalone);
    const root = { children: [], append(child) { this.children.push(child); } };
    walletSetup(root);
    const nodes = flatten(root);
    const setup = byClass(nodes, 'setup');
    const steps = setup.children.map(flatten);
    assert.deepEqual(steps.map((step) => byClass(step, 'action-symbol').children[0]), ['1', '2']);
    assert.deepEqual(steps.map((step) => step.find((el) => el.tag === 'h2').children[0]),
      ['Create your address', 'Watch your address']);
    const [create, watch] = steps;
    assert.deepEqual(byClass(create, 'cold-links'), walletLinks('setup'));
    const form = watch.find((el) => el.tag === 'form');
    assert.equal(typeof form.onsubmit, 'function');
    assert.ok(watch.some((el) => el.tag === 'input' && el.required));
    assert.ok(watch.some((el) => el.type === 'submit'));

    const saves = nodes.filter((el) => el.download === 'light.html');
    assert.equal(saves.length, standalone ? 0 : 1);
    if (standalone) continue;
    const [save] = saves;
    assert.ok(!flatten(setup).includes(save));
    assert.ok(nodes.indexOf(save) > nodes.indexOf(form));
    assert.equal(save.tag, 'a');
    assert.equal(save.href, 'light.html');
    assert.ok(save.children.includes('Save app locally'));
  }
});

test('the saved wallet exports only its embedded signer and the site can also open a separate signer tab', async (t) => {
  const cold = fs.readFileSync(new URL('../web/cold.html', import.meta.url));
  for (const standalone of [false, true]) {
    const { walletLinks: links } = walletViews(t, standalone);
    const href = links('sign').children[0].href;
    if (standalone) {
      assert.match(href, /^blob:/);
      assert.deepEqual(Buffer.from(await (await fetch(href)).arrayBuffer()), cold);
    } else assert.equal(href, 'cold.html');
    for (const view of ['setup', 'watch', 'sign']) {
      const group = links(view);
      assert.match(group.class, /\bcold-links\b/);
      const showLight = !standalone && view === 'watch';
      assert.equal(group.children.length, standalone ? 1 : showLight ? 3 : 2);
      if (showLight) {
        const light = group.children[0];
        assert.equal(light.tag, 'a');
        assert.ok(light.children.includes('Save app locally'));
        assert.match(light.class, /\bbutton\b/);
        assert.match(light.class, /\bstash\b/);
        assert.equal(light.href, 'light.html');
        assert.equal(light.download, 'light.html');
      }
      const [download, open] = group.children.slice(showLight ? 1 : 0);
      assert.ok(download.children.includes('Download cold wallet'));
      assert.match(download.class, /\bhash\b/);
      assert.equal(download.href, href);
      assert.equal(download.download, 'hashstash-cold-wallet.html');
      if (standalone) continue;
      assert.ok(open.children.includes('Open signer in browser'));
      assert.doesNotMatch(open.class, /\bhash\b/);
      assert.equal(open.href, 'cold.html');
      assert.equal(open.target, '_blank');
      assert.match(open.rel, /noopener/);
    }
  }
});

const chain = '11'.repeat(32);
const proposalHex = signTx({ type: 'propose', raise: 10n, mint: 5n, burn: 10n, payments: [], backing: 2n,
  fee: 0n, born: 1, nonce: 0 }, key, chain);
const order = { type: 'bid', auction: 'mint', proposal: 1, key: txId(proposalHex), stash: 4n };
function signingFlow(change = () => {}) {
  const state = {
    mounted: 1, watch: from,
    status: { chainId: chain, minimums: { feePerByte: '1', backing: '1' }, nextBlock: { maxTxBytes: 5000 } },
    account: { address: from, exists: true, nextNonce: 1, born: 1, pending: { exists: true, born: 1, hashes: '10000', stash: '400', locked: [] } },
    market: { id: 1, key: order.key },
  };
  const posts = [];
  let reviewed;
  // Exercise the real snapshot's proposal checks and outbound signature check.
  // Substitute only the verified account and market data, including changes
  // that occur while the request is off the computer.
  const light = new LightWallet({
    origins: ['test'], params: { ...NETWORK, chainId: chain }, cache: false,
    async transport(origin, path, body) {
      if (path === 'status') return { height: 0, tip: chain, chainId: chain };
      assert.equal(path, 'tx');
      posts.push([path, body]);
      return { id: txId(body.hex) };
    },
  });
  const client = {
    signing: LightWallet.prototype.signing,
    async sync() {
      const snapshot = await light.sync();
      snapshot.status = state.status;
      snapshot.active = state.market && { ...state.market, proposalHex };
      snapshot.account = async (address) => {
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
  const env = {
    app: state, client, me: () => state.watch, txSize, makeRequest, readRequest, readAnswer, reviewCost,
    confirmReview(request, cost) {
      reviewed = request;
      assert.equal(cost.lock.hashes, 8n);
      change(state);
    },
    signElsewhere(text, isOrder, submit) {
      assert.ok(isOrder);
      assert.deepEqual(reviewed, readRequest(text));
      return submit(signRequest(text, key));
    },
  };
  const code = /^async function send\([\s\S]*?^}/m.exec(page)[0];
  const send = new Function(...Object.keys(env), code + '\nreturn send;')(...Object.values(env));
  return { send, posts };
}

test('offline signing rechecks the market and submits just the reviewed bytes once', async () => {
  const { send, posts } = signingFlow();
  const { id, fee } = await send(order);
  const hex = signTx({ ...order, fee, nonce: 1, born: 1 }, key, chain);
  assert.equal(id, txId(hex));
  assert.deepEqual(posts, [['tx', { hex }]]);
  const raced = signingFlow((s) => { s.advance = true; });
  await raced.send(order);
  assert.deepEqual(raced.posts, [['tx', { hex }]]);
  for (const [change, error] of [
    [(s) => { s.advance = true; s.account.nextNonce++; }, /transaction number/],
    [(s) => s.mounted++, /page or address/],
    [(s) => s.watch = null, /page or address/],
    [(s) => s.account.nextNonce++, /transaction number/],
    [(s) => s.status.chainId = 'new', /Network/],
    [(s) => s.status.minimums.feePerByte = '5', /fee increased/],
    [(s) => s.market.key = 'another proposal', /no longer open/],
    [(s) => s.market = null, /no longer open/],
    [(s) => s.account.pending.locked.push({ proposal: 1, bids: { nonmint: 8n }, hashes: 16n }), /locked funds changed/],
  ]) {
    const stale = signingFlow(change);
    await assert.rejects(stale.send(order), error);
    assert.deepEqual(stale.posts, []);
  }
});
