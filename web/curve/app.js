// Only the separate signer handles passphrases. Verify its reply before broadcast.
import { LightWallet } from '../lib/light.js';
import { decodeAddress, encodeAddress, parseAmount, exa, txSize } from '../lib/hashstash.js';
import { memoShown } from '../lib/offline.js';
import { showImpact, decisionProgress } from './plot.js';
import { storageBytes } from '../lib/storage.js';
import { CURVE_NETWORK } from './network.js';
import { setup } from './profile.js';
import { POLICY_LABEL, POLICY_UNIT, policyText, quantity, displayAmount, compactNumber, instructions, describeRequest, readAnswer, openFile, saveFile } from './handoff.js';
import { activityCacheKey, buybackPause, hashes, hashUnits, policyValue, memoBytes, draftPayment, transferLabel, swapTerms, exactMinimum, canSellStash, quoteSwap, checkFunds, maximumAmount, requoteSwap, swapBalances, settlement, validate, prepare, minimumBacking, verifiedCandidates, signingContext, headerAmount } from './wallet.js';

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
  if (!s) return 'No price yet';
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
// Keep only a reference to the originating form in this tab. Its inputs
// stay in the DOM and follow the normal market and address reset rules.
let setupReturn = null;
try { address = encodeAddress(decodeAddress(localStorage.getItem(storageKey))); } catch { /* No saved local address. */ }

function reviewAction(button) {
  button.formNoValidate = !address;
  button.textContent = address ? button.dataset.review : 'Set up wallet →';
}

function showAddress(edit = false) {
  const setup = !address || edit;
  $('signer-tools').open = setup;
  $('watch').hidden = $('start').hidden = !setup;
  $('watching').hidden = !address || edit;
  $('balance').hidden = $('activity').hidden = edit;
  $('change-address').hidden = !address;
  $('watching-address').textContent = address;
  $('copy-address').textContent = 'Copy address';
  $('change-address').textContent = edit ? 'Cancel' : 'Change address';
  $('address').value = address;
  $('change-address').setAttribute('aria-expanded', String(edit));
  $('wallet-actions').hidden = !address || edit;
  for (const button of document.querySelectorAll('button[data-review]')) reviewAction(button);
  $('swap-max').hidden = !address;
  $('watch-error').textContent = '';
  if (edit) $('address').select();
}
showAddress();
$('address').oninput = () => { $('watch-error').textContent = ''; };
$('change-address').onclick = () => showAddress($('watch').hidden);
let copyTimer;
$('copy-address').onclick = async () => {
  const value = address;
  if (!value) return;
  try {
    await navigator.clipboard.writeText(value);
    if (address === value) $('copy-address').textContent = 'Copied';
  } catch {
    if (address !== value) return;
    window.getSelection()?.selectAllChildren($('watching-address'));
    $('copy-address').textContent = 'Selected';
  }
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => { $('copy-address').textContent = 'Copy address'; }, 1800);
};
$('download-signer').onclick = $('review-download').onclick = () => $('save-signer').click();

function navigate() {
  const route = location.hash.replace(/^#\/?/, '');
  const target = /^(block|account|tx)\//.test(route) ? 'explorer' : route;
  const links = [...document.querySelectorAll('nav a[href^="#"]')];
  const page = links.some(link => !link.hidden && link.hash.slice(1) === target) ? target : links[0].hash.slice(1);
  for (const link of links) {
    const id = link.hash.slice(1);
    $(id).hidden = id !== page;
    link.classList.toggle('here', id === page);
    if (id === page) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  profile.render?.(snapshot, address);
  window.scrollTo(0, 0);
  if (page !== 'wallet') {
    if (address && !$('start').hidden) showAddress();
    const origin = setupReturn;
    setupReturn = null;
    $('setup-return').hidden = true;
    // A reorg can replace a candidate while the wallet is being set up.
    if (address && origin?.page === page && origin.form.isConnected && origin.form.getClientRects().length) {
      origin.form.scrollIntoView({ block: 'nearest' });
    }
  }
}
window.addEventListener('hashchange', navigate);
navigate();
if (location.protocol === 'file:') {
  $('save-light').hidden = true;
  // The saved wallet can open its exact embedded signer without a second file.
  const bytes = Uint8Array.from(atob($('signer').content.textContent.trim()), c => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: 'text/html' }));
  $('open-signer').href = $('review-signer').href = url;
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
    const next = encodeAddress(decodeAddress($('address').value.trim()));
    useAddress(next);
  } catch (error) { $('watch-error').textContent = errorText(error); }
};

function useAddress(next) {
  if (next === address) return showAddress();
  const switching = !!address;
  address = next;
  try { localStorage.setItem(storageKey, address); } catch { /* Private browsing. */ }
  showAddress();
  account = null;
  if (switching) {
    $('side').value = 'buy';
    $('market').selectedIndex = 0;
    for (const form of document.querySelectorAll('#send, #profile, #swap, #propose, #candidates form')) clearDraft(form);
  }
  receiptId = null;
  $('receipt').textContent = '';
  lastHistory = '';
  $('balance').replaceChildren('Verifying address…');
  headerBalance();
  $('activity').replaceChildren();
  $('obligations').replaceChildren();
  $('current-memo').replaceChildren();
  if (!switching) preview();
  refresh();
  if (!switching && setupReturn) location.replace('#' + setupReturn.page);
}

function creditRows(lock) {
  return markets.map((name) => {
    const credit = settlement(lock, name);
    return [names[name], [credit.hashes && displayAmount(credit.hashes), credit.stash && displayAmount(credit.stash, 'stash')].filter(Boolean).join(' · ') || 'None'];
  });
}

function headerBalance() {
  const link = $('wallet-balance');
  link.hidden = !account;
  if (!account) return;
  const { hashes, stash } = account.pending;
  const label = (account.waiting ? 'Pending transaction' : 'Available') + ' · ' +
    quantity(hashes) + ' · ' + quantity(stash, 'stash');
  link.title = label;
  link.setAttribute('aria-label', 'Open Wallet · ' + label);
  link.replaceChildren(el('span', 'hash', headerAmount(hashes) + ' EH'),
    el('span', 'stash', headerAmount(stash) + ' stash'));
}

function balances() {
  headerBalance();
  const values = $('balance'), commitments = $('obligations');
  const expanded = !!values.querySelector('details[open]');
  values.replaceChildren();
  commitments.replaceChildren();
  $('current-memo').replaceChildren();
  storagePreview();
  if (!account) return;
  const locked = account.backing.reduce((n, b) => n + b.hashes, 0n);
  const amounts = [
    ['Available hashes', account.pending.hashes, 'hashes', 'hash'],
    ['Available stash', account.pending.stash, 'stash', 'stash'],
  ];
  if (locked) amounts.push(['Backing locked', locked, 'hashes', '']);
  const exact = [];
  const metrics = amounts.map(([title, value, asset, color]) => {
    const amount = displayAmount(value, asset);
    const full = quantity(value, asset);
    if (amount !== full) exact.push([title, full]);
    return metric(title, amount, color);
  });
  values.append(el('div', 'curve-balances', ...metrics));
  if (exact.length) {
    const details = el('details', '', el('summary', '', 'Exact amounts'), facts(exact));
    details.open = expanded;
    values.append(details);
  }
  if (!account.exists) values.append(label(profile.emptyAddress));
  if (account.waiting) values.append(label('A transaction is pending. Wait for the next block before signing again.'));
  if (account.memo) $('current-memo').append(el('pre', '', memoShown(account.memo).text));
  $('profile-memo').placeholder = account.memo ? 'Leave blank to clear' : 'Write a memo';
  const lock = account.pending.locked[0];
  if (lock) {
    const trading = account.pending.curve?.round;
    commitments.append(el('h3', '', trading ? 'Your market credits' : 'Awaiting settlement'), facts(creditRows(lock)),
      label(trading ? 'Only the winning market’s credits settle.' : 'Available after the closing block.'));
  }
}

const proposalId = p => p.id + '-' + p.key;

// Overview follows the last verified block, even if the next swap will
// settle a decision. Never include a draft order in the network figures.
function overview({ status, active }, candidates) {
  if (!$('overview')) return;
  const c = status.curve;
  const r = c?.round;
  const ratio = c?.ratio ?? CURVE_NETWORK.curveRatio;
  const spot = c?.spot ?? { reserve: 0n, supply: 0n };
  const pool = metric('Buyback pool', displayAmount(status.buyback));
  const pause = buybackPause(status);
  if (pause) pool.append(label(pause));
  $('overview-totals').replaceChildren(metric('Circulating hashes', displayAmount(status.hashes.circulating), 'hash'),
    ...(r ? [metric('Pass reserve', displayAmount(r.pass.reserve), 'stash'), metric('Fail reserve', displayAmount(r.fail.reserve), 'hash')]
      : [metric('Stash supply', displayAmount(spot.supply, 'stash'), 'stash'), metric('Curve reserve', displayAmount(spot.reserve))]),
    pool);
  const value = book => price(book.reserve, book.supply, ratio);
  $('overview-price').replaceChildren(...(r
    ? [el('span', 'stash', 'Pass ' + value(r.pass)), el('span', 'hash', 'Fail ' + value(r.fail))]
    : [value(spot)]));
  $('overview-ratio').textContent = policyText('ratio', ratio) + ' reserve ratio';
  showImpact($('overview-chart'), c ?? { ratio, spot });

  const head = $('overview-head');
  const list = $('overview-proposals');
  const empty = !active && !candidates.length;
  head.textContent = empty ? 'No active proposals' : 'Active proposals';
  head.classList.toggle('quiet', empty);
  list.replaceChildren();
  function row(p, state) {
    const amount = p.raise ? displayAmount(p.raise) : 'Rule change';
    list.append(el('div', 'field-head', el('strong', '', 'Proposal ' + p.id + ' · ' + amount), label(state)));
  }
  if (active) {
    const left = Math.max(0, r.duration + r.opened - status.governance.clock);
    row(active, status.nextBlock.curve.round ? 'Trading · ' + duration(left) + ' left' : 'Closes next block');
  }
  for (const p of candidates) {
    const leading = p.id === status.governance.leader?.proposal;
    row(p, displayAmount(p.backed) + ' backing' + (leading ? ' · leading' : ''));
  }
}

function tradeCurve() {
  return account?.pending.curve ?? snapshot?.status.nextBlock.curve;
}

function marketView(status, active) {
  const c = tradeCurve();
  decisionProgress($('trade-progress'), c?.round ? status : {}, duration);
  $('markets').replaceChildren();
  $('ratio').textContent = c ? policyText('ratio', c.ratio) + ' reserve ratio · next block' : '';
  const r = c?.round;
  $('market-field').hidden = $('market-hint').hidden = !r;
  const summary = $('trade-proposal');
  summary.hidden = !r;
  if (!r && summary.childElementCount) summary.replaceChildren();
  if (r && (!summary.childElementCount || summary.dataset.proposal !== proposalId(active))) {
    const link = el('a', '', 'Details →');
    link.href = '#governance';
    summary.replaceChildren(el('div', 'field-head', el('h2', '', 'Proposal ' + active.id), link),
      ...instructions(active, displayAmount).map(line => el('p', '', line)));
    if (active.memo) summary.append(el('pre', '', memoShown(active.memo).text));
    summary.dataset.proposal = proposalId(active);
  }
  $('closing').hidden = !active || !!r;
  $('closing').textContent = active && !r ? `Proposal ${active.id} closes before the next block’s swaps. Trading returns to Spot.` : '';
  const mode = r ? proposalId(active) : 'spot';
  if ($('market').dataset.mode !== mode) {
    const initialSpot = !$('market').dataset.mode && mode === 'spot';
    $('market').dataset.mode = mode;
    $('market').replaceChildren(...(r ? ['both', 'pass', 'fail'] : ['spot']).map((k) => option(names[k], k)));
    if (!initialSpot) clearDraft($('swap'));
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
  }
  const keys = Object.keys(POLICY_LABEL);
  const setting = k => k === 'ratio' ? c.target : c[k];
  const current = k => {
    const n = setting(k);
    if (POLICY_UNIT[k] === 'hashes') return displayAmount(n);
    if (POLICY_UNIT[k] === 'seconds' && n) return duration(n);
    return policyText(k, n);
  };
  for (const k of keys) {
    $(k + '-current').textContent = 'Current · ' + current(k);
    $(k + '-current').title = policyText(k, setting(k));
  }
}

const buyAmount = hashUnits($('amount'), $('swap-unit'));

function amountField(input, name, { allowZero = false } = {}) {
  input.inputMode = 'decimal';
  const label = input.parentElement;
  if (CURVE_NETWORK.publicCurve) {
    label.firstChild.appendData(' · EH');
    return hashUnits(input, null, allowZero);
  }
  const row = el('div', 'amount-entry');
  const selector = el('select', '', option('hashes', 'hashes'), option('EH', 'eh'));
  selector.setAttribute('aria-label', name + ' unit');
  selector.autocomplete = 'off';
  label.replaceWith(row);
  row.append(label, selector);
  return hashUnits(input, selector, allowZero);
}
const backingAmount = amountField($('backing'), 'Backing');
const sendAmount = amountField($('transfer-amount'), 'Transfer');

function resultPanel(est, fee, balances, minimum, expiry) {
  const conditional = est.legs[0].name !== 'spot';
  const rows = est.legs.map(leg => [
    conditional ? names[leg.name] : 'Before fees', displayAmount(leg.result, est.output),
  ]);
  if (conditional) rows.push(['From balance', displayAmount(est.debit, est.input)]);
  // The review already shows exact fees below the quote.
  if (minimum !== undefined) rows.push(['Network fee', displayAmount(fee)]);
  const net = balances?.net;
  const netOut = net?.[est.output] ?? (!conditional && est.output === 'hashes' && est.minimum >= fee
    ? est.minimum - fee : undefined);
  if (net) rows.push(['Total spent', displayAmount(-net[est.input], est.input)]);
  if (netOut !== undefined) rows.push(['Net after fees', displayAmount(netOut, est.output)]);
  const amounts = facts(rows);
  const values = [...amounts.querySelectorAll('dd')];
  for (const node of netOut === undefined ? values.slice(0, est.legs.length) : values.slice(-1)) {
    node.className = 'receive ' + (est.output === 'stash' ? 'stash' : 'hash');
  }
  const panel = el('div', 'stack tight', label(conditional ? 'Estimate · before fees' : 'Estimate'), amounts);
  if (conditional && balances) {
    const show = b => displayAmount(b.hashes) + '\n' + displayAmount(b.stash, 'stash');
    const same = balances.pass && balances.pass.hashes === balances.fail.hashes && balances.pass.stash === balances.fail.stash;
    const values = same ? [['Either outcome', show(balances.pass)]] : [
      ['Available after trade', show(balances.spendable)],
      ...(balances.pass ? [[names.pass, show(balances.pass)]] : []),
      [names.fail, show(balances.fail)],
    ];
    panel.append(el('div', 'stack tight separated balance-projection',
      el('strong', '', 'Balances after fees'), facts(values),
      label('Includes credits · excludes payouts and other transactions')));
    if (!balances.pass) panel.append(label('This trade would empty a market and reject the proposal.'));
  }
  if (minimum !== undefined) {
    const floor = est.legs.length === 2 ? 'Minimum per market ' : est.output === 'hashes' ? 'Minimum before fees ' : 'Minimum ';
    const until = $('expiry').value ? ' · through block ' + expiry : '';
    panel.append(label(floor + displayAmount(minimum, est.output) + until));
  }
  return panel;
}

function swapInput(amount) {
  if (!snapshot) throw new Error('Waiting for the verified chain');
  const market = $('market').value, side = $('side').value;
  const active = market === 'spot' ? null : snapshot.active;
  return { type: 'swap', side, amount, market, ...(active && { proposal: active.id, key: active.key }) };
}
function swapQuote() {
  const tx = swapInput($('side').value === 'buy' ? buyAmount() : parseAmount($('amount').value));
  const curve = tradeCurve();
  return { tx, curve, estimate: quoteSwap(curve, account?.pending.locked[0], tx) };
}
const sellMinimum = hashUnits($('minimum'), $('minimum-unit'));
function draftSwap({ tx, estimate } = swapQuote()) {
  const min = $('minimum').value.trim();
  if (min) {
    tx.minOut = tx.side === 'buy' ? parseAmount(min) : sellMinimum();
    if (!tx.minOut || tx.minOut > estimate.minimum) {
      const quote = tx.market === 'both' ? 'lower quote' : 'current quote';
      throw new Error('Minimum must be positive and no higher than the ' + quote + '.');
    }
  }
  const expiry = $('expiry').value.trim();
  if (expiry) {
    tx.expiry = Number(hashes(expiry));
    if (!Number.isSafeInteger(tx.expiry) || tx.expiry <= snapshot.tip.height) throw new Error('Choose a future block under Advanced.');
  }
  return tx;
}
function preview(edit = 'refresh') {
  const panel = $('quote'), buy = $('side').value === 'buy';
  const market = $('market').value;
  if (edit === 'side' || edit === 'market') $('minimum').value = '';
  const current = tradeCurve();
  $('sell').disabled = !canSellStash(current, market);
  if (!buy && $('sell').disabled) {
    // Never reinterpret a stale sale amount as a purchase when a market empties.
    $('side').value = 'buy';
    return clearDraft($('swap'));
  }
  const unit = CURVE_NETWORK.publicCurve ? ' · EH' : '';
  $('pay-unit').textContent = buy ? 'You pay' + unit : 'You sell · stash';
  $('out-unit').textContent = buy ? 'Minimum stash out' : 'Minimum output' + unit;
  if (!CURVE_NETWORK.publicCurve) {
    $('swap-unit').hidden = !buy;
    $('minimum-unit').hidden = buy;
  }
  $('market-hint').textContent = market === 'both'
    ? 'Pay once. Both markets share the same minimum.'
    : 'Fee applies either way.';
  $('minimum').placeholder = market === 'both' ? 'Lower quote − 0.5%' : 'Quote − 0.5%';
  $('exact').textContent = market === 'both' ? 'Use lower quote' : 'Use exact quote';
  $('exact').disabled = true;
  $('expiry').placeholder = snapshot ? String(snapshot.tip.height + 10) : '';
  const showCurrent = () => {
    if (!snapshot) return;
    showImpact($('impact'), current ?? { ratio: CURVE_NETWORK.curveRatio, spot: { reserve: 0n, supply: 0n } });
  };
  let draft;
  try {
    if ($('amount').value.trim()) draft = swapQuote();
  } catch (err) {
    showCurrent();
    panel.textContent = errorText(err);
    return;
  } finally {
    updateAdvanced('trade-options');
  }
  if (!draft) {
    showCurrent();
    panel.replaceChildren(facts([['You receive', '—'], ['Network fee', '—']]));
    return;
  }
  const { curve, estimate } = draft;
  $('exact').disabled = false;
  try {
    const tx = swapTerms(draftSwap(draft), estimate, snapshot.tip.height);
    tx.fee = snapshot.status.minimums.feePerByte * BigInt(txSize(tx));
    let balances, warning;
    if (account?.pending.exists) {
      const pending = account.pending;
      try {
        checkFunds(pending, tx, estimate);
        balances = swapBalances(pending, curve, tx, estimate);
      } catch (err) { warning = errorText(err); }
    }
    panel.replaceChildren(resultPanel(estimate, tx.fee, balances, tx.minOut, tx.expiry));
    if (warning) panel.append(el('span', 'error', warning));
    showImpact($('impact'), curve, estimate);
  } catch (err) {
    showCurrent();
    panel.textContent = errorText(err);
  }
}
$('exact').onclick = () => {
  const field = $('minimum');
  field.value = exactMinimum(swapQuote().estimate, $('minimum-unit')?.value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
};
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
const burnAmount = amountField($('burn'), 'One-time burn', { allowZero: true });
const policyAmounts = new Map();
for (const [k, text] of Object.entries(POLICY_LABEL)) {
  const box = el('input');
  box.id = k + '-setting';
  box.autocomplete = 'off';
  const unit = POLICY_UNIT[k];
  box.inputMode = unit === '%' ? 'decimal' : 'numeric';
  const target = ['ratio', 'adjustment', 'premium', 'halfLife', 'reverseHalfLife', 'storage'].includes(k) ? 'policy-inputs' : 'network-inputs';
  box.placeholder = 'Unchanged';
  const current = el('span', 'caption');
  current.id = k + '-current';
  box.setAttribute('aria-describedby', current.id);
  const heading = unit && unit !== 'hashes' ? text + ' (' + unit + ')' : text;
  $(target).append(el('div', 'stack tight', el('label', '', heading, box), current));
  if (unit === 'hashes') policyAmounts.set(k, amountField(box, text, { allowZero: true }));
}
const readBurn = () => $('burn').value.trim() ? burnAmount() : 0n;
function updateAdvanced(id) {
  const summary = $(id);
  const fields = summary.parentElement.querySelectorAll('input, textarea');
  const count = [...fields].filter(field => !field.disabled && (field.tagName === 'TEXTAREA' ? field.value : field.value.trim())).length;
  summary.textContent = count ? `Advanced · ${count} change${count === 1 ? '' : 's'}` : 'Advanced';
}
$('propose').oninput = () => {
  updateAdvanced('advanced');
  try {
    const burn = readBurn();
    let total = burn;
    for (const row of $('payments').children) {
      if (row.querySelector('[name=payAmount]').value.trim()) total += paymentAmounts.get(row)();
    }
    $('requested').textContent = 'Request ' + displayAmount(total) + (burn ? ' · one-time burn ' + displayAmount(burn) : '');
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
    if (text) policy[k] = policyValue(k, policyAmounts.has(k) ? String(policyAmounts.get(k)()) : text);
  }
  const burn = readBurn();
  return { type: 'propose', backing: backingAmount(), payments, burn, policy, memo: memoBytes($('memo').value) };
}

function proposalDetails(p) {
  const details = el('div', 'stack tight', el('h3', '', `Proposal ${p.id} · ${p.raise ? displayAmount(p.raise) : 'Rule change'}`),
    ...instructions(p, displayAmount).map((line) => el('p', '', line)));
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
$('use-minimum').onclick = () => {
  const input = $('backing');
  if (!input.dataset.minimum || $('backing-floor').hidden) return;
  const inEH = CURVE_NETWORK.publicCurve || input.closest('.amount-entry').querySelector('select').value === 'eh';
  input.value = inEH ? exa(input.dataset.minimum) : input.dataset.minimum;
  input.dispatchEvent(new Event('input', { bubbles: true }));
};
function governance({ status, active }, candidates) {
  const g = status.governance;
  const r = status.curve?.round;
  const minimum = minimumBacking(status, candidates);
  $('backing').dataset.minimum = String(minimum);
  $('backing-floor').hidden = minimum >= 1n << 128n;
  $('backing-minimum').textContent = $('backing-floor').hidden ? '' : 'Minimum ' + displayAmount(minimum);
  $('backing-minimum').title = quantity(minimum);
  $('backing-hint').hidden = g.competing < g.maxCandidates;
  $('backing-hint').textContent = minimum >= 1n << 128n
    ? 'The current competition cannot be outbid.'
    : 'Includes the amount to outbid the lowest backing.';
  $('decision').replaceChildren();
  $('selection').hidden = !!active;
  $('propose').hidden = !!active;
  const open = !!status.nextBlock.curve?.spot?.supply;
  $('proposal-fields').disabled = !open || minimum >= 1n << 128n;
  $('proposal-fields').hidden = !open;
  $('proposal-gate').hidden = open;
  if (!open) {
    $('proposal-gate').replaceChildren('Proposals open after the first stash purchase. ');
    const link = el('a', '', 'Trade stash →');
    link.href = '#trade';
    if (status.nextBlock.curve) $('proposal-gate').append(link);
    else $('proposal-gate').append('Trading starts after the first block.');
  }
  if (active) {
    const closing = !status.nextBlock.curve.round;
    const remaining = Math.max(0, r.duration + r.opened - g.clock);
    const rows = [['Time left', closing ? 'Closes next block' : duration(remaining)],
      ...markets.map(k => [k === 'pass' ? 'Pass · approve' : 'Fail · reject', price(r[k].reserve, r[k].supply, status.curve.ratio)])];
    if (active.raise) rows.push(['In escrow', `${displayAmount(r.escrow)} of ${displayAmount(active.raise)}`]);
    const trade = el('a', '', closing ? 'Trade on Spot →' : 'Trade →');
    trade.href = '#trade';
    const chart = el('div', 'impact separated'), progress = el('div', 'progress-view stack tight');
    chart.id = 'decision-impact';
    progress.id = 'decision-progress';
    $('decision').append(el('div', 'card stack', proposalDetails(active), facts(rows), chart, progress,
      ...(active.raise ? [label('Approval requires full escrow.')] : []), trade));
    decisionProgress(progress, status, duration);
    showImpact(chart, status.curve);
  } else {
    const rule = g.leadSeconds ? `The proposal with the most backing for ${duration(g.leadSeconds)} enters trading.`
      : 'The proposal with the most backing enters trading at block end.';
    $('selection-rule').textContent = rule + ' Its backing goes to the buyback. Everyone else gets a refund.';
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

let decisionsTip = '', lastHistory = '';
async function pastDecisions(view, id) {
  if (decisionsTip === view.tip.hash) return;
  const closed = await view.api('proposals?status=closed&limit=8');
  if (generation !== id) return;
  decisionsTip = view.tip.hash;
  $('history').replaceChildren();
  if (closed.length) {
    $('history').append(el('h2', '', 'Past decisions'), label('Node reports · unverified'));
    for (const p of closed.slice(0, 8)) {
      const outcome = { approved: 'Approved', rejected: 'Rejected', dropped: 'Backing refunded' }[p.status] || 'Closed';
      $('history').append(el('p', '', `Proposal ${p.id} · ${outcome} · block ${p.resolved}`));
    }
  }
}

async function history(view, id) {
  if (!address) return;
  const key = activityCacheKey(view, address);
  const upgrade = () => view.indexReady?.then(ready => {
    if (ready && generation === id) history(view, id).catch(() => {});
  });
  if (key && lastHistory === key) {
    if (!view.indexPeers.length) upgrade();
    return;
  }
  const recent = await view.api('activity/' + address + '?limit=8');
  if (generation !== id) return;
  if (!recent.fullIndex) upgrade();
  // A broadcast may reach the queue between the status and history reads.
  lastHistory = recent.items.some(item => item.status === 'pending') ? null : key;
  $('activity').replaceChildren();
  if (recent.items.length) {
    const heading = el('div', 'field-head', el('h2', '', 'Recent transactions'));
    if (CURVE_NETWORK.publicCurve) {
      const history = el('a', 'hint', 'View history →');
      history.href = '#/account/' + address;
      heading.append(history);
    }
    $('activity').append(heading, label('Requests only · excludes fills and payouts'));
    for (const item of recent.items) {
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
    const { view, result: [balance, candidates, receipt] } = await wallet.readSnapshot(view => Promise.all([
      address ? view.account(address) : null,
      verifiedCandidates(view),
      receiptId ? view.api('tx/' + receiptId).catch(() => null) : null,
    ]));
    if (generation !== id) return;
    view.requireCurrent();
    account = balance;
    snapshot = view;
    const status = view.status;
    $('tip').title = $('tip').textContent = status.height ? 'Verified · block ' + status.height : profile.genesis;
    $('transfer-time').textContent = 'Next block · ' + (status.height + 1);
    if (CURVE_NETWORK.publicCurve) $('node-settings').hidden = !(location.hostname === '127.0.0.1' && view.peers[0].info.desktop === true);
    $('identity').replaceChildren(facts([['Node', view.peers.map(p => p.origin).join(' · ')], ['Chain', status.chainId], ['Block', status.tip],
      ['State root', status.stateRoot ?? 'Waiting for first block'], ['Hash supply', displayAmount(status.hashes.circulating)]]));
    $('network-error').textContent = '';
    if (receipt) $('receipt').textContent = (receipt.status === 'confirmed' ? 'Included at block ' + receipt.height : receipt.status === 'pending' ? 'Pending' : 'Not confirmed') + ' · ' + receipt.id;
    balances();
    overview(view, candidates);
    marketView(status, view.active);
    if (review?.estimate && review.tip !== status.tip) $('requote').hidden = false;
    governance(view, candidates);
    preview();
    profile.render?.(view, address);
    pastDecisions(view, id).catch(() => {});
    history(view, id).catch(() => {});
  } catch (err) {
    if (generation !== id) return;
    $('wallet-balance').hidden = true;
    $('tip').title = $('tip').textContent = 'Sync paused';
    $('network-error').textContent = errorText(err) + '. Check ' + profile.origins.join(' or ') + '. Displayed data may be stale.';
  }
}

// An edit or reset invalidates an outstanding review for that form.
const pendingReviews = new WeakMap();

// Reset the entire draft, including hidden and disabled fields. Native form
// reset would also change the visible units without updating their parsers.
function clearDraft(form, keepRoute = false) {
  pendingReviews.delete(form);
  for (const field of form.querySelectorAll('input, textarea')) field.value = '';
  if (!keepRoute) for (const details of form.querySelectorAll('details[open]')) details.open = false;
  form.querySelector('[role=alert]').textContent = '';
  if (form.id === 'propose') {
    while ($('payments').childElementCount > 1) $('payments').lastElementChild.remove();
    $('requested').textContent = '';
    $('advanced').textContent = 'Advanced';
  } else if (form.id === 'swap') {
    preview();
  } else if (form.id === 'send') {
    if (!keepRoute) $('route').value = 'transfer';
    const buyback = $('route').value === 'buyback';
    $('send-title').textContent = buyback ? 'Contribute to buyback pool' : 'Send hashes';
    $('send-review').textContent = buyback ? 'Review contribution' : 'Review payment';
    $('buyback-hint').hidden = !buyback;
    $('recipient-field').hidden = $('recipient').disabled = buyback;
    $('transfer-validity').hidden = $('transfer-expiry').disabled = buyback;
    updateAdvanced('send-options');
  } else if (form.id === 'profile') storagePreview();
}
function action(form, draft) {
  const note = form.querySelector('[role=alert]');
  const button = form.querySelector('button:not([type=button])');
  if (form.id !== 'send' && form.id !== 'profile') {
    button.dataset.review = button.textContent;
    reviewAction(button);
  }
  form.addEventListener('input', () => { pendingReviews.delete(form); note.textContent = ''; });
  form.onsubmit = async (event) => {
    event.preventDefault();
    note.textContent = '';
    if (!address) {
      const page = form === $('swap') ? 'trade' : 'governance';
      setupReturn = { page, form };
      $('setup-return').textContent = 'Resume your ' + (page === 'trade' ? 'trade' : 'proposal') + ' after setup.';
      $('setup-return').hidden = false;
      location.hash = 'wallet';
      return;
    }
    button.disabled = true;
    const sender = address;
    const current = () => sender === address && pendingReviews.get(form) === current && form.isConnected;
    pendingReviews.set(form, current);
    try {
      const fields = draft();
      const next = await prepare(wallet, sender, fields);
      if (current() && !review) {
        const limits = next.estimate && {
          keepMinimum: fields.minOut !== undefined, keepExpiry: fields.expiry !== undefined,
        };
        showReview({ ...next, limits, clear: () => { if (current()) clearDraft(form); } });
      }
    } catch (error) {
      if (!current()) return;
      const message = errorText(error);
      if (form.id === 'swap' && $('quote').textContent.includes(message)) $('amount').focus();
      else note.textContent = message;
    }
    finally { button.disabled = false; }
  };
}
function storagePreview() {
  const rate = snapshot?.status.curve?.storage;
  const memo = memoBytes($('profile-memo').value);
  const bytes = storageBytes({ type: 'setmemo', memo }, undefined, account?.pending.memo);
  const memoCost = $('memo-cost');
  memoCost.textContent = rate && account?.exists && bytes
    ? 'Storage fee · ' + displayAmount(BigInt(bytes) * rate) : '';
}
$('profile-memo').oninput = storagePreview;
// A public memo is its own transaction, outside the payment form.
$('send-advanced').ontoggle = () => { $('profile').hidden = !$('send-advanced').open; };
$('send').oninput = () => updateAdvanced('send-options');
$('route').onchange = () => clearDraft($('send'), true);
clearDraft($('send'));
action($('swap'), () => draftSwap());
action($('propose'), draftProposal);
function payment(amount) {
  return draftPayment($('route').value, $('recipient').value, String(amount),
    $('transfer-memo').value, $('transfer-expiry').value);
}
action($('send'), () => payment(sendAmount()));

// Max only fills the draft. An edit or change of address invalidates an
// outstanding lookup, and review independently proves the amounts again.
function maxButton(button, field, draft, unit) {
  const form = field.form;
  const note = form.querySelector('[role=alert]');
  button.onclick = async () => {
    const sender = address;
    const current = () => pendingReviews.get(form) === current && sender === address;
    pendingReviews.set(form, current);
    button.disabled = true;
    note.textContent = '';
    try {
      const tx = draft();
      const context = await signingContext(wallet, sender, tx);
      if (!current()) return;
      const amount = maximumAmount(tx, context);
      field.value = unit() === 'hashes' ? String(amount) : exa(amount);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    } catch (error) {
      if (current()) note.textContent = errorText(error);
    } finally { button.disabled = false; }
  };
}
maxButton($('transfer-max'), $('transfer-amount'), () => payment(1n),
  () => $('transfer-amount').closest('.max-field').querySelector('select')?.value);
maxButton($('swap-max'), $('amount'), () => ({
  ...swapInput(1n), minOut: 1n, expiry: snapshot.tip.height + 10,
}), () => $('side').value === 'buy' ? $('swap-unit')?.value : 'stash');
action($('profile'), () => ({ type: 'setmemo', memo: memoBytes($('profile-memo').value) }));

const dialog = $('review');
function showReview(next, keepReply = false) {
  const { request, estimate, height, text, storage } = next;
  const { does, memo, facts: details, metadata } = describeRequest(request);
  review = next;
  $('review-body').replaceChildren(...does.map((line) => el('p', '', line)));
  if (estimate) $('review-body').append(label('Quote for block ' + (height + 1)),
    resultPanel(estimate, request.tx.fee, next.balances));
  if (memo) $('review-body').append(el('pre', '', memo));
  if (next.memoAtRisk) $('review-body').append(el('p', 'error', 'These fees could empty your account. If it closes at block end, the memo disappears with it.'));
  if (storage.bytes) details.unshift(['Storage added', storage.bytes + ' B × ' + quantity(storage.rate) + '/B']);
  $('review-body').append(facts(details),
    el('details', '', el('summary', '', 'Chain and nonce'), facts(metadata)));
  $('request-source').open = false;
  $('request').value = text;
  if (!keepReply) $('reply').value = '';
  $('handoff').querySelector('[role=alert]').textContent = '';
  $('copy').textContent = 'Copy request';
  $('requote').hidden = !estimate || next.tip === snapshot?.status.tip;
  $('quote-status').hidden = true;
  if (!dialog.open) dialog.showModal();
}
$('requote').onclick = async () => {
  const previous = review;
  const button = $('requote'), status = $('quote-status');
  if (!previous?.estimate || button.disabled || $('broadcast').disabled) return;
  button.disabled = true;
  $('broadcast').disabled = true;
  status.hidden = true;
  try {
    const next = await requoteSwap(wallet, previous.request, previous.limits);
    if (!dialog.open || review !== previous || address !== next.request.from) return;
    // A swap's signed fields are scalars. JSON key order can change even
    // when a manual minimum and deadline keep the same transaction valid.
    const before = previous.request.tx, after = next.request.tx;
    const same = Object.keys(before).length === Object.keys(after).length &&
      Object.keys(before).every(key => before[key] === after[key]);
    if (same) next.text = previous.text;
    showReview({ ...next, clear: previous.clear, limits: previous.limits }, same);
    status.textContent = same ? 'Quote updated. Same request.' : 'Quote updated. Sign the new request.';
    if (!same) $('copy').focus({ preventScroll: true });
    status.hidden = false;
    dialog.scrollTop = 0;
  } catch (err) {
    if (review === previous && dialog.open) {
      status.textContent = errorText(err);
      status.hidden = false;
    }
  } finally {
    button.disabled = false;
    $('broadcast').disabled = false;
  }
};
dialog.onclose = () => {
  review = null;
  $('request').value = $('reply').value = '';
};
$('cancel').onclick = () => dialog.close();
$('copy').onclick = async () => {
  const current = review;
  if (!current) return;
  try {
    await navigator.clipboard.writeText(current.text);
    if (review === current) $('copy').textContent = 'Copied';
  } catch {
    if (review !== current || !dialog.open) return;
    $('request-source').open = true;
    $('request').focus();
    $('request').select();
    $('copy').textContent = 'Selected';
  }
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
  const submit = $('broadcast');
  if (!sending || !dialog.open || submit.disabled) return;
  submit.disabled = true;
  const error = $('handoff').querySelector('[role=alert]');
  error.textContent = '';
  try {
    const { request, text } = sending;
    const signed = readAnswer($('reply').value, text);
    const context = await signingContext(wallet, address, request.tx);
    validate(request, context, sending.limits);
    if (!dialog.open || sending !== review || request.from !== address) throw new Error('Review cancelled');
    const { id } = await context.snapshot.broadcast(signed);
    if (request.from !== address) return;
    receiptId = id;
    lastHistory = '';
    $('receipt').textContent = 'Submitted · ' + id;
    sending.clear();
    if (review === sending) dialog.close();
    refresh();
  } catch (err) {
    if (review === sending) {
      error.textContent = errorText(err);
      if (sending.estimate) $('requote').hidden = false;
    }
  }
  finally { submit.disabled = false; }
};

async function poll() {
  await refresh();
  setTimeout(poll, 4000);
}
poll();
