// One light client for the website and the downloadable dashboard. This page
// verifies public data and prepares requests. Only the separate wallet signs.
import { LightWallet, PUBLIC_NODES, nodeOrigins } from './lib/light.js';
import { TipChanged } from './lib/stateproof.js';
import { NETWORK } from './lib/wallet-state.js';
import { encodeAddress, decodeAddress, txSize, parseAmount, exa, exaShort, human, toHex, fromHex } from './lib/hashstash.js';
import { makeRequest, readRequest, describeRequest, readSigned, readAnswer, memoWords, cutCharacter, readHandoffFile, saveHandoffFile } from './lib/offline.js';
import { reviewCost, orderLock } from './lib/review.js';
import { networkHistory, blockStream, trendCharts } from './lib/metrics.js';

const POLL_MS = 5000;
const network = NETWORK;
const standalone = document.documentElement.hasAttribute('data-light');
// Self-hosted installations start with their own node. Never send a private
// node's queries to the project servers unless the user selects them.
const site = ['https://www.hashstash.org', 'https://144.202.10.107'].includes(location.origin) ? PUBLIC_NODES[0] : location.origin;
const defaults = standalone ? PUBLIC_NODES : [location.origin, ...PUBLIC_NODES.filter((node) => node !== site && PUBLIC_NODES.includes(site))];
const STORE_NODES = 'hashstash-nodes-' + network.chainId;
let origins = defaults;
try {
  const saved = localStorage.getItem(STORE_NODES);
  if (saved) origins = nodeOrigins(saved);
} catch { /* Private browsing or invalid local preference. */ }
/* site-only */
// A previous dashboard on this port may have saved public wallet nodes.
// In the desktop app all wallet reads and broadcasts stay on this node.
const desktop = location.hostname === '127.0.0.1' && document.documentElement.hasAttribute('data-desktop');
if (desktop) origins = [location.origin];
/* end site-only */
const client = new LightWallet({ origins, params: network, progress(height, total) {
  const text = 'Checking headers · ' + full(height) + (total ? ' / ' + full(total) : '');
  document.getElementById('tip-text').textContent = text;
  const line = document.getElementById('light-status');
  if (line) line.textContent = text;
} });
const STORE_WATCH = 'hashstash-watch'; // the address this browser watches
const STORE_OLD_KEY = 'hashstash-wallet'; // where this page once kept a key: nothing is kept there any more
const SVG = 'http://www.w3.org/2000/svg';
const PARAMETERS = {
  rent: 'rent',
  fee: 'minimum fee',
  backing: 'minimum backing',
  lead: 'lead period',
  window: 'stability window',
  miners: "miners' part of fees",
  stash: 'scheduled stash per day',
  blocktime: 'block time',
  blocksize: 'block size',
  candidates: 'competing proposal limit',
};
/** What each of them means, for the question mark beside it. */
const MEANINGS = {
  rent: 'Accounts pay the buyback each block for space in the ledger. If an account runs out of hashes, it closes unless it holds stash. Then unpaid rent accumulates.',
  fee: 'The least a transaction has to pay for each of its bytes, so a long memo costs what it takes up. Every fee is shared between the miner of the block and the buyback.',
  backing: 'The fewest hashes a new proposal has to be backed with. The backing of the proposal that is taken up is not returned: it joins the buyback, which buys stash and burns it.',
  lead: 'How long a proposal has to stay the best-backed one before it is taken up: so many block times. The time is counted only while blocks are coming.',
  window: "How long one outcome has to keep leading a proposal's two markets before it is final: so many block times. The time is counted only while blocks are coming.",
  miners: 'How every transaction fee is shared: this much to the miner of the block, against this much to the buyback.',
  stash: 'Stash accrues for the next sale as the governance clock advances. One day is 86,400 seconds on that clock. A daily rate rounded down to zero pauses new accrual. Rate changes leave pending stash intact. Only a market that settles can mint it.',
  blocktime: 'The seconds between blocks that the difficulty aims for.',
  blocksize: 'The most bytes a block may hold.',
  candidates: 'How many proposals can compete at once. At capacity, a new proposal needs more backing than the weakest one to take its place.',
};
const priceText = (p) => `${p.priceApproximate ? '≈' : ''}${p.price}`;
const perStash = (p) => `${priceText(p)} EH per stash`;
const stepText = (step) => (step.direction === 'up' ? `raise the ${PARAMETERS[step.param]} by half` : `halve the ${PARAMETERS[step.param]}`);

const app = { status: null, online: null, view: null, mounted: 0, watch: null };

// ---------------------------------------------------------------------------
// Small helpers

/** Builds an element. Text always goes in as text, never as markup. */
function h(tag, props, ...children) {
  const el = tag === null ? document.createDocumentFragment() : document.createElement(tag);
  for (const [name, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (name === 'class') el.className = value;
    else if (name.startsWith('on')) el.addEventListener(name.slice(2), value);
    else if (name === 'value' || name === 'checked' || name === 'disabled' || name === 'hidden') el[name] = value;
    else el.setAttribute(name, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    el.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return el;
}

function fill(el, ...children) {
  el.replaceChildren(h(null, null, children));
  return el;
}

async function api(path) {
  if (!app.snapshot) throw new Error('Waiting for a verified header chain');
  return app.snapshot.api(path);
}

function optionalAccount(error) {
  if (error instanceof TipChanged) throw error;
  return null;
}

const sentence = (text) => {
  const s = String(text);
  return s.charAt(0).toUpperCase() + s.slice(1) + (/[.!?]$/.test(s) ? '' : '.');
};
const full = (value) => BigInt(value).toLocaleString('en-US');
const plural = (n, one, many = `${one}s`) => `${full(n)} ${BigInt(n) === 1n ? one : many}`;
const short = (address) => (address.length > 22 ? `${address.slice(0, 12)}…${address.slice(-6)}` : address);

// All action symbols share a single stroke width and keep their text labels.
const paths = {
  governance: 'M3 9 12 3l9 6H3Zm2 3v6m7-6v6m7-6v6M3 21h18',
  receive: 'M5 5v14h14M5 19 19 5',
  send: 'M5 19 19 5M5 5h14v14',
  buy: 'M3 7h17l-4-4m5 14H4l4 4',
  activity: 'M2 12h5l3-8 4 16 3-8h5',
  copy: 'M8 10a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9Zm7-6V3H5a2 2 0 0 0-2 2v10h1',
  check: 'm4 12 5 5L20 6',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
  right: 'M3 12h17m-7-7 7 7-7 7',
  play: 'M7 4v16l13-8Z',
  close: 'M5 5l14 14M19 5 5 19',
  next: 'm9 6 6 6-6 6',
};

function icon(name) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'icon');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', paths[name]);
  svg.append(path);
  return svg;
}

function skeleton(label, count = 1) {
  return h('div', { class: 'skeleton', role: 'status', 'aria-label': label },
    Array.from({ length: count }, () => h('span', { 'aria-hidden': 'true' })));
}

/** The mark of a coin: a hexagon for hashes, a sphere for stash. */
function glyph(kind) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const shape = document.createElementNS(SVG, kind === 'stash' ? 'circle' : 'path');
  if (kind === 'stash') {
    shape.setAttribute('cx', '12');
    shape.setAttribute('cy', '12');
    shape.setAttribute('r', '10');
  } else shape.setAttribute('d', 'M12 1 21.5 6.5v11L12 23 2.5 17.5v-11z');
  svg.append(shape);
  return svg;
}

// Hashes are written in exahashes (EH), and stash in stash, with no prefix: each is 10^18
// of what the chain and its API count in. The lib's exa() writes one to the last hash, exaShort() cuts
// it to four digits, and parseAmount() reads what is typed, in the same unit.
const UNIT = { hashes: 'EH', stash: 'stash' };
const UNIT_NAME = { hashes: 'exahashes', stash: 'stash' };

/** An amount in a line of text: four digits and its unit, with every digit on hover. */
const amount = (value, kind) => h('span', { title: `${exa(value)} ${UNIT_NAME[kind]}` }, `${exaShort(value)} ${UNIT[kind]}`);

/** An amount standing by itself: the coin's mark, four digits and the unit, with every digit on hover. */
function coin(value, kind, text = exaShort(value)) {
  // A small amount takes many digits in exahashes. The style sets a long one smaller where it stands large.
  return h('span', { class: `coin ${kind}${text.length > 9 ? ' long' : ''}`, title: `${exa(value)} ${UNIT_NAME[kind]}` }, glyph(kind), text, h('span', { class: 'unit' }, UNIT[kind]));
}

/**
 * Numbers that stand under one another in a column, each written with as many decimal
 * places as the longest of them: their digits and points then line up down the column.
 * A letter after a number (1.47M) stays where it is.
 */
function lineUp(texts) {
  const parts = texts.map((text) => /^([\d,]+)(?:\.(\d+))?([A-Za-z]*)$/.exec(text));
  const places = parts.reduce((n, m) => Math.max(n, (m?.[2] ?? '').length), 0);
  return texts.map((text, i) => (parts[i] && places ? `${parts[i][1]}.${(parts[i][2] ?? '').padEnd(places, '0')}${parts[i][3]}` : text));
}

/** Every digit under a shortened amount, where the two differ. A touch screen has no hover to show it. */
const exact = (value, kind) => (exaShort(value).replace(/,/g, '') === exa(value) ? null : h('div', { class: 'muted mono exact' }, `${exa(value)} ${UNIT[kind]}`));
const hashes = (value) => coin(value, 'hashes');
const stash = (value) => coin(value, 'stash');

function ago(seconds) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 90) return `${s} s`;
  if (s < 90 * 60) return `${Math.round(s / 60)} min`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)} h`;
  if (s < 2 * 365 * 86400) return `${Math.round(s / 86400)} d`;
  return `${full(Math.round(s / (365 * 86400)))} years`;
}

const since = (time) => `${ago(Date.now() / 1000 - time)} ago`;
const when = (time) => new Date(time * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';

function rate(hashesPerSecond) {
  if (!(hashesPerSecond > 0)) return '0 H/s';
  const units = ['H/s', 'kH/s', 'MH/s', 'GH/s', 'TH/s', 'PH/s', 'EH/s', 'ZH/s'];
  let value = hashesPerSecond;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${Number(value.toPrecision(3))} ${units[unit]}`;
}

function difficultyText(d) {
  if (d < 1000) return String(Number(d.toPrecision(4)));
  return human(BigInt(Math.round(d)));
}

const addressLink = (address, whole = false) => h('a', { class: 'addr', href: `#/account/${address}`, title: address }, whole ? address : short(address));
const blockLink = (height) => h('a', { href: `#/block/${height}` }, `block ${full(height)}`);
const proposalLink = (id) => h('a', { href: `#/proposal/${id}` }, `proposal ${id}`);
const stat = (label, value) => h('div', { class: 'stat' }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value));
const facts = (pairs) => h('dl', { class: 'facts' }, pairs.filter(Boolean).map(([name, value]) => [h('dt', null, name), h('dd', null, value)]));

// A question mark that says what something means: when the pointer is on it, when the
// keyboard reaches it, when a finger taps it. One explanation is up at a time. It is put on
// the page itself, not inside the thing it explains, so that no box can cut it off.
let tip = null;
function hideTip() {
  tip?.remove();
  tip = null;
}
function help(text) {
  const mark = h('span', { class: 'help', tabindex: '0', role: 'note', 'aria-label': text }, '?');
  const show = () => {
    hideTip();
    tip = h('div', { class: 'explain', role: 'tooltip' }, text);
    document.body.append(tip);
    const at = mark.getBoundingClientRect();
    const box = tip.getBoundingClientRect();
    // Above the mark and centred on it, kept inside the window; below it where there is no room above.
    tip.style.left = `${Math.min(Math.max(8, at.left + at.width / 2 - box.width / 2), innerWidth - box.width - 8)}px`;
    tip.style.top = `${at.top - box.height - 8 >= 8 ? at.top - box.height - 8 : at.bottom + 8}px`;
    addEventListener('scroll', hideTip, { once: true, passive: true });
  };
  for (const name of ['mouseenter', 'focus']) mark.addEventListener(name, show);
  for (const name of ['mouseleave', 'blur']) mark.addEventListener(name, hideTip);
  return mark;
}

/**
 * The numbers a proposal can change, as they stand now. A proposal halves one or raises
 * it by half; where proposals have moved one, its cell says by how much.
 */
function parameters(s) {
  hideTip(); // the cells are made anew, and an explanation would be left behind without its mark
  const cards = {
    rent: [hashes(s.rent.perBlock), s.rent.perByte ? 'each stored byte, each block' : 'each account, each block'],
    fee: [hashes(s.minimums.feePerByte), 'each byte of a transaction'],
    backing: [coin(s.minimums.backing, 'hashes', exaShort(s.minimums.backing, true)), 'to enter a proposal'],
    lead: [ago(s.governance.leadSeconds), `in the lead · ${plural(s.governance.leadPeriod, 'block time')}`],
    window: [ago(s.governance.windowSeconds), `of one outcome leading · ${plural(s.governance.stabilityWindow, 'block time')}`],
    miners: [`${s.feeSplit.miners} : ${s.feeSplit.buyback}`, 'miners to buyback'],
    stash: [stash(s.stashPerDay), 'per day on the governance clock'],
    blocktime: [`${full(s.nextBlock.blockTime)} s`, 'between blocks'],
    blocksize: [`${full(s.nextBlock.maxBytes)} bytes`, 'a block at most'],
    candidates: [full(s.governance.maxCandidates), 'proposals competing at once'],
  };
  return h(
    'div',
    { class: 'params' },
    Object.entries(cards).map(([name, [value, note]]) => {
      const { up, halve } = s.steps[name];
      const moved = up || halve ? ` · ×${Number((1.5 ** up / 2 ** halve).toPrecision(4))} by proposals` : '';
      return h('div', { class: 'param' }, h('div', { class: 'label' }, h('span', null, PARAMETERS[name]), help(MEANINGS[name])), h('div', { class: 'now' }, value), h('div', { class: 'note' }, note + moved));
    }),
  );
}
const message = (kind, ...content) => h('div', { class: `message ${kind}` }, ...content);
const banner = (title, ...extra) => h('section', { class: 'banner' }, h('div', { class: 'inner' }, h('h1', null, title), extra));
const label = (text) => h('div', { class: 'label' }, text);

/** Text with a Copy button beside it, and after that any other buttons that belong to the same thing. */
function copyBox(text, tall = false, ...others) {
  const shown = h('span', null, text);
  const button = h('button', { class: 'small', type: 'button' }, icon('copy'), 'Copy');
  button.addEventListener('click', async () => {
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      // A page on plain http is given no clipboard. The older way still works there:
      // select the text and have the page copy what is selected.
      const range = document.createRange();
      range.selectNodeContents(shown);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      try {
        copied = document.execCommand('copy');
      } catch {
        // Not that either. The text stays selected, to be copied by hand.
      }
      if (copied) getSelection().removeAllRanges();
    }
    fill(button, icon('check'), copied ? 'Copied' : 'Selected');
    setTimeout(() => fill(button, icon('copy'), 'Copy'), 1500);
  });
  // With more than one button they stay together, and on a narrow screen go below the text.
  if (others.length) return h('div', { class: `copybox wraps${tall ? ' tall' : ''}` }, shown, h('div', { class: 'buttons' }, button, others));
  return h('div', { class: `copybox${tall ? ' tall' : ''}` }, shown, button);
}

// ---------------------------------------------------------------------------
// The wallet: an address that is watched. The site holds no key.

function loadWallet() {
  try {
    // A key an earlier version of this page kept here opens nothing on this chain. It is not left lying in the browser.
    localStorage.removeItem(STORE_OLD_KEY);
    const watch = localStorage.getItem(STORE_WATCH);
    if (watch) app.watch = encodeAddress(decodeAddress(watch));
  } catch {
    // Nothing stored that can be used.
  }
}

/** Changes which address is watched, or stops watching. */
function setWallet({ watch = null } = {}) {
  app.watch = watch;
  try {
    if (watch) localStorage.setItem(STORE_WATCH, watch);
    else localStorage.removeItem(STORE_WATCH);
  } catch {
    // Storage is off (a private window): the address is watched until the page is closed.
  }
}

const me = () => app.watch;
// The saved wallet always exports the signer bundled with this build.
const signer = standalone ? URL.createObjectURL(new Blob([
  Uint8Array.from(atob(document.getElementById('signer').content.textContent), (c) => c.charCodeAt(0)),
], { type: 'text/html' })) : 'cold.html';
/* site-only */
function saveAppLink(watching = false) {
  return h('a', { class: watching ? 'button small stash' : 'button small', href: 'light.html', download: 'light.html',
    title: 'Save the light wallet without your address or settings. It still connects to nodes for live data.' },
    icon('download'), 'Save app locally');
}
/* end site-only */

function walletLinks(view) {
  const button = view === 'setup' ? 'button' : 'button small';
  const cold = h('a', { class: button + ' hash', href: signer, download: 'hashstash-cold-wallet.html' }, icon('download'), 'Download cold wallet');
  /* site-only */
  if (!standalone) {
    const watching = view === 'watch';
    return h('div', { class: watching ? 'row cold-links wallet-downloads' : 'row cold-links' },
      watching && saveAppLink(true),
      cold,
      h('a', { class: button, href: signer, target: '_blank', rel: 'noopener noreferrer' }, 'Open signer in browser', icon('send')));
  }
  /* end site-only */
  return h('div', { class: 'row cold-links' }, cold);
}

function walletHint() {
  /* site-only */
  if (!standalone) return h('p', { class: 'hint' },
    'For cold storage, ', h('a', { href: 'verify.html', target: '_blank', rel: 'noopener noreferrer' }, 'verify the download'),
    ' and open it on a dedicated computer that never goes online. Signing online is riskier. Use a separate passphrase and keep amounts small.');
  /* end site-only */
  return h('p', { class: 'hint' }, 'Transfer the cold wallet to a dedicated computer that never goes online. Check the file against the signed checksums before opening it. Only bring your public address and signed replies back here.');
}

/**
 * Asks for a signature made somewhere else: shows the request for the wallet, takes
 * the signed transaction back and broadcasts it. Resolves like a transaction sent from here.
 */
function signElsewhere(request, order, submit) {
  return new Promise((resolve, reject) => {
    const note = h('div', { role: 'status' });
    const answer = h('textarea', { class: 'mono', rows: 4, 'aria-label': 'Signed transaction', placeholder: 'Paste hashstash:signed:…', spellcheck: 'false', autocomplete: 'off' });
    const broadcast = h('button', { class: 'hash', type: 'button', disabled: true }, 'Broadcast');
    const dialog = h('dialog', { class: 'sheet', 'aria-labelledby': 'sign-title' });
    const cancel = h('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel');
    const file = h('input', { type: 'file', accept: '.txt,text/plain', hidden: true });
    const open = h('button', { class: 'small', type: 'button', onclick: () => file.click() }, 'Open signed reply');
    const save = h('button', { class: 'small', type: 'button' }, 'Save request');
    let done = false;
    save.addEventListener('click', () => {
      try {
        saveHandoffFile(request, 'request');
      } catch (e) {
        fill(note, message('error', e.message));
      }
    });
    answer.addEventListener('input', () => {
      fill(note);
      broadcast.disabled = !answer.value.trim();
    });
    file.addEventListener('change', async () => {
      const selected = file.files[0];
      if (!selected) return;
      file.value = ''; // Allow another attempt with the same file.
      open.disabled = answer.disabled = broadcast.disabled = true;
      answer.value = '';
      fill(note, 'Checking signed reply…');
      try {
        const text = await readHandoffFile(selected, 'signed');
        readAnswer(text, request);
        answer.value = text;
        fill(note, message('ok', 'Signature verified. This reply matches your request.'));
        broadcast.disabled = false;
      } catch (e) {
        fill(note, message('error', sentence(e.message)));
      } finally {
        open.disabled = answer.disabled = false;
      }
    });
    dialog.addEventListener('cancel', (event) => {
      if (cancel.disabled) event.preventDefault(); // Escape cannot cancel a submission already in progress.
    });
    broadcast.addEventListener('click', async () => {
      cancel.disabled = open.disabled = save.disabled = answer.disabled = broadcast.disabled = true;
      fill(note, 'Checking transaction…');
      try {
        const receipt = await submit(answer.value);
        done = true;
        dialog.close();
        resolve(receipt);
      } catch (e) {
        fill(note, message('error', sentence(e.message)));
        cancel.disabled = open.disabled = save.disabled = answer.disabled = broadcast.disabled = false;
      }
    });
    dialog.append(
      h(
        'div',
        { class: 'stack' },
        h('h2', { id: 'sign-title', tabindex: '-1', autofocus: true }, 'Sign in your wallet'),
        h('p', { class: 'muted small' }, 'Keep this window open. Copy the request into your wallet, review it and sign. Paste the signed reply below. For cold storage, use the request and reply files with your air-gapped computer.'),
        walletLinks('sign'),
        order && h('p', { class: 'muted small' }, 'Use the latest wallet. Check the price, full order amount and fee before signing.'),
        h('div', { class: 'stack tight' }, label('1 · Request'), copyBox(request, true, save)),
        h('div', { class: 'stack tight' }, h('div', { class: 'row spread' }, label('2 · Signed transaction'), open), file, answer),
        note,
        h('div', { class: 'row' }, broadcast, cancel),
      ),
    );
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (!done) reject(new Error('Not signed'));
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

// Review the very same request that will go to the wallet. Keep the
// memo in its own bounded area, separate from the wallet's instructions.
function confirmReview(request, cost, minimums) {
  const { tx, terms } = request;
  const { does, memo, facts: details } = describeRequest(request);
  const title = { transfer: 'Transfer', bid: 'Bid', offer: 'Offer', propose: 'Proposal', back: 'Backing', buyback: 'Buyback payment', setmemo: 'Account memo' }[tx.type];
  const eh = (value) => `${exa(value)} EH`;
  return new Promise((resolve, reject) => {
    const dialog = h('dialog', { class: 'sheet review', 'aria-labelledby': 'review-title' });
    const next = h('button', { type: 'button', class: 'hash', onclick: () => dialog.close('continue') }, 'Continue to signing');
    dialog.append(h('div', { class: 'stack' },
      h('div', { class: 'stack tight' }, label('Review before signing'), h('h2', { id: 'review-title', tabindex: '-1', autofocus: true }, title)),
      h('div', { class: 'review-lines stack tight' }, does.map((line) => h('p', null, line))),
      memo !== null && h('pre', { class: 'review-memo' }, memo),
      facts([
        ['From', h('span', { class: 'mono' }, request.from)],
        ['Network fee', eh(tx.fee)],
        terms && ['Newly locked', tx.type === 'bid' ? eh(cost.lock.hashes) : `${exa(cost.lock.stash)} stash`],
        tx.type === 'propose' && ['Minimum backing', eh(minimums.backing)],
        cost.backing > 0n && ['Backing locked', eh(cost.backing)],
        ['Total debit', h('strong', { class: 'hash' }, eh(cost.total), cost.lock.stash > 0n ? ` + ${exa(cost.lock.stash)} stash` : '')],
        ['Available after', [eh(cost.remaining), terms && ` · ${exa(cost.remainingStash)} stash`]],
      ]),
      h('div', { class: 'stack tight' },
        cost.self && message('warn', 'This is your own address. The amount returns to you and you pay the fee.'),
        terms && message('warn', 'Orders cannot be cancelled. Funds stay locked until the proposal is decided.'),
        (tx.type === 'propose' || tx.type === 'back') && message('warn', 'Backing goes to the buyback if this proposal is selected. Otherwise it returns to you.'),
        tx.type === 'buyback' && message('warn', 'Payments into the buyback cannot be withdrawn.'),
        h('p', { class: 'muted small' }, 'Balances are estimates for the next block. Check the details again in your wallet before signing.'),
        h('details', null, h('summary', null, 'Transaction details'), facts(details.slice(2))),
      ),
      h('div', { class: 'row' }, next, h('button', { type: 'button', onclick: () => dialog.close() }, 'Back')),
    ));
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (dialog.returnValue === 'continue') resolve();
      else reject(new Error('Not signed'));
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

/** Prepare a request from the current account, then recheck it when its signature comes back. */
async function send(fields) {
  const address = me();
  const mounted = app.mounted;
  const stillHere = () => {
    if (mounted !== app.mounted || address !== me()) throw new Error('The page or address changed. Start a new request');
  };
  if (!address) throw new Error('Open a wallet first');
  const current = () => client.signing(address, fields);
  const { status, account, proposalHex } = await current();
  if (!account.exists) throw new Error('Receive hashes at this address before sending');
  const tx = { ...fields, nonce: account.nextNonce, born: account.born };
  const size = txSize(tx);
  if (size > status.nextBlock.maxTxBytes) throw new Error(tx.type === 'propose'
    ? 'This proposal is too large for a block. Use fewer payments or a shorter memo'
    : 'This transaction is too large for a block. Try a shorter memo');
  const fee = fields.fee ?? BigInt(status.minimums.feePerByte) * BigInt(size);
  const order = tx.type === 'bid' || tx.type === 'offer';
  const text = makeRequest({ ...tx, fee }, address, status.chainId, proposalHex);
  const request = readRequest(text);
  const cost = reviewCost(request, account, status, size);
  stillHere();
  await confirmReview(request, cost, status.minimums);
  stillHere();
  const submit = async (answer) => {
    const hex = readAnswer(answer, text);
    const { snapshot, status: latest, account: wallet } = await current();
    const check = reviewCost(request, wallet, latest, size);
    if (check.total !== cost.total || check.lock.stash !== cost.lock.stash) throw new Error('Your locked funds changed. Review a new request');
    stillHere();
    const { id } = await snapshot.broadcast(hex);
    return { id, fee };
  };
  return signElsewhere(text, order, submit);
}

/** Send actions return a link to the receipt even if a block replaces this form during broadcast. */
function actionForm({ fields, label: text, kind = '', run }) {
  const note = h('div', { role: 'status' });
  const button = h('button', { class: kind, type: 'submit' }, text);
  const form = h('form', null, fields, h('div', { class: 'row' }, button), note);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    button.disabled = true;
    fill(note);
    try {
      fill(note, message('ok', await run(form)));
      tick(true);
    } catch (e) {
      fill(note, e.message === 'Not signed' ? null : message('error', sentence(e.message)));
    }
    button.disabled = false;
  });
  return form;
}

function sent({ id }) {
  location.hash = `#/tx/${id}`;
  return h('a', { href: `#/tx/${id}` }, 'Submitted · View transaction');
}
const field = (name, input, hint) => h('label', null, name, input, hint ? h('span', { class: 'hint' }, hint) : null);
const amountInput = (name, placeholder = '') => h('input', { name, required: true, autocomplete: 'off', inputmode: 'decimal', placeholder });
const needWallet = () => h('div', { class: 'row' }, h('a', { class: 'button hash', href: '#/wallet' }, 'Open a wallet'));

// ---------------------------------------------------------------------------
// Home

/* site-only */
// Keep the video and captions off the network until the visitor presses play.
function videoLink(name, title, duration) {
  return h('button', { class: 'intro-link', type: 'button', 'aria-haspopup': 'dialog', onclick: () => playVideo(name, title) },
    icon('play'), title, h('span', { class: 'mono muted' }, duration));
}

function playVideo(name, title) {
  const player = h('video', { controls: true, playsinline: true, src: name + '.mp4', 'aria-label': title },
    h('track', { kind: 'captions', srclang: 'en', label: 'English', src: name + '.vtt' }));
  const dialog = h('dialog', { class: 'sheet intro', 'aria-label': title },
    h('div', { class: 'row spread' }, h('strong', null, title),
      h('button', { type: 'button', class: 'small', 'aria-label': 'Close video', onclick: () => dialog.close() }, icon('close'))),
    player);
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => {
    player.pause();
    player.removeAttribute('src');
    player.load();
    dialog.remove();
  });
  player.addEventListener('error', () => {
    player.replaceWith(h('p', { role: 'alert' }, 'Video unavailable on this node. ',
      h('a', { href: 'https://hashstash.org/' + name + '.mp4', target: '_blank', rel: 'noopener noreferrer' }, 'Watch on the public site')));
  });
  document.body.append(dialog);
  dialog.showModal();
  player.play().catch(() => {}); // The browser may require a tap on the native controls.
}
/* end site-only */

function homeView(root) {
  const stats = h('div', { class: 'grid stats', id: 'buyback' }, skeleton('Loading network totals', 4));
  const markets = h('div', { class: 'stack overview-markets' }, skeleton('Loading proposals'));
  const blocks = h('div', { class: 'recent-blocks' }, skeleton('Loading blocks', 4));
  const link = (text, route) => h('a', { class: 'inline-link', href: '#/' + route }, text, icon('right'));
  root.append(h('div', { class: 'stack landing' },
    h('h1', { class: 'sr-only' }, 'Network overview'),
    /* site-only */
    videoLink('intro', 'What is Hashstash?', '2:34'),
    /* end site-only */
    stats,
    h('div', { class: 'overview-columns' },
      markets,
      h('section', { class: 'stack' },
        h('div', { class: 'row spread' }, h('h2', null, 'Latest blocks'), link('Explorer', 'explorer')),
        blocks))));
  let tip;
  return {
    async refresh(alive) {
      const s = app.status;
      if (tip === s.tip) return;
      const g = s.governance;
      const [recent, open] = await Promise.all([
        api('blocks?limit=8'), g.underConsideration != null ? api('proposals?status=open') : [],
      ]);
      if (!alive()) return;
      fill(stats,
        stat('Circulating hashes', hashes(s.hashes.circulating)),
        stat('Stash supply', stash(s.stash.supply)),
        stat('Pending issuance', stash(s.pendingStash)),
        stat('Next buyback', hashes(s.buyback)));
      const p = open[0];
      if (p) {
        fill(markets,
          h('div', { class: 'row spread' }, h('h2', null, 'Proposal #' + p.id), link('Trade', 'governance')),
          proposalTerms(p),
          ['mint', 'nonmint'].map((side) => {
            const totals = marketTotals(p, side);
            return h('div', { class: 'stack tight' },
              h('div', { class: 'row spread' }, h('strong', { class: side }, marketTitle(side)), marketReadout(totals)),
              governanceProgress(marketTitle(side) + ' coverage', side, marketPercent(totals)));
          }),
          h('div', { class: 'row spread' }, h('strong', null, leadTitle(p.leader)), h('span', null, governanceTime(p.locksInAfter) + ' remaining')));
      } else {
        fill(markets, h('div', { class: 'row spread' },
          g.leader ? h('div', { class: 'row' }, proposalLink(g.leader.proposal), h('span', null, hashes(g.leader.backing), ' backing'))
            : h('span', { class: 'muted' }, g.competing ? plural(g.competing, 'proposal') : 'No active proposals'),
          link(g.competing ? 'View proposals' : 'Governance', 'governance')));
      }
      fill(blocks, recent.length ? h('table', { 'aria-label': 'Latest blocks' },
        h('thead', null, h('tr', null, ['Height', 'Tx', 'Reward', 'UTC'].map((title) => h('th', { scope: 'col' }, title)))),
        h('tbody', null, recent.map((b) => h('tr', null,
          h('td', null, h('a', { href: '#/block/' + b.height }, full(b.height))),
          h('td', null, full(b.transactions)),
          h('td', null, amount(b.reward, 'hashes')),
          h('td', { title: when(b.time) }, when(b.time).slice(11, 19))))))
        : h('p', { class: 'muted' }, 'Waiting for the first block'));
      tip = s.tip;
    },
  };
}

// ---------------------------------------------------------------------------
// Explorer

// The two markets by the names people read: what each means for the proposal. The API
// and the chain's code keep the mechanism's own names for them, mint and non-mint.
const marketName = (auction) => (auction === 'mint' ? 'Pass' : 'Fail');

/**
 * A memo is bytes of its sender's choosing. If they read as words, the words; otherwise
 * the hex. `line` is the memo in one line: a long one cut short with its length, a new
 * line in it shown as a space. `whole` is all of it as it is, where the line is not: null
 * where the line says everything, and where only the start of the memo is here (`total`
 * is how many bytes it has in all, where a list gave only its start).
 */
function memoRead(hex, total) {
  const bytes = fromHex(hex);
  const length = Math.max(Number(total ?? 0), bytes.length);
  const part = length > bytes.length; // only its start is here
  // Cut by whole characters: one that takes two places in a string is never cut in half.
  const cut = (text, most, quote) => {
    const characters = Array.from(text.slice(0, 2 * most + 1));
    return `${quote}${characters.slice(0, most).join('')}${part || characters.length > most ? '…' : ''}${quote} (${full(length)} bytes)`;
  };
  // Where only the start is here, it may stop in the middle of a character: read up to that character.
  const words = memoWords(part ? bytes.subarray(0, bytes.length - cutCharacter(bytes)) : bytes);
  if (words !== null) {
    const flat = words.replace(/\n+/g, ' ');
    if (!part && flat === words && words.length <= 240 && Array.from(words).length <= 120) return { line: `"${words}"`, whole: null };
    return { line: cut(flat, 120, '"'), whole: part ? null : words };
  }
  if (!part && hex.length <= 64) return { line: hex, whole: null };
  return { line: cut(hex, 64, ''), whole: part ? null : hex };
}

/** A memo on the page: in one line, and where that is not all of it, to be opened and read whole. */
function memoView(hex, total) {
  const { line, whole } = memoRead(hex, total);
  if (whole === null) return h('code', { class: 'memo' }, line);
  return h('details', { class: 'memo' }, h('summary', null, h('code', null, line)), h('pre', null, whole));
}

const txLink = (id) => h('a', { class: 'mono', href: `#/tx/${id}`, title: id }, short(id));
const txTypes = { transfer: 'Transfer', bid: 'Buy order', offer: 'Sell order', propose: 'Proposal', back: 'Backing', buyback: 'Buyback payment', setmemo: 'Account memo' };
const txBadge = (item) => h('span', { class: `pill ${item.status === 'confirmed' ? 'stash' : item.status === 'pending' ? 'hash' : ''}` },
  item.status === 'confirmed' ? 'Confirmed' : item.status === 'pending' ? 'Pending' : 'Unknown');
const indexRange = (data) => data.fromHeight === null ? 'No blocks indexed yet.' : `Indexed from block ${full(data.fromHeight)} through ${full(data.tipHeight)}.`;

function activityList(data) {
  const { address, items } = data;
  return [
    items.length ? h('div', null, items.map((item) => {
      const { tx } = item;
      const incoming = tx.from !== address;
      const self = tx.to === address && !incoming;
      const transfer = tx.type === 'transfer';
      const title = transfer && !self ? (incoming ? 'Incoming' : 'Outgoing') : txTypes[tx.type];
      const other = transfer ? (self ? 'Own address' : short(incoming ? tx.from : tx.to)) : tx.proposal ? `Proposal ${tx.proposal}` : short(item.id);
      const value = tx.type === 'setmemo' ? (tx.memoBytes ? plural(tx.memoBytes, 'byte') : 'Cleared')
        : tx.stash !== undefined ? stash(tx.stash) : hashes(tx.amount ?? tx.backing);
      const state = item.status === 'pending' ? 'Awaiting inclusion' : `Block ${full(item.height)} · ${plural(item.confirmations, 'confirmation')}`;
      const symbol = transfer && !self ? incoming ? 'receive' : 'send' : tx.stash !== undefined ? 'buy' : 'governance';
      return h('a', { class: 'activity-item', href: `#/tx/${item.id}` },
        h('div', { class: 'activity-who' }, h('span', { class: 'action-symbol ' + symbol }, icon(symbol)),
          h('div', null, h('strong', null, title), h('div', { class: 'muted mono' }, other))),
        h('div', { class: 'activity-amount' }, value),
        h('div', { class: 'activity-state' }, txBadge(item), h('div', { class: 'muted small' }, state)),
        h('span', { class: 'chevron', 'aria-hidden': 'true' }, icon('next')));
    })) : h('p', null, 'No recent transactions for this address.'),
    h('p', { class: 'muted small' }, 'Signed transactions and direct transfers only. ', indexRange(data), data.more ? ` Showing the latest ${items.length}.` : ''),
  ];
}

function transactionView(root, id) {
  const status = h('div', { role: 'status', class: 'row' }, skeleton('Checking transaction'));
  const body = h('div', { class: 'stack tight' });
  root.append(h('div', { class: 'stack' },
    banner('Transaction'),
    h('section', { class: 'card stack' }, status, label('Transaction ID'), copyBox(id), body),
    h('div', { class: 'row' }, me() && h('a', { class: 'button', href: '#/wallet/activity' }, 'Wallet activity'), h('a', { class: 'button', href: '#/explorer' }, 'Explorer')),
  ));
  let lastState = '';
  return {
    poll: true,
    async refresh(alive) {
      const data = await api(`tx/${id}`);
      if (!alive()) return;
      const { tx, height, time, confirmations } = data;
      const state = [data.status, data.blockHash, confirmations, data.fromHeight, data.tipHeight].join('.');
      if (lastState === state) return;
      lastState = state;
      fill(status, txBadge(data), data.status === 'pending' ? 'Submitted to this node. Waiting for a block.' :
        data.status === 'confirmed' ? [blockLink(height), ` · ${plural(confirmations, 'confirmation')}`] : 'No match in the queue or recent blocks.');
      if (!tx) {
        fill(body, message('warn', 'This transaction may have left the queue or be outside this node’s history. Check the ID and the original block before sending again. ', indexRange(data)));
        return;
      }
      fill(body, facts([
        ['Type', txTypes[tx.type]],
        ['From', addressLink(tx.from, true)],
        tx.to && ['To', addressLink(tx.to, true)],
        tx.proposal && ['Proposal', proposalLink(tx.proposal)],
        tx.auction && ['Market', marketName(tx.auction)],
        tx.amount !== undefined && ['Amount', `${exa(tx.amount)} EH`],
        tx.stash !== undefined && ['Order', `${exa(tx.stash)} stash`],
        tx.backing !== undefined && ['Backing', `${exa(tx.backing)} EH`],
        tx.raise !== undefined && ['If passed', `${exa(tx.raise)} EH for ${exa(tx.mint)} extra stash`],
        ['Network fee', `${exa(tx.fee)} EH`],
        time && ['Included', when(time)],
        tx.memo ? ['Memo', memoView(tx.memo, tx.memoBytes)] : tx.type === 'setmemo' && ['Memo', 'Cleared'],
      ]));
    },
  };
}

function txLine(tx) {
  const from = addressLink(tx.from);
  let what;
  if (tx.type === 'transfer') what = [from, ' sent ', hashes(tx.amount), ' to ', addressLink(tx.to)];
  else if (tx.type === 'setmemo') what = [from, tx.memo ? ' set their account memo' : ' cleared their account memo'];
  else if (tx.type === 'buyback') what = [from, ' paid ', hashes(tx.amount), ' into the buyback'];
  else if (tx.type === 'propose') what = [from, ' proposed raising ', hashes(tx.raise), ' by minting an extra ', stash(tx.mint), ', backed with ', hashes(tx.backing)];
  else if (tx.type === 'back') what = [from, ' backed ', proposalLink(tx.proposal), ' with ', hashes(tx.amount)];
  else if (tx.type === 'bid') what = [from, ' bid for ', stash(tx.stash), ` in ${marketName(tx.auction)}, `, proposalLink(tx.proposal)];
  else what = [from, ' offered ', stash(tx.stash), ` in ${marketName(tx.auction)}, `, proposalLink(tx.proposal)];
  // Any kind of transaction can carry a memo.
  if (tx.memo) what.push(' · ', memoView(tx.memo, tx.memoBytes));
  return h('div', { class: 'txline' }, h('div', null, what), h('div', { class: 'muted mono' }, `fee ${exaShort(tx.fee)} EH · ${full(tx.size)} bytes · `, txLink(tx.id)));
}

function explorerView(root) {
  let before = null;
  let lowest = 0;
  const search = h('input', { name: 'q', placeholder: 'Block, tx ID or address', 'aria-label': 'Block, transaction ID or address', autocomplete: 'off', spellcheck: 'false', required: true });
  const searchNote = h('div', { class: 'hs-search-message', role: 'alert' });
  const body = h('tbody');
  const waiting = h('div');
  const form = h('form', { class: 'hs-search', role: 'search' }, search, h('button', { type: 'submit', class: 'stash' }, 'Find'));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const q = search.value.trim();
    fill(searchNote);
    if (/^[0-9a-fA-F]{64}$/.test(q)) {
      // A block hash and a transaction ID look alike. Prefer a known transaction,
      // then a known block. Keep unmatched IDs trackable on the receipt page.
      const id = q.toLowerCase();
      try {
        const receipt = await api(`tx/${id}`);
        let target = `#/tx/${id}`;
        if (receipt.status === 'unknown') {
          try {
            await api(`block/${id}`);
            target = `#/block/${id}`;
          } catch (e) {
            if (e.status !== 404) throw e;
          }
        }
        if (form.isConnected && search.value.trim() === q) location.hash = target;
      } catch (e) {
        fill(searchNote, message('error', sentence(e.message)));
      }
    } else if (/^\d{1,15}$/.test(q)) location.hash = `#/block/${q}`;
    else {
      try {
        location.hash = `#/account/${encodeAddress(decodeAddress(q))}`;
      } catch {
        fill(searchNote, message('error', 'Enter a block number, block hash, transaction ID or address.'));
      }
    }
  });
  const helpers = { h, fill, full, when, since, rate, difficultyText, help };
  const stream = blockStream(helpers);
  const charts = trendCharts(helpers);
  const numbers = h('div');
  const parametersBox = h('details', { class: 'hs-parameters card' },
    h('summary', null, 'Chain parameters'), numbers,
    h('p', { class: 'muted small' }, 'A proposal can halve any of these or raise it by half.'));
  const range = h('span', { class: 'hs-bounds' });
  const previous = [];
  const page = (direction) => {
    if (direction === 0) {
      before = null;
      previous.length = 0;
    } else if (direction < 0) {
      previous.push(before);
      before = lowest;
    } else before = previous.pop() ?? null;
    older.disabled = newer.disabled = true;
    refreshView();
  };
  const older = h('button', { type: 'button', class: 'small', onclick: () => page(-1), disabled: true }, 'Older');
  const newer = h('button', { type: 'button', class: 'small', onclick: () => page(1), disabled: true }, 'Newer');
  const newest = h('button', { type: 'button', class: 'small', onclick: () => page(0), disabled: true }, 'Newest');
  const columns = ['Block', 'Found', 'Miner', 'Txs', 'Reward', 'Miner fees', 'Difficulty', 'Details'];
  const head = h('thead', null, h('tr', null, columns.map((name, i) =>
    h('th', { scope: 'col', class: i >= 3 ? 'num' : '' }, name))));
  const queue = h('summary');
  const loading = skeleton('Loading block history', 3);
  const content = h('div', { class: 'hs-monitor stack', hidden: true },
    stream.element, charts.element,
    h('section', { class: 'card flat hs-ledger' },
      h('div', { class: 'hs-section-head' }, h('h2', null, 'Blocks'), range,
        h('div', { class: 'hs-page-actions' }, newest, newer, older)),
      h('div', { class: 'scroll' }, h('table', { class: 'hs-blocks', 'aria-label': 'Blocks on the active chain' }, head, body))),
    h('details', { class: 'card hs-queue' }, queue, waiting), parametersBox);
  root.append(h('div', { class: 'stack hs-explorer' }, banner('Explorer', form), searchNote, loading, content));

  // Keep open details and focused links in place while new blocks arrive.
  let rows = new Map();
  function blockRow(b) {
    const detailsId = `block-details-${b.height}`;
    const age = h('td', { title: when(b.time) });
    const detail = h('tr', { class: 'hs-expanded', id: detailsId, hidden: true },
      h('td', { colspan: columns.length },
        facts([
          ['Block hash', h('span', { class: 'mono' }, b.hash)],
          ['Found', when(b.time)],
          b.miner && ['Miner', addressLink(b.miner, true)],
          b.height > 0 && ['Reward', `${exa(b.reward)} EH`],
          b.height > 0 && ['Miner fees', `${exa(b.fees)} EH`],
          b.height > 0 && ['Difficulty', String(b.difficulty)],
          b.height > 0 && ['Expected work', `${full(b.expectedHashes)} hashes`],
        ])));
    const toggle = h('button', { type: 'button', class: 'small hs-details', 'aria-label': `Details for block ${full(b.height)}`,
      'aria-expanded': 'false', 'aria-controls': detailsId }, icon('next'));
    toggle.addEventListener('click', () => {
      detail.hidden = !detail.hidden;
      toggle.setAttribute('aria-expanded', String(!detail.hidden));
    });
    const reward = h('td', { class: 'num' });
    const fees = h('td', { class: 'num' });
    const main = h('tr', { class: 'hs-summary' },
      h('td', null, h('a', { href: `#/block/${b.height}` }, `#${full(b.height)}`)), age,
      h('td', null, b.miner ? addressLink(b.miner) : '—'),
      h('td', { class: 'num' }, full(b.transactions)),
      reward, fees,
      h('td', { class: 'num', title: String(b.difficulty) }, b.height ? difficultyText(b.difficulty) : '—'),
      h('td', { class: 'num' }, toggle));
    return { main, detail, age, reward, fees };
  }

  function updateTable(blocks) {
    const next = new Map();
    const rewards = lineUp(blocks.map((b) => exaShort(b.reward)));
    const fees = lineUp(blocks.map((b) => exaShort(b.fees)));
    for (const [i, b] of blocks.entries()) {
      const row = rows.get(b.hash) ?? blockRow(b);
      if (row.rewardText !== rewards[i]) {
        row.rewardText = rewards[i];
        fill(row.reward, coin(b.reward, 'hashes', rewards[i]));
      }
      if (row.feesText !== fees[i]) {
        row.feesText = fees[i];
        fill(row.fees, coin(b.fees, 'hashes', fees[i]));
      }
      row.age.textContent = b.height ? since(b.time) : 'Genesis';
      next.set(b.hash, row);
    }
    for (const [id, row] of rows) if (!next.has(id)) {
      row.main.remove();
      row.detail.remove();
    }
    let anchor = body.firstElementChild;
    for (const row of next.values()) {
      if (row.main === anchor) anchor = row.detail.nextElementSibling;
      else {
        body.insertBefore(row.main, anchor);
        body.insertBefore(row.detail, anchor);
      }
    }
    rows = next;
    lowest = blocks.at(-1)?.height ?? 0;
    range.textContent = blocks.length ? `#${full(blocks[0].height)} – #${full(lowest)}` : 'No blocks in this range';
    older.disabled = lowest <= 0;
    newer.disabled = previous.length === 0;
    newest.disabled = before === null;
  }

  let latest, historical, lastPage, tip, queueAt, numbersFor;
  let queueLimit = 20;
  function showQueue(pool) {
    fill(queue, `Waiting for a block · ${full(pool.length)}`);
    const more = h('button', { type: 'button', class: 'small', onclick: () => {
      queueLimit += 20;
      showQueue(pool);
    } }, 'Show more');
    fill(waiting, pool.length ? [pool.slice(0, queueLimit).map(txLine), pool.length > queueLimit && more]
      : h('p', { class: 'muted small' }, 'No transactions are waiting.'));
  }

  async function refresh(alive) {
    const s = app.status;
    const changed = !latest || tip !== s.tip;
    const queueKey = `${s.tip}:${s.mempool}`;
    const [recent, past, pool] = await Promise.all([
      changed ? api('blocks?limit=100') : latest,
      before !== null && (changed || lastPage !== before) ? api(`blocks?limit=25&before=${before}`) : historical,
      queueAt !== queueKey ? api('mempool') : null,
    ]);
    if (!alive()) return;
    latest = recent;
    historical = past;
    lastPage = before;
    tip = recent[0]?.hash;
    loading.remove();
    content.hidden = false;
    stream.update(recent);
    if (changed) charts.update(networkHistory(recent));
    updateTable(before === null ? recent.slice(0, 25) : past);
    if (pool) {
      showQueue(pool);
      queueAt = queueKey;
    }
    const made = JSON.stringify([s.rent.perBlock, s.rent.perByte, s.minimums, s.governance.leadPeriod, s.governance.stabilityWindow, s.governance.maxCandidates, s.feeSplit, s.stashPerDay, s.nextBlock.blockTime, s.nextBlock.maxBytes, s.steps], (_, x) => typeof x === 'bigint' ? x.toString() : x);
    if (made !== numbersFor) {
      numbersFor = made;
      fill(numbers, parameters(s));
    }
  }
  return { refresh, poll: true };
}

function blockView(root, which) {
  const nav = h('div', { class: 'row' });
  const box = h('div', { class: 'stack' }, skeleton('Loading block', 3));
  const count = h('span', { class: 'hs-bounds' });
  let displayed;
  root.append(box);
  return {
    async refresh(alive) {
      let b;
      try {
        b = await api(`block/${which}`);
      } catch (e) {
        if (alive()) {
          displayed = undefined;
          fill(box, banner('Block'), message('error', sentence(e.message)), h('a', { href: '#/explorer' }, 'Back to explorer'));
        }
        return;
      }
      if (!alive()) return;
      fill(nav, h('a', { class: 'button small', href: '#/explorer' }, 'Explorer'),
        b.height > 0 && h('a', { class: 'button small', href: `#/block/${b.height - 1}` }, 'Previous'),
        b.height < app.status.height && h('a', { class: 'button small', href: `#/block/${b.height + 1}` }, 'Next'));
      count.textContent = b.height ? plural(Math.max(1, app.status.height - b.height + 1), 'confirmation') : 'Genesis';
      if (displayed === b.hash) return;
      displayed = b.hash;
      const txs = h('div', { class: 'card flat' });
      let loaded = 0;
      const more = h('button', { class: 'small hs-more', type: 'button', onclick: showMore }, 'Show more transactions');
      function showMore() {
        more.remove();
        const next = b.txs.slice(loaded, loaded + 25);
        for (const tx of next) txs.append(txLine(tx));
        loaded += next.length;
        if (loaded < b.txs.length) txs.append(more);
      }
      showMore();
      fill(box,
        banner(`Block ${full(b.height)}`, nav),
        h('section', { class: 'card stack' },
          h('div', { class: 'hs-section-head' }, h('h2', null, 'Block details'), count),
          facts([
            ['Hash', copyBox(b.hash)],
            ['Found', b.height ? when(b.time) : 'Start of the chain'],
            b.miner && ['Miner', addressLink(b.miner, true)],
            b.height > 0 && ['Difficulty', String(b.difficulty)],
            b.height > 0 && ['Expected work', `${full(b.expectedHashes)} hashes`],
            b.height > 0 && ['Reward', hashes(b.reward)],
            b.height > 0 && ['Miner fees', hashes(b.fees)],
            b.height > 0 && ['Rent', [hashes(b.rent), b.rentPerByte ? ' per byte' : ' per account', b.accountsDeleted ? ` · ${plural(b.accountsDeleted, 'account')} deleted` : '']],
            b.stateRoot && ['Ledger root', copyBox(b.stateRoot)],
          ])),
        h('h2', null, plural(b.txs.length, 'transaction')),
        b.txs.length > 0 && txs);
    },
  };
}

/** Show exact balances below the short amounts when the two differ. */
function balanceCards(a, prefix = '') {
  const asset = (kind, name, tone) => h('div', { class: `card balance ${tone} stack tight`, 'data-asset': kind, 'data-amount': a[kind] },
    h('div', { class: 'balance-title' }, label(prefix + name)),
    h('div', { class: 'big' }, coin(a[kind], kind)), exact(a[kind], kind));
  return h('div', { class: 'grid two balance-pair' }, asset('hashes', 'hashes', 'hash'), asset('stash', 'stash', 'stash'));
}

/** Highlight changes without interpolating through balances the user never had. */
function paintBalances(container, detail, account) {
  const previous = new Map(Array.from(container.querySelectorAll('[data-asset]'), (card) => [card.dataset.asset, card.dataset.amount]));
  const [balances, ...notes] = walletBody(account);
  fill(container, balances);
  fill(detail, notes);
  for (const card of container.querySelectorAll('[data-asset]')) {
    const { asset, amount } = card.dataset;
    if (previous.has(asset) && previous.get(asset) !== amount) card.classList.add('balance-changed');
  }
}

const RENT_SALE = 'The chain only offers stash for unpaid rent if the buyback covers the scheduled supply when trading opens. That stash sells only if Pass wins.';

/** The rent an account owes, in full. Of an account that owes none, nothing is said about rent. */
function rentInFull(a) {
  if (!a.exists || !(BigInt(a.rentOwed) > 0n)) return null;
  return ['owes ', hashes(a.rentOwed), ' · incoming hashes pay this first. ', RENT_SALE];
}

/** Where an account's hashes and stash are tied up: behind proposals, and in the two markets. */
function tiedUp(a) {
  return [
    a.backing.length > 0 && ['Backing', a.backing.map((b) => h('div', null, hashes(b.hashes), ' behind ', proposalLink(b.proposal)))],
    a.locked.length > 0 && [
      'In the markets',
      a.locked.map((l) =>
        h(
          'div',
          null,
          proposalLink(l.proposal),
          ': ',
          hashes(l.hashes),
          ' and ',
          stash(l.stash),
          ' locked',
          h('div', { class: 'hint' }, ['mint', 'nonmint'].flatMap((side) => [BigInt(l.bids[side]) > 0n ? `bid for ${exaShort(l.bids[side])} stash in ${marketName(side)}. ` : '', BigInt(l.offers[side]) > 0n ? `offer of ${exaShort(l.offers[side])} stash in ${marketName(side)}. ` : ''])),
        ),
      ),
    ],
  ];
}

/** Everything about an account, as the explorer shows it. */
function accountBody(a) {
  const rent = rentInFull(a);
  return [
    balanceCards(a),
    rent || a.backing.length || a.locked.length || a.exists ? h('div', { class: 'card' }, facts([
      a.memo && ['Account memo', memoView(a.memo, a.memoBytes)],
      a.exists && a.size && ['Storage', [plural(a.size, 'byte'), ' · ', hashes(a.rentPerBlock), ' per block']],
      rent && ['Rent', rent],
      a.exists && ['Since', blockLink(a.born)],
      a.exists && ['Sent', plural(a.nonce, 'transaction')],
      ...tiedUp(a),
    ])) : null,
  ];
}

/** Confirmed funds outside the account are separate from its balances. */
function walletBody(a) {
  const tied = tiedUp(a).filter(Boolean);
  const encumbered = [...a.locked, ...a.backing].reduce((n, item) => n + BigInt(item.hashes), 0n);
  const held = a.locked.reduce((n, item) => n + BigInt(item.stash), 0n);
  const pending = a.pending;
  const available = pending && a.exists ? pending : a;
  return [
    balanceCards(available, 'Available '),
    !a.exists && message('ok', pending?.exists ? 'An incoming transaction is waiting for a block.' : 'Ready to receive. This address will appear on the ledger when it receives funds.'),
    pending && a.exists && (BigInt(pending.hashes) !== BigInt(a.hashes) || BigInt(pending.stash) !== BigInt(a.stash)) &&
      h('p', { class: 'muted small' }, 'Confirmed balance of ', hashes(a.hashes), ' and ', stash(a.stash), '. Available amounts are estimates for the next block.'),
    tied.length > 0 && h('div', { class: 'card stack tight wallet-ledger' },
      h('div', { class: 'row spread' }, label('Locked & backing'), h('div', { class: 'row' }, hashes(encumbered), stash(held))),
      facts(tied)),
  ];
}

function accountView(root, address) {
  const box = h('div', { class: 'stack' });
  root.append(box);
  return {
    async refresh(alive) {
      let a;
      try {
        a = await api(`account/${address}`);
      } catch (e) {
        if (e instanceof TipChanged) throw e;
        if (alive()) fill(box, banner('Account'), message('error', sentence(e.message)));
        return;
      }
      if (!alive()) return;
      const mine = me() === address;
      const recent = await api(`activity/${address}?limit=20`);
      if (!alive()) return;
      fill(box, banner('Account', mine ? null : h('button', { class: 'small', type: 'button', onclick: () => (setWallet({ watch: a.address }), (location.hash = '#/wallet')) }, 'Watch address')),
        copyBox(a.address), accountBody(a), h('div', { class: 'card stack' }, h('h2', null, 'Recent transactions'), activityList(recent)));
    },
  };
}

// ---------------------------------------------------------------------------
// Governance

const STATUS_TEXT = {
  competing: 'Competing',
  dropped: 'Dropped',
  open: 'Under consideration',
  minted: 'Passed',
  rejected: 'Failed',
  unfilled: 'Neither filled',
};

const statusPill = (p) => h('span', { class: `pill ${p.status === 'minted' ? 'mint' : p.status === 'rejected' ? 'nonmint' : p.status === 'competing' || p.status === 'open' ? 'live' : ''}` }, STATUS_TEXT[p.status] ?? p.status);

function instructionText(p) {
  const parts = [];
  if (p.instruction.paymentCount) parts.push(h('div', null, plural(p.instruction.paymentCount, 'payment'), ' · ', proposalLink(p.id)));
  for (const pay of p.instruction.pay) parts.push(h('div', null, 'pay ', hashes(pay.amount), ' to ', addressLink(pay.to)));
  if (BigInt(p.instruction.burn) > 0n) parts.push(h('div', null, 'burn ', hashes(p.instruction.burn)));
  for (const step of p.instruction.steps) parts.push(h('div', null, stepText(step)));
  return parts;
}

function proposalTerms(p) {
  return facts([
    ['Pass only', [hashes(p.raise), ' for an extra ', stash(p.mint)]],
    p.baseMint !== undefined && ['Both markets', [stash(p.baseMint), ' scheduled at opening · proceeds burned if sold']],
    ['Price', [h('span', { class: 'coin hashes' }, glyph('hashes'), priceText(p)), ' EH per stash']],
    ['If it passes', instructionText(p)],
    p.memo && ['Memo', memoView(p.memo, p.memoBytes)],
    ['By', [addressLink(p.proposer), ' · ', blockLink(p.created)]],
  ]);
}

/** What the buyback is, for the question mark beside it. */
const BUYBACK = 'The buyback collects direct payments, a share of fees, rent and the selected proposal’s backing. It bids in both markets and burns the stash it buys in the winning market. Unspent hashes carry forward to the next proposal. If neither market fills, the entire buyback carries forward.';

/** The hashes that pay for so much stash at a proposal's price, rounded up the way the chain rounds what a buyer pays. */
function costAt(p, wanted) {
  const mint = BigInt(p.mint);
  return wanted === 0n ? 0n : (wanted * BigInt(p.raise) + mint - 1n) / mint;
}

/** The ledger rounds down the proceeds of a sale, and rounds a buyer's cost up. */
const saleAt = (p, quantity) => (quantity * BigInt(p.raise)) / BigInt(p.mint);

// Blocks replace the market cards. Start each new bar at its last confirmed value.
function governanceProgress(name, side, percent, from = 0) {
  return h('div', { class: `gov-meter ${side}`, role: 'progressbar', 'aria-label': name, 'aria-valuenow': percent },
    h('span', { style: `--from:${from}%;width:${percent}%` }));
}

// Show exactly how long a lead still has to hold, even near the end of the window.
function governanceTime(seconds) {
  const n = Math.max(0, seconds);
  const units = [[Math.floor(n / 86400), 'd'], [Math.floor(n / 3600) % 24, 'h'], [Math.floor(n / 60) % 60, 'min'], [n % 60, 's']];
  return units.filter(([count]) => count).map(([count, unit]) => `${count} ${unit}`).join(' ') || '0 s';
}

// A wall clock would count down even when the ledger is stalled.
function governanceClock(title, side, seconds, duration, previous) {
  const left = Math.max(0, seconds);
  const days = Math.floor(left / 86400);
  const digits = [3600, 60, 1].map((n) => String(Math.floor(left / n) % (n === 3600 ? 24 : 60)).padStart(2, '0')).join(':');
  const progress = (remaining) => Math.max(0, Math.min(100, Math.floor((duration - remaining) * 1000 / Math.max(1, duration)) / 10));
  return h('div', { class: 'gov-clock stack tight' },
    h('div', { class: 'row spread' }, h('span', null, title), h('span', { class: 'hint' }, `${governanceTime(duration)} window`)),
    h('strong', { class: 'gov-digits', 'aria-label': governanceTime(left) }, days > 0 && h('small', null, `${days}d `), digits),
    governanceProgress(`${title} · elapsed`, side, progress(left), previous == null ? 0 : progress(previous)),
    h('p', { class: 'hint' }, 'Updates with blocks. A change in the lead resets the clock.'),
  );
}

/** Keep even a very small gap visible, without converting ledger quantities to floats. */
function coverage(part, whole) {
  if (part >= whole) return 100;
  return Number((part * 1000n) / whole) / 10;
}
const percentText = (part, whole) => part > 0n && coverage(part, whole) === 0 ? '<0.1%' : `${coverage(part, whole)}%`;

const marketTitle = (side) => side === 'mint' ? 'Pass' : 'Fail';
const leadTitle = (side) => side === 'none' ? 'Neither market fills' : `${marketTitle(side)} leads`;

function marketTotals(p, side) {
  const a = side === 'mint' ? p.mintAuction : p.nonmintAuction;
  return { bids: BigInt(a.bids), supply: BigInt(a.forSale) };
}

const marketPercent = ({ bids, supply }) => supply === 0n ? 0 : coverage(bids, supply);
const marketReadout = ({ bids, supply }) => supply === 0n ? 'No offers' : percentText(bids, supply);

function marketCard(side, p, previous) {
  const mint = side === 'mint';
  const name = marketTitle(side);
  const a = mint ? p.mintAuction : p.nonmintAuction;
  const totals = marketTotals(p, side);
  const { bids, supply } = totals;
  const from = previous ? marketPercent(marketTotals(previous, side)) : 0;
  // Count the buyback's actual bid in stash. Some of its EH may be unspendable at this price.
  const otherBids = bids - BigInt(p.buybackBidsFor);
  const gap = supply - bids;
  const explanation = supply === 0n
    ? 'No scheduled stash or holder offers. Fail leads even with no bids.'
    : gap > 0n
      ? [h('strong', null, `${exa(gap)} more stash`), ' needed in bids to fill this market.']
      : gap < 0n
        ? `At current demand, buyers would get about ${percentText(supply, bids)} of each bid if this market wins.`
        : 'Bids cover exactly the amount for sale.';
  return h(
    'section',
    { class: `gov-market card ${side} stack tight` },
    h('div', { class: 'row spread' },
      h('h2', { class: side }, name),
      h('span', { class: `pill ${a.filled ? side : ''}` }, p.leader === side ? 'Leading' : a.filled ? 'Filled' : 'Needs bids'),
    ),
    h('p', { class: 'muted' }, mint ? 'Approve the proposal and fund its instructions.' : 'Reject the proposal. No extra stash is issued.'),
    h('div', { class: 'gov-coverage' },
      h('div', null, h('strong', null, marketReadout(totals)), supply > 0n && h('span', null, 'covered')),
      h('span', null, amount(bids, 'stash'), ' bid'),
    ),
    supply > 0n
      ? governanceProgress(`${name} supply covered by bids`, side, marketPercent(totals), from)
      : h('div', { class: 'gov-meter empty', 'aria-hidden': 'true' }),
    facts([
      ['For sale', stash(supply)],
      ['Supply', [amount(p.baseMint, 'stash'), ' scheduled', mint && [' · ', amount(p.mint, 'stash'), ' extra'], ' · ', amount(a.offeredByHolders, 'stash'), ' from holders']],
      ['Bids', [amount(p.buybackBidsFor, 'stash'), ' from the buyback · ', amount(otherBids, 'stash'), ' from buyers']],
    ]),
    h('p', { class: 'gov-gap' }, explanation),
  );
}

/** What the watched address has committed so far, separate from any unconfirmed order. */
function myCommitments(p, account) {
  if (!account) return null;
  const locked = account.locked.find((l) => l.proposal === p.id);
  const payment = p.instruction.pay.reduce((sum, x) => x.to === account.address ? sum + BigInt(x.amount) : sum, 0n);
  if (!locked && !payment) return null;
  const outcome = (side) => {
    const bid = BigInt(locked?.bids[side] ?? 0);
    const offer = BigInt(locked?.offers[side] ?? 0);
    const trades = [];
    if (bid) trades.push(`You bid for up to ${exa(bid)} stash at a maximum cost of ${exa(costAt(p, bid))} EH.`);
    if (offer) trades.push(`You sell ${exa(offer)} stash for ${exa(saleAt(p, offer))} EH.`);
    if (side === 'mint' && payment) trades.push(`The proposal pays you ${exa(payment)} EH.`);
    return trades.length ? trades.join(' ') : 'No trade for your address.';
  };
  return h('section', { class: 'card stack tight' },
    h('div', { class: 'row spread' }, h('h2', null, 'Your commitments'), addressLink(account.address)),
    facts([
      locked && ['Locked now', [hashes(locked.hashes), ' and ', stash(locked.stash)]],
      ['If Pass wins', outcome('mint')],
      ['If Fail wins', outcome('nonmint')],
    ]),
    locked && h('p', { class: 'hint' }, 'Only confirmed orders are shown. Unused funds return to your account. If neither market fills, all locked amounts return.'),
    BigInt(account.rentOwed) > 0n && h('p', { class: 'hint' }, `Incoming EH first covers your ${exa(account.rentOwed)} EH of rent owed. `, RENT_SALE),
  );
}

function openProposal(p, status, account, jump, previous) {
  if (previous?.key !== p.key || !previous?.mintAuction) previous = null;
  const leader = p.leader;
  const reason = leader === 'mint'
    ? 'Only Pass is filled. If this holds, Pass settles and mints both scheduled and extra stash.'
    : leader === 'nonmint'
      ? 'Fail wins whenever it fills, even if Pass fills too. If this holds, only Fail settles and mints the scheduled amount.'
      : 'Both markets need more bids. If this holds, no stash is minted. Traders get their locked funds back. Fees still apply.';
  return [
    h('section', { class: 'card stack gov-decision' },
      h('div', { class: 'gov-head' },
        h('div', { class: 'stack tight' },
          h('div', { class: 'row' }, proposalLink(p.id), h('span', { class: 'pill live' }, 'Markets open')),
          h('h2', { class: leader }, leadTitle(leader)),
          h('p', null, reason),
        ),
        governanceClock('Time to decision', leader, p.locksInAfter, status.governance.windowSeconds, previous?.locksInAfter),
      ),
      h('div', { class: 'gov-terms' },
        proposalTerms(p),
        h('div', { class: 'stack tight gov-actions' },
          jump ? h('button', { class: 'stash', type: 'button', onclick: jump }, account ? 'Buy or sell stash' : 'Preview a trade') : h('a', { class: 'button stash', href: '#/governance' }, 'View markets'),
          h('div', { class: 'hint' }, `Buyback ${exaShort(p.buyback)} EH`, help(BUYBACK)),
        ),
      ),
    ),
    h('div', { class: 'grid two gov-markets' }, marketCard('mint', p, previous), marketCard('nonmint', p, previous)),
    myCommitments(p, account),
  ];
}

// The API includes the buyback in both bid totals. Apply just this order to the
// confirmed book and use the same fill and tie rules as standing() on the node.
function projectedOrder(p, tx) {
  const before = marketTotals(p, tx.auction);
  const after = { ...before };
  if (tx.type === 'bid') after.bids += tx.stash;
  else after.supply += tx.stash;
  const filled = after.bids >= after.supply;
  const mint = tx.auction === 'mint' ? filled : p.mintAuction.filled;
  const nonmint = tx.auction === 'nonmint' ? filled : p.nonmintAuction.filled;
  return { before, after, leader: nonmint ? 'nonmint' : mint ? 'mint' : 'none' };
}

function orderImpact(p, tx, projection, previous) {
  const { before, after, leader } = projection;
  const name = marketTitle(tx.auction);
  const gap = after.supply - after.bids;
  const from = previous?.side === tx.auction ? previous.percent : marketPercent(before);
  return h('div', { class: 'gov-impact' },
    h('p', { class: 'hint' }, 'If this order were next on the confirmed markets'),
    h('div', { class: 'row spread' },
      h('span', null, `${name} coverage`),
      h('strong', { class: tx.auction }, after.supply ? `${marketReadout(before)} → ${marketReadout(after)}` : 'No offers'),
    ),
    after.supply
      ? governanceProgress(`${name} coverage after this order`, tx.auction, marketPercent(after), from)
      : h('div', { class: 'gov-meter empty', 'aria-hidden': 'true' }),
    h('p', null, h('strong', { class: leader }, leadTitle(leader)), leader === p.leader ? ' · Clock continues' : ' · Clock resets'),
    h('p', { class: 'hint' }, gap > 0n ? `Bids for ${exa(gap)} more stash would fill ${name}.` : !after.supply
      ? 'With no sellers, your bid would buy no stash.'
      : after.bids > after.supply ? `Buyers would get about ${percentText(after.supply, after.bids)} of each bid if ${name} wins.` : 'Bids would cover supply exactly.'),
  );
}

/** Preserve both forms through block refreshes, but reprice their locks against pending orders. */
function orderForms(p, previewOnly = false) {
  let wallet;
  const balances = h('div', { class: 'hint' });
  function panel(type) {
    const buy = type === 'bid';
    const market = h('select', { name: 'auction' }, h('option', { value: 'mint' }, marketTitle('mint')), h('option', { value: 'nonmint' }, marketTitle('nonmint')));
    const quantity = amountInput('stash', '0.00');
    const preview = h('div', { class: 'gov-preview', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
    let previous;
    const order = () => {
      const size = parseAmount(quantity.value);
      if (size === 0n) throw new Error('Enter more than zero stash.');
      return { type, proposal: p.id, key: p.key, auction: market.value, stash: size };
    };
    const update = () => {
      if (!quantity.value.trim()) {
        previous = null;
        fill(preview, h('p', { class: 'hint' }, buy ? 'Enter a quantity to preview cost and market impact.' : 'Enter a quantity to preview proceeds and market impact.'));
        return;
      }
      try {
        const tx = order();
        const fee = BigInt(app.status.minimums.feePerByte) * BigInt(txSize(tx));
        const added = wallet && orderLock(tx, p, wallet.locked);
        const value = buy ? costAt(p, tx.stash) : saleAt(p, tx.stash);
        const short = added && (added.hashes + fee > BigInt(wallet.hashes) || added.stash > BigInt(wallet.stash));
        const projection = projectedOrder(p, tx);
        fill(preview,
          facts([
            [buy ? 'Full bid cost' : 'Sale proceeds', `${exa(value)} EH`],
            added && ['New lock', buy ? `${exa(added.hashes)} EH` : `${exa(added.stash)} stash`],
            ['Fee', `${exa(fee)} EH`],
          ]),
          buy && h('p', { class: 'hint' }, `To bid in both markets, submit one bid in Pass and one in Fail. The two fees total ${exa(2n * fee)} EH.`),
          short && h('p', { class: 'gov-caution' }, 'Your available balance does not cover this lock and fee.'),
          !buy && !value && h('p', { class: 'gov-caution' }, 'This sale rounds down to zero EH on its own.'),
          orderImpact(p, tx, projection, previous),
        );
        previous = { side: tx.auction, percent: marketPercent(projection.after) };
      } catch (e) {
        previous = null;
        fill(preview, h('p', { class: 'gov-caution' }, sentence(e.message)));
      }
    };
    quantity.addEventListener('input', update);
    market.addEventListener('change', update);
    const fields = [h('div', { class: 'fields' }, field('Market', market), field('Amount in stash', quantity)), preview];
    const form = previewOnly ? h('div', { class: 'stack tight' }, fields) : actionForm({
      label: buy ? 'Review bid' : 'Review offer',
      kind: buy ? 'hash' : 'stash',
      fields,
      run: async () => sent(await send(order())),
    });
    return {
      node: h('div', { class: 'card stack tight gov-order' },
        h('h3', null, buy ? 'Buy stash' : 'Sell stash'),
        h('p', { class: 'hint' }, buy ? 'Your bid can fill partially if buyers ask for more than is for sale.' : 'Your whole offer sells if the selected market wins.'),
        form,
      ),
      update,
    };
  }

  const panels = [panel('bid'), panel('offer')];
  return {
    node: h('div', { class: 'stack tight' },
      h('div', { class: 'row spread' }, h('h2', null, previewOnly ? 'Preview a trade' : 'Trade stash'), h('strong', { class: 'gov-price' }, perStash(p))),
      previewOnly && !me() && h('div', { class: 'row spread' }, h('p', null, 'Open a wallet to see what you would lock and place an order.'), needWallet()),
      balances,
      h('p', { class: 'gov-policy' }, h('strong', null, 'Orders cannot be cancelled. '), 'Only one market can settle, so the same funds can cover both. The larger commitment stays locked until a decision. Fees apply even if your order never trades.'),
      h('div', { class: 'grid two' }, panels.map((panel) => panel.node)),
      !previewOnly && h('p', { class: 'hint' }, 'Pending transactions affect your balance and lock. Each market preview adds one order to the confirmed totals.'),
    ),
    update(account, current = p) {
      p = current;
      wallet = account?.pending ?? account;
      if (wallet) {
        const lock = wallet.locked.find((l) => l.proposal === p.id);
        fill(balances, 'Available ', hashes(wallet.hashes), ' and ', stash(wallet.stash),
          lock && [' · Locked ', hashes(lock.hashes), ' and ', stash(lock.stash)],
          account.pending && ' · After rent and pending transactions');
      }
      for (const panel of panels) panel.update();
    },
  };
}

// Include every payment row the user has started. Addresses and amounts have fixed
// widths so the fee can be shown before the user finishes entering them.
function proposalExtras(form) {
  const amounts = form.querySelectorAll('[name=payAmount]');
  const payments = Array.from(form.querySelectorAll('[name=payTo]'), (input, i) => ({
    to: input.value.trim(), amount: amounts[i].value.trim(),
  })).filter((p) => p.to || p.amount);
  const steps = Object.keys(PARAMETERS).flatMap((param) => {
    const direction = form[`step-${param}`].value;
    return direction ? [{ param, direction }] : [];
  });
  return { payments, steps, memo: memoHex(form.memo.value) };
}

function proposalEstimate(form, minimums) {
  const { payments, steps, memo } = proposalExtras(form);
  const minimum = BigInt(minimums.backing);
  const size = txSize({
    type: 'propose', raise: 0n, mint: 0n, burn: 0n, backing: minimum, steps, memo,
    payments: payments.map(() => ({ to: '00'.repeat(20), amount: 0n })),
  });
  const fee = BigInt(minimums.feePerByte) * BigInt(size);
  const backing = form.backing.value.trim() ? parseAmount(form.backing.value) : minimum;
  const total = backing > minimum ? backing + fee : minimum + fee;
  return [
    `Minimum backing ${exa(minimum)} EH · Fee ${exa(fee)} EH · ${backing > minimum ? 'Total' : 'Minimum total'} ${exa(total)} EH`,
    backing < minimum && h('p', { class: 'gov-caution' }, 'Increase your backing to meet the current minimum.'),
  ];
}

function proposeForm() {
  const payments = h('div', { class: 'stack tight' });
  const estimate = h('div', { class: 'hint', role: 'status' });
  const allocation = h('p', { class: 'hint' });
  const burnInput = h('input', { name: 'burn', placeholder: '0.00', autocomplete: 'off', inputmode: 'decimal' });
  const burnAmount = () => parseAmount(burnInput.value.trim() || '0');
  const addPayment = () => payments.append(h('div', { class: 'fields' }, field('Recipient', h('input', { name: 'payTo', class: 'mono', placeholder: 'hash1…', autocomplete: 'off', spellcheck: 'false' })), field('Payment in EH', h('input', { name: 'payAmount', placeholder: '0.00', autocomplete: 'off', inputmode: 'decimal' }))));
  addPayment();
  const steps = h(
    'div',
    { class: 'fields' },
    Object.entries(PARAMETERS).map(([param, name]) => field(name, h('select', { name: `step-${param}` }, h('option', { value: '' }, '—'), h('option', { value: 'up' }, 'up 50%'), h('option', { value: 'halve' }, 'halve')))),
  );
  const form = actionForm({
    label: 'Review proposal',
    kind: 'hash',
    fields: [
      h('div', { class: 'fields' }, field('Raise', amountInput('raise', 'EH')), field('Price', amountInput('price', 'EH per stash')), field('Backing', amountInput('backing', 'EH'))),
      estimate,
      h('p', { class: 'hint' }, 'Backing locks until selection. Selected proposals send it to the buyback. Others get a refund.'),
      h('h3', null, 'If it passes'),
      allocation,
      payments,
      h('div', { class: 'row' }, h('button', { type: 'button', class: 'small', onclick: addPayment }, 'Another payment')),
      h('details', null, h('summary', null, 'Advanced'),
        h('div', { class: 'stack' },
          field('Burn in EH', burnInput, 'Permanently remove this amount from circulation if the proposal passes.'),
          h('div', { class: 'stack tight' }, h('h3', null, 'Parameter changes'), steps),
          memoField())),
    ],
    run: async (form) => {
      const raise = parseAmount(form.raise.value);
      const m = /^(\d+)(?:\.(\d+))?$/.exec(form.price.value.trim());
      if (!m) throw new Error('Enter the price in EH per stash, like 2 or 0.25');
      const scaled = BigInt(m[1] + (m[2] ?? ''));
      if (scaled === 0n) throw new Error('The price must be greater than zero');
      const mint = (raise * 10n ** BigInt((m[2] ?? '').length)) / scaled;
      if (mint < 1n) throw new Error('At that price the raise mints no stash at all');
      const { payments, steps, memo } = proposalExtras(form);
      const list = payments.map((p) => ({ to: decodeAddress(p.to), amount: parseAmount(p.amount) }));
      const paid = list.reduce((sum, p) => sum + p.amount, 0n);
      const burn = burnAmount();
      if (paid + burn !== raise) {
        const what = burn ? 'Payments and burn' : 'Payments';
        throw new Error(`${what} total ${exa(paid + burn)} EH. They must match the raise of ${exa(raise)} EH`);
      }
      return sent(await send({ type: 'propose', raise, mint, burn, payments: list, steps, backing: parseAmount(form.backing.value), memo }));
    },
  });
  const update = () => {
    const { minimums } = app.status;
    form.backing.placeholder = `EH, at least ${exaShort(minimums.backing, true)}`;
    // A burn stays in effect when Advanced is collapsed.
    try {
      const burn = burnAmount();
      fill(allocation, burn ? `Burn ${exa(burn)} EH from the raise. Pay any remainder to recipients.` : 'Payments must add up to the raise.');
    } catch {
      fill(allocation, 'Check the burn amount in Advanced.');
    }
    try {
      fill(estimate, proposalEstimate(form, minimums));
    } catch (e) {
      fill(estimate, sentence(e.message));
    }
  };
  form.addEventListener('input', update);
  return { form, update };
}

function competitionStatus(g, leader, previous) {
  if (!leader) {
    return h('section', { class: 'card stack gov-contest' },
      h('h2', null, 'No active proposals'),
      h('div', { class: 'row muted' }, h('span', null, 'Backing · ' + governanceTime(g.leadSeconds)), h('span', null, 'Decision · ' + governanceTime(g.windowSeconds))),
      !me() && needWallet());
  }
  const prior = previous?.key === leader.key && previous?.ledFor != null ? g.leadSeconds - previous.ledFor : null;
  return h('section', { class: 'card gov-head gov-contest' },
    h('div', { class: 'stack tight' },
      label('Proposal competition'),
      h('h2', null, proposalLink(leader.id), ' leads with ', hashes(leader.backing)),
      !me() && needWallet(),
    ),
    governanceClock('Time to trading', 'hash', g.leadSeconds - leader.ledFor, g.leadSeconds, prior),
  );
}

/** Keep fields and focus while the amount backed and time in the lead change. */
function candidateCard(p) {
  const heading = h('div', { class: 'row spread' });
  const mine = h('div', { class: 'hint' });
  const node = h('div', { class: 'card stack tight' },
    heading,
    h('div', null, 'If Pass wins, raise ', hashes(p.raise), ' for an extra ', stash(p.mint), ` · ${perStash(p)}`),
    h('div', { class: 'muted' }, instructionText(p)),
    p.memo && memoView(p.memo, p.memoBytes),
    mine,
    me() && h('details', null,
      h('summary', null, 'Back this proposal'),
      actionForm({
        label: 'Review backing',
        kind: 'hash',
        fields: [
          field('Backing in EH', amountInput('hashes')),
          h('p', { class: 'hint' }, 'You cannot withdraw backing. It goes to the buyback if the proposal reaches the markets and returns to you if it drops out.'),
        ],
        run: async (form) => sent(await send({ type: 'back', proposal: p.id, key: p.key, amount: parseAmount(form.hashes.value) })),
      }),
    ),
  );
  return {
    node,
    update(current, account) {
      fill(heading, h('div', { class: 'row' }, h('h2', null, proposalLink(current.id)), current.leading && h('span', { class: 'pill hash' }, `Leading for ${ago(current.ledFor)}`)), hashes(current.backing));
      const backing = account?.backing.find((x) => x.proposal === p.id);
      fill(mine, backing && [`You’ve backed this proposal with ${exa(backing.hashes)} EH.`]);
    },
  };
}

function stashSchedule(s) {
  return h('section', { class: 'row spread schedule' },
    h('h2', null, 'Scheduled stash'), h('span', null, stash(s.pendingStash), ' pending'),
    h('span', { class: 'muted' }, amount(s.stashPerDay, 'stash'), ' / day'));
}

function settlementFacts(p) {
  const r = p.result;
  if (p.status === 'unfilled') return [
    ['Settlement', 'Neither market filled. No stash was minted. Traders got their locked funds back.'],
    ['Scheduled', [stash(p.baseMint), ' returned in full to the pending amount']],
    [['Buyback', help(BUYBACK)], [hashes(r.buybackCarried), ' carried forward in full']],
  ];
  return [
    ['Settlement', [stash(r.stashSold), ' sold, ', stash(r.stashMinted), ' newly minted']],
    ['Scheduled', [stash(r.baseMinted), ' minted, ', hashes(r.baseBurned), ' in proceeds burned']],
    p.status === 'minted' && ['Extra minted', stash(BigInt(r.stashMinted) - BigInt(r.baseMinted))],
    [['Buyback', help(BUYBACK)], [hashes(r.buybackSpent), ' spent to buy and burn ', stash(r.stashBurned), ', ', hashes(r.buybackCarried), ' carried forward']],
  ];
}

function decisionTimeline(closed, expanded) {
  const newest = [...closed].sort((a, b) => b.resolved - a.resolved || b.id - a.id);
  return h('ol', { class: 'card gov-history' }, newest.map((p) => {
    const result = p.result;
    const outcome = p.status === 'minted' ? 'mint' : p.status === 'rejected' ? 'nonmint' : 'none';
    return h('li', { class: outcome },
      h('details', { 'data-key': p.key, open: expanded.has(p.key) },
        h('summary', null,
          h('strong', null, `Proposal ${p.id}`),
          statusPill(p),
          h('span', { class: 'gov-request' }, `${exaShort(p.raise)} EH requested · ${perStash(p)}`),
          h('span', { class: 'gov-block' }, `Block ${full(p.resolved)}`),
        ),
        h('div', { class: 'gov-settlement stack tight' },
          facts([
            ['Proposed by', [addressLink(p.proposer), ' · ', blockLink(p.created)]],
            ['Requested', [hashes(p.raise), ' for an extra ', stash(p.mint)]],
            ['Instruction', instructionText(p)],
            p.status === 'dropped' && ['Backing returned', hashes(p.backing)],
            ...(result ? settlementFacts(p) : []),
            p.status === 'minted' && ['Raise', [hashes(result.paidByInstruction), ' paid out, ', hashes(result.burnedByInstruction), ' burned']],
          ]),
          h('div', { class: 'row' }, proposalLink(p.id), blockLink(p.resolved)),
        ),
      ),
    );
  }));
}

function governanceView(root) {
  const top = h('div', { class: 'stack' });
  const schedule = h('div');
  const orders = h('section', { class: 'gov-trade', tabindex: '-1', 'aria-label': 'Trade stash' });
  const jump = () => {
    orders.focus({ preventScroll: true });
    orders.scrollIntoView({ block: 'start' });
  };
  const competition = h('div', { class: 'stack tight gov-list' });
  const pageSize = 50;
  let offset = 0;
  const turn = (delta) => {
    offset += delta;
    prior.disabled = next.disabled = true;
    refreshView();
  };
  const prior = h('button', { type: 'button', class: 'small', onclick: () => turn(-pageSize) }, 'Previous');
  const next = h('button', { type: 'button', class: 'small', onclick: () => turn(pageSize) }, 'Next');
  const range = h('span', { class: 'muted', role: 'status' });
  const pager = h('div', { class: 'row spread', role: 'navigation', 'aria-label': 'Competing proposals', hidden: true }, prior, range, next);
  const decided = h('section', { class: 'stack tight', hidden: true });
  const propose = h('div', { class: 'stack tight gov-list' });
  let proposalForm;
  let trading = null;
  let ordersFor = null;
  let candidatesFor = null;
  let cards = [];
  let generation = 0;
  let previous;
  let lastClosed;
  root.append(h('div', { class: 'stack gov-page' }, banner('Governance'), top, orders, schedule, pager, competition, propose, decided));
  return {
    async refresh(alive) {
      const current = ++generation;
      const s = app.status;
      const address = me();
      const g = s.governance;
      if (offset >= g.competing || offset < 0) offset = 0;
      const [open, competing, first, closed, account] = await Promise.all([
        api('proposals?status=open'), api(`proposals?status=competing&limit=${pageSize}&offset=${offset}`),
        offset ? api('proposals?status=competing&limit=1') : null, api('proposals?status=closed&limit=20'),
        address ? api(`account/${address}`).catch(optionalAccount) : null,
      ]);
      if (!alive() || current !== generation || address !== me()) return;
      const p = open[0];
      const leader = (first ?? competing).find((x) => x.leading);
      pager.hidden = !!p || g.competing <= pageSize;
      if (!pager.hidden) {
        prior.disabled = offset === 0;
        next.disabled = offset + pageSize >= g.competing;
        range.textContent = `${full(offset + 1)}–${full(offset + competing.length)} of ${full(g.competing)}`;
      }
      fill(top, p ? openProposal(p, s, account, jump, previous) : competitionStatus(g, leader, previous));
      fill(schedule, stashSchedule(s));
      previous = p ?? leader;
      const openId = p ? `${p.id}:${p.key}:${address}:${!!account}` : null;
      if (openId !== ordersFor) {
        ordersFor = openId;
        trading = p ? orderForms(p, !account) : null;
        fill(orders, p && address && !account && message('error', 'Your balance could not be loaded. Refresh before placing an order.'), trading?.node);
      }
      trading?.update(account, p);

      const entries = p ? [] : competing;
      const candidateKey = [address, ...entries.map((c) => `${c.id}:${c.key}`)].join('/');
      if (candidatesFor !== candidateKey) {
        candidatesFor = candidateKey;
        cards = entries.map(candidateCard);
        fill(competition, cards.map((card) => card.node));
      }
      cards.forEach((card, i) => card.update(entries[i], account));
      if (p || !address) {
        proposalForm = null;
        fill(propose);
      } else {
        if (!proposalForm) {
          proposalForm = proposeForm();
          fill(propose, h('h2', null, 'New proposal'), h('div', { class: 'card' }, proposalForm.form));
        }
        proposalForm.update();
      }
      // Leave open decisions and keyboard focus in place between blocks. If
      // history changes, carry open rows across by proposal key (ids can recur).
      const snapshot = JSON.stringify(closed);
      if (lastClosed !== snapshot) {
        const expanded = new Set([...decided.querySelectorAll('details[open]')].map((row) => row.dataset.key));
        decided.hidden = !closed.length;
        fill(decided, h('h2', null, 'Past decisions'), decisionTimeline(closed, expanded));
        lastClosed = snapshot;
      }
    },
  };
}

function proposalView(root, id) {
  const box = h('div', { class: 'stack gov-page' });
  let previous;
  root.append(box);
  const people = (list, mark, key = 'amount') => (list.length ? list.map((x) => h('div', null, addressLink(x.address), ' ', mark(x[key]))) : h('span', { class: 'muted' }, '—'));
  return {
    async refresh(alive) {
      let p;
      try {
        p = await api(`proposal/${id}`);
      } catch (e) {
        if (e instanceof TipChanged) throw e;
        if (alive()) fill(box, banner('Proposal'), message('error', sentence(e.message)));
        return;
      }
      const account = me() && p.status === 'open' ? await api(`account/${me()}`).catch(optionalAccount) : null;
      if (!alive()) return;
      const parts = [banner(`Proposal ${p.id}`, statusPill(p))];
      if (p.status === 'open') parts.push(...openProposal(p, app.status, account, null, previous));
      else parts.push(h('div', { class: 'card' }, proposalTerms(p)));
      previous = p;
      if (p.status === 'competing' || p.status === 'dropped') {
        parts.push(h('div', { class: 'card' }, facts([['Backing', hashes(p.backing)], p.leading && ['Leading since', [blockLink(p.leadingSince), ` · for ${ago(p.ledFor)}`]], p.resolved && ['Dropped', blockLink(p.resolved)], p.backers && ['Backers', people(p.backers, hashes)]])));
      } else {
        if (p.result) {
          const r = p.result;
          parts.push(
            h(
              'div',
              { class: 'card' },
              facts([
                ['Decided', blockLink(p.resolved)],
                ...settlementFacts(p),
                [['Raise paid out', help('Hashes from the raise that went to the addresses the proposal named.')], hashes(r.paidByInstruction)],
                [['Raise burned', help('Hashes from the raise that the proposal itself said to destroy.')], hashes(r.burnedByInstruction)],
                [
                  ['Burned in all', help('The chain burns stash bought by the buyback, proceeds from scheduled sales, hashes the proposal directs it to burn and rounding dust.')],
                  [stash(r.stashBurned), ' and ', hashes(BigInt(r.baseBurned) + BigInt(r.burnedByInstruction) + BigInt(r.dustBurned))],
                ],
                r.allocations && r.allocations.length > 0 && ['Buyers', people(r.allocations, stash, 'stash')],
              ]),
            ),
          );
        }
        if (p.bids) {
          // Address-level offers exclude the scheduled and extra supply. Bids exclude the buyback.
          const setAside = (wanted) => hashes(costAt(p, BigInt(wanted)));
          parts.push(
            h('div', { class: 'grid two' }, ['mint', 'nonmint'].map((side) => {
              const { supply, bids } = marketTotals(p, side);
              return h('div', { class: `card ${side} stack tight` }, h('h2', { class: side }, marketTitle(side)), facts([
                p.result && ['At close', [stash(bids), ' bid for ', stash(supply), ' offered']],
                ['Holder offers', people(p.offers[side], stash, 'stash')],
                ['Full bid costs', people(p.bids[side], setAside, 'stash')],
              ]));
            })),
          );
          parts.push(h('div', { class: 'card' }, facts([['Backers', people(p.backers ?? [], hashes)]])));
        }
      }
      fill(box, parts);
    },
  };
}

// ---------------------------------------------------------------------------
// Wallet

/**
 * A memo as the hex the transaction carries, or null for none: the words typed, or after
 * "0x" the bytes themselves. Blanks and line ends before and after the words are not part
 * of the memo: they come with pasted text unasked. A memo that must begin or end with
 * one is given as bytes.
 */
function memoHex(text) {
  const clean = text.trim();
  if (!clean) return null;
  if (/^0x/i.test(clean)) {
    const hex = clean.slice(2).replace(/\s+/g, '').toLowerCase(); // hex pasted in lines or in groups is the same bytes
    if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(hex)) throw new Error('After 0x a memo is hex: two characters, 0-9 or a-f, for every byte');
    return hex;
  }
  return toHex(new TextEncoder().encode(clean));
}
/** Expand a memo field as lines are added. */
function memoField(title = 'Memo', rows = 1) {
  const box = h('textarea', { name: 'memo', rows, autocomplete: 'off', placeholder: 'words, or 0x and hex' });
  box.addEventListener('input', () => (box.rows = Math.max(rows, box.value.split('\n', 8).length)));
  return field(title, box);
}

// Preserve binary memos and text that the input would otherwise trim or parse as hex.
function editableMemo(hex) {
  if (!hex) return '';
  const words = memoWords(fromHex(hex));
  return words === null || words.trim() !== words || /^0x/i.test(words) ? '0x' + hex : words;
}

function accountMemoEditor() {
  const summary = h('summary');
  const estimate = h('div', { class: 'hint', role: 'status' });
  const form = actionForm({
    label: 'Review memo',
    fields: [memoField('Public account memo', 3), estimate,
      h('p', { class: 'muted small' }, 'Leave it empty to clear it. Unpaid memos expire. Past versions stay in public transaction history.')],
    run: async () => {
      const memo = memoHex(form.memo.value);
      if (memo === previous) throw new Error('Your account memo is unchanged');
      return sent(await send({ type: 'setmemo', memo }));
    },
  });
  const panel = h('details', { class: 'card how', hidden: true }, summary, form);
  let previous;
  let editing = false;
  function quote() {
    fill(estimate);
    try {
      const memo = editing ? memoHex(form.memo.value) : previous;
      const bytes = (memo?.length ?? 0) / 2;
      const rent = BigInt(bytes) * BigInt(app.status.rent.perBlock);
      fill(estimate, plural(bytes, 'byte'), ` · Memo rent ${exa(rent)} EH per block`);
      if (memo !== previous) {
        const fee = BigInt(txSize({ type: 'setmemo', memo })) * BigInt(app.status.minimums.feePerByte);
        estimate.append(` · Fee ${exa(fee)} EH`);
      }
    } catch {
      // Validation errors appear on submit.
    }
  }
  form.memo.addEventListener('input', () => {
    editing = true;
    quote();
  });
  function update(a) {
    panel.hidden = !a.exists || !app.status.rent.perByte;
    if (panel.hidden) return;
    const memo = a.pending.memo;
    fill(summary, 'Account memo', memo && ' · ' + plural(memo.length / 2, 'byte'), memo !== a.memo && ' · Pending');
    if (!editing && memo !== previous) {
      form.memo.value = editableMemo(memo);
      form.memo.rows = Math.max(3, form.memo.value.split('\n', 8).length);
    }
    previous = memo;
    quote();
  }
  return { panel, update };
}

function lightControls() {
  const status = h('span', { id: 'light-status', class: 'muted small', role: 'status' }, 'Checking headers…');
  /* site-only */
  if (desktop) return h('div', { class: 'stack tight light-controls' }, status,
    h('span', { class: 'muted small' }, 'This wallet uses only your local node.'));
  /* end site-only */
  const list = h('textarea', { rows: 3, class: 'mono', spellcheck: 'false', autocapitalize: 'off', value: origins.join('\n') });
  const error = h('div', { role: 'alert' });
  const save = (event) => {
    event.preventDefault();
    try {
      const choices = nodeOrigins(list.value);
      // A reload drops every outstanding request, proof and transaction review
      // from the previous selection. The verified header cache remains useful.
      if (choices.join('\n') === defaults.join('\n')) localStorage.removeItem(STORE_NODES);
      else localStorage.setItem(STORE_NODES, choices.join('\n'));
      location.reload();
    } catch (e) { fill(error, message('error', sentence(e.message))); }
  };
  const panel = h('div', { class: 'stack tight light-controls' },
    status,
    h('details', { class: 'how' }, h('summary', null, 'Wallet nodes'),
      h('form', { class: 'stack tight', onsubmit: save },
        field('Nodes', list, 'One HTTPS address per line. Local nodes can use HTTP. Nodes you query can see your watched address.'),
        h('div', { class: 'row' }, h('button', { class: 'small', type: 'submit' }, 'Save and reconnect'),
          h('button', { class: 'small', type: 'button', onclick: () => { list.value = defaults.join('\n'); } }, 'Restore defaults')), error)));
  return panel;
}

function paintLight() {
  const line = document.getElementById('light-status');
  if (!line) return;
  const s = app.status;
  line.textContent = app.online === false ? 'Light wallet · offline' : !s ? 'Checking headers…' :
    [s.height ? 'Checked headers through block ' + full(s.height) : 'Waiting for the first block',
      plural(s.sources.length, 'node') + ' at this tip'].join(' · ');
  if (s) line.title = s.sources.join('\n');
}

function walletSetup(root) {
  const note = h('div', { role: 'alert' });
  const address = h('input', { class: 'mono', required: true, placeholder: 'hash1…', autocomplete: 'off', spellcheck: 'false' });
  const watch = (event) => {
    event.preventDefault();
    try {
      setWallet({ watch: encodeAddress(decodeAddress(address.value.trim())) });
      if (location.hash === '#/wallet') route();
      else location.hash = '#/wallet';
    } catch (e) {
      fill(note, message('error', sentence(e.message)));
    }
  };
  root.append(h('div', { class: 'stack' },
    banner('Light wallet'),
    h('div', { class: 'stack tight wallet-intro' },
      h('h2', null, 'Watch online. Sign offline.'),
      h('p', { class: 'muted' }, 'This light wallet uses your public address to check balances and prepare transactions. You sign in the cold wallet so your private key can stay offline.')),
    h('div', { class: 'grid two setup' },
      h('section', { class: 'card hash stack' },
        h('div', { class: 'setup-title' }, h('span', { class: 'action-symbol' }, '1'), h('h2', null, 'Create your address')),
        h('p', { class: 'muted' }, 'Enter a long, unpredictable passphrase in the cold wallet to see your address. Back up the passphrase offline, then retype it and compare the full address.'),
        walletLinks('setup'),
        walletHint()),
      h('form', { class: 'card stash stack', onsubmit: watch },
        h('div', { class: 'setup-title' }, h('span', { class: 'action-symbol' }, '2'), h('h2', null, 'Watch your address')),
        h('p', { class: 'muted' }, 'Paste the public address from step 1 or one you already have to check your balance and activity. Your account appears on the blockchain when it first receives funds.'),
        field('Public address', address, 'This browser remembers the address until you stop watching.'),
        h('div', { class: 'row' }, h('button', { class: 'stash', type: 'submit' }, 'Watch address', icon('right'))), note)),
    h('div', { class: 'row spread setup-footer' },
      h('p', { class: 'muted' }, 'To send funds or trade, prepare the transaction here and return to the cold wallet to sign.'),
      /* site-only */
      !standalone && saveAppLink(),
      /* end site-only */
    ),
    lightControls()));
  return { refresh() {} };
}

// These are links so that Back always returns to the dashboard or the last receipt.
function walletActions(selected) {
  const links = [['receive', 'Receive'], ['send', 'Send'], ['governance', 'Buy stash'], ['activity', 'Activity']];
  return h('div', { class: 'wallet-actions', role: 'group', 'aria-label': 'Wallet actions' },
    links.map(([name, title]) => h('a', {
      href: name === 'governance' ? '#/governance' : `#/wallet/${name}`,
      'aria-current': selected === name ? 'page' : null,
    }, icon(name === 'governance' ? 'buy' : name), title)));
}

function transferForm() {
  const to = h('input', { name: 'to', class: 'mono', required: true, placeholder: 'hash1…', autocomplete: 'off', spellcheck: 'false' });
  const amount = amountInput('amount', '0.00');
  const estimate = h('div', { class: 'hint', role: 'status' });
  const form = actionForm({
    label: 'Review transfer',
    kind: 'hash',
    fields: [field('Recipient address', to), field('Amount in EH', amount), memoField(), estimate],
    run: async (form) => sent(await send({ type: 'transfer', to: decodeAddress(to.value.trim()), amount: parseAmount(amount.value), memo: memoHex(form.memo.value) })),
  });
  const update = () => {
    fill(estimate);
    if (!amount.value || !app.status) return;
    try {
      const value = parseAmount(amount.value);
      const size = txSize({ type: 'transfer', to: '00'.repeat(20), amount: value, memo: memoHex(form.memo.value) });
      const fee = BigInt(app.status.minimums.feePerByte) * BigInt(size);
      fill(estimate, `Estimated fee ${exa(fee)} EH · Total ${exa(value + fee)} EH`);
    } catch {
      // Show the exact validation error on submit, not on each keystroke.
    }
  };
  form.addEventListener('input', update);
  return { form, update };
}

function walletView(root, panel) {
  const address = me();
  /* site-only */
  if (!address || !panel) root.append(videoLink('wallet-tutorial', 'Wallet tutorial', '1:55'));
  /* end site-only */
  if (!address) return walletSetup(root);
  const balances = h('div', { class: 'stack tight' }, skeleton('Loading balances', panel ? 1 : 2));
  const recent = h('div', { class: 'stack tight' }, skeleton('Loading transactions', 2));
  const detail = h('div', { class: 'stack tight wallet-detail' });
  const account = h('div');
  const stop = h('button', { type: 'button', class: 'small', onclick: () => {
    setWallet();
    if (location.hash === '#/wallet') route();
    else location.hash = '#/wallet';
  } }, 'Stop watching');
  const raw = h('textarea', { class: 'mono', rows: 3, required: true, placeholder: 'hashstash:signed:…', spellcheck: 'false' });
  const transfer = panel === 'send' ? transferForm() : null;
  const accountMemo = !panel ? accountMemoEditor() : null;
  const back = h('a', { href: '#/wallet', class: 'back-link' }, '← Overview');
  const activity = !panel || panel === 'activity';
  const title = { receive: 'Receive hashes', send: 'Send hashes', activity: 'Activity' }[panel] ?? 'Light wallet';
  root.append(h('div', { class: 'stack wallet-desk' },
    banner(title, panel ? back : h('div', { class: 'row' }, h('span', { class: 'pill' }, 'Watch only'), walletLinks('watch'))),
    panel && walletActions(panel),
    panel === 'receive' && h('section', { class: 'card stack' }, h('h2', null, 'Your public address'), copyBox(address),
      h('p', { class: 'muted' }, 'Check the full address before sharing it to receive hashes. Stash changes hands only in proposal markets.')),
    !panel && copyBox(address, false, stop),
    (!panel || panel === 'send') && balances,
    !panel && [walletActions(panel), detail, accountMemo.panel],
    transfer && h('section', { class: 'card stack tight' }, h('h2', null, 'Transfer'),
      h('p', { class: 'muted small' }, 'Review here, then sign in your wallet.'), transfer.form),
    activity && h('section', { class: 'card stack' },
      h('div', { class: 'row spread' }, h('h2', null, panel ? 'Transactions' : 'Recent activity'),
        !panel && h('a', { class: 'button small', href: '#/wallet/activity' }, 'View activity')), recent),
    !panel && h('details', { class: 'card how' }, h('summary', null, 'Account details & advanced actions'),
      h('div', { class: 'stack' }, account,
        h('div', { class: 'grid two' },
          h('div', { class: 'stack tight' }, h('h2', null, 'Pay into the buyback'),
            actionForm({ label: 'Review payment', fields: [field('Amount in EH', amountInput('amount')), memoField()],
              run: async (form) => sent(await send({ type: 'buyback', amount: parseAmount(form.amount.value), memo: memoHex(form.memo.value) })) })),
          h('div', { class: 'stack tight' }, h('h2', null, 'Broadcast a signed transaction'),
            h('p', { class: 'muted small' }, 'For a transaction you already reviewed and signed. This form sends it directly without matching it to a request.'),
            actionForm({ label: 'Broadcast signed transaction', fields: field('Signed transaction', raw),
              run: async () => sent(await (await client.sync()).broadcast(readSigned(raw.value))) })))))));
  return {
    async refresh(alive) {
      const [a, data] = await Promise.all([api(`account/${address}`), activity ? api(`activity/${address}?limit=${panel ? 100 : 5}`).catch(() => null) : null]);
      if (!alive()) return;
      if (transfer) fill(balances, h('div', { class: 'row spread send-balance' },
        h('span', { class: 'mono' }, 'From ', short(address)),
        h('span', null, 'Available balance · ', hashes(a.pending?.hashes ?? a.hashes))));
      else if (!panel) paintBalances(balances, detail, a);
      transfer?.update();
      accountMemo?.update(a);
      if (activity) fill(recent, data ? activityList(data) : message('warn', 'Could not verify recent activity. Refresh to try again.'));
      fill(account, facts([['Watching', addressLink(address, true)], ['Confirmed hashes', `${exa(a.hashes)} EH`], ['Confirmed stash', `${exa(a.stash)} stash`], a.exists && ['Since', blockLink(a.born)], a.exists && ['Sent', plural(a.nonce, 'transaction')]]));
    },
  };
}

// ---------------------------------------------------------------------------
/* site-only */
// Mine

const AMSTERDAM_STRATUM = 'ams.hashstash.org:3333';

/** Network hashrate over the listed blocks (newest first). */
function hashrateOf(blocks) {
  const mined = blocks.filter((b) => b.height > 0);
  if (mined.length < 2) return null;
  const seconds = mined[0].time - mined.at(-1).time;
  if (seconds <= 0) return null;
  let work = 0n;
  for (const b of mined.slice(0, -1)) work += BigInt(b.expectedHashes);
  return Number(work) / seconds;
}

function miningSettings(mining, hostname, address, official = false, desktop = null) {
  const setting = (name, value, note) => h('div', { class: 'hs-pool-row' },
    h('div', { class: 'hs-pool-title' }, label(name), note && h('span', { class: 'hs-bounds' }, note)),
    typeof value === 'string' ? copyBox(value) : value);
  const primary = 'stratum+tcp://hashstash.org:3333';
  let pools;
  if (official) {
    pools = [
      setting('Pool 1', primary, 'New Jersey'),
      setting('Pool 2', 'stratum+tcp://' + AMSTERDAM_STRATUM, 'Amsterdam backup'),
      h('p', { class: 'hint' }, 'Use failover mode with the same username and password on both pools.'),
    ];
  } else if (desktop) {
    if (!desktop.listening) return message('warn', 'The mining server is offline. Choose a connection above and save to try again.');
    pools = desktop.mode === 'local'
      ? setting('Local URL', desktop.endpoint, 'This computer only')
      : [
          setting('Pool 1', desktop.endpoint, 'Your node'),
          setting('Pool 2', primary, 'Optional backup · New Jersey'),
          h('p', { class: 'hint' }, 'To use the backup, select failover mode and enter the same username and password on both pools.'),
        ];
  } else pools = nodeMiningSettings(mining, hostname);
  const username = address || h('div', { class: 'row' },
    h('a', { class: 'button small hash', href: '#/wallet' }, 'Get an address'),
    h('span', { class: 'muted small' }, 'Or use your public hash1… address.'));
  return [
    pools,
    setting('Username', username, 'Payout address'),
    setting('Password', 'x'),
    h('p', { class: 'hint' }, address && 'Check your payout address against your wallet. ', 'Use the letter x for the password.'),
    h('details', null, h('summary', null, 'Advanced settings'),
      h('p', { class: 'hint' }, 'Variable difficulty and version rolling are supported. To request a starting share difficulty, use a password such as ', h('code', null, 'd=65536'), '.')),
    official && h('div', { class: 'hs-own-node row spread' },
      h('span', { class: 'small' }, 'Mine on your own node'),
      h('a', { class: 'button small', href: 'https://hashstash.org/node.html' }, icon('download'), 'Download full node')),
  ];
}

function nodeMiningSettings(mining, hostname) {
  if (!mining) return message('warn', 'This node has no mining server.');
  // A loopback address entered in the ASIC points back at the ASIC. An HTTP
  // proxy can also make the website reachable while Stratum is local only.
  const host = hostname.toLowerCase().replace(/\.$/, '');
  const local = ['', 'localhost', '0.0.0.0', '[::]', '[::1]'].includes(host)
    || host.endsWith('.localhost') || host.startsWith('127.') || host.startsWith('[::ffff:7f');
  const port = mining.stratumPort;
  const suggested = mining.publicStratum || (!local && mining.localOnly === false ? `${hostname}:${port}` : null);
  return [
    label(mining.publicStratum ? 'Public Stratum server' : suggested ? 'Suggested server' : 'Server'),
    suggested && copyBox(`stratum+tcp://${suggested}`),
    suggested && !mining.publicStratum && h('p', { class: 'hint' }, 'Check the Stratum host and port with the operator. A web proxy may use a different address.'),
    !suggested && mining.localOnly && message('info', 'This node accepts miners only on its own computer. Enable LAN access to connect a separate ASIC.'),
    h('details', { open: !suggested },
      h('summary', null, 'Mining on your own node'),
      h('div', { class: 'stack tight' },
        h('p', { class: 'muted small' }, 'Use the node computer’s LAN IP in place of NODE_IP. Localhost on an ASIC points to the ASIC itself.'),
        h('p', { class: 'muted small' }, 'Restart your node with ', h('code', null, '--stratum-host NODE_IP'), ' in your usual command. Keep the same data directory and peer settings.'),
        h('p', { class: 'muted small' }, 'Allow the ASIC to reach TCP port ', String(port), ' and set its pool URL to ', h('code', null, `stratum+tcp://NODE_IP:${port}`), '.'))),
  ];
}

// Control requests always go directly to this app, never a wallet data source.
async function desktopRequest(path = '', token, body) {
  if (!desktop) throw new Error('Open the full node app to change settings.');
  const change = body !== undefined;
  if (change && !token) throw new Error('Reload the full node app before saving.');
  const response = await fetch('/api/desktop' + path, {
    method: change ? 'POST' : 'GET', mode: 'same-origin', credentials: 'omit',
    cache: 'no-store', redirect: 'error', referrerPolicy: 'same-origin', signal: AbortSignal.timeout(15000),
    ...(change && { headers: { 'Content-Type': 'application/json', 'X-Hashstash-Token': token }, body: JSON.stringify(body) }),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || 'Node settings are unavailable.'), {
    status: response.status, workers: result.workers,
  });
  return result;
}

function publicMiningCheck(state) {
  if (state.port !== 3333) return h('p', { class: 'hint' }, 'Test this address with a miner outside your local network.');
  const result = h('div', { role: 'status' });
  const button = h('button', { type: 'button', class: 'small', async onclick() {
    button.disabled = true;
    fill(result, 'Checking port 3333…');
    try {
      const { reachable } = await desktopRequest('/check', state.token, {});
      fill(result, reachable ? message('ok', 'New Jersey reached your mining server on TCP port 3333.')
        : message('warn', 'Port 3333 was unreachable. Check your firewall and router port forwarding, then test again.'));
    } catch (error) {
      fill(result, message('error', sentence(error.message)));
    } finally {
      button.disabled = false;
    }
  } }, 'Test from New Jersey');
  return h('div', { class: 'stack tight hs-public-check' },
    h('p', { class: 'hint' }, 'This test shares your public IP with the New Jersey node so it can try connecting on TCP port 3333.'),
    h('div', { class: 'row' }, button), result);
}

function managePeers() {
  const dialog = h('dialog', { class: 'sheet peers', 'aria-labelledby': 'peers-title' });
  const address = h('input', { id: 'peer-address', class: 'mono', required: true, spellcheck: 'false',
    autocomplete: 'off', autocapitalize: 'off', placeholder: 'node.example.org:8443' });
  const add = h('button', { type: 'submit', class: 'hash', disabled: true }, 'Add peer');
  const restore = h('button', { type: 'button', class: 'small', disabled: true,
    onclick: () => update({ action: 'restore' }) }, 'Restore defaults');
  const list = h('div', { class: 'peer-list' }, 'Loading peers…');
  const note = h('div', { role: 'alert' });
  const warning = h('div', { role: 'status' });
  let state, saving = false, request = 0, timer;

  function remove(peer) {
    const allowEmpty = state.peers.length === 1;
    if (allowEmpty && !confirm('Remove your last peer? Your node will stop connecting to other nodes until you add a peer.')) return;
    update({ action: 'remove', address: peer, allowEmpty });
  }

  function render(next) {
    // Keep focus on the same controls while connection status and heights change.
    if (!state || state.peers.length !== next.peers.length ||
        state.peers.some((peer, i) => peer.address !== next.peers[i].address)) {
      fill(list, next.peers.length ? next.peers.map(({ address: peer }) =>
        h('div', { class: 'peer-row' },
          h('div', null, h('div', { class: 'mono' }, peer), h('div', { class: 'peer-state small muted' })),
          h('button', { type: 'button', class: 'small', 'aria-label': 'Remove ' + peer, onclick: () => remove(peer) }, 'Remove')))
        : message('warn', 'No peers configured. Add a peer to sync with the network.'));
    }
    state = next;
    list.querySelectorAll('.peer-state').forEach((line, i) => {
      const { address: peer, status, height } = state.peers[i];
      const label = status === 'connected' ? 'Connected' : status === 'connecting' ? 'Connecting…' : 'Retrying…';
      line.textContent = label + (height == null ? '' : ' · block ' + full(height)) +
        (state.defaults.includes(peer) ? ' · default' : '');
      line.classList.toggle('connected', status === 'connected');
    });
    fill(warning, state.warning && message('warn', state.warning));
  }

  function controls() {
    const busy = saving || !state;
    add.disabled = busy;
    restore.disabled = busy || state.defaults.every((peer) => state.peers.some((p) => p.address === peer));
    for (const button of list.querySelectorAll('button')) button.disabled = busy;
  }

  async function update(body) {
    if (saving || !dialog.open) return;
    clearTimeout(timer);
    const id = ++request;
    if (body) {
      saving = true;
      controls();
      fill(note);
    }
    try {
      const next = await desktopRequest('/peers', state?.token, body);
      if (id !== request || !dialog.open) return;
      render(next);
      if (body?.action === 'add' && address.value === body.address) {
        address.value = '';
        address.focus();
      }
    } catch (error) {
      if (id !== request || !dialog.open) return;
      if (body) fill(note, message('error', sentence(error.message)));
      else fill(warning, message('warn', 'Could not refresh peers. Retrying…'));
    } finally {
      if (id === request && dialog.open) {
        saving = false;
        controls();
        timer = setTimeout(update, 2000);
      }
    }
  }

  dialog.append(h('div', { class: 'stack' },
    h('div', { class: 'row spread' }, h('h2', { id: 'peers-title' }, 'Peers'),
      h('button', { type: 'button', class: 'small', onclick: () => dialog.close() }, 'Close')),
    h('form', { onsubmit(event) {
      event.preventDefault();
      if (state) update({ action: 'add', address: address.value });
    } },
      h('label', { for: address.id }, 'Peer address'),
      h('div', { class: 'peer-entry' }, address, add),
      h('p', { class: 'small muted' }, 'Enter a hostname or IP address. The default port is 8443.'), note),
    warning, list,
    h('div', { class: 'row spread' }, h('span', { class: 'small muted' }, 'Changes are saved on this computer.'), restore)));
  dialog.addEventListener('close', () => {
    clearTimeout(timer);
    dialog.remove();
  });
  document.body.append(dialog);
  dialog.showModal();
  update();
}

function stopNodeButton() {
  const note = h('span', { role: 'alert' });
  const button = h('button', { type: 'button', async onclick() {
    button.disabled = true;
    fill(note);
    try {
      const state = await desktopRequest();
      const warning = state.workers ? ' This will disconnect ' + plural(state.workers, 'worker') + '.' : '';
      if (!confirm('Stop your local Hashstash node?' + warning + ' Open the app again to restart it.')) return;
      const result = await desktopRequest('/stop', state.token, state.workers ? { disconnect: true } : {});
      if (!result.stopping) throw new Error('The node did not confirm shutdown.');
      showStopping();
    } catch (error) {
      fill(note, error.status === 409 && error.workers ? 'A worker just connected. Try again to confirm disconnection.'
        : 'Could not stop the node. ' + sentence(error.message));
    } finally {
      button.disabled = false;
    }
  } }, 'Stop node');
  return h('span', { class: 'hs-stop' }, button, note);
}

function showStopping() {
  clearInterval(refreshTimer);
  window.removeEventListener('hashchange', route);
  ticking = app.view = null;
  app.mounted += 1;
  hideTip();
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  for (const el of document.querySelectorAll('header, footer, #connection')) el.hidden = true;
  document.title = 'Stopping Hashstash';
  const title = h('h1', { tabindex: '-1' }, 'Stopping your node');
  fill(document.getElementById('view'), h('div', { class: 'stack' }, title,
    h('p', { class: 'muted' }, 'You can close this tab. Open the full node app to start Hashstash again.')));
  title.focus();
}

function desktopServer(onSettings) {
  const root = h('div', { class: 'hs-server stack tight' });
  const reload = () => h('button', { type: 'button', class: 'small', onclick: load }, 'Reload settings');
  async function load() {
    fill(root, skeleton('Reading mining settings'));
    try {
      render(await desktopRequest());
    } catch {
      fill(root, message('error', 'Could not read the local mining settings.'), reload());
    }
  }
  function render(state, saved = false) {
    const lan = h('select', null, state.interfaces.map(({ name, address }) =>
      h('option', { value: address, selected: address === state.lanAddress }, address + ' · ' + name)));
    const ip = h('input', { value: state.publicAddress, autocomplete: 'off', spellcheck: 'false', inputmode: 'decimal' });
    const modes = [['local', 'This computer only'], ['lan', 'Local network'], ['public', 'Public internet']];
    const mode = h('div', { class: 'hs-server-modes' }, modes.map(([value, name]) =>
      h('label', null, h('input', { type: 'radio', name: 'mode', value, checked: state.mode === value }), name)));
    const address = field('Network address', lan);
    const publicIP = field('Public IPv4 address', ip);
    const hint = h('div', { class: 'hint' });
    const save = h('button', { class: 'small hash', type: 'submit' }, 'Save settings');
    const cancel = h('button', { class: 'small', type: 'button', onclick: () => render(state) }, 'Cancel');
    const buttons = h('div', { class: 'row' }, save, cancel);
    const inputs = h('fieldset', { class: 'stack tight' }, h('legend', null, 'Mining server'), mode, address, publicIP, hint, buttons);
    const note = h('div', { class: 'stack tight', role: 'status' });
    const test = h('div', null);
    const form = h('form', { oninput: update, onsubmit(event) { event.preventDefault(); apply(false); } }, inputs);
    function update() {
      const current = form.elements.mode.value;
      const noLan = current === 'lan' && !lan.value;
      const changed = current !== state.mode || !state.listening || !!state.warning ||
        (current === 'lan' && lan.value !== state.lanAddress) ||
        (current === 'public' && ip.value.trim() !== state.publicAddress);
      address.hidden = current !== 'lan' || noLan;
      publicIP.hidden = current !== 'public';
      ip.required = !publicIP.hidden;
      buttons.hidden = !changed;
      save.disabled = noLan;
      test.hidden = changed;
      if (current === 'local') {
        fill(hint, 'Choose Local network to connect an ASIC on your home network.');
      } else if (current === 'lan') {
        fill(hint, noLan ? 'No private IPv4 address found. Connect to your network and reload settings.'
          : `Allow TCP port ${state.port} on your private network. Keep the ASIC on the same network as this computer.`);
      } else {
        fill(hint, 'Anyone who can reach this computer can connect. Allow TCP port ', String(state.port),
          ' in your firewall. If you use a router, forward that port to ',
          state.interfaces.length === 1 ? h('code', null, lan.value) : 'this computer’s LAN address', '. Keep the wallet and API ports private.');
      }
      fill(note, noLan && reload(), state.warning && message('warn', state.warning),
        changed && h('p', { class: 'hint' }, 'The current settings stay active until you save.'));
    }
    async function apply(disconnect) {
      const mode = form.elements.mode.value;
      const body = { mode };
      if (mode === 'lan') body.lanAddress = lan.value;
      if (mode === 'public') body.publicAddress = ip.value.trim();
      if (disconnect) body.disconnect = true;
      inputs.disabled = true;
      fill(note, 'Saving…');
      try {
        render(await desktopRequest('', state.token, body), true);
      } catch (error) {
        inputs.disabled = false;
        if (error.status === 409 && error.workers > 0) {
          save.disabled = true;
          fill(note, message('warn', 'Saving will disconnect ', plural(error.workers, 'worker'), '.'),
            h('div', { class: 'row' }, h('button', { type: 'button', class: 'small hash', onclick: () => apply(true) }, 'Disconnect and save')));
        } else fill(note, message('error', sentence(error.message)), reload());
      }
    }
    if (state.mode === 'public' && state.listening) fill(test, publicMiningCheck(state));
    fill(root, form, note, test);
    update();
    if (saved && !note.firstChild) fill(note, message('ok', 'Mining settings saved.'));
    onSettings(state);
  }
  load();
  return root;
}

// Query each selected mining server once, even if it has multiple aliases.
// Keep personal lookups off unselected nodes and third-party mirrors.
function miningSources(selected, origin) {
  const primary = ['https://hashstash.org', 'https://www.hashstash.org', 'https://144.202.10.107'];
  const backup = 'https://45.76.33.157';
  if (!primary.includes(origin) && origin !== backup) return selected.includes(origin) ? [[origin, 'This node']] : [];
  return [
    [selected.find((url) => primary.includes(url)), 'New Jersey'],
    [selected.find((url) => url === backup), 'Amsterdam'],
  ].filter(([url]) => url);
}

async function miningActivity(sources, address, read) {
  return Promise.all(sources.map(async ([url, name]) => {
    try {
      const row = await read(url, 'mining/' + address, undefined, AbortSignal.timeout(3000));
      if (row.address === address && [row.workers, row.accepted].every((v) => Number.isSafeInteger(v) && v >= 0)
          && Number.isFinite(row.hashrate) && row.hashrate >= 0 &&
          (row.lastShareTime === null || (Number.isSafeInteger(row.lastShareTime) && row.lastShareTime > 0 && row.lastShareTime <= 8640000000000))) {
        return { name, row };
      }
    } catch { /* A failed lookup must not appear as zero hashrate. */ }
    return { name, row: null };
  }));
}

// Active workers are local to each server. Block rewards already span the
// whole chain, so display them once, at the wallet's current tip.
function minerHistory(live, tip, height) {
  const rows = live.filter((r) => r.tip === tip && Number.isSafeInteger(r.blocksFound) &&
    r.blocksFound >= 0 && r.blocksFound <= height &&
    typeof r.totalEarned === 'string' && /^(0|[1-9]\d{0,77})$/.test(r.totalEarned));
  const first = rows[0];
  if (!first || rows.some((r) => r.blocksFound !== first.blocksFound || r.totalEarned !== first.totalEarned)) return null;
  return first;
}

function minerSummary(results, tip, height) {
  const live = results.flatMap(({ row }) => row ? [row] : []);
  const last = Math.max(0, ...live.map((row) => row.lastShareTime || 0));
  const sum = (key) => live.reduce((n, row) => n + row[key], 0);
  const workers = sum('workers');
  const history = minerHistory(live, tip, height);
  return [
    h('div', { class: 'hs-miner-nodes' }, results.map(({ name, row }) =>
      h('span', { class: !row ? 'unavailable' : row.workers ? 'connected' : '' },
        name, ' · ', row ? (row.workers ? plural(row.workers, 'worker') : 'Idle') : 'Unavailable'))),
    live.length ? facts([
      ['Estimated hashrate', rate(sum('hashrate'))],
      ['Accepted shares', full(sum('accepted'))],
      ['Last share', last ? h('time', { title: when(last) }, since(last)) : workers ? 'Waiting' : '—'],
      ['Blocks found', history ? full(history.blocksFound) : '—'],
      ['Total earned', history ? hashes(BigInt(history.totalEarned)) : '—'],
    ]) : message('warn', 'Mining statistics are unavailable. Retrying automatically.'),
    live.length > 0 && h('p', { class: 'hint' }, live.length < results.length ? 'Partial totals. ' : '',
      'Share counts reset on reconnect. ', history ? 'Earnings include all block rewards and miner fees paid to this address.' : 'Block history is unavailable at this tip.'),
  ];
}

function mineView(root) {
  const helpers = { h, fill, full, when, since, rate, difficultyText, help };
  const stream = blockStream(helpers);
  const charts = trendCharts(helpers);
  const official = PUBLIC_NODES.includes(site);
  const sources = miningSources(origins, location.origin);
  const settings = h('div', { class: 'stack tight hs-pool-settings' });
  const activity = h('div', { class: 'stack tight hs-mine-stats' });
  const lookup = h('input', { class: 'mono', placeholder: 'Public address · hash1…', 'aria-label': 'Miner payout address',
    autocomplete: 'off', spellcheck: 'false', required: true, value: me() || '' });
  const error = h('div', { role: 'alert' });
  let payout = me();
  const check = (event) => {
    event.preventDefault();
    try {
      payout = encodeAddress(decodeAddress(lookup.value.trim()));
      lookup.value = payout;
      fill(error);
      fill(activity, skeleton('Checking miners'));
      refreshView();
    } catch {
      fill(error, message('error', 'Enter a valid public hash1… address.'));
    }
  };
  const miners = h('section', { class: 'card stack hs-miners' }, h('h2', null, 'Your miners'),
    sources.length ? [
      h('form', { class: 'hs-miner-lookup', onsubmit: check }, lookup, h('button', { type: 'submit' }, 'Check')),
      error, activity,
    ] : h('p', { class: 'hint' }, 'Select a mining server in Wallet nodes to see activity here.'));
  const stats = h('div', { class: 'hs-mine-stats' });
  const loading = skeleton('Loading mining data', 3);
  const content = h('div', { class: 'stack hs-monitor', hidden: true },
    h('div', { class: 'hs-mine-info' },
      h('section', { class: 'card stack hs-connect' },
        h('div', { class: 'hs-section-head' }, h('h2', null, 'Connect a Bitcoin ASIC'), h('span', { class: 'hs-bounds' }, 'Solo · Stratum v1')),
        h('p', { class: 'muted small' }, 'Find a block to earn its full reward in hashes plus the miner’s share of fees. Ordinary shares track your hashrate.'),
        desktop && desktopServer((state) => fill(settings, miningSettings(null, location.hostname, me(), false, state))),
        settings),
      h('div', { class: 'stack hs-mine-side' }, miners,
        h('section', { class: 'card stack' }, h('h2', null, 'Mining overview'), stats))),
    stream.element, charts.element);
  root.append(h('div', { class: 'stack' }, banner('Mine'), loading, content));
  let latest, connection;
  return {
    poll: true,
    async refresh(alive) {
      const s = app.status;
      loading.remove();
      content.hidden = false;
      const nextConnection = `${s.mining?.stratumPort}:${s.mining?.localOnly}:${s.mining?.publicStratum}:${me()}`;
      if (!desktop && nextConnection !== connection) {
        connection = nextConnection;
        fill(settings, miningSettings(s.mining, location.hostname, me(), official));
      }
      if (!payout) {
        fill(activity, h('p', { class: 'hint' }, 'Enter your payout address to check live shares, hashrate and total earnings.'));
      } else if (sources.length) {
        if (!activity.hasChildNodes()) fill(activity, skeleton('Checking miners'));
        const selected = payout;
        miningActivity(sources, selected, client.transport).then((results) => {
          if (alive()) fill(activity, h('span', { class: 'addr muted', title: selected }, short(selected)), minerSummary(results, s.tip, s.height));
        });
      }
      const changed = latest?.[0]?.hash !== s.tip;
      const blocks = changed ? await api('blocks?limit=100') : latest;
      if (!alive()) return;
      latest = blocks;
      stream.update(blocks);
      if (changed) charts.update(networkHistory(blocks));
      const recent = blocks.filter((b) => b.height > 0).slice(0, 30);
      const speed = hashrateOf(recent);
      const server = sources.find(([origin]) => origin === s.sources[0])?.[1];
      fill(stats, facts([
        ['Next block reward', hashes(s.nextBlock.reward)],
        ['Next difficulty', h('span', { title: String(s.nextBlock.difficulty) }, difficultyText(s.nextBlock.difficulty))],
        ['Target interval', `${full(s.nextBlock.blockTime)} s`],
        ['Block limit', `${full(s.nextBlock.maxBytes)} bytes`],
        ['Network average', speed === null ? '—' : `${rate(speed)} · ${plural(recent.length, 'block')}`],
        // This node cannot report worker statistics for another mining server.
        server && !s.mining?.publicStratum && [official ? server + ' miners' : 'Miners on this node', s.mining ? full(s.mining.miners) : '—'],
        server && !s.mining?.publicStratum && [official ? server + ' hashrate' : 'Node hashrate', s.mining ? rate(s.mining.hashrate) : '—'],
        ['Latest block', s.height > 0 ? [blockLink(s.height), ' · ', since(s.tipTime)] : 'Waiting'],
      ]));
    },
  };
}

/* end site-only */
// ---------------------------------------------------------------------------
// Pages and the clock

const ROUTES = [
  [/^(?:side-systems|how-it-works|buyback|example)?$/, homeView, 'overview'],
  [/^wallet(?:\/(receive|send|activity))?$/, walletView, 'wallet'],
  [/^tx\/([0-9a-f]{64})$/, transactionView, 'explorer'],
  [/^governance$/, governanceView, 'governance'],
  [/^proposal\/(\d{1,10})$/, proposalView, 'governance'],
  [/^explorer$/, explorerView, 'explorer'],
  [/^block\/([0-9a-f]{64}|\d{1,15}|latest)$/, blockView, 'explorer'],
  [/^account\/([a-z0-9]{8,90})$/, accountView, 'explorer'],
  /* site-only */
  [/^mine$/, mineView, 'mine'],
  /* end site-only */
];

function route() {
  const path = location.hash.replace(/^#\/?/, '');
  const root = document.getElementById('view');
  for (const dialog of document.querySelectorAll('dialog.sheet[open]')) dialog.close();
  root.replaceChildren();
  hideTip(); // an explanation left up would belong to nothing on the new page
  app.mounted += 1;
  let section = null;
  app.view = null;
  for (const [pattern, view, name] of ROUTES) {
    const match = pattern.exec(path);
    if (!match) continue;
    app.view = view(root, ...match.slice(1));
    section = name;
    break;
  }
  if (!app.view) root.append(h('div', { class: 'stack' }, h('h1', null, 'Nothing here'), h('p', null, h('a', { href: '#/' }, 'Back to the start'))));
  for (const link of document.querySelectorAll('#nav a')) {
    const active = link.dataset.route === section;
    link.classList.toggle('here', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (!root.textContent.trim() && !root.querySelector('.skeleton')) root.prepend(skeleton('Loading details', 3));
  if (section === 'wallet' && me()) root.append(lightControls());
  paintLight();
  window.scrollTo(0, 0);
  refreshView();
}

let refreshing = 0;
function nodeNotice(status) {
  if (status.sync?.behind) {
    return status.peers === 0
      ? 'No peers connected. Sync is incomplete. Balances and markets may be out of date.'
      : 'This node is syncing. Wait for it to catch up before relying on balances or placing orders.';
  }
  return status.peers === 0 ? 'No peers connected. This node may be out of date.' : '';
}

function connectionMessage(error) {
  const target = document.getElementById('connection');
  const text = error || nodeNotice(app.status);
  if (target.dataset.note === text) return;
  target.dataset.note = text;
  const kind = error || app.status?.sync?.behind ? 'warn' : 'info';
  fill(target, text ? message(kind, text, error && h('button', { type: 'button', class: 'small', onclick: () => tick(true) }, 'Retry')) : null);
}

async function refreshView(retry = true) {
  if (!app.view || !app.status) return;
  const token = ++refreshing;
  const mounted = app.mounted;
  const alive = () => mounted === app.mounted && token === refreshing;
  try {
    await app.view.refresh(alive);
    if (alive()) {
      document.querySelector('#view > .skeleton')?.remove();
      if (app.online) connectionMessage();
    }
  } catch (e) {
    if (alive()) {
      // Retry the whole page, including status and all parallel reads.
      // Never substitute an account from a new tip into the old page.
      if (retry && e instanceof TipChanged) return tick(true, false);
      last = '';
      connectionMessage(`Could not update this page. ${sentence(e.message)} Displayed values may be out of date.`);
    }
  }
}

function paintTip() {
  const dot = document.getElementById('tip-dot');
  const text = document.getElementById('tip-text');
  if (app.online === false) {
    dot.className = 'dot down';
    text.textContent = 'sync unavailable';
    return;
  }
  const s = app.status;
  if (!s) return;
  dot.className = `dot ${s.height > 0 && Date.now() / 1000 - s.tipTime < 3600 ? 'live' : ''}`;
  text.textContent = s.sync?.behind ? `syncing · ${full(s.height)} / ${full(s.sync.headers)}` : s.height > 0 ? `block ${full(s.height)} · ${since(s.tipTime)}` : 'waiting for first block';
  const chain = document.getElementById('chain');
  chain.textContent = `chain ${s.chainId.slice(0, 12)}…`;
  chain.title = s.chainId;
}

let last = '';
let ticking = null;
async function tick(force = false, retry = true) {
  if (ticking && !force) return;
  const token = Symbol();
  ticking = token;
  try {
    const snapshot = await client.sync();
    const s = snapshot.status;
    if (token !== ticking) return;
    app.snapshot = snapshot;
    app.status = s;
    app.online = true;
    // Peer loss, reconnection and new headers can all happen between blocks.
    const now = `${s.tip}:${s.mempool}:${s.peers === 0}:${!!s.sync?.behind}`;
    if (force === true || now !== last || app.view?.poll) {
      last = now;
      refreshView(retry);
    }
  } catch (error) {
    if (token !== ticking) return;
    app.online = false;
    last = '';
    connectionMessage(`Could not verify the chain. ${sentence(error.message)} Displayed values may be out of date.`);
  } finally {
    if (token === ticking) ticking = null;
  }
  paintTip();
  paintLight();
}

loadWallet();
if (standalone && !location.hash) history.replaceState(null, '', '#/wallet');
window.addEventListener('hashchange', route);
route();
tick(true);
/* site-only */
if (desktop) document.getElementById('node-link')?.replaceWith(
  h('button', { type: 'button', class: 'hs-peers', 'aria-haspopup': 'dialog', onclick: managePeers }, 'Peers'), stopNodeButton());
const refreshTimer =
/* end site-only */
setInterval(tick, POLL_MS);
