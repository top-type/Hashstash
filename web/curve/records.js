import { encodeAddress } from '../lib/hashstash.js';
import { memoShown } from '../lib/offline.js';
import { POLICY_LABEL, policyText, quantity } from './handoff.js';
import { settlement } from './wallet.js';

// A receipt proves inclusion. Index coverage is reported by the node.
function coverage({ fromHeight, tipHeight, tip }, view) {
  if (tipHeight !== view.tip.height || tip !== view.tip.hash || !Number.isSafeInteger(fromHeight) ||
      fromHeight < 1 || fromHeight > tipHeight) return 'the node’s recent blocks';
  return fromHeight === tipHeight ? 'block ' + tipHeight : 'blocks ' + fromHeight + '–' + tipHeight;
}

function memoPanel(el, title, memo) {
  return el('div', 'stack tight', el('span', 'hint', title), el('pre', '', memoShown(memo).text));
}

// Only confirmed rows survive a refresh. The caller checks the old tip is
// still on this branch. Cursors always belong to the new snapshot and origin.
export async function historyWindow(first, previous, budget = 4) {
  const items = [...first.items];
  let next = first.nextPage;
  const state = { items, expanded: !!previous?.expanded, next };
  if (!state.expanded) return state;
  const known = previous.items.filter(item => item.status === 'confirmed');
  if (!known.length) return state;

  // A refresh is bounded even for an account receiving thousands of payments.
  // If an earlier refresh left a gap, only its continuous suffix can close it.
  const start = previous.joinAt == null ? 0 : known.findIndex(row => row.id === previous.joinAt);
  const suffix = new Set(known.slice(Math.max(0, start)).map(row => row.id));
  const overlaps = () => items.at(-1)?.status === 'confirmed' && suffix.has(items.at(-1).id);
  while (next && !overlaps() && --budget > 0) {
    let page;
    try { page = await next(); }
    catch { break; } // Keep the current cursor available for a manual retry.
    items.push(...page.items);
    next = page.nextPage;
  }
  state.next = next;
  const visible = new Set(items.map(item => item.id));
  const retained = known.filter(item => !visible.has(item.id));
  if (!retained.length) return state;
  const joined = overlaps();
  const boundary = items.length;
  items.push(...retained);
  // Losing coverage must not turn a partial result into the end of history.
  const endOrigin = previous.endOrigin ?? (!previous.next && previous.fullIndex !== false ? previous.origin : null);
  if (!first.fullIndex || (!joined && next)) {
    if (!joined) state.joinAt = retained.find(row => suffix.has(row.id))?.id;
    state.endOrigin = endOrigin;
    if (next) state.gap = boundary;
    return state;
  }
  if (!next || endOrigin === first.origin) {
    state.next = null;
    return state;
  }
  // Only advance past previously verified pages when the reader asks for more.
  const cached = new Set(retained.map(item => item.id));
  state.next = async () => {
    for (;;) {
      const page = await next();
      const unseen = page.items.filter(item => !cached.has(item.id));
      if (unseen.length || !page.nextPage) return { items: unseen, nextPage: page.nextPage };
      next = page.nextPage;
    }
  };
  return state;
}

export async function advanceHistory(active) {
  const page = await active.next();
  if (!active.gap) return { items: [...active.items, ...page.items], next: page.nextPage, expanded: true };
  const prefix = active.items.slice(0, active.gap);
  const tail = await historyWindow({ ...page, origin: active.origin, fullIndex: true },
    { ...active, items: active.items.slice(active.gap) }, 1);
  return { ...tail, items: [...prefix, ...tail.items], gap: tail.gap ? prefix.length + tail.gap : null };
}

async function historyRows(activity, first, address, { el, txRow, retry, previous, session = {} }) {
  if (previous?.loading) await previous.loading;
  const state = await historyWindow(first, previous);
  Object.assign(session, state, { origin: first.origin, fullIndex: first.fullIndex });
  if (!state.items.length) activity.append(el('p', 'muted', first.fullIndex ? 'No transactions found.' : 'No transactions in this window.'));
  if (!first.fullIndex && state.items.length > first.items.length) {
    activity.append(el('p', 'hint', 'Full history unavailable. Keeping previously verified transactions. Some newer entries may be missing.'));
  } else if (!first.fullIndex && (first.more || first.fromHeight > 1)) {
    const count = first.more ? 'Showing the latest ' + first.items.length + '. ' : '';
    activity.append(el('p', 'hint', count + 'For older transactions, use a wallet node with full indexing.'));
  }
  const rows = el('div', 'stack tight');
  const button = el('button', 'small');
  button.type = 'button';
  const note = el('span', 'hint');
  note.setAttribute('role', 'status');
  const controls = el('div', 'row', button, note);
  const draw = () => {
    const nodes = session.items.map(({ tx, height }) => txRow(tx, height ?? null, address));
    button.textContent = session.gap ? 'Load missing transactions' : 'Load more';
    if (session.next) nodes.splice(session.gap ?? nodes.length, 0, controls);
    rows.replaceChildren(...nodes);
  };
  draw();
  activity.append(rows);
  button.onclick = () => { session.loading = load(); };
  async function load() {
    button.disabled = true;
    note.textContent = 'Checking transactions…';
    try {
      const update = await advanceHistory(session);
      if (!controls.isConnected) return;
      const gap = session.gap;
      const count = session.items.length;
      Object.assign(session, { gap: null, endOrigin: null, joinAt: null }, update);
      if (gap) draw();
      else {
        controls.before(...session.items.slice(count).map(({ tx, height }) => txRow(tx, height ?? null, address)));
        if (!session.next) controls.remove();
      }
      note.textContent = '';
    } catch (error) {
      if (error.status === 409) {
        note.textContent = 'History changed. Refreshing…';
        retry();
      } else note.textContent = 'Could not verify this page. Try again.';
    } finally {
      session.loading = null;
      button.disabled = false;
    }
  }
}

export async function accountPage(view, address, ui) {
  const { el, link, facts, line, retry } = ui;
  const [account, recent] = await Promise.all([
    view.api('account/' + address),
    view.api('activity/' + address + '?limit=20').catch(() => null),
  ]);
  const nodes = [line('Address', address)];
  const rows = [['Available hashes', quantity(account.hashes)], ['Spendable stash', quantity(account.stash, 'stash')]];
  if (account.exists) {
    rows.push(['Since', link('block/' + account.born, 'Block ' + account.born)], ['Transactions sent', String(account.nonce)]);
  } else {
    nodes.push(el('p', 'hint', 'No active account at block ' + view.tip.height + '.'));
  }
  nodes.push(facts(rows));
  if (account.memo) nodes.push(memoPanel(el, 'Account memo', account.memo));
  if (account.backing.length) {
    nodes.push(el('div', 'stack tight separated', el('h2', '', 'Backing locked'),
      facts(account.backing.map(b => ['Proposal ' + b.proposal, quantity(b.hashes)]))));
  }
  for (const lock of account.locked) {
    const credits = ['pass', 'fail'].map(market => {
      const { hashes, stash } = settlement(lock, market);
      const amount = [hashes && quantity(hashes), stash && quantity(stash, 'stash')].filter(Boolean).join(' · ');
      return [market === 'pass' ? 'If approved' : 'If rejected', amount || 'None'];
    });
    nodes.push(el('div', 'stack tight separated', el('h2', '', 'Market credits · proposal ' + lock.proposal), facts(credits)));
  }
  const activity = el('div', 'stack tight separated', el('h2', '', recent?.fullIndex ? 'Transactions' : 'Recent transactions'));
  if (recent) {
    const scope = recent.fullIndex ? 'Full index' : coverage(recent, view) + ' and pending';
    activity.append(el('p', 'hint', 'Outgoing transactions and direct transfers received · ' + scope));
    await historyRows(activity, recent, address, ui);
  } else {
    retry();
    activity.append(el('p', 'hint', 'Recent transactions could not be verified.'));
    if (ui.previous?.expanded) {
      await historyRows(activity, { items: [], nextPage: null, fullIndex: false }, address, ui);
    }
  }
  return [...nodes, activity];
}

export async function transactionPage(view, id, { el, link, facts, line }) {
  const item = await view.api('tx/' + id);
  const nodes = [line('Transaction ID', id)];
  if (item.status === 'unknown') {
    if (item.fullIndex) return [...nodes, el('p', '', 'This node didn’t find the transaction in its full index or pending queue.')];
    nodes.push(el('p', '', 'The node didn’t find this ID in its queue or in ' + coverage(item, view) + '.'),
      el('p', 'hint', 'For older transactions, use a wallet node with full indexing.'));
    return nodes;
  }
  const { tx } = item;
  const account = address => link('account/' + address, address, 'mono');
  const block = height => height <= view.tip.height ? link('block/' + height, 'Block ' + height) : 'Block ' + height;
  const type = { transfer: 'Transfer', buyback: 'Buyback contribution', back: 'Proposal backing', propose: 'Proposal',
    setmemo: tx.memo ? 'Set account memo' : 'Clear account memo', swap: tx.side === 'buy' ? 'Buy stash' : 'Sell stash' };
  const rows = [['Type', type[tx.type]]];
  if (item.status === 'confirmed') {
    rows.push(['Confirmed in', block(item.height)], ['Confirmations', String(item.confirmations)],
      ['Time · UTC', new Date(item.time * 1000).toISOString().slice(0, 19).replace('T', ' ')]);
  } else rows.push(['Status', 'Pending']);
  rows.push(['From', account(tx.from)]);
  if (tx.to) rows.push(['To', account(tx.to)]);
  if (tx.key) rows.push(['Proposal', link('tx/' + tx.key, 'Proposal ' + tx.proposal)]);
  if (tx.type === 'swap') {
    const buy = tx.side === 'buy';
    const markets = { spot: 'Spot', pass: 'If approved', fail: 'If rejected', both: 'Both markets' };
    rows.push(['Market', markets[tx.market]], ['Input', quantity(tx.amount, buy ? 'hashes' : 'stash')],
      ['Minimum output', quantity(tx.minOut, buy ? 'stash' : 'hashes')]);
  } else if (tx.type === 'propose') {
    rows.push(['Initial backing', quantity(tx.backing)]);
    if (tx.raise) rows.push(['Requested', quantity(tx.raise)]);
  } else if (tx.amount !== undefined) rows.push(['Amount', quantity(tx.amount)]);
  if (tx.expiry !== undefined) rows.push(['Valid through', block(tx.expiry)]);
  else if (tx.type === 'transfer') rows.push(['Expiry', 'None']);
  rows.push(['Network fee', quantity(tx.fee)]);
  if (tx.storageFee) rows.push(['Storage fee', quantity(tx.storageFee)], ['Total fees', quantity(tx.fee + tx.storageFee)]);
  nodes.push(facts(rows));
  if (tx.memo) nodes.push(memoPanel(el, tx.type === 'setmemo' ? 'Account memo' : 'Memo', tx.memo));
  if (tx.type === 'propose') {
    // The signed proposal keeps each payment destination as a 20-byte ID.
    const terms = tx.payments.map(p => [quantity(p.amount), account(encodeAddress(p.to))]);
    if (tx.burn) terms.push(['One-time burn', quantity(tx.burn)]);
    for (const [key, value] of Object.entries(tx.policy)) terms.push([POLICY_LABEL[key], policyText(key, value)]);
    nodes.push(el('div', 'stack tight separated', el('h2', '', 'If approved'), facts(terms)));
  }
  const details = [['Sender account since', block(tx.born)], ['Nonce', String(tx.nonce)], ['Size', tx.size + ' bytes']];
  if (tx.key) details.push(['Proposal transaction', link('tx/' + tx.key, tx.key, 'mono')]);
  nodes.push(el('details', 'separated', el('summary', '', 'Signed transaction details'), facts(details)));
  return nodes;
}
