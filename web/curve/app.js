// All spending and swap information comes from the same
// verified header and state. The page never accepts a passphrase.
import { LightWallet } from '../lib/light.js';
import { decodeAddress, encodeAddress, parseAmount, exa, txSize } from '../lib/hashstash.js';
import { memoShown } from '../lib/offline.js';
import { abovePremium } from '../lib/curve.js';
import { ACCOUNT_BYTES, storageBytes } from '../lib/storage.js';
import { CURVE_NETWORK } from './network.js';
import { setup } from './profile.js';
import { POLICY_LABEL, POLICY_UNIT, policyNumber, policyText, quantity, displayAmount, compactNumber, instructions, describeRequest, readAnswer, openFile, saveFile } from './handoff.js';
import { hashes, policyValue, effectivePremiumText, memoBytes, draftPayment, transferLabel, relaxedMinimum, updateSwapLimit, quoteSwap, estimateFeeSale, swapBalances, settlement, validate, prepare, minimumBacking, verifiedCandidates, signingContext } from './wallet.js';

const $ = (id) => document.getElementById(id);
const signerName = document.body.dataset.signer;
const profile = setup({ $, el, facts, refresh });
const wallet = new LightWallet({ origins: profile.origins, params: CURVE_NETWORK });
const storageKey = profile.watchKey;
const names = { spot: 'Spot', both: 'Both markets', pass: 'If approved', fail: 'If rejected' };
const markets = ['pass', 'fail'];
const label = (text) => el('span', 'caption', text);
const option = (text, value) => new Option(text, value);

function el(tag, cls, ...parts) {
  const element = document.createElement(tag);
  if (cls) element.className = cls;
  element.append(...parts);
  return element;
}
function facts(rows) {
  return el('dl', '', ...rows.flatMap(([key, value]) => [el('dt', '', key), el('dd', '', String(value))]));
}
function metric(title, value, cls = '') {
  return el('div', 'metric', label(title), el('strong', cls, value));
}
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}
function price(h, s, ratio = 1000000) {
  if (!s) return 'No stash outstanding';
  // EH and stash have the same scale. These rounded prices are labels only.
  const digits = 8 + Math.max(0, String(s).length - String(h).length);
  const n = h * 1000000n * 10n ** BigInt(digits) / (s * BigInt(ratio));
  const all = String(n).padStart(digits + 1, '0');
  const frac = all.slice(-digits).replace(/0+$/, '');
  const formatted = compactNumber(all.slice(0, -digits) + (frac ? '.' + frac : ''));
  return '≈ ' + formatted.replace(/^≈ /, '') + ' EH / stash';
}
function duration(seconds) {
  const hours = Math.floor(seconds / 3600), mins = Math.floor(seconds / 60) % 60;
  return [hours && hours + 'h', mins && mins + 'm', seconds % 60 && seconds % 60 + 's'].filter(Boolean).join(' ') || '0s';
}

let address = '', snapshot, account, review, receiptId, generation = 0;
try { address = encodeAddress(decodeAddress(localStorage.getItem(storageKey))); } catch { /* No saved local address. */ }
function showAddress(edit = false) {
  $('watching').hidden = !address;
  $('watching-address').textContent = address;
  $('change-address').textContent = edit ? 'Cancel' : 'Change address';
  $('address').value = address;
  $('watch').hidden = !edit;
  $('watch-existing').setAttribute('aria-expanded', String(edit));
  $('open-signer').hidden = !address;
  $('start').hidden = !!address;
  $('watch-error').textContent = '';
  if (edit) $('address').select();
}
showAddress();
$('create-wallet').onclick = () => showAddress(true);
$('watch-existing').onclick = () => {
  if ($('watch').hidden) showAddress(true);
  $('address').focus();
};
$('change-address').onclick = () => showAddress($('watch').hidden);

function navigate() {
  const target = location.hash.replace(/^#\/?/, '');
  const links = [...document.querySelectorAll('nav a[href^="#"]')];
  const page = links.some(link => !link.hidden && link.hash.slice(1) === target) ? target : 'trade';
  for (const link of links) {
    const id = link.hash.slice(1);
    $(id).hidden = id !== page;
    link.classList.toggle('here', id === page);
  }
  profile.render?.(snapshot, address);
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', navigate);
navigate();
if (location.protocol === 'file:') {
  $('save-light').hidden = true;
  // A saved pair can create addresses even when the local node is offline.
  for (const link of document.querySelectorAll('a[href$="/cold.html"]')) link.href = './' + signerName;
  $('start').append(label('Keep ' + signerName + ' next to this file. Use Save signer below to get a copy.'));
}

$('save-signer').onclick = () => {
  const a = el('a');
  a.download = signerName;
  a.href = 'data:text/html;base64,' + $('signer').content.textContent.trim();
  a.click();
};
$('watch').onsubmit = (event) => {
  event.preventDefault();
  try {
    address = encodeAddress(decodeAddress($('address').value.trim()));
    try { localStorage.setItem(storageKey, address); } catch { /* Private browsing. */ }
    showAddress();
    $('balance').replaceChildren('Verifying address…');
    $('activity').replaceChildren();
    $('obligations').replaceChildren();
    $('transfer-expiry').value = '';
    account = null;
    preview();
    refresh();
  } catch (error) { $('watch-error').textContent = errorText(error); }
};

function creditRows(lock, suffix = '', format = displayAmount) {
  return markets.map((name) => {
    const credit = settlement(lock, name);
    return [names[name] + suffix, [credit.hashes && format(credit.hashes), credit.stash && format(credit.stash, 'stash')].filter(Boolean).join(' · ') || 'None'];
  });
}

function balances() {
  const values = $('balance'), commitments = $('obligations');
  values.replaceChildren();
  commitments.replaceChildren();
  $('current-memo').replaceChildren();
  storagePreview();
  if (!account) return;
  const locked = account.backing.reduce((n, b) => n + b.hashes, 0n);
  const totals = el('div', 'curve-balances', metric('Available hashes', displayAmount(account.pending.hashes), 'hash'),
    metric('Spendable stash', displayAmount(account.pending.stash, 'stash'), 'stash'));
  if (locked) totals.append(metric('Backing locked', displayAmount(locked)));
  values.append(totals);
  if (!account.exists) values.append(label(profile.emptyAddress));
  if (account.waiting) values.append(label('A transaction is pending. Wait for the next block before signing again.'));
  $('current-memo').append(account.memo ? el('pre', '', memoShown(account.memo).text) : 'No memo set');
  const lock = account.pending.locked[0];
  if (lock) {
    const trading = account.pending.curve?.round;
    commitments.append(el('h3', '', trading ? 'Your market credits' : 'Awaiting settlement'), facts(creditRows(lock)),
      label(trading ? 'Trade each credit in its own market. Only the winner’s remaining credits settle into your balance.'
        : 'The winning credits become spendable after the closing block.'));
  }
}

const proposalId = p => p.id + '-' + p.key;

function marketView(status, active) {
  const c = account?.pending.curve ?? status.nextBlock.curve;
  $('markets').replaceChildren();
  $('ratio').textContent = c ? 'Next block · reserve ratio ' + policyText('ratio', c.ratio) : '';
  $('policy').replaceChildren();
  const r = c?.round;
  $('market-field').hidden = $('market-hint').hidden = !r;
  const summary = $('trade-proposal');
  summary.hidden = !r;
  if (!r && summary.childElementCount) summary.replaceChildren();
  if (r && (!summary.childElementCount || summary.dataset.proposal !== proposalId(active))) {
    const link = el('a', '', 'Decision details →');
    link.href = '#governance';
    summary.replaceChildren(el('div', 'field-head', el('h2', '', 'Proposal ' + active.id), link),
      ...instructions(active).map(line => el('p', '', line)));
    if (active.memo) summary.append(el('pre', '', memoShown(active.memo).text));
    summary.dataset.proposal = proposalId(active);
  }
  $('closing').hidden = !active || !!r;
  $('closing').textContent = active && !r ? `Proposal ${active.id} closes before the next block’s swaps. Trading returns to Spot.` : '';
  const mode = r ? proposalId(active) : 'spot';
  if ($('market').dataset.mode !== mode) {
    $('market').dataset.mode = mode;
    $('market').replaceChildren(...(r ? ['both', 'pass', 'fail'] : ['spot']).map((k) => option(names[k], k)));
    $('amount').value = $('expiry').value = '';
    updateSwapLimit($('minimum'), 'market');
    $('swap').querySelector('[role=alert]').textContent = '';
  }
  if (!c) {
    $('markets').append(label('Waiting for the first block.'));
    return;
  }
  for (const k of r ? markets : ['spot']) {
    const b = r ? r[k] : c.spot;
    const title = r ? names[k] : 'Spot price';
    $('markets').append(el('div', 'market-price', el('span', 'muted', title),
      el('strong', k === 'fail' ? 'hash' : 'stash', price(b.reserve, b.supply, c.ratio))));
    $('policy').append(facts([[title + ' · reserve', quantity(b.reserve)], ['Outstanding', quantity(b.supply, 'stash')]]));
  }
  const keys = Object.keys(POLICY_LABEL);
  $('policy').append(label('Revenue enters the buyback pool immediately. Each half-life, up to half the remaining pool enters the reserve. Any excess stays in the pool for later. Reverse buybacks burn reserve hashes without selling stash. Both pause when no stash is outstanding.'), facts([
    ['Buyback pool at block ' + status.height, quantity(status.buyback)],
    ['Effective Pass premium next block', effectivePremiumText(c.premium, c.ratio)],
    ...keys.map((k) => [POLICY_LABEL[k], policyText(k, k === 'ratio' ? c.target : c[k])]),
  ]));
  for (const k of keys) {
    const n = k === 'ratio' ? c.target : c[k];
    $(k + '-setting').placeholder = policyNumber(k, n);
  }
}

// Preserve the exact amount when changing units, including a single hash.
function hashUnits(input, selector) {
  let unit = selector.value;
  const read = () => unit === 'eh' ? parseAmount(input.value) : hashes(input.value, true);
  selector.oninput = () => {
    try {
      if (input.value.trim()) {
        const amount = read();
        input.value = selector.value === 'eh' ? exa(amount) : String(amount);
      }
      unit = selector.value;
      if (input.id === 'backing') showBackingMinimum();
    } catch {
      selector.value = unit;
      input.focus();
    }
  };
  return () => {
    const value = read();
    if (!value) throw new Error('Enter a positive amount');
    return value;
  };
}
const buyAmount = hashUnits($('amount'), $('swap-unit'));

function amountField(input, name) {
  const label = input.parentElement, row = el('div', 'amount-entry');
  const selector = el('select', '', option('hashes', 'hashes'), option('EH', 'eh'));
  selector.setAttribute('aria-label', name + ' unit');
  selector.autocomplete = 'off';
  input.inputMode = 'decimal';
  label.replaceWith(row);
  row.append(label, selector);
  return hashUnits(input, selector);
}
const backingAmount = amountField($('backing'), 'Backing');
const sendAmount = amountField($('transfer-amount'), 'Transfer');

function feeRows(sale) {
  if (!sale) return [];
  const rows = [['Spendable stash used for fees', quantity(sale.stash, 'stash')]];
  if (sale.lock) rows.push(...creditRows(sale.lock, ' · credit after fee', quantity));
  return rows;
}

function resultPanel(est, fee, sale, balances, minimum, expiry) {
  const conditional = est.legs[0].name !== 'spot';
  const rows = est.legs.map(leg => [
    conditional ? names[leg.name] : 'You receive', displayAmount(leg.result, est.output),
  ]);
  if (conditional) rows.push(['From balance', displayAmount(est.debit, est.input)]);
  rows.push(['Network fee', displayAmount(fee)]);
  if (sale) rows.push(['Stash for fee', displayAmount(sale.stash, 'stash')]);
  const amounts = facts(rows);
  for (const node of [...amounts.querySelectorAll('dd')].slice(0, est.legs.length)) {
    node.className = 'receive ' + (est.output === 'stash' ? 'stash' : 'hash');
  }
  const panel = el('div', 'stack tight', label(conditional ? 'Estimated output before fees' : 'Estimate'), amounts);
  if (conditional && balances) {
    const show = b => displayAmount(b.hashes) + '\n' + displayAmount(b.stash, 'stash');
    const same = balances.pass && balances.pass.hashes === balances.fail.hashes && balances.pass.stash === balances.fail.stash;
    const values = same ? [['Either outcome', show(balances.pass)]] : [
      ['Spendable after trade', show(balances.spendable)],
      ...(balances.pass ? [[names.pass, show(balances.pass)]] : []),
      [names.fail, show(balances.fail)],
    ];
    panel.append(el('div', 'stack tight separated balance-projection',
      el('strong', '', 'Estimated balances after fees'), facts(values),
      label('Includes existing credits. Excludes proposal payouts and other transactions.')));
    if (!balances.pass) panel.append(label('This trade would empty a market and reject the proposal.'));
  }
  if (minimum !== undefined) {
    const exact = minimum === est.minimum && est.legs.length === 1 ? 'Exact quote' : 'Minimum ' + displayAmount(minimum, est.output);
    panel.append(label(exact + (est.legs.length === 2 ? ' on both sides' : '') + ' · valid through block ' + expiry));
  }
  return panel;
}

function swapQuote() {
  if (!snapshot) throw new Error('Waiting for the verified chain');
  const market = $('market').value, side = $('side').value;
  const active = market === 'spot' ? null : snapshot.active;
  const amount = side === 'buy' ? buyAmount() : parseAmount($('amount').value);
  const tx = { type: 'swap', side, amount, market, ...(active && { proposal: active.id, key: active.key }) };
  const curve = account?.pending.curve ?? snapshot.status.nextBlock.curve;
  return { tx, curve, estimate: quoteSwap(curve, account?.pending.locked[0], tx) };
}
function draftSwap({ tx, estimate } = swapQuote()) {
  const min = $('minimum').value.trim();
  tx.minOut = min ? (tx.side === 'buy' ? parseAmount(min) : hashes(min)) : estimate.minimum;
  tx.expiry = Number(hashes($('expiry').value || String(snapshot.tip.height + 10)));
  if (!tx.minOut || tx.minOut > estimate.minimum) throw new Error('Check Advanced. The minimum must be positive and no higher than the current quote.');
  if (!Number.isSafeInteger(tx.expiry) || tx.expiry <= snapshot.tip.height) throw new Error('Choose a future block under Advanced.');
  return tx;
}
function preview(edit = 'refresh') {
  const panel = $('quote'), buy = $('side').value === 'buy';
  $('pay-unit').textContent = buy ? 'You pay' : 'You sell · stash';
  $('swap-unit').hidden = !buy;
  $('out-unit').textContent = buy ? 'Minimum stash out' : 'Minimum hashes out';
  const market = $('market').value;
  $('market-hint').textContent = market === 'both'
    ? 'Trade the same amount in each market. You pay once. Both must meet your minimum.'
    : 'The trade counts only if the proposal is ' + (market === 'pass' ? 'approved' : 'rejected') + '. You pay the fee either way.';
  $('minimum').placeholder = 'Quoted output';
  $('pricing').replaceChildren();
  $('allow').disabled = true;
  $('expiry').placeholder = snapshot ? String(snapshot.tip.height + 10) : '';
  let draft;
  try {
    if ($('amount').value.trim()) draft = swapQuote();
  } catch (err) {
    panel.textContent = errorText(err);
    return;
  } finally {
    updateSwapLimit($('minimum'), edit, draft?.estimate);
  }
  if (!draft) {
    panel.replaceChildren(label('Enter an amount to see what you’ll receive and the network fee.'));
    return;
  }
  const { curve, estimate } = draft;
  $('pricing').append(facts(estimate.legs.map(leg => [names[leg.name] + ' · average price', price(leg.hashes, leg.stash)])));
  $('minimum').placeholder = buy ? exa(estimate.minimum) : String(estimate.minimum);
  $('allow').disabled = relaxedMinimum(estimate.minimum) === estimate.minimum;
  try {
    const tx = draftSwap(draft);
    tx.fee = snapshot.status.minimums.feePerByte * BigInt(txSize(tx));
    let sale, balances, warning;
    if (account?.pending.exists) {
      const pending = account.pending;
      try {
        sale = estimateFeeSale(pending, curve, tx, estimate);
        balances = swapBalances(pending, curve, tx, estimate, sale);
      } catch (err) { warning = errorText(err); }
    }
    panel.replaceChildren(resultPanel(estimate, tx.fee, sale, balances, tx.minOut, tx.expiry));
    if (warning) panel.append(label(warning));
  } catch (err) { panel.textContent = errorText(err); }
}
$('allow').onclick = () => preview('allow');
$('swap').oninput = (event) => {
  if (event.target === $('side')) $('amount').value = '';
  preview(event.target.id);
};

const paymentAmounts = new WeakMap();
function addPayment() {
  const to = el('input', 'mono');
  to.placeholder = 'hash1…';
  to.autocomplete = 'off';
  to.name = 'payTo';
  const amount = el('input');
  amount.inputMode = 'numeric';
  amount.name = 'payAmount';
  amount.placeholder = '0';
  const row = el('div', 'fields', el('label', '', 'Recipient', to), el('label', '', 'Payment', amount));
  paymentAmounts.set(row, amountField(amount, 'Payment'));
  $('payments').append(row);
}
$('another').onclick = addPayment;
addPayment();
for (const [k, text] of Object.entries(POLICY_LABEL)) {
  const box = el('input');
  box.id = k + '-setting';
  box.autocomplete = 'off';
  const unit = POLICY_UNIT[k];
  box.inputMode = unit === '%' ? 'decimal' : 'numeric';
  const target = ['ratio', 'adjustment', 'premium', 'halfLife', 'reverseHalfLife', 'storage'].includes(k) ? 'policy-inputs' : 'network-inputs';
  $(target).append(el('label', '', unit ? text + ' (' + unit + ')' : text, box));
}
$('propose').oninput = () => {
  const edited = [...$('propose').querySelectorAll('details input')].filter((e) => e.value.trim());
  $('advanced').textContent = edited.length ? `Advanced · ${edited.length} change${edited.length === 1 ? '' : 's'}` : 'Advanced';
  try {
    const burn = hashes($('burn').value, true);
    let total = burn;
    for (const row of $('payments').children) {
      if (row.querySelector('[name=payAmount]').value.trim()) total += paymentAmounts.get(row)();
    }
    $('requested').textContent = 'Request ' + displayAmount(total) + (burn ? ' · burn ' + displayAmount(burn) : '');
  } catch { $('requested').textContent = 'Check the requested amounts'; }
};
function draftProposal() {
  const payments = [];
  for (const row of $('payments').children) {
    const [to, amount] = row.querySelectorAll('input');
    if (!to.value.trim() && !amount.value.trim()) continue;
    payments.push({ to: decodeAddress(to.value.trim()), amount: paymentAmounts.get(row)() });
  }
  const policy = {};
  for (const k of Object.keys(POLICY_LABEL)) {
    const text = $(k + '-setting').value.trim();
    if (text) policy[k] = policyValue(k, text);
  }
  const burn = hashes($('burn').value, true);
  return { type: 'propose', backing: backingAmount(), payments, burn, policy, memo: memoBytes($('memo').value) };
}

function proposalDetails(p) {
  const details = el('div', 'stack tight', el('h3', '', `Proposal ${p.id} · ${p.raise ? displayAmount(p.raise) : 'Rule change'}`),
    ...instructions(p).map((line) => el('p', '', line)));
  if (p.memo) details.append(el('pre', '', memoShown(p.memo).text));
  details.append(label('Proposed by ' + encodeAddress(p.proposer)));
  return details;
}
function candidateCard(p) {
  const amount = el('input');
  amount.required = true;
  amount.inputMode = 'numeric';
  const button = el('button', '', 'Review backing');
  const form = el('form', '', el('label', '', 'Additional backing', amount), button, el('p'));
  const backing = amountField(amount, 'Additional backing');
  form.lastElementChild.setAttribute('role', 'alert');
  action(form, () => ({ type: 'back', amount: backing(), proposal: p.id, key: p.key }));
  const body = el('div', 'card stack tight', proposalDetails(p), el('div', 'backing mono'), form);
  body.dataset.key = proposalId(p);
  return body;
}
function showBackingMinimum() {
  const input = $('backing');
  if (!input.dataset.minimum) return;
  const inEH = input.closest('.amount-entry').querySelector('select').value === 'eh';
  input.placeholder = 'Minimum ' + (inEH ? exa(input.dataset.minimum) : input.dataset.minimum);
}
function governance({ status, active }, candidates) {
  const g = status.governance;
  const r = status.curve?.round;
  const minimum = minimumBacking(status, candidates);
  $('backing').dataset.minimum = String(minimum);
  showBackingMinimum();
  $('backing-hint').hidden = g.competing < g.maxCandidates;
  $('backing-hint').textContent = minimum >= 1n << 128n
    ? 'The current competition cannot be outbid.'
    : `The competition is full. Enter at least ${quantity(minimum)} to replace the least-backed proposal.`;
  $('decision').replaceChildren();
  $('propose').hidden = !!active;
  if (active) {
    const closing = !status.nextBlock.curve.round;
    const remaining = Math.max(0, r.duration + r.opened - g.clock);
    const ratio = status.curve.ratio;
    const rows = [['Time left', closing ? 'Closes next block' : duration(remaining)], ['Time above threshold', duration(r.ahead) + ' of ' + duration(r.duration)],
      ['Effective Pass premium', effectivePremiumText(r.premium, ratio)],
      ['Current Pass price', abovePremium(r, ratio) ? 'Above threshold' : 'Below or tied']];
    if (active.raise) rows.push(['In escrow', `${displayAmount(r.escrow)} of ${displayAmount(active.raise)}`]);
    const trade = el('a', '', closing ? 'Trade on Spot →' : 'Trade these outcomes →');
    trade.href = '#trade';
    $('decision').append(el('div', 'card stack', proposalDetails(active), facts(rows),
      label('For approval, the price if approved (Pass) must beat the price if rejected (Fail) plus the premium for more than half the trading window.' +
        (active.raise ? ' The Pass reserve must also cover each installment into escrow.' : '')), trade));
  } else {
    const rule = g.leadSeconds ? `The proposal with the most backing for ${duration(g.leadSeconds)} enters trading.`
      : 'The proposal with the most backing enters trading at block end.';
    $('decision').append(label(rule + ' Its backing goes to the buyback. Everyone else gets a refund.'));
  }
  // Preserve amounts while conditions change, but never reuse the form for a
  // different proposal after a reorganisation reassigns its number.
  const list = $('candidates');
  const keys = candidates.map(proposalId);
  for (const card of [...list.children]) if (!keys.includes(card.dataset.key)) card.remove();
  for (const p of candidates) {
    let row = [...list.children].find((card) => card.dataset.key === proposalId(p));
    if (!row) list.append(row = candidateCard(p));
    const lead = g.leader?.proposal === p.id ? ' · leads · ' + duration(Math.max(0, g.leadSeconds - g.leader.ledFor)) + ' left' : '';
    row.querySelector('.backing').textContent = displayAmount(p.backed) + ' backing' + lead;
  }
}

let lastHistory = '';
async function history(view, id) {
  const state = view.tip.hash + address;
  if (lastHistory === state) return;
  const [closed, recent] = await Promise.allSettled([
    view.api('proposals?status=closed&limit=8'),
    address ? view.api('activity/' + address + '?limit=8') : null,
  ]);
  if (generation !== id) return;
  lastHistory = state;
  $('history').replaceChildren();
  if (closed.status === 'fulfilled' && closed.value.length) {
    $('history').append(el('h2', '', 'Past decisions'), label('Reported by the node · historical outcomes are unverified'));
    for (const p of closed.value.slice(0, 8)) {
      const outcome = { approved: 'Approved', rejected: 'Rejected', dropped: 'Outbacked' }[p.status] || 'Closed';
      $('history').append(el('p', '', `Proposal ${p.id} · ${outcome} · block ${p.resolved}`));
    }
  }
  $('activity').replaceChildren();
  if (recent.status === 'fulfilled' && recent.value?.items.length) {
    $('activity').append(el('h2', '', 'Recent transactions'), label('Inclusion proves the request. Executed amounts and final payouts are not shown.'));
    for (const item of recent.value.items) {
      const { tx } = item;
      const description = tx.type === 'transfer' ? transferLabel(tx, address)
        : tx.type === 'swap' ? tx.side + ' stash · ' + names[tx.market] : tx.type;
      $('activity').append(el('p', '', `${item.height ? 'Block ' + item.height : 'Pending'} · ${description} · ${item.id.slice(0, 14)}…`));
    }
  }
}

async function refresh() {
  const id = ++generation;
  try {
    const view = await wallet.sync();
    const [balance, candidates, receipt] = await Promise.all([
      address ? view.account(address) : null,
      verifiedCandidates(view),
      receiptId ? view.api('tx/' + receiptId).catch(() => null) : null,
    ]);
    if (generation !== id) return;
    view.requireCurrent();
    account = balance;
    snapshot = view;
    const status = view.status;
    $('tip').textContent = status.height ? 'Verified · block ' + status.height : profile.genesis;
    $('transfer-time').textContent = `Next block is ${status.height + 1}. The transfer expires after the block you enter.`;
    $('node-settings').hidden = !(location.hostname === '127.0.0.1' && view.peers[0].info.desktop === true);
    $('identity').replaceChildren(facts([['Node', view.peers.map(p => p.origin).join(' · ')], ['Chain', status.chainId], ['Block', status.tip],
      ['State root', status.stateRoot ?? 'Waiting for first block'], ['Hash supply', quantity(status.hashes.circulating)]]));
    $('network-error').textContent = '';
    if (receipt) $('receipt').textContent = (receipt.status === 'confirmed' ? 'Included at block ' + receipt.height : receipt.status === 'pending' ? 'Pending' : 'Not confirmed') + ' · ' + receipt.id;
    balances();
    marketView(status, view.active);
    governance(view, candidates);
    preview();
    profile.render?.(view, address);
    history(view, id).catch(() => {});
  } catch (err) {
    if (generation !== id) return;
    $('tip').textContent = 'Sync paused';
    $('network-error').textContent = errorText(err) + '. Check ' + profile.origins.join(' or ') + '. Displayed data may be stale.';
  }
}

function action(form, draft) {
  const note = form.querySelector('[role=alert]');
  const button = form.querySelector('button:not([type=button])');
  form.addEventListener('input', () => { note.textContent = ''; });
  form.onsubmit = async (event) => {
    event.preventDefault();
    note.textContent = '';
    button.disabled = true;
    try {
      const sender = address;
      const next = await prepare(wallet, sender, draft());
      if (sender !== address || !form.isConnected) throw new Error('Account or market changed');
      showReview(next);
    } catch (error) { note.textContent = errorText(error); }
    finally { button.disabled = false; }
  };
}
function paymentFields() {
  $('recipient-field').hidden = $('recipient').disabled = $('route').value !== 'transfer';
  $('transfer-validity').hidden = $('transfer-expiry').disabled = $('route').value !== 'transfer';
  $('transfer-expiry').value = '';
  $('transfer-amount').value = '';
  $('send').querySelector('[role=alert]').textContent = '';
  storagePreview();
}
function storagePreview() {
  const rate = snapshot?.status.curve?.storage;
  $('account-cost').textContent = rate && $('route').value === 'transfer'
    ? `Opening a new account adds a one-time fee of ${displayAmount(BigInt(ACCOUNT_BYTES) * rate)}.` : '';
  const memo = memoBytes($('profile-memo').value);
  const bytes = storageBytes({ type: 'setmemo', memo }, undefined, account?.memo);
  const memoCost = $('memo-cost');
  if (!rate || !account?.exists) memoCost.textContent = '';
  else if (!bytes) memoCost.textContent = `Only added bytes cost storage fees · ${displayAmount(rate)} per byte.`;
  else memoCost.textContent = `One-time storage fee · ${bytes} new ${bytes === 1 ? 'byte' : 'bytes'} × ${displayAmount(rate)} = ${displayAmount(BigInt(bytes) * rate)}`;
}
$('profile-memo').oninput = storagePreview;
$('route').onchange = paymentFields;
paymentFields();
action($('swap'), () => draftSwap());
action($('propose'), draftProposal);
action($('send'), () => draftPayment($('route').value, $('recipient').value,
  String(sendAmount()), $('transfer-memo').value, $('transfer-expiry').value));
action($('profile'), () => ({ type: 'setmemo', memo: memoBytes($('profile-memo').value) }));

const dialog = $('review');
function showReview(next) {
  const { request, estimate, height, text, storage, feeSale } = next;
  const { does, memo, facts: details } = describeRequest(request);
  review = next;
  $('review-body').replaceChildren(...does.map((line) => el('p', '', line)));
  if (estimate) $('review-body').append(label('Quote for block ' + (height + 1)),
    resultPanel(estimate, request.tx.fee, feeSale, next.balances));
  if (memo) $('review-body').append(el('pre', '', memo));
  if (next.memoAtRisk) $('review-body').append(el('p', 'error', 'These fees could empty your account. If it closes at block end, the memo disappears with it.'));
  if (storage.bytes) details.unshift(['Storage added', storage.bytes + ' B × ' + quantity(storage.rate) + '/B']);
  $('review-body').append(facts([...details, ...feeRows(feeSale)]));
  $('request').value = text;
  $('reply').value = '';
  $('handoff').hidden = true;
  $('handoff').querySelector('[role=alert]').textContent = '';
  $('continue').hidden = false;
  $('copy').textContent = 'Copy request';
  dialog.showModal();
}
dialog.onclose = () => {
  review = null;
  $('request').value = $('reply').value = '';
};
$('cancel').onclick = () => dialog.close();
$('continue').onclick = () => {
  $('continue').hidden = true;
  $('handoff').hidden = false;
  $('request').focus();
  $('request').select();
};
$('copy').onclick = async () => {
  try { await navigator.clipboard.writeText(review.text); $('copy').textContent = 'Copied'; }
  catch { $('request').focus(); $('request').select(); $('copy').textContent = 'Selected'; }
};
const handoffError = (error) => { $('handoff').querySelector('[role=alert]').textContent = errorText(error); };
$('save').onclick = () => {
  try { saveFile(review.text, 'request'); }
  catch (error) { handoffError(error); }
};
$('open').onclick = () => $('file').click();
$('file').onchange = async () => {
  const file = $('file').files[0], previous = review;
  if (!file) return;
  $('file').value = $('reply').value = '';
  try {
    const text = await openFile(file, 'signed');
    if (review === previous) $('reply').value = text;
  } catch (error) { handoffError(error); }
};
$('handoff').onsubmit = async (event) => {
  event.preventDefault();
  const sending = review;
  $('broadcast').disabled = true;
  handoffError('');
  try {
    const { request, text } = sending;
    const hex = readAnswer($('reply').value, text);
    const context = await signingContext(wallet, address, request.tx);
    validate(request, context);
    if (!dialog.open || sending !== review || request.from !== address) throw new Error('Review cancelled');
    const { id } = await context.snapshot.broadcast(hex);
    receiptId = id;
    $('receipt').textContent = 'Submitted · ' + id;
    if (review === sending) {
      if (request.tx.type === 'transfer') $('transfer-expiry').value = '';
      dialog.close();
    }
    refresh();
  } catch (error) { if (review === sending) handoffError(error); }
  finally { $('broadcast').disabled = false; }
};

async function poll() {
  await refresh();
  setTimeout(poll, 4000);
}
poll();
