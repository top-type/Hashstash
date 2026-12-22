import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Script } from 'node:vm';
import { buildLight } from '../scripts/build-light.js';
import { Chain } from '../src/chain.js';
import { ApiServer } from '../src/api.js';
import { PARAMS } from '../src/params.js';
import { encodeAddress, keyFromSeed } from '../src/keys.js';
import { mineBlock } from '../src/mining.js';
import { displayHash } from '../src/pow.js';
import { signTx } from '../src/tx.js';
import { toHex } from '../src/util.js';
import { scaled } from '../test-support/scaled.js';
import { LightWallet, nodeOrigins } from '../web/lib/light.js';
import { NETWORK, emptyTotals, walletStatus } from '../web/lib/wallet-state.js';
import { feePerByte, blockBytes, rentPerBlock, minimumBacking, feeSplit, stashPerDay, candidateLimit, leadPeriod, windowSeconds } from '../src/consensus.js';

const alice = keyFromSeed(Buffer.alloc(57, 4));
const bob = keyFromSeed(Buffer.alloc(57, 5));
const address = encodeAddress('hash', alice.id);
const receiver = encodeAddress('hash', bob.id);
const params = scaled({ byteRentHeight: 1, initialBits: 0x2000ffff, leadPeriod: 2, stabilityWindow: 20, minFee: 0n, rentDivisor: 0 });

async function fixture(t, network = params) {
  const chain = new Chain({ params: network });
  const api = new ApiServer({ chain });
  const port = await api.listen();
  t.after(async () => { await api.close(); chain.close(); });
  const origin = 'http://127.0.0.1:' + port;
  const options = { origins: [origin], params: { ...network, chainId: displayHash(chain.chainId) }, cache: false };
  const wallet = new LightWallet(options);
  const step = () => chain.addBlock(mineBlock(chain, { minerId: alice.id, time: chain.tip.time + network.targetSpacing }));
  const signed = (fields) => {
    const { nonce, born } = chain.pendingState().account(toHex(alice.id));
    return toHex(signTx({ nonce, born, fee: 0n, ...fields }, alice, chain.chainId));
  };
  return { chain, api, wallet, options, origin, step, signed };
}

test('the pinned network agrees with the public node, including genesis before any proofs exist', async (t) => {
  const { origin, api } = await fixture(t, PARAMS);
  const { chainId, ...rules } = NETWORK;
  for (const [k, v] of Object.entries(rules)) assert.deepEqual(v, PARAMS[k], k);
  const wallet = new LightWallet({ origins: [origin], cache: false });
  const s = await wallet.sync();
  assert.equal(s.status.tip, chainId);
  const node = api.status();
  for (const k of ['minimums', 'buyback', 'governance', 'feeSplit', 'stashPerDay', 'hashes']) assert.deepEqual(s.status[k], node[k]);
  assert.equal(s.status.nextBlock.maxTxBytes, node.nextBlock.maxTxBytes);
  assert.equal((await s.account(address)).exists, false);
  assert.deepEqual(await s.api('proposals?status=open'), []);
});

test('the client derives stepped rates with the same rounding as the full node', () => {
  for (let n = 0; n < 20; n++) {
    const totals = emptyTotals();
    for (const step of Object.values(totals.steps)) { step.up = n; step.halve = Math.floor(n / 2); }
    const reward = 20000000000000000n + BigInt(n);
    const s = walletStatus(NETWORK, { reward, nextBits: 1, height: 50 }, totals, null, null, 0);
    assert.equal(s.minimums.feePerByte, feePerByte(totals, reward, PARAMS));
    assert.equal(s.minimums.backing, minimumBacking(totals, reward, PARAMS));
    assert.equal(s.rent.perBlock, rentPerBlock(totals, reward, PARAMS));
    assert.deepEqual(s.feeSplit, feeSplit(totals, PARAMS));
    assert.equal(s.stashPerDay, stashPerDay(totals, PARAMS));
    assert.equal(s.governance.leadPeriod, leadPeriod(totals, PARAMS));
    assert.equal(s.governance.windowSeconds, windowSeconds(totals, PARAMS));
    assert.equal(s.governance.maxCandidates, candidateLimit(totals, PARAMS));
    assert.equal(s.nextBlock.maxBytes, blockBytes(totals, PARAMS));
  }
});

test('two peers, one inconsistent answer, only signed reservations and a proven receipt', async (t) => {
  const { wallet, options, step, signed, api, chain } = await fixture(t);
  step();
  const broadcast = [];
  let corruptBoth = false;
  let wrongChain = false;
  const light = new LightWallet({ ...options, origins: ['one', 'two', 'offline'], transport: async (origin, path, body) => {
    assert.ok(!path.startsWith('account/'));
    if (origin === 'offline') throw new Error('Disconnected');
    if (body) { broadcast.push(origin); return { id: '00'.repeat(32) }; }
    const data = await wallet.transport(options.origins[0], path);
    if (path === 'status') {
      data.minimums.feePerByte = '99999';
      data.stash.supply = '123';
      if (wrongChain) data.chainId = '00'.repeat(32);
    }
    if (path.startsWith('stateproof') && (origin === 'one' || corruptBoth)) data.commitment.header = '00'.repeat(80);
    return data;
  } });
  const view = await light.sync();
  assert.equal(view.status.minimums.feePerByte, 0n);
  assert.equal(view.status.stash.supply, 0n);
  assert.equal((await view.account(address)).hashes, api.account(address).hashes);
  const hex = signed({ type: 'transfer', to: toHex(bob.id), amount: 11n, memo: 'ff' });
  await assert.rejects(view.broadcast(hex), /wrong transaction ID/);
  assert.deepEqual(broadcast, ['one', 'two']);
  const { id } = await (await wallet.sync()).broadcast(hex);
  const pending = await view.account(address);
  assert.equal(pending.nextNonce, pending.nonce + 1);
  assert.equal(pending.pending.hashes, pending.hashes - 11n);
  assert.equal((await view.account(receiver)).exists, false);
  assert.equal((await view.api('tx/' + id)).status, 'pending');
  assert.equal((await view.api('activity/' + address + '?limit=5')).items[0].tx.amount, 11n);
  step();
  const confirmed = await light.sync();
  assert.equal((await confirmed.api('tx/' + id)).blockHash, displayHash(chain.tip.hash));
  const history = await confirmed.api('activity/' + receiver + '?limit=5');
  assert.equal(history.items[0].tx.to, receiver);
  assert.equal(history.items[0].confirmations, 1);
  assert.equal((await confirmed.account(receiver)).hashes, 11n);
  corruptBoth = true;
  await assert.rejects(confirmed.signing(address, { type: 'transfer' }), /header/);
  wrongChain = true;
  await assert.rejects(light.sync(), /network/);
});

test('proposal, competition, order books and signing checks follow the same authenticated head', async (t) => {
  const { wallet, chain, step, signed, api } = await fixture(t);
  step();
  const proposal = signed({ type: 'propose', raise: 7n, mint: 3n, burn: 5n,
    payments: [{ to: toHex(bob.id), amount: 2n }], backing: 4n, memo: 'aa', steps: [{ param: 'fee', direction: 'up' }] });
  const key = chain.addTx(Buffer.from(proposal, 'hex'));
  step();
  const view = await wallet.sync();
  const [c] = await view.api('proposals?status=competing&limit=5&offset=0');
  assert.deepEqual(c, api.proposals(new URLSearchParams('status=competing'))[0]);
  assert.deepEqual((await view.api('proposal/1')).backers, api.proposal('1').backers);
  assert.deepEqual((await view.account(address)).backing, [{ proposal: 1, hashes: 4n }]);
  const bid = { type: 'bid', proposal: 1, key, auction: 'mint', stash: 5n };
  await assert.rejects(view.signing(address, bid), /no longer open/);
  for (let i = 0; !chain.state.active && i < 10; i++) step();
  const active = await wallet.sync();
  await assert.rejects(active.signing(address, { type: 'back', proposal: 1, key }), /competing/);
  await assert.rejects(active.signing(address, { ...bid, key: '00'.repeat(32) }), /no longer open/);
  assert.equal((await active.signing(address, bid)).proposalHex, proposal);
  await active.broadcast(signed(bid));
  await active.broadcast(signed({ ...bid, auction: 'nonmint', stash: 6n }));
  assert.deepEqual((await active.account(address)).pending.locked, api.account(address).pending.locked);
  step();
  const current = await wallet.sync();
  assert.deepEqual((await current.account(address)).locked, api.account(address).locked);
  assert.deepEqual(await current.api('proposals?status=open'), api.proposals(new URLSearchParams('status=open')));
  const detail = await current.api('proposal/1');
  assert.deepEqual(detail.bids, api.proposal('1').bids);
  assert.deepEqual(detail.instruction, api.proposal('1').instruction);
});

test('wallet proofs roll back a proposal payment and block size change after an old fork wins', async (t) => {
  const network = scaled({ initialBits: 0x2000ffff, targetSpacing: 60, asertHalflife: 600,
    leadPeriod: 1, stabilityWindow: 2, rentDivisor: 64, minFee: 0n });
  const clock = () => network.genesisTime + 10_000_000;
  const { chain: a, wallet, signed } = await fixture(t, network);
  a.clock = clock;
  wallet.chain.clock = clock;
  const b = new Chain({ params: network, clock });
  t.after(() => b.close());
  const carol = keyFromSeed(Buffer.alloc(57, 6));
  const dave = keyFromSeed(Buffer.alloc(57, 7));
  const recipient = encodeAddress('hash', dave.id);
  function mine(chain, miner) {
    const raw = mineBlock(chain, { minerId: miner.id, time: chain.tip.time + network.targetSpacing });
    chain.addBlock(raw);
    return raw;
  }

  // Both branches take up the same proposal. Bob's bid decides its outcome.
  for (let i = 0; i < 11; i++) b.receive(mine(a, i < 3 ? alice : bob));
  const proposal = signed({ type: 'propose', raise: 100n, mint: 100n, burn: 0n, backing: 20n, fee: 2n,
    payments: [{ to: toHex(dave.id), amount: 100n }], steps: [{ param: 'blocksize', direction: 'halve' }] });
  a.addTx(Buffer.from(proposal, 'hex'));
  for (let i = 0; i < 2; i++) b.receive(mine(a, alice));
  const { id, key, baseMint, mint } = a.state.active;
  const { nonce, born } = a.pendingState().account(toHex(bob.id));
  const bid = { type: 'bid', proposal: id, key, nonce, born, fee: 2n };
  a.addTx(signTx({ ...bid, auction: 'mint', stash: baseMint + mint }, bob, a.chainId));
  b.addTx(signTx({ ...bid, auction: 'nonmint', stash: baseMint }, bob, b.chainId));

  // Let the fork point fall out of the node's recent ledgers while Dave still has a balance.
  for (let i = 0; i < 18; i++) mine(a, alice);
  const branch = Array.from({ length: 20 }, () => mine(b, carol));
  assert.equal(a.proposal(id).status, 'minted');
  assert.equal(b.proposal(id).status, 'rejected');
  const paid = await wallet.sync();
  assert.equal(paid.status.stateRoot, toHex(a.stateRoot));
  assert.equal(paid.status.nextBlock.maxBytes, network.maxBlockBytes / 2);
  const rentBlocks = BigInt(a.tip.height - a.proposal(id).resolved);
  assert.equal((await paid.account(recipient)).hashes, 100n - rentBlocks * 4n);

  // The node asks for the first body again once the fork has shown more work.
  assert.equal(a.receive(branch[0]).status, 'header');
  for (const raw of branch.slice(1)) a.receive(raw);
  a.receive(branch[0]);
  assert.equal(a.proposal(id).status, 'rejected');
  assert.deepEqual(a.stateRoot, b.stateRoot);
  const current = await wallet.sync();
  assert.equal(current.status.tip, displayHash(b.tip.hash));
  assert.equal(current.status.stateRoot, toHex(b.stateRoot));
  assert.equal(current.status.nextBlock.maxBytes, network.maxBlockBytes);
  const unpaid = await current.account(recipient);
  assert.equal(unpaid.exists, false);
  assert.equal(unpaid.hashes, 0n);
  assert.throws(() => paid.requireCurrent(), /new block arrived/);
});

test('wallet nodes accept HTTPS or loopback without credentials, query parameters or arbitrary paths', () => {
  assert.deepEqual(nodeOrigins('https://hashstash.org/api/\nhttps://hashstash.org http://127.0.0.1:8442'), ['https://hashstash.org', 'http://127.0.0.1:8442']);
  for (const text of ['', 'http://example.com', 'https://user:pass@site.com', 'https://site.com/path', 'https://site.com?q=1', 'file:///tmp/x']) {
    assert.throws(() => nodeOrigins(text));
  }
});

test('the saved wallet keeps network views and leaves mining setup, the video and external links on the site', () => {
  const site = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const wallet = buildLight();
  const script = wallet.match(/<script>([\s\S]+)<\/script>/)[1];
  const links = (markup) => Array.from(markup.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g), (m) => m[1]);
  const nav = (markup) => links(markup.match(/<nav\b[^>]*>[\s\S]*?<\/nav>/)[0]).sort();
  const views = ['#/', '#/explorer', '#/governance', '#/wallet'];
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(wallet.includes('Light wallet v' + version));
  assert.deepEqual(nav(site), [...views, '#/mine'].sort());
  assert.deepEqual(nav(wallet), views);
  assert.deepEqual(links(wallet).filter((href) => !href.startsWith('#/')), []);
  assert.ok(!wallet.includes('rel="canonical"'));
  // Check the shipped code too. A hidden tab alone would leave the old route reachable.
  for (const feature of ['/^mine$/', 'stratum+tcp://', 'intro.mp4', 'github.com/top-type/Hashstash']) {
    assert.ok(app.includes(feature), 'missing from site: ' + feature);
    assert.ok(!script.includes(feature), 'unexpected in saved wallet: ' + feature);
  }
  assert.ok(!script.includes('https://hashstash.org/cold.html'));
  assert.ok(!script.includes('window.open('));
});

test('the standalone wallet is reproducible and carries the exact signer and executable script checksum', () => {
  const file = (name) => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
  const html = file('web/light.html');
  assert.ok(html === buildLight(), 'regenerate with node scripts/build-light.js');
  assert.ok(file('README.md').includes('**Light wallet SHA-256** is `' + createHash('sha256').update(html).digest('hex') + '`'));
  const script = html.match(/<script>([\s\S]+)<\/script>/)[1];
  assert.ok(html.includes("script-src 'sha256-" + createHash('sha256').update(script).digest('base64') + "'"));
  new Script(script);
  assert.equal(Buffer.from(html.match(/<template id="signer">([^<]+)<\/template>/)[1], 'base64').toString('utf8'), file('web/cold.html'));
  assert.doesNotMatch(html, /<script[^>]* src=|<link rel="stylesheet"/);
});
