import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { exaShort } from '../web/lib/hashstash.js';

// Run the page's update loop and settings with a stand-in DOM and no server.
const source = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const h = (tag, props, ...children) => ({ tag, ...props, children });
const flatten = (item) => Array.isArray(item) ? item.flatMap(flatten) : item?.children ? [item, ...flatten(item.children)] : [item];
const text = (item) => flatten(item).filter((e) => typeof e === 'string').join(' ');
const message = (kind, ...children) => h('div', { kind }, ...children);
const load = (code, env) => new Function(...Object.keys(env), code)(...Object.values(env));

test('peer and sync notices change between blocks and distinguish solo operation from an unreachable node', async () => {
  let status = { tip: 'a', chainId: 'b', mempool: 0, height: 0, peers: 0, sync: { behind: false } };
  const elements = {};
  const document = { getElementById: (name) => elements[name] ??= { dataset: {} }, querySelector: () => null };
  const code = source.slice(source.indexOf('let refreshing ='), source.indexOf("for (const link of document.querySelectorAll('#nav a')) link.prepend"));
  const tick = load(code + '\nreturn tick;', {
    app: { view: { refresh() {} } }, h, document, message, full: String, since: String,
    api: async () => { if (!status) throw new Error('offline'); return status; },
    fill(el, child) { el.children = [child]; },
  });
  await tick();
  assert.match(text(elements.connection), /No peers connected.*Solo mining/);
  assert.doesNotMatch(text(elements.connection), /Retry|Cannot reach/);
  status.peers = 2;
  await tick();
  assert.equal(text(elements.connection), '');
  status.sync = { behind: true, headers: 3 };
  await tick();
  assert.match(text(elements.connection), /syncing.*balances.*orders/);
  status.peers = 0;
  await tick();
  assert.match(text(elements.connection), /No peers connected.*Sync is incomplete/);
  status = null;
  await tick();
  assert.match(text(elements.connection), /Cannot reach.*Retry/);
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
  assert.match(text(settings(null, 'site.test', null)), /no mining server/);
});

test('the example amount shown for minimum backing rounds up', () => {
  const parameters = load(/^function parameters\([\s\S]*?^}/m.exec(source)[0] + '\nreturn parameters;', {
    h, exaShort, hideTip() {}, hashes: String, stash: String, full: String, ago: String, plural: String, help() {},
    PARAMETERS: { backing: 'minimum backing' }, MEANINGS: {}, coin: (_value, _kind, shown) => shown,
  });
  const cards = parameters({
    minimums: { backing: '34722261719285059' }, rent: {}, governance: {}, nextBlock: {}, feeSplit: {},
    steps: new Proxy({}, { get: () => ({ up: 0, halve: 0 }) }),
  });
  assert.match(text(cards), /minimum backing 0\.03473/);
});
