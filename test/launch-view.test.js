import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { exaShort } from '../web/lib/hashstash.js';
import { LightWallet } from '../web/lib/light.js';
import { NETWORK } from '../web/lib/wallet-state.js';

// Run the page's update loop and settings with a stand-in DOM and no server.
const source = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const h = (tag, props, ...children) => ({ tag, ...props, children });
const flatten = (item) => Array.isArray(item) ? item.flatMap(flatten) : item?.children ? [item, ...flatten(item.children)] : [item];
const text = (item) => flatten(item).filter((e) => typeof e === 'string').join(' ');
const message = (kind, ...children) => h('div', { kind }, ...children);
const load = (code, env) => new Function(...Object.keys(env), code)(...Object.values(env));

test('wallet overview shows projected balances and confirmed commitments without rent details or warnings', () => {
  const code = source.slice(source.indexOf('function balanceCards('), source.indexOf('function accountView('));
  const hashes = (amount) => `${exaShort(amount)} EH`;
  const stash = (amount) => `${exaShort(amount)} stash`;
  const walletBody = load(code + '\nreturn walletBody;', {
    h, message, exaShort, hashes, stash, label: String, facts: (pairs) => pairs, exact: () => null,
    coin: (amount, kind) => kind === 'hashes' ? hashes(amount) : stash(amount),
    proposalLink: (id) => `proposal ${id}`, marketName: (side) => side === 'mint' ? 'Pass' : 'Fail',
    plural: (count, noun) => `${count} ${noun}s`,
  });
  const units = (n) => String(BigInt(n) * 10n ** 18n);
  const check = (account) => {
    const page = walletBody(account);
    const cards = flatten(page).filter((el) => el?.['data-asset']);
    assert.deepEqual(Object.fromEntries(cards.map((el) => [el['data-asset'], el['data-amount']])),
      { hashes: account.pending.hashes, stash: account.pending.stash });
    const overview = text(page).replace(/\s+/g, ' ');
    assert.doesNotMatch(overview, /\brent\b|coverage|owes|keep the account open/i);
    assert.ok(!flatten(page).some((el) => el?.kind === 'warn'));
    return overview;
  };
  const lock = (quantity) => ({
    proposal: 7, hashes: units(3), stash: units(quantity),
    bids: { mint: units(6), nonmint: '0' }, offers: { mint: '0', nonmint: units(quantity) },
  });
  const regular = {
    exists: true, hashes: units(20), stash: units(12), rentPerBlock: units(1), rentCoversBlocks: '20', rentOwed: '0',
    backing: [], locked: [lock(2)],
    pending: { exists: true, hashes: units(19), stash: units(9), locked: [lock(5)] },
  };
  const overview = check(regular);
  assert.match(overview, /Confirmed.*20 EH.*12 stash/);
  assert.match(overview, /Locked & backing 3 EH 2 stash.*In the markets.*proposal 7.*3 EH.*2 stash.*locked/);
  const low = {
    ...regular, hashes: units(4), rentCoversBlocks: '4', locked: [], backing: [{ proposal: 8, hashes: units(5) }],
    pending: { exists: true, hashes: units(3), stash: units(12), locked: [] },
  };
  assert.match(check(low), /Locked & backing 5 EH 0 stash.*Backing.*5 EH.*proposal 8/);
  const owing = { ...low, hashes: '0', rentCoversBlocks: '0', rentOwed: units(2), backing: [], pending: { ...low.pending, hashes: '0' } };
  assert.doesNotMatch(check(owing), /Locked & backing/);
});

test('peer and sync notices distinguish an isolated node from an unreachable node', async () => {
  let status = { tip: NETWORK.chainId, chainId: NETWORK.chainId, mempool: 0, height: 0, peers: 0, sync: { behind: false } };
  const client = new LightWallet({
    origins: ['test'], cache: false,
    async transport(origin, path) {
      assert.equal(path, 'status');
      if (!status) throw new Error('offline');
      return status;
    },
  });
  const elements = {};
  const document = { getElementById: (name) => elements[name] ??= { dataset: {} }, querySelector: () => null };
  const code = source.slice(source.indexOf('let refreshing ='), source.indexOf('\nloadWallet();'));
  const paint = /^function paintLight\(\)[\s\S]*?^}/m.exec(source)[0];
  const tick = load(paint + '\n' + code + '\nreturn tick;', {
    app: { view: { refresh() {} } }, client, h, document, message, full: String, since: String,
    plural: (n, name) => n + ' ' + name, sentence: String,
    fill(el, child) { el.children = [child]; },
  });
  await tick();
  assert.match(text(elements.connection), /No peers connected.*out of date/);
  assert.doesNotMatch(text(elements.connection), /Retry|Cannot reach/);
  assert.match(elements['light-status'].textContent, /Waiting for the first block.*1 node/);
  status.peers = 2;
  await tick();
  assert.equal(text(elements.connection), '');
  status.sync = { behind: true, headers: 3 };
  await tick();
  assert.match(text(elements.connection), /syncing.*balances.*orders/);
  assert.match(elements['tip-text'].textContent, /syncing.*0 \/ 3/);
  status.peers = 0;
  await tick();
  assert.match(text(elements.connection), /No peers connected.*Sync is incomplete/);
  status = null;
  await tick();
  assert.match(text(elements.connection), /Could not verify.*Cannot reach.*Retry/);
  assert.equal(elements['tip-text'].textContent, 'sync unavailable');
  assert.match(elements['light-status'].textContent, /offline/);
});

test('the ASIC instructions use the actual Stratum port and never copy a loopback endpoint', () => {
  const settings = load(/^function miningSettings\([\s\S]*?^}/m.exec(source)[0] + '\nreturn miningSettings;', {
    h, message, label: String, copyBox: (value) => h('copy', null, value),
  });
  const mining = { stratumPort: 3355, localOnly: false };
  for (const host of ['localhost', 'rig.localhost', '127.0.0.1', '127.0.0.3', '[::1]', '0.0.0.0']) {
    const page = settings(mining, host, 'payout address');
    assert.doesNotMatch(text(page), /stratum\+tcp:\/\/(localhost|127\.|\[::1\]|0\.0\.0\.0)/);
    assert.match(text(page), /LAN IP.*--stratum-host NODE_IP.*NODE_IP:3355/);
    assert.deepEqual(flatten(page).filter((el) => el?.tag === 'copy').map(text), ['payout address', 'x']);
  }
  const proxied = settings({ ...mining, localOnly: true }, 'site.test', null);
  assert.doesNotMatch(text(proxied), /site\.test/);
  assert.match(text(proxied), /only on its own computer.*Get an address/);
  const remote = settings(mining, 'site.test', 'payout address');
  assert.match(text(remote), /stratum\+tcp:\/\/site\.test:3355.*proxy.*payout address/);
  for (const localOnly of [true, false]) {
    const peer = settings({ ...mining, localOnly, publicStratum: '144.202.10.107:3333' }, '45.76.33.157', 'payout address');
    assert.deepEqual(flatten(peer).filter((el) => el?.tag === 'copy').map(text),
      ['stratum+tcp://144.202.10.107:3333', 'payout address', 'x']);
    assert.doesNotMatch(text(peer), /45\.76\.33\.157|only on its own computer|proxy/);
  }
  assert.match(text(settings(null, 'site.test', null)), /no mining server/);
  for (const host of ['hashstash.org', 'www.hashstash.org', '45.76.33.157', '144.202.10.107']) {
    // A custom wallet data source must not change the official endpoints.
    const page = settings({ publicStratum: 'unrelated:1000' }, host, 'payout address', true);
    assert.deepEqual(flatten(page).filter((el) => el?.tag === 'copy').map(text),
      ['stratum+tcp://hashstash.org:3333', 'stratum+tcp://45.76.33.157:3333', 'payout address', 'x']);
    assert.match(text(page), /Pool 1.*New Jersey.*Pool 2.*Amsterdam.*failover mode/);
  }
  const view = source.slice(source.indexOf('function mineView('), source.indexOf('/* end site-only */', source.indexOf('function mineView(')));
  assert.ok(view.indexOf('Connect a Bitcoin ASIC') < view.indexOf('charts.element'));
});

test('the miner lookup checks only selected servers and counts each physical node once', () => {
  const sources = load(/^function miningSources\([\s\S]*?^}/m.exec(source)[0] + '\nreturn miningSources;', {});
  const main = 'https://hashstash.org';
  const backup = 'https://45.76.33.157';
  const other = 'https://example.org';
  const list = [main, 'https://www.hashstash.org', 'https://144.202.10.107', backup, other];
  for (const site of list.slice(0, 4)) {
    assert.deepEqual(sources(list, site), [[main, 'New Jersey'], [backup, 'Amsterdam']]);
    assert.deepEqual(sources([backup], site), [[backup, 'Amsterdam']]);
    assert.deepEqual(sources([other], site), []);
  }
  assert.deepEqual(sources(list, other), [[other, 'This node']]);
  assert.deepEqual(sources([main, backup], other), []);
});

test('miner totals survive a failed server and distinguish outages from idle connections', async () => {
  const code = source.slice(source.indexOf('async function miningActivity('), source.indexOf('function mineView('));
  const { miningActivity, minerSummary } = load(code + '\nreturn { miningActivity, minerSummary };', {
    h, message, facts: (pairs) => pairs, rate: (v) => v + ' H/s', full: String, plural: (n) => n + ' workers',
    since: (t) => 'last ' + t, when: String,
  });
  const sources = [['one', 'NJ'], ['two', 'AMS']];
  const sample = { address: 'example', workers: 2, hashrate: 800, accepted: 27, lastShareTime: 123 };
  async function render(primary, backup) {
    const results = await miningActivity(sources, 'example', async (url, path, body, signal) => {
      assert.equal(path, 'mining/example');
      assert.equal(body, undefined);
      assert.ok(signal instanceof AbortSignal);
      if (url === 'two' && !backup) throw new Error('down');
      return url === 'one' ? primary : backup;
    });
    return text(minerSummary(results));
  }
  assert.match(await render(sample, { ...sample, lastShareTime: 129 }), /1600 H\/s.*54.*last 129/);
  assert.match(await render(sample, null), /AMS.*Unavailable.*800 H\/s.*27.*Partial totals/);
  assert.match(await render({ ...sample, address: 'other' }, sample), /NJ.*Unavailable.*800 H\/s/);
  const idle = { ...sample, workers: 0, hashrate: 0, accepted: 0, lastShareTime: null };
  assert.match(await render(idle, idle), /Idle.*0 H\/s.*Accepted shares 0.*—/);
  const missing = await render({ ...sample, workers: -1 }, null);
  assert.match(missing, /statistics are unavailable/);
  assert.doesNotMatch(missing, /0 H\/s/);
});

test('the account explorer shows the public memo and the full account size and rent', () => {
  const code = source.slice(source.indexOf('function balanceCards('), source.indexOf('function accountView('));
  const render = load(code + '\nreturn accountBody;', {
    h, hashes: String, label: String, facts: (pairs) => pairs, exact: () => null, coin: String, plural: (n) => n + ' bytes',
    blockLink: String, memoView: (hex, length) => `${hex} (${length} bytes)`,
  });
  const account = { exists: true, hashes: '50', stash: '0', backing: [], locked: [], rentOwed: '0', size: 47, rentPerBlock: '94', memo: '00ff', memoBytes: 2 };
  const details = text(render(account));
  assert.match(details, /Account memo 00ff \(2 bytes\)/);
  assert.match(details, /Storage 47 bytes.*94.*per block/);
  assert.doesNotMatch(text(render({ ...account, memo: null, memoBytes: 0 })), /Account memo/);
});

test('parameters round minimum backing up and label the active rent unit', () => {
  const parameters = load(/^function parameters\([\s\S]*?^}/m.exec(source)[0] + '\nreturn parameters;', {
    h, exaShort, hideTip() {}, hashes: String, stash: String, full: String, ago: String, plural: String, help() {},
    PARAMETERS: { backing: 'minimum backing' }, MEANINGS: {}, coin: (_value, _kind, shown) => shown,
  });
  const cards = (perByte) => parameters({
    minimums: { backing: '34722261719285059' }, rent: { perByte }, governance: {}, nextBlock: {}, feeSplit: {},
    steps: new Proxy({}, { get: () => ({ up: 0, halve: 0 }) }),
  });
  assert.match(text(cards(true)), /minimum backing 0\.03473/);
  assert.match(text(cards(true)), /each stored byte, each block/);
  assert.match(text(cards(false)), /each account, each block/);
});
