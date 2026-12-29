import { decodeAddress, encodeAddress } from '../lib/hashstash.js';
import { POLICY_LABEL, policyText, displayAmount, quantity } from './handoff.js';
import { buybackPause } from './wallet.js';
import { CURVE_NETWORK } from './network.js';
import { headerSample, showTrends } from './trends.js';
import { accountPage, transactionPage } from './records.js';

const idPattern = /^[0-9a-f]{64}$/;
const pageSize = 10;
const short = value => value.slice(0, 10) + '…' + value.slice(-6);
const utc = time => new Date(time * 1000).toISOString().slice(0, 19).replace('T', ' ');
const difficulty = n => n == null ? '—' : n.toLocaleString('en-US', { maximumSignificantDigits: 5 });
const validAmount = value => typeof value === 'string' && /^(0|[1-9]\d{0,38})$/.test(value);

function address(text) {
  if (typeof text !== 'string' || text.length > 100) return null;
  try { return encodeAddress(decodeAddress(text)); }
  catch { return null; }
}

export function explorerQuery(text, height) {
  const value = text.trim();
  if (idPattern.test(value.toLowerCase())) return ['id', value.toLowerCase()];
  if (/^\d{1,15}$/.test(value)) {
    if (Number(value) > height) throw new Error('Latest verified block is ' + height + '.');
    return ['block', String(Number(value))];
  }
  const account = address(value);
  if (account) return ['account', account];
  throw new Error('Enter a block height, block hash, transaction ID or hash1… address.');
}

// Derive consensus fields locally. A matching summary identifies the block,
// but it does not prove the node's claims about its contents.
export function explorerBlock(view, height, summary) {
  if (!Number.isSafeInteger(height) || height < 0 || height > view.tip.height) throw new Error('Unknown block');
  const hash = view.chain.hashAt(height);
  if (!hash || !idPattern.test(hash)) throw new Error('Missing block header');
  const data = height ? headerSample(view.chain.headerAt(height)) : { time: CURVE_NETWORK.genesisTime, work: 0n };
  const block = { ...data, height, hash };
  if (!height) return { ...block, fees: '0', transactions: 0 };
  if (summary?.height !== height || summary.hash !== hash || !validAmount(summary.fees) ||
      !Number.isSafeInteger(summary.transactions) || summary.transactions < 0 ||
      !summary.miner || address(summary.miner) !== summary.miner) return block;
  return { ...block, miner: summary.miner, transactions: summary.transactions, fees: summary.fees };
}

export function createExplorer({ $, el, line, standalone }) {
  let browsed, indexedRoute;
  let current, start = null, revision = 0, lookup = 0, last = '', request = 0, queueKey = '';
  const home = $('explorer-home'), detail = $('explorer-detail'), error = $('block-error');
  const link = (path, text, cls = '') => {
    const a = el('a', cls, text);
    a.href = '#/' + path;
    return a;
  };
  const facts = rows => el('dl', 'explorer-facts', ...rows.flatMap(([key, value]) =>
    [el('dt', '', key), el('dd', '', value)]));
  const minerLink = (miner, full = false) => miner ? link('account/' + miner, full ? miner : short(miner), 'mono') : '—';
  const txRow = (tx, height, owner) => {
    const kind = { transfer: 'Transfer', setmemo: 'Account memo', propose: 'Initial backing',
      back: 'Backing', buyback: 'Buyback', swap: tx?.side === 'sell' ? 'Sell stash' : 'Buy stash' };
    if (typeof tx?.id !== 'string' || !idPattern.test(tx.id) || typeof tx.type !== 'string' || !Object.hasOwn(kind, tx.type) ||
        address(tx.from) !== tx.from || !tx.from) throw new Error('Invalid transaction row');
    let party = tx.from;
    if (owner && tx.type === 'transfer') {
      const sent = tx.from === owner;
      kind.transfer = tx.from === tx.to ? 'Self' : sent ? 'Sent' : 'Received';
      if (sent) party = tx.to;
    }
    const amount = tx.amount ?? tx.backing;
    const unit = tx.type === 'swap' && tx.side === 'sell' ? 'stash' : 'hashes';
    return el('div', 'tx-row',
      link('tx/' + tx.id, short(tx.id), 'mono'), el('span', '', kind[tx.type]), minerLink(party),
      el('span', 'mono', validAmount(String(amount)) ? displayAmount(amount, unit) : '—'),
      height == null ? el('span', 'hint', 'Pending') : link('block/' + height, '#' + height));
  };
  const ui = { el, line, link, facts, txRow };
  const source = () => el('p', 'hint', 'Headers verified locally. The node reports miners, fees and block contents.');
  const blockLink = (h, text = '#' + h) => link('block/' + h, text);
  function row(b, opened) {
    const { height, hash, time, miner, transactions, work, fees } = b;
    const stamp = utc(time);
    const more = el('summary', '', '⌄');
    more.setAttribute('aria-label', 'Details for block ' + height);
    const info = el('details', '', more,
      facts([['Block hash', link('block/' + hash, hash)], ['Time · UTC', stamp],
        ['Miner', minerLink(miner, true)], ['Transactions', transactions ?? '—'],
        ['Expected work', quantity(work)], ['Fees to miner', fees == null ? '—' : quantity(fees)],
        ['Difficulty', difficulty(b.difficulty)]]));
    info.open = opened;
    const cells = [blockLink(height, String(height)), minerLink(miner), transactions ?? '—',
      displayAmount(work), fees == null ? '—' : displayAmount(fees), difficulty(b.difficulty),
      el('time', '', el('span', '', stamp.slice(5, 11)), stamp.slice(11)), info];
    const tr = el('tr', '', ...cells.map(value => el('td', '', value)));
    tr.dataset.hash = hash;
    return tr;
  }
  function refreshQueue() {
    const view = current;
    const queue = $('explorer-queue'), list = $('queue-list');
    if (!view || home.hidden || $('explorer').hidden || !queue.open) {
      request++;
      queueKey = '';
      return;
    }
    const key = [view.tip.hash, view.peers[0].origin, view.status.mempool].join('|');
    if (key === queueKey) return;
    queueKey = key;
    const id = ++request;
    if (view.status.mempool === 0) {
      list.textContent = 'No pending transactions on this node.';
      return;
    }
    list.textContent = 'Checking pending transactions…';
    view.api('mempool').then(txs => {
      if (id !== request) return;
      view.requireCurrent();
      const shown = txs.slice(0, 50).map(tx => txRow(tx, null));
      if (txs.length > 50) shown.push(el('p', 'hint', 'Showing the first 50 transactions.'));
      list.replaceChildren(...(shown.length ? shown : ['No pending transactions on this node.']));
    }).catch(() => {
      if (id !== request) return;
      queueKey = '';
      list.textContent = 'Pending transactions unavailable.';
    });
  }
  $('explorer-queue').ontoggle = refreshQueue;

  async function listing(view, ticket) {
    const { tip, status } = view;
    $('network-totals').replaceChildren(...[
      ['Height', String(tip.height)], ['Hash supply', displayAmount(status.hashes.circulating)],
      ['Next reward', displayAmount(status.nextBlock.reward)], ['Buyback pool', displayAmount(status.buyback), buybackPause(status)],
    ].map(([name, n, note]) => el('div', 'metric', el('span', '', name), el('strong', '', n),
      ...(note ? [el('span', '', note)] : []))));
    showTrends($('network-trends'), view);
    const c = status.curve;
    $('explorer-policy').parentElement.hidden = !c;
    if (c) $('explorer-policy').replaceChildren(facts(Object.entries(POLICY_LABEL).map(([key, name]) =>
      [name, policyText(key, key === 'ratio' ? c.target : c[key], displayAmount)])));
    const top = Math.min(start ?? tip.height, tip.height);
    const end = Math.max(0, top - pageSize + 1);
    $('latest').hidden = $('newer').hidden = top === tip.height;
    $('older').hidden = end === 0;
    const page = height => { start = height; render(current, true); };
    $('older').onclick = () => page(end - 1);
    $('newer').onclick = () => page(top + pageSize >= current.tip.height ? null : top + pageSize);
    $('latest').onclick = () => page(null);

    const body = $('recent-blocks');
    const open = new Set([...body.rows].filter(tr => tr.querySelector('details').open).map(tr => tr.dataset.hash));
    const blocks = Array.from({ length: top - end + 1 }, (_, i) => explorerBlock(view, top - i));
    const draw = rows => body.replaceChildren(...rows.map(b => row(b, open.has(b.hash))));
    if (body.rows[0]?.dataset.hash !== blocks[0].hash) draw(blocks);
    const data = await view.api('blocks?limit=' + pageSize + '&before=' + (top + 1)).catch(() => null);
    if (ticket !== revision) return;
    view.requireCurrent();
    for (const tr of body.rows) {
      if (tr.querySelector('details').open) open.add(tr.dataset.hash);
      else open.delete(tr.dataset.hash);
    }
    const rows = blocks.map((b, i) => explorerBlock(view, b.height, data?.[i]));
    draw(rows);
    const missing = rows.some(b => b.transactions == null);
    $('block-note').textContent = missing ? 'Some node details are unavailable. Showing verified headers.' : '';
    if (missing) last = '';
  }

  async function blockPage(view, id, retry) {
    const byHash = idPattern.test(id);
    const data = await view.api('block/' + id).catch(() => null);
    view.requireCurrent();
    const height = byHash ? data?.height : Number(id);
    const b = explorerBlock(view, height, data);
    if (byHash && b.hash !== id) throw new Error('Unknown block');
    const links = el('div', 'row block-links');
    if (height) links.append(blockLink(height - 1, '← Previous'));
    if (height < view.tip.height) links.append(blockLink(height + 1, 'Next →'));
    if (!standalone) {
      const raw = el('a', '', 'JSON ↗');
      raw.href = view.peers[0].origin + '/api/block/' + b.hash;
      raw.target = '_blank';
      raw.rel = 'noopener noreferrer';
      links.append(raw);
    }
    const info = [['Time · UTC', utc(b.time)], ['Confirmations', String(view.tip.height - height + 1)]];
    if (height) info.push(['Miner', minerLink(b.miner, true)], ['Block reward', quantity(b.work)],
      ['Fees to miner', b.fees == null ? '—' : quantity(b.fees)], ['Expected work', quantity(b.work)],
      ['Difficulty', difficulty(b.difficulty)], ['Target bits', b.bits.toString(16).padStart(8, '0')],
      ['Target interval', b.blockTime + ' s']);
    const nodes = [el('div', 'field-head', el('h2', '', height ? 'Block ' + height : 'Genesis · Block 0'), links),
      facts(info), line('Block hash', b.hash)];
    if (!height) return nodes;
    nodes.push(line('Previous hash', view.chain.hashAt(height - 1)));
    if (b.miner && typeof data.stateRoot === 'string' && idPattern.test(data.stateRoot)) {
      nodes.push(line('State root', data.stateRoot));
    }
    const txs = el('div', 'stack tight separated');
    if (b.miner && Array.isArray(data.txs) && data.txs.length === b.transactions) {
      txs.append(el('h2', '', 'Transactions · ' + b.transactions));
      try {
        if (!b.transactions) txs.append(el('p', 'hint', 'No transactions in this block.'));
        for (const tx of data.txs) txs.append(txRow(tx, height));
      } catch {
        retry();
        txs.textContent = 'Transaction list unavailable.';
      }
    } else {
      retry();
      txs.textContent = 'Node details unavailable for this verified block.';
    }
    return [...nodes, txs, source()];
  }

  async function record(view, route, ticket) {
    const [type, id, ...rest] = route.split('/');
    const valid = type === 'account' ? address(id) === id && !!id :
      (type === 'tx' || type === 'block') && (idPattern.test(id) ||
        (type === 'block' && /^(0|[1-9]\d{0,14})$/.test(id) && Number(id) <= view.tip.height));
    if (rest.length || !valid) throw new Error('Invalid explorer link');
    const retry = () => { if (ticket === revision) last = ''; };
    const previous = browsed;
    const session = type === 'account' ? { route, height: view.tip.height, hash: view.tip.hash } : null;
    const nodes = type === 'block' ? await blockPage(view, id, retry) : type === 'tx' ?
      await transactionPage(view, id, ui) : await accountPage(view, id, { ...ui, retry, previous, session });
    if (ticket !== revision) return;
    view.requireCurrent();
    if (type !== 'block') nodes.unshift(el('h2', '', type === 'tx' ? 'Transaction' : 'Account'));
    // Keep the first visible transaction in place even if new rows came in
    // above it. At the top of the page, leave the newest activity visible.
    const anchor = previous && window.scrollY > 0 &&
      Array.from(detail.querySelectorAll('.tx-row')).find(row => row.getBoundingClientRect().bottom > 0);
    const top = anchor && anchor.getBoundingClientRect().top;
    const focus = previous && detail.contains(document.activeElement) ? document.activeElement : null;
    detail.replaceChildren(link('explorer', '← Blocks'), ...nodes);
    if (focus) {
      const target = focus.tagName === 'BUTTON'
        ? Array.from(detail.querySelectorAll('button')).find(b => b.getAttribute('aria-label') === focus.getAttribute('aria-label'))
        : Array.from(detail.querySelectorAll('a')).find(a => a.hash === focus.hash);
      target?.focus({ preventScroll: true });
    }
    if (anchor) {
      const row = Array.from(detail.querySelectorAll('.tx-row')).find(r => r.firstChild.hash === anchor.firstChild.hash);
      if (row) window.scrollBy(0, row.getBoundingClientRect().top - top);
    }
    browsed = session?.items ? session : previous;
  }

  function render(view, force = false, discovered = false) {
    current = view;
    if (!view || $('explorer').hidden) {
      browsed = indexedRoute = null;
      last = '';
      queueKey = '';
      revision++; request++; lookup++;
      return;
    }
    const route = location.hash.replace(/^#\/?/, '');
    const root = route === 'explorer';
    const history = route.startsWith('tx/') || route.startsWith('account/');
    if (browsed && (route !== browsed.route || view.tip.height < browsed.height ||
        view.chain.hashAt(browsed.height) !== browsed.hash)) browsed = null;
    if (history && !discovered && !view.indexPeers?.length && view.indexReady) {
      // A slower archive can upgrade a recent-only lookup after the initial
      // grace period. Don't flash back to recent-only on every later poll.
      const hold = indexedRoute === route && (browsed?.fullIndex || detail.dataset.hash === view.tip.hash);
      view.indexReady.then(ready => {
        if ((ready || hold) && view === current && route === location.hash.replace(/^#\/?/, '')) {
          render(view, force, true);
        }
      });
      if (hold) return;
    }
    indexedRoute = history && view.indexPeers?.length ? route : null;
    const source = history && view.indexPeers?.length ? view.indexPeers[0] : view.peers[0];
    const key = [route, view.tip.hash, source.origin, root && start,
      history && !!view.indexPeers?.length, history && source.info.mempool].join('|');
    home.hidden = !root;
    detail.hidden = root;
    refreshQueue();
    // Different pending transactions can have the same queue count.
    if (last === key && !force && !(history && source.info.mempool > 0)) return;
    const ticket = ++revision;
    last = key;
    if (!root && !browsed && (detail.dataset.route !== route || detail.dataset.hash !== view.tip.hash)) {
      detail.dataset.route = route;
      detail.replaceChildren(link('explorer', '← Blocks'), el('p', 'hint', 'Checking…'));
    }
    if (!root) detail.dataset.hash = view.tip.hash;
    (root ? listing(view, ticket) : record(view, route, ticket)).catch(() => {
      if (ticket !== revision) return;
      last = '';
      if (root) $('block-note').textContent = 'Could not load this page of blocks.';
      else detail.replaceChildren(link('explorer', '← Blocks'),
        el('p', 'hint', 'Could not verify this record. Check the link or try another node.'));
    });
  }

  const input = $('block-search');
  function cancelSearch() { lookup++; error.textContent = ''; }
  input.oninput = cancelSearch;
  window.addEventListener('hashchange', cancelSearch);
  $('find-block').onsubmit = async event => {
    event.preventDefault();
    cancelSearch();
    const ticket = lookup;
    try {
      if (!current) throw new Error('Waiting for verified headers.');
      let [type, value] = explorerQuery(input.value, current.tip.height);
      if (type === 'id') {
        // A transaction ID and a block hash have the same syntax.
        const match = await current.api('block/' + value).catch(() => null);
        if (ticket !== lookup) return;
        type = match?.hash === value && Number.isSafeInteger(match.height) && match.height >= 0 &&
          match.height <= current.tip.height && current.chain.hashAt(match.height) === value ? 'block' : 'tx';
      }
      const target = '#/' + type + '/' + value;
      if (target === location.hash) render(current, true);
      else location.hash = target;
    } catch (e) { error.textContent = e.message; }
  };
  return render;
}
