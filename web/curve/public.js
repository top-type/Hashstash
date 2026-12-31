// Public site and saved wallet share one signed file. Only the hosted page
// offers mining setup and outbound links. A local dashboard stays on its node.
import { PUBLIC_NODES, nodeOrigins } from '../lib/light.js';
import { decodeAddress, encodeAddress } from '../lib/hashstash.js';
import { displayAmount } from './handoff.js';
import { createExplorer } from './explorer.js';
import { createPriceHistory } from './price-history.js';
import { CURVE_NETWORK } from './network.js';

const primary = [PUBLIC_NODES[0], 'https://www.hashstash.org', 'https://144.202.10.107'];
const poolHosts = ['hashstash.org', 'ams.hashstash.org'];
const poolNames = ['New Jersey', 'Amsterdam'];
const poolIndex = origin => primary.includes(origin) ? 0 : origin === PUBLIC_NODES[1] ? 1 : -1;

export function walletNodes(location, saved) {
  const { origin, protocol, hostname } = location;
  const standalone = protocol === 'file:';
  const local = !standalone && ['127.0.0.1', 'localhost', '[::1]'].includes(hostname);
  const index = poolIndex(origin);
  const defaults = standalone ? [...PUBLIC_NODES] : index < 0 ? [origin] : [origin, PUBLIC_NODES[1 - index]];
  if (saved && !local) {
    try { return { origins: nodeOrigins(saved), defaults, local, standalone }; }
    catch { /* Ignore a corrupt browser preference. */ }
  }
  return { origins: defaults, defaults, local, standalone };
}

function miningRows(results, tip) {
  const rows = [];
  const history = [];
  for (const { name, data } of results) {
    if (!data) {
      rows.push([name, 'Unavailable']);
      continue;
    }
    const { workers, hashrate, accepted, lastShareTime, blocksFound, totalEarned } = data;
    const rate = (hashrate / 1e12).toLocaleString('en-US', { maximumSignificantDigits: 4 });
    rows.push([name, workers ? workers + (workers === 1 ? ' worker' : ' workers') + ' · ' + rate + ' TH/s' : 'Idle']);
    if (workers) {
      rows.push(['Accepted shares', String(accepted)]);
      if (lastShareTime) rows.push(['Last share', new Date(lastShareTime * 1000).toLocaleString()]);
    }
    if (data.tip === tip.hash && Number.isSafeInteger(blocksFound) && blocksFound >= 0 && blocksFound <= tip.height &&
        typeof totalEarned === 'string' && /^(0|[1-9]\d{0,77})$/.test(totalEarned)) history.push({ blocksFound, totalEarned });
  }
  const first = history[0];
  if (first && history.every(r => r.blocksFound === first.blocksFound && r.totalEarned === first.totalEarned)) {
    rows.push(['Blocks found', String(first.blocksFound)], ['Total earned', displayAmount(first.totalEarned)]);
  }
  return rows;
}

async function workerStats(peer, address) {
  const name = poolNames[poolIndex(peer.origin)] ?? peer.origin;
  try {
    if (peer.info.mining) {
      const data = await peer.request('mining/' + address, undefined, AbortSignal.timeout(3000));
      if (data.address === address && [data.workers, data.accepted].every(n => Number.isSafeInteger(n) && n >= 0) &&
          Number.isFinite(data.hashrate) && data.hashrate >= 0 &&
          (data.lastShareTime === null || (Number.isSafeInteger(data.lastShareTime) && data.lastShareTime > 0 && data.lastShareTime <= 8640000000000))) {
        return { name, data };
      }
    }
  } catch { /* Unavailable is different from idle. */ }
  return { name };
}

export function setupNodeControls($, browser) {
  const { location } = browser;
  const key = 'hashstash-nodes-' + CURVE_NETWORK.chainId;
  let saved = '';
  try { saved = browser.localStorage.getItem(key); } catch { /* Private browsing. */ }
  const nodes = walletNodes(location, saved);
  $('pinned-node').hidden = !nodes.local;
  $('node-form').hidden = nodes.local;
  if (nodes.local) {
    // The desktop panel can be available before the wallet verifies its first block.
    if (location.protocol === 'http:' && location.hostname === '127.0.0.1') {
      browser.fetch('/node', {
        method: 'HEAD', mode: 'same-origin', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(3000),
      }).then(response => {
        if (response.status === 200 && /^text\/html(?:;|$)/i.test(response.headers.get('content-type'))) {
          $('node-settings').hidden = false;
        }
      }).catch(() => { /* A verified snapshot can still identify the desktop app. */ });
    }
    return nodes;
  }
  const list = $('node-list');
  list.value = nodes.origins.join('\n');
  const defaults = nodes.defaults.join('\n');
  function reconnect(value) {
    try {
      const choices = nodeOrigins(value).join('\n');
      if (choices === defaults) browser.localStorage.removeItem(key);
      else browser.localStorage.setItem(key, choices);
      // Drop old requests and reviews before reconnecting to another node.
      list.value = choices;
      location.reload();
    } catch (error) { $('node-error').textContent = error.message; }
  }
  $('reset-nodes').onclick = () => reconnect(defaults);
  $('node-form').onsubmit = event => {
    event.preventDefault();
    reconnect(list.value);
  };
  return nodes;
}

export function setup({ $, el, facts, refresh }) {
  const { origins, local, standalone } = setupNodeControls($, window);
  if (standalone) {
    for (const link of document.querySelectorAll('[data-site]')) link.hidden = true;
  }

  let payout = '', lookupId = 0, shown = '';
  const explorer = createExplorer({ $, el, line, standalone });
  const history = createPriceHistory($('overview-history'));

  function line(label, value) {
    const code = el('code', '', value);
    const copy = el('button', 'small', 'Copy');
    copy.type = 'button';
    copy.setAttribute('aria-label', 'Copy ' + label);
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(value); copy.textContent = 'Copied'; }
      catch { window.getSelection()?.selectAllChildren(code); copy.textContent = 'Selected'; }
      setTimeout(() => { copy.textContent = 'Copy'; }, 1800);
    };
    return el('div', 'copy-line separated', el('div', 'stack tight', el('span', 'hint', label), code), copy);
  }

  $('miner-form').onsubmit = event => {
    event.preventDefault();
    try {
      const value = $('payout').value.trim();
      payout = value ? encodeAddress(decodeAddress(value)) : '';
      $('miner-error').textContent = '';
      $('payout').value = payout;
      $('miner-report').textContent = 'Checking miners…';
      lookupId++;
      refresh();
    } catch { $('miner-error').textContent = 'Enter a public hash1… address.'; }
  };

  function render(view, address) {
    explorer(view);
    if (!view) return;
    if (!$('overview').hidden) history(view);
    const request = ++lookupId;
    if (standalone || $('mine').hidden) return;
    const who = payout || address;
    if (document.activeElement !== $('payout')) $('payout').value = who;
    if (local && view.peers[0].info.desktop) {
      $('mine-settings').textContent = 'To mine through this node, configure Stratum under Overview → Node settings.';
    }
    const pools = poolHosts.map((_, i) => view.peers.find(p => poolIndex(p.origin) === i));
    $('mining-paused').hidden = !pools.every(p => p && !p.info.mining);
    const labels = pools.map((peer, i) => {
      const note = peer ? peer.info.mining ? '' : ' · offline' : ' · status unknown';
      return (i ? 'Failover' : 'Primary') + ' · ' + poolNames[i] + note;
    });
    const id = labels.join() + who;
    if (shown !== id) {
      shown = id;
      const login = who ? line('Username', who) : el('p', 'muted', 'Username · your hash1… payout address');
      $('pools').replaceChildren(...labels.map((label, i) => line(label, 'stratum+tcp://' + poolHosts[i] + ':3333')), login,
        line('Password', 'x'), el('p', 'hint', 'Never enter your passphrase in a miner.'));
      $('miner-report').textContent = who ? 'Checking miners…' : '';
    }
    if (who) Promise.all(view.peers.map(peer => workerStats(peer, who))).then(results => {
      if (request === lookupId) $('miner-report').replaceChildren(facts(miningRows(results, view.tip)));
    });
  }
  return { origins, render, watchKey: 'hashstash-watch-' + CURVE_NETWORK.chainId, genesis: 'Verified · genesis',
    emptyAddress: 'Receive hashes at this address or use it for mining to get started.' };
}
