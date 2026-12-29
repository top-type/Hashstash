// Public site and saved wallet share one signed file. Only the hosted page
// offers mining setup and outbound links. A local dashboard stays on its node.
import { PUBLIC_NODES, nodeOrigins } from '../lib/light.js';
import { decodeAddress, encodeAddress } from '../lib/hashstash.js';
import { displayAmount } from './handoff.js';
import { buybackPause } from './wallet.js';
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

export function setup({ $, el, facts, refresh }) {
  const key = 'hashstash-nodes-' + CURVE_NETWORK.chainId;
  let saved = '';
  try { saved = localStorage.getItem(key); } catch { /* Private browsing. */ }
  const { origins, defaults, local, standalone } = walletNodes(location, saved);
  if (standalone) {
    for (const link of document.querySelectorAll('[data-site]')) link.hidden = true;
    $('create-wallet').textContent = 'Open saved signer ↗';
  }
  $('download-cold').onclick = () => $('save-signer').click();
  $('pinned-node').hidden = !local;
  $('node-form').hidden = local;
  const list = $('node-list');
  list.value = origins.join('\n');
  $('reset-nodes').onclick = () => {
    list.value = defaults.join('\n');
    $('node-error').textContent = '';
    list.focus();
  };
  $('node-form').onsubmit = event => {
    event.preventDefault();
    if (local) return;
    try {
      const choices = nodeOrigins(list.value).join('\n');
      if (choices === defaults.join('\n')) localStorage.removeItem(key);
      else localStorage.setItem(key, choices);
      // Drop old requests and reviews before reconnecting to another node.
      location.reload();
    } catch (error) { $('node-error').textContent = error.message; }
  };

  let current, start = null, payout = '', lookupId = 0, shown = '';
  function explorer() {
    if (!current || $('explorer').hidden) return;
    const { tip, chain, status } = current;
    $('network-totals').replaceChildren(...[
      ['Height', String(tip.height)], ['Hash supply', displayAmount(status.hashes.circulating)],
      ['Next reward', displayAmount(status.nextBlock.reward)], ['Buyback pool', displayAmount(status.buyback), buybackPause(status)],
    ].map(([name, n, note]) => el('div', 'metric', el('span', '', name), el('strong', '', n),
      ...(note ? [el('span', '', note)] : []))));
    const top = Math.min(start ?? tip.height, tip.height);
    const end = Math.max(0, top - 9);
    const rows = new Map([...$('recent-blocks').children].map(row => [row.dataset.hash, row]));
    const blocks = [];
    for (let height = top; height >= end; height--) {
      const hash = chain.hashAt(height);
      if (rows.has(hash) && rows.get(hash).dataset.origin === current.peers[0].origin) {
        blocks.push(rows.get(hash));
        continue;
      }
      const header = chain.headerAt(height);
      const time = !height ? CURVE_NETWORK.genesisTime : new DataView(header.buffer, header.byteOffset, 80).getUint32(68, true);
      const title = height ? String(height) : 'Genesis';
      const label = el(standalone ? 'span' : 'a', '', title);
      if (!standalone) {
        label.href = current.peers[0].origin + '/api/block/' + height;
        label.target = '_blank';
        label.rel = 'noopener noreferrer';
        label.setAttribute('aria-label', 'Block ' + height + ' data');
      }
      const iso = new Date(time * 1000).toISOString();
      const stamp = el('time', '', el('span', '', iso.slice(0, 10) + ' '), iso.slice(11, 19));
      stamp.dateTime = iso;
      stamp.title = iso;
      const small = el('details', '', el('summary', '', '…' + hash.slice(-12)),
        el('code', '', hash), el('div', 'hint', iso.slice(0, 10)));
      const row = el('tr', '', el('td', '', label), el('td', '', el('code', '', hash), small), el('td', '', stamp));
      row.dataset.hash = hash;
      row.dataset.origin = current.peers[0].origin;
      blocks.push(row);
    }
    const body = $('recent-blocks');
    if (body.children.length !== blocks.length || blocks.some((row, i) => row !== body.children[i])) body.replaceChildren(...blocks);
    $('older').hidden = !end;
    $('older').onclick = () => { start = end - 1; explorer(); };
  }
  $('find-block').onsubmit = event => {
    event.preventDefault();
    const value = $('block-height').value.trim();
    if (!current || (value && (!/^\d+$/.test(value) || Number(value) > current.tip.height))) {
      $('block-error').textContent = 'Enter a height on the verified chain.';
      return;
    }
    $('block-error').textContent = '';
    start = value ? Number(value) : null;
    explorer();
  };
  $('latest').onclick = () => {
    start = null;
    $('block-height').value = $('block-error').textContent = '';
    explorer();
  };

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
    current = view;
    if (!view) return;
    explorer();
    const request = ++lookupId;
    if (standalone || $('mine').hidden) return;
    const who = payout || address;
    if (document.activeElement !== $('payout')) $('payout').value = who;
    if (local && view.peers[0].info.desktop) {
      $('mine-settings').href = '/node';
      $('mine-settings').textContent = 'your node dashboard';
    }
    const pools = poolHosts.map((_, i) => view.peers.find(p => poolIndex(p.origin) === i));
    $('mining-paused').hidden = !pools.every(p => p && !p.info.mining);
    const labels = pools.map((peer, i) => {
      const note = peer ? peer.info.mining ? '' : ' · offline' : ' · status unknown';
      return 'Pool ' + (i + 1) + ' · ' + poolNames[i] + note;
    });
    const id = labels.join() + who;
    if (shown !== id) {
      shown = id;
      const login = who ? line('Username', who) : el('p', 'muted', 'Watch your address or enter one below to copy the username.');
      $('pools').replaceChildren(...labels.map((label, i) => line(label, 'stratum+tcp://' + poolHosts[i] + ':3333')), login, line('Password', 'x'));
      $('miner-report').textContent = who ? 'Checking miners…' : '';
    }
    if (who) Promise.all(view.peers.map(peer => workerStats(peer, who))).then(results => {
      if (request === lookupId) $('miner-report').replaceChildren(facts(miningRows(results, view.tip)));
    });
  }
  return { origins, render, watchKey: 'hashstash-watch-' + CURVE_NETWORK.chainId, genesis: 'Verified · genesis',
    emptyAddress: 'Receive hashes at this address or use it for mining to get started.' };
}
