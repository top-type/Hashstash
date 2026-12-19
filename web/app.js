// The hashstash site. It reads the chain from this server's node (under api/) and signs
// nothing: it holds no key. Its wallet watches an address, and whatever is sent from it is
// written out as a request for the cold wallet, which signs it somewhere else.
import { encodeAddress, decodeAddress, txSize, parseAmount, exa, exaShort, human, toHex, fromHex } from './lib/hashstash.js';
import { makeRequest, readRequest, describeRequest, readSigned, readAnswer, memoWords, cutCharacter, readHandoffFile, saveHandoffFile } from './lib/offline.js';
import { reviewCost, orderLock } from './lib/review.js';
import { networkHistory, blockStream, trendCharts } from './lib/metrics.js';

const POLL_MS = 5000;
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
};
/** What each of them means, for the question mark beside it. */
const MEANINGS = {
  rent: 'What every account pays each block for being kept in the ledger. It goes into the buyback. An account that cannot pay is deleted, unless it holds stash: then it owes the rent.',
  fee: 'The least a transaction has to pay for each of its bytes, so a long memo costs what it takes up. Every fee is shared between the miner of the block and the buyback.',
  backing: 'The fewest hashes a new proposal has to be backed with. The backing of the proposal that is taken up is not returned: it joins the buyback, which buys stash and burns it.',
  lead: 'How long a proposal has to stay the best-backed one before it is taken up: so many block times. The time is counted only while blocks are coming.',
  window: "How long one outcome has to keep leading a proposal's two markets before it is final: so many block times. The time is counted only while blocks are coming.",
  miners: 'How every transaction fee is shared: this much to the miner of the block, against this much to the buyback.',
  stash: 'Stash accrues for the next sale as the governance clock advances. One day is 86,400 seconds on that clock. Rate changes affect only future accrual. Only a market that settles can mint it.',
  blocktime: 'The seconds between blocks that the difficulty aims for.',
  blocksize: 'The most bytes a block may hold.',
};
const priceText = (p) => `${p.priceApproximate ? '≈' : ''}${p.price}`;
const perStash = (p) => `${priceText(p)} EH per stash`;
const stepText = (step) => (step.direction === 'up' ? `raise the ${PARAMETERS[step.param]} by half` : `halve the ${PARAMETERS[step.param]}`);

const app = { status: null, online: null, view: null, mounted: 0, watch: null };

// ---------------------------------------------------------------------------
// Small helpers

/** Builds an element. Text always goes in as text, never as markup. */
function h(tag, props, ...children) {
  const el = document.createElement(tag);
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
  el.replaceChildren(...h('div', null, ...children).childNodes);
  return el;
}

async function api(path, body) {
  let response;
  try {
    response = await fetch(`api/${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : { cache: 'no-store' });
  } catch {
    throw new Error('Cannot reach the node');
  }
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(`The node answered ${response.status}`);
  }
  if (!response.ok) throw Object.assign(new Error(data.error ?? `request failed (${response.status})`), { status: response.status });
  return data;
}

const sentence = (text) => {
  const s = String(text);
  return s.charAt(0).toUpperCase() + s.slice(1) + (/[.!?]$/.test(s) ? '' : '.');
};
const full = (value) => BigInt(value).toLocaleString('en-US');
const plural = (n, one, many = `${one}s`) => `${full(n)} ${BigInt(n) === 1n ? one : many}`;
const short = (address) => (address.length > 22 ? `${address.slice(0, 12)}…${address.slice(-6)}` : address);

/**
 * The pictures on the cards of the first page, and what each shows, in words for whoever
 * cannot see it. Each shows what its thing is for. The glowing liquid is hashes, a blue
 * sphere is stash and a stone bowl is an account, in every one of them. A sphere is the
 * liquid gone cold in water: that is the only way one comes to be, in any picture.
 */
const PICTURES = {
  hashes: 'One person tips a stone bowl and pours glowing liquid into the bowl another person holds out.',
  stash: 'Two hands held together around one glowing blue sphere.',
  rig: 'A mining machine with two glowing fans. Glowing liquid pours from under it into a stone bowl.',
  pool: 'Hands pour glowing liquid from a stone bowl into a pool of clear water, and steam rises. In the water lies a row of balls: the first still glowing orange, the next going blue around a glowing heart, the last ones blue. Other hands lift a blue sphere out of the water.',
  buyback: 'A big stone bowl full of glowing liquid. A hand has let go of a blue sphere above it. Two that fell before are cracked and burning with blue flame.',
};
/** One of them. Browsers keep a picture for a day, so the number goes up when pictures are replaced. */
const picture = (name, wide = false) => h('img', { class: wide ? 'art wide' : 'art', src: `art/${name}.webp?v=7`, alt: PICTURES[name], loading: 'lazy' });

// All action symbols share a single stroke width and keep their text labels.
const paths = {
  wallet: 'M19 8V5a2 2 0 0 0-2-2L5 6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1V9a1 1 0 0 0-1-1H3m18 5h-5a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1h5',
  governance: 'M3 9 12 3l9 6H3Zm2 3v6m7-6v6m7-6v6M3 21h18',
  explorer: 'M3 7l9-5 9 5v10l-9 5-9-5V7Zm0 0 9 5 9-5m-9 5v10',
  mine: 'M3 21 16 8M8 4q6-3 11 4 4 5 1 10L8 4Z',
  receive: 'M5 5v14h14M5 19 19 5',
  send: 'M5 19 19 5M5 5h14v14',
  buy: 'M3 7h17l-4-4m5 14H4l4 4',
  activity: 'M2 12h5l3-8 4 16 3-8h5',
  copy: 'M8 10a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9Zm7-6V3H5a2 2 0 0 0-2 2v10h1',
  check: 'm4 12 5 5L20 6',
  eye: 'M2 12Q12-4 22 12 12 28 2 12ZM9 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0Z',
  offline: 'M4 10h16v11H4ZM7 10V7a5 5 0 0 1 10 0v3m-5 5v2',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
  right: 'M3 12h17m-7-7 7 7-7 7',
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
  const places = Math.max(0, ...parts.map((m) => (m?.[2] ?? '').length));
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
const stat = (label, value, note) => h('div', { class: 'stat' }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value), note ? h('div', { class: 'note' }, note) : null);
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
 * The nine numbers a proposal can change, as they stand now. A proposal halves one or raises
 * it by half; where proposals have moved one, its cell says by how much.
 */
function parameters(s) {
  hideTip(); // the cells are made anew, and an explanation would be left behind without its mark
  const cards = {
    rent: [hashes(s.rent.perBlock), 'each account, each block'],
    fee: [hashes(s.minimums.feePerByte), 'each byte of a transaction'],
    backing: [coin(s.minimums.backing, 'hashes', exaShort(s.minimums.backing, true)), 'to enter a proposal'],
    lead: [ago(s.governance.leadSeconds), `in the lead · ${plural(s.governance.leadPeriod, 'block time')}`],
    window: [ago(s.governance.windowSeconds), `of one outcome leading · ${plural(s.governance.stabilityWindow, 'block time')}`],
    miners: [`${s.feeSplit.miners} : ${s.feeSplit.buyback}`, 'miners to buyback'],
    stash: [stash(s.stashPerDay), 'per day on the governance clock'],
    blocktime: [`${full(s.nextBlock.blockTime)} s`, 'between blocks'],
    blocksize: [`${full(s.nextBlock.maxBytes)} bytes`, 'a block at most'],
  };
  // One panel of nine cells, three to a row: what accounts pay, how a proposal is timed and
  // fees are shared, and what a block is.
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
const banner = (kind, title, ...extra) => h('section', { class: `banner ${kind}` }, h('div', { class: 'inner' }, h('h1', null, title), extra));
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

/** Network hashrate over the listed blocks (newest first): the work in them over the time they took. */
function hashrateOf(blocks) {
  const mined = blocks.filter((b) => b.height > 0);
  if (mined.length < 2) return null;
  const seconds = mined[0].time - mined.at(-1).time;
  if (seconds <= 0) return null;
  let work = 0n;
  for (const b of mined.slice(0, -1)) work += BigInt(b.expectedHashes);
  return Number(work) / seconds;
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
// Both links serve the same standalone file. A new tab has no opener and
// the dashboard receives neither a key nor a message from the signer.
const COLD_ON_GITHUB = 'https://github.com/top-type/Hashstash/blob/main/web/cold.html';
function coldWalletLinks(primary = false) {
  return h('div', { class: 'row cold-links' },
    h('a', { class: primary ? 'button hash' : 'button small', href: 'cold.html', target: '_blank', rel: 'noopener noreferrer' }, 'Open cold wallet', icon('send')),
    h('a', { class: primary ? 'button' : 'button small', href: 'cold.html', download: 'hashstash-cold-wallet.html' }, icon('download'), 'Download cold wallet'));
}

/**
 * Asks for a signature made somewhere else: shows the request for the cold wallet, takes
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
        h('h2', { id: 'sign-title', tabindex: '-1', autofocus: true }, 'Sign it offline'),
        coldWalletLinks(),
        h('p', { class: 'muted small' }, 'Keep this window open. Move the request to the offline wallet, review it and sign. Bring back only the signed reply.'),
        order && h('p', { class: 'muted small' }, 'Use the updated cold wallet. Check the price, full order amount and fee offline before signing.'),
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

// Review the very same request that will go to the offline device. Keep the
// memo in its own bounded area, separate from the wallet's instructions.
function confirmReview(request, cost, minimums) {
  const { tx, terms } = request;
  const { does, memo, facts: details } = describeRequest(request);
  const title = { transfer: 'Transfer', bid: 'Bid', offer: 'Offer', propose: 'Proposal', back: 'Backing', buyback: 'Buyback payment' }[tx.type];
  const eh = (value) => `${exa(value)} EH`;
  return new Promise((resolve, reject) => {
    const dialog = h('dialog', { class: 'sheet review', 'aria-labelledby': 'review-title' });
    const next = h('button', { type: 'button', class: 'hash', onclick: () => dialog.close('continue') }, 'Continue to offline signing');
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
        h('p', { class: 'muted small' }, 'Balances are estimates for the next block. Check the details again on the offline device.'),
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
  const current = () => Promise.all([api('status'), api(`account/${address}`)]);
  const [status, account] = await current();
  if (!account.exists) throw new Error('Receive hashes at this address before sending');
  const tx = { ...fields, nonce: account.nextNonce, born: account.born };
  const size = txSize(tx);
  const fee = fields.fee ?? BigInt(status.minimums.feePerByte) * BigInt(size);
  const order = tx.type === 'bid' || tx.type === 'offer';
  const proposalHex = order ? (await api(`proposal/${tx.proposal}/transaction`)).proposalHex : undefined;
  const text = makeRequest({ ...tx, fee }, address, status.chainId, proposalHex);
  const request = readRequest(text);
  const cost = reviewCost(request, account, status, size);
  stillHere();
  await confirmReview(request, cost, status.minimums);
  stillHere();
  const submit = async (answer) => {
    const hex = readAnswer(answer, text);
    const [latest, wallet] = await current();
    const check = reviewCost(request, wallet, latest, size);
    if (check.total !== cost.total || check.lock.stash !== cost.lock.stash) throw new Error('Your locked funds changed. Review a new request');
    if (tx.type === 'back') {
      const p = await api(`proposal/${tx.proposal}`);
      if (p.key !== tx.key || p.status !== 'competing') throw new Error('This proposal is no longer competing. Review the current proposals');
    }
    if (order) {
      const [open] = await api('proposals?status=open');
      if (open?.id !== tx.proposal || open.key !== tx.key) throw new Error('That market is no longer open. Review the current proposal before placing another order.');
    }
    stillHere();
    const { id } = await api('tx', { hex });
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

// The same 6 EH backs both bids. One other buyer bids in Pass only, so
// both markets start one stash short. All offers here are newly issued.
function governanceExample() {
  const price = 2;
  const budget = 6;
  const buyback = budget / price;
  const scheduled = 4;
  const scenarios = [
    ['Pass only', 1, 0, 'Pass wins. At 2 EH, your bid covers the last stash in Pass. One stash is still unsold in Fail. You buy one stash and the author receives the reward.'],
    ['Fail only', 0, 1, 'Fail wins. You buy one stash and the author receives nothing.'],
    ['Either outcome', 1, 1, 'Fail wins. Both markets sell out at 2 EH, so the test can’t tell which outcome buyers value more. You buy one stash in Fail.'],
    ['Neither', 0, 0, 'Neither market settles. No one buys stash and the reward goes unpaid.'],
  ];
  const books = h('div', { class: 'stack' });
  const result = h('div', { class: 'stack tight example-result', role: 'status', 'aria-atomic': 'true' });
  const buttons = scenarios.map(([name], i) => h('button', { type: 'button', class: 'small', onclick: () => show(i) }, name));
  function show(i) {
    const [, pass, fail, outcome] = scenarios[i];
    buttons.forEach((button, index) => button.setAttribute('aria-pressed', String(index === i)));
    const market = (side, yours, other, supply) => {
      const bids = buyback + other + yours;
      const units = (kind, count) => Array.from({ length: count }, () => h('span', { class: kind }));
      const meter = h('div', { class: 'example-units', role: 'progressbar', 'aria-label': marketName(side) + ' coverage',
        'aria-valuenow': 100 * bids / supply, 'aria-valuetext': `${bids} of ${supply} stash. Buyback ${buyback}, other buyers ${other}, you ${yours}.` },
        units('pool-bid', buyback), units('other-bid', other), units('your-bid', yours), units('unfilled', supply - bids));
      return h('div', { class: 'stack tight' },
        h('div', { class: 'row spread' }, h('strong', null, marketName(side)), 'Bids for ' + bids + ' of ' + supply + ' stash'), meter);
    };
    fill(books, market('mint', pass, 1, scheduled + 1), market('nonmint', fail, 0, scheduled));
    const issued = fail ? scheduled : pass ? scheduled + 1 : 0;
    fill(result, h('p', null, outcome), issued
      ? h('p', { class: 'muted' }, `The chain issues ${issued} stash. The buyback buys and burns ${buyback}, leaving `, h('strong', { class: 'stash' }, `${issued - buyback} new stash`), ' in circulation.')
      : h('p', { class: 'muted' }, `No stash is issued or burned. The buyback’s unused ${budget} EH are burned.`));
  }
  show(0);
  return h('section', { class: 'card grid two governance-example', id: 'example' },
    h('div', { class: 'stack tight' },
      label('Example proposal · Simulation'),
      h('h2', null, 'Reward the author of a popular guide'),
      h('p', null, 'A guide brought new people to Hashstash. Rewarding its author might encourage others to spread the word. Would demand from new holders outweigh the extra stash issued for the reward?'),
      h('p', null, 'The proposer sets a price of ', h('strong', { class: 'hash' }, price + ' exahashes (EH) per stash'), '. The chain offers 4 stash either way. Pass adds 1 extra stash to pay the author 2 EH.'),
      h('p', null, 'The buyback has ', h('strong', { class: 'hash' }, budget + ' EH'), ', enough to bid for ', h('strong', { class: 'stash' }, buyback + ' stash'), ' in each market. One other buyer bids for 1 stash in Pass.'),
      h('p', { class: 'muted small' }, 'The buyback stays the same in every scenario. Try changing when you’d be willing to buy.')),
    h('div', { class: 'stack' },
      h('div', { class: 'stack tight' },
        h('h3', { id: 'example-bid' }, 'When would you buy at 2 EH?'),
        h('div', { class: 'row', role: 'group', 'aria-labelledby': 'example-bid' }, buttons)),
      h('div', { class: 'row example-key' },
        h('span', { class: 'pool-bid' }, 'Buyback'), h('span', { class: 'other-bid' }, 'Other buyer'),
        h('span', { class: 'your-bid' }, 'Your bid'), h('span', { class: 'unfilled' }, 'Unsold')),
      books, result,
      h('p', { class: 'muted small' }, 'Simulation only. The lead must hold for the full decision period.')));
}

function homeView(root) {
  const stats = h('div', { class: 'grid stats' }, skeleton('Loading network totals', 4));
  const artCard = (name, title, tone, text, route) => h('a', { class: 'card flat story', href: '#/' + route, 'aria-label': title },
    picture(name, name === 'pool'),
    h('div', { class: 'body' },
      h('div', { class: 'row' }, h('h2', { class: tone }, title), icon('send')),
      h('p', { class: 'muted' }, text)));
  root.append(h('div', { class: 'stack landing' },
    h('section', { class: 'hero' },
      h('div', { class: 'inner' },
        h('h1', null, 'Permissionless', h('br'), h('span', { class: 'governance-title' }, 'governance.')),
        h('p', null, 'Hashstash is a proof-of-work blockchain where anyone can propose a payment or a rule change. People decide together by trading two tokens, ', h('strong', { class: 'hash' }, 'hashes'), ' and ', h('strong', { class: 'stash' }, 'stash'), '.'),
        h('div', { class: 'row' },
          h('a', { class: 'button hash', href: '#/how-it-works' }, 'How it works', icon('right')),
          h('a', { class: 'button', href: '#/governance' }, icon('governance'), 'View proposals')))),
    h('section', { class: 'stack tight why-tokens', id: 'how-it-works' },
      h('h2', null, 'Why two tokens?'),
      h('p', null, 'Would people pay more ', h('strong', { class: 'hash' }, 'hashes'), ' for one ', h('strong', { class: 'stash' }, 'stash'), ' if a proposal went ahead? Having a second token to spend lets people answer with real offers to trade. Anyone can verify those offers.'),
      h('div', { class: 'grid why-grid' },
        h('div', null, h('h3', null, 'What are hashes?'),
          h('p', null, 'Miners earn hashes for securing the chain. You can keep them, send them or buy stash. If miners do twice the work with the same electricity, they can expect twice as many new hashes. That extra work creates no stash.')),
        h('div', null, h('h3', null, 'Why save in stash instead?'),
          h('p', null, 'Governance is designed to select proposals that make each stash worth more hashes. If it works, you could sell the stash you hold today for more hashes later. Traders can be wrong, so the price can also fall.')),
        h('div', null, h('h3', null, 'Why not a stablecoin?'),
          h('p', null, 'Some stablecoin issuers can block transfers. If a decision depended on those trades, the issuer could censor governance. Both Hashstash tokens trade directly on the chain without an outside issuer.')))),
    h('section', { class: 'stack market-intro', id: 'markets' },
      h('h2', null, 'One proposal, two markets'),
      h('p', null, 'Anyone can back a proposal with hashes. The proposal that keeps the most backing gets two markets, one for each possible outcome. The proposer sets the same asking price in both.'),
      h('p', null, 'Suppose the asking price is ', h('strong', { class: 'hash' }, '2 exahashes (EH) per stash'), '. How much would you be willing to pay in each case?'),
      h('div', { class: 'grid outcomes' },
        h('div', { class: 'card stack tight' },
          h('h3', { class: 'mint' }, 'Pass'), h('p', null, 'Buy or sell stash if the proposal goes ahead.'),
          h('p', null, 'You’d pay up to 3 EH. ', h('strong', { class: 'mint' }, 'At 2 EH, you bid.'))),
        h('div', { class: 'card stack tight' },
          h('h3', { class: 'nonmint' }, 'Fail'), h('p', null, 'Buy or sell stash if the proposal is rejected.'),
          h('p', null, 'You’d pay up to 1 EH. ', h('strong', { class: 'nonmint' }, 'At 2 EH, you sit out.')))),
      h('p', null, 'If Pass were cheaper, you might simply be choosing the better deal. With both priced at 2 EH, your bid in Pass alone suggests the proposal is what makes that price worth paying.'),
      h('h3', null, 'How does the chain decide?'),
      h('p', null, 'Anyone can bid hashes or offer their own stash in either market or both. Each order commits real tokens. Both markets start with the same amount of new stash, which builds up over time. Pass adds extra stash to pay for the proposal.'),
      h('p', null, h('strong', null, 'The proposal passes only if Pass sells out and Fail does not.'), ' That suggests stash is worth more with the proposal. The test can’t say how much more.'),
      h('h3', null, 'How does the proposer choose the price?'),
      h('p', null, 'The proposer estimates the highest price each market can support. Say they expect all the stash to sell at up to 1 EH per stash in Fail and 3 EH in Pass, even with the extra stash. They aim for a price between those estimates.'),
      h('div', { class: 'grid price-comparison' },
        h('div', null, h('strong', null, '1 EH · Too low'), h('p', null, 'Both markets sell out. Fail wins.')),
        h('div', null, h('strong', { class: 'mint' }, '2 EH · Between the two'), h('p', null, 'Only Pass sells out. The proposal passes.')),
        h('div', null, h('strong', null, '4 EH · Too high'), h('p', null, 'Neither market sells out. No trades happen.'))),
      h('p', { class: 'muted' }, 'The proposer sets the price when submitting the proposal. Actual orders decide the result. Fail wins whenever it sells out. Only the winning market trades after the result holds long enough.')),
    h('section', { class: 'card flat buyback-intro', id: 'buyback' },
      h('div', { class: 'stack tight' },
        h('h2', null, 'The chain also buys stash'),
        h('p', null, 'Hashstash uses the hashes it collects to place the same bid for stash in both markets. This is the ', h('strong', { class: 'hash' }, 'buyback'), '.'),
        h('p', null, 'You can send hashes at any time. You can sell stash only in a winning market, at the proposal’s price. The chain burns the stash it buys, permanently removing it from circulation. This can offset some or all of the new supply.'),
        h('p', null, 'A proposal could increase future buybacks per stash. It could also attract people who want to hold stash as a store of value. ', h('strong', null, 'The price can rise even if the buyback stays the same.')),
        h('p', { class: 'muted small' }, 'Holding stash pays no dividend. Neither a sale nor a higher price is guaranteed.')),
      h('figure', null, picture('buyback', true),
        h('figcaption', null, h('h3', null, 'Where do the hashes come from?'),
          h('p', { class: 'muted' }, 'The buyback collects the selected proposal’s backing, a share of transaction fees, account rent and direct payments. Side systems can contribute fees, and projects can send profits or investment returns.')))),
    governanceExample(),
    h('section', { class: 'stack' },
      h('div', { class: 'row section-heading' }, h('h2', null, 'Live network'), h('a', { class: 'inline-link', href: '#/explorer' }, 'Explore the chain', icon('right'))),
      stats,
      h('div', { class: 'row section-heading' }, h('h2', null, 'How to take part'), h('a', { class: 'inline-link', href: '#/wallet' }, me() ? 'My wallet' : 'Open wallet', icon('right'))),
      h('div', { class: 'grid participate' },
        artCard('pool', 'Make a proposal', '', 'Propose a payment or a rule change. Anyone can back it with hashes. The proposal that stays ahead goes to market.', 'governance'),
        artCard('stash', 'Trade stash', 'grad-stash', 'Bid hashes for stash or offer your own stash in either market or both. Only the winning market trades. The buyback bids alongside you.', 'governance'),
        artCard('hashes', 'Get hashes', 'grad-hash', 'Receive hashes from another address or earn them by mining. Use them to back proposals, buy stash or pay someone directly.', 'wallet'),
        artCard('rig', 'Mine blocks', '', 'Use a Bitcoin ASIC. Each block rewards the miner with hashes equal to the expected work to find it, plus a share of fees.', 'mine')),
      h('p', { id: 'side-systems', class: 'muted small' }, 'Independent side systems can help Hashstash scale by handling activity off the main chain. They can return fees to the buyback and propose payouts for the chain to approve.')),
  ));
  return {
    refresh() {
      const s = app.status;
      const g = s.governance;
      fill(stats,
        stat('Circulating hashes', hashes(s.hashes.circulating)),
        stat('Stash supply', stash(s.stash.supply)),
        stat('Next buyback', h('a', { class: 'inline-link', href: '#/buyback' }, hashes(s.buyback), icon('right'))),
        stat(g.underConsideration ? 'Open proposal' : 'Proposals competing',
          h('a', { class: 'inline-link', href: '#/governance' }, g.underConsideration ? `#${g.underConsideration}` : full(g.competing), icon('right'))));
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
    const characters = Array.from(text);
    return `${quote}${characters.slice(0, most).join('')}${part || characters.length > most ? '…' : ''}${quote} (${full(length)} bytes)`;
  };
  // Where only the start is here, it may stop in the middle of a character: read up to that character.
  const words = memoWords(part ? bytes.subarray(0, bytes.length - cutCharacter(bytes)) : bytes);
  if (words !== null) {
    const flat = words.replace(/\n+/g, ' ');
    if (!part && flat === words && Array.from(words).length <= 120) return { line: `"${words}"`, whole: null };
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
const txTypes = { transfer: 'Transfer', bid: 'Buy order', offer: 'Sell order', propose: 'Proposal', back: 'Backing', buyback: 'Buyback payment' };
const txBadge = (item) => h('span', { class: `pill ${item.status === 'confirmed' ? 'stash' : item.status === 'pending' ? 'hash' : ''}` },
  item.status === 'confirmed' ? 'Confirmed' : item.status === 'pending' ? 'Pending' : 'Unknown');
const indexRange = (data) => data.fromHeight === null ? 'No blocks indexed yet.' : `Indexed from block ${full(data.fromHeight)} through ${full(data.tipHeight)}.`;

function activityList(data) {
  const { address, items } = data;
  return [
    items.length ? h('div', { class: 'activity-list' }, items.map((item) => {
      const { tx } = item;
      const incoming = tx.from !== address;
      const self = tx.to === address && !incoming;
      const transfer = tx.type === 'transfer';
      const title = transfer && !self ? (incoming ? 'Incoming' : 'Outgoing') : txTypes[tx.type];
      const other = transfer ? (self ? 'Own address' : short(incoming ? tx.from : tx.to)) : tx.proposal ? `Proposal ${tx.proposal}` : short(item.id);
      const value = tx.stash !== undefined ? stash(tx.stash) : hashes(tx.amount ?? tx.backing);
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
    banner('explorer', 'Transaction'),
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
        tx.memo && ['Memo', memoView(tx.memo, tx.memoBytes)],
      ]));
    },
  };
}

function txLine(tx) {
  const from = addressLink(tx.from);
  let what;
  if (tx.type === 'transfer') what = [from, ' sent ', hashes(tx.amount), ' to ', addressLink(tx.to)];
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
  root.append(h('div', { class: 'stack hs-explorer' }, banner('explorer', 'Explorer', form), searchNote, loading, content));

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
    const made = JSON.stringify([s.rent.perBlock, s.minimums, s.governance.leadPeriod, s.governance.stabilityWindow, s.feeSplit, s.stashPerDay, s.nextBlock.blockTime, s.nextBlock.maxBytes, s.steps]);
    if (made !== numbersFor) {
      numbersFor = made;
      fill(numbers, parameters(s));
    }
  }
  return { refresh, poll: true };
}

function blockView(root, which) {
  const nav = h('div', { class: 'row' });
  const box = h('div', { class: 'stack hs-block-view' }, skeleton('Loading block', 3));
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
          fill(box, banner('explorer', 'Block'), message('error', sentence(e.message)), h('a', { href: '#/explorer' }, 'Back to explorer'));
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
        banner('explorer', `Block ${full(b.height)}`, nav),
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
            b.height > 0 && ['Rent', [hashes(b.rent), ' per account', b.accountsDeleted ? ` · ${plural(b.accountsDeleted, 'account')} deleted` : '']],
            b.stateRoot && ['Ledger root', copyBox(b.stateRoot)],
          ])),
        h('h2', null, plural(b.txs.length, 'transaction')),
        b.txs.length > 0 && txs);
    },
  };
}

/** An account's two balances. The whole numbers go under the short ones only where asked for. */
function balanceCards(a, whole, prefix = '') {
  const asset = (kind, name, tone) => h('div', { class: `card balance ${tone} stack tight`, 'data-asset': kind, 'data-amount': a[kind] },
    h('div', { class: 'balance-title' }, h('span', { class: 'asset-mark', 'aria-hidden': 'true' }), label(prefix + name)),
    h('div', { class: 'big' }, coin(a[kind], kind)), whole ? exact(a[kind], kind) : null);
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
    balanceCards(a, true),
    rent || a.backing.length || a.locked.length || a.exists ? h('div', { class: 'card' }, facts([rent && ['Rent', rent], a.exists && ['Since', blockLink(a.born)], a.exists && ['Sent', plural(a.nonce, 'transaction')], ...tiedUp(a)])) : null,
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
    balanceCards(available, true, 'Available '),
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
        if (alive()) fill(box, banner('explorer', 'Account'), message('error', sentence(e.message)));
        return;
      }
      if (!alive()) return;
      const mine = me() === address;
      const recent = await api(`activity/${address}?limit=20`);
      if (!alive()) return;
      fill(box, banner('explorer', 'Account', mine ? null : h('button', { class: 'small', type: 'button', onclick: () => (setWallet({ watch: a.address }), (location.hash = '#/wallet')) }, 'Watch address')),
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
const BUYBACK = 'The buyback collects direct payments, a share of fees, rent and the selected proposal’s backing. It bids for stash at the proposer’s price in both markets. Only the winning market spends those hashes. The chain burns all stash the buyback receives and any hashes it leaves unspent.';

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
  return h('section', { class: 'card stack tight gov-position' },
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
      h('div', { class: 'grid two gov-orders' }, panels.map((panel) => panel.node)),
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
      h('p', { class: 'hint' }, 'Aim for a price where buyers cover all the stash in Pass but leave some unsold in Fail. Too low and both may sell out, so Fail wins. Too high and neither may sell out.'),
      h('p', { class: 'hint' }, 'Pass sells extra stash to pay for your proposal. A lower price means more extra stash for the same raise. Both markets offer the same scheduled stash. Its sale proceeds are burned.'),
      h('p', { class: 'hint' }, 'Backing cannot be withdrawn. If your proposal reaches the markets, your backing goes to the buyback. Otherwise it returns to you.'),
      h('h3', null, 'If it passes'),
      h('p', { class: 'hint' }, 'Payments and burn must add up to the raise. To burn it all, leave the recipient blank and enter the full raise in Burn.'),
      payments,
      h('div', { class: 'fields' }, field('Burn in EH', h('input', { name: 'burn', placeholder: '0.00', autocomplete: 'off', inputmode: 'decimal' })), h('div', { class: 'row' }, h('button', { type: 'button', class: 'small', onclick: addPayment }, 'Another payment'))),
      // Most proposals only raise and pay. What else one can carry is closed until asked for.
      h('details', null, h('summary', null, 'Parameters and memo'), h('div', { class: 'stack tight' }, steps, h('div', { class: 'fields' }, memoField()))),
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
      const burn = form.burn.value.trim() ? parseAmount(form.burn.value) : 0n;
      if (paid + burn !== raise) throw new Error(`Payments and burn must add up to the raise: they come to ${exa(paid + burn)} EH, the raise is ${exa(raise)} EH`);
      return sent(await send({ type: 'propose', raise, mint, burn, payments: list, steps, backing: parseAmount(form.backing.value), memo }));
    },
  });
  const update = () => {
    const { minimums } = app.status;
    form.backing.placeholder = `EH, at least ${exaShort(minimums.backing, true)}`;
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
    const step = (title, text) => h('li', null, h('h3', null, title), h('p', { class: 'muted' }, text));
    return h('section', { class: 'card stack gov-contest' },
      h('div', { class: 'row spread' },
        h('div', { class: 'stack tight' }, label('Proposal competition'), h('h2', null, 'Waiting for a proposal')),
        !me() && needWallet(),
      ),
      h('ol', { class: 'gov-phases' },
        step('Propose a change', `Anyone can propose a payout or a rule change. Set a price in hashes per stash. Keep the most backing for ${governanceTime(g.leadSeconds)} to open trading.`),
        step('Trade on each outcome', 'Two markets open at that price. One trades if the proposal goes ahead (Pass), the other if it is rejected (Fail). You can place orders in Pass, Fail or both.'),
        step('Settle orders', `If Fail fills, it wins. Pass wins only if it fills alone. The outcome locks in after ${governanceTime(g.windowSeconds)} in the lead.`),
      ),
      h('a', { class: 'inline-link', href: '#/example' }, 'Try an example', icon('right')),
    );
  }
  const prior = previous?.key === leader.key && previous?.ledFor != null ? g.leadSeconds - previous.ledFor : null;
  return h('section', { class: 'card gov-head gov-contest' },
    h('div', { class: 'stack tight' },
      label('Proposal competition'),
      h('h2', null, proposalLink(leader.id), ' leads with ', hashes(leader.backing)),
      h('p', null, 'Trading opens if this proposal keeps the most backing. Other proposals drop out and their backers get their EH back.'),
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

function stashSchedule(s, account) {
  return h('section', { class: 'card stack tight' },
    h('div', { class: 'row spread' },
      h('h2', null, 'Scheduled stash'),
      h('div', null, stash(s.pendingStash), ' pending for the next opening'),
    ),
    h('p', { class: 'muted' }, 'Stash accrues at ', amount(s.stashPerDay, 'stash'),
      ' per day on the governance clock. Rate changes affect only future accrual. When trading opens, both markets offer the entire pending amount and the next round starts accruing. Only the winning market mints the scheduled stash and burns the sale proceeds.'),
    s.stash?.supply === '0' && h('p', null, 'Stash starts at zero. The first sale needs a proposal and enough bids to fill at least one market. Even a rejected proposal can distribute stash to Fail bidders.'),
    !BigInt(account?.pending?.hashes ?? account?.hashes ?? 0) && h('p', { class: 'muted' }, 'To bid without mining, ask a holder to send hashes to ',
      h('a', { href: me() ? '#/wallet/receive' : '#/wallet' }, 'your wallet address'), '. Wait for a block to confirm the transfer and keep enough EH for fees.'),
  );
}

function settlementFacts(p) {
  const r = p.result;
  if (p.status === 'unfilled') return [
    ['Settlement', 'Neither market filled. No stash was minted. Traders got their locked funds back.'],
    ['Scheduled', [stash(p.baseMint), ' returned in full to the pending amount']],
  ];
  return [
    ['Settlement', [stash(r.stashSold), ' sold, ', stash(r.stashMinted), ' newly minted']],
    ['Scheduled', [stash(r.baseMinted), ' minted, ', hashes(r.baseBurned), ' in proceeds burned']],
    p.status === 'minted' && ['Extra minted', stash(BigInt(r.stashMinted) - BigInt(r.baseMinted))],
  ];
}

function decisionTimeline(closed, expanded) {
  if (!closed.length) return h('p', { class: 'card muted' }, 'Proposals will appear here when they settle or drop out.');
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
            result && ['Buyback burned', [stash(result.stashBurned), ' and ', hashes(result.buybackBurned)]],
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
  const decided = h('div');
  const propose = h('div', { class: 'stack tight gov-list' });
  let proposalForm;
  let trading = null;
  let ordersFor = null;
  let candidatesFor = null;
  let cards = [];
  let generation = 0;
  let previous;
  let lastClosed;
  const lead = h('span');
  const window_ = h('span');
  const guide = (title, ...text) => h('div', null, h('h3', null, title), h('p', null, ...text));
  const how = h('details', { class: 'card how' }, h('summary', null, 'How a proposal is decided'),
    h('p', null, 'The goal is to make each stash worth more hashes. Two markets test what buyers will pay with and without a proposal. One trades if the proposal goes ahead (Pass), the other if it is rejected (Fail). ',
      h('a', { href: '#/example' }, 'Try a simulated bid.')),
    h('div', { class: 'steps' },
      guide('Choose a proposal', 'Anyone can propose a payment or a rule change, or back a proposal with hashes (EH). The proposal with the most backing for ', lead, ' goes to market. Other backers get their EH back.'),
      guide('Choose a price', 'The proposer aims for a price only Pass can support. Too low and both markets may sell out. Too high and neither may sell out. If you’d pay up to 3 EH with the change and 1 EH without it, at 2 EH you’d bid only in Pass.'),
      guide('Compare markets', 'Both markets offer scheduled stash plus whatever holders offer there. Pass also offers extra stash to pay for the proposal. If only Pass sells out, the orders suggest stash is worth more with the change. Fail wins if it sells out, including ties.'),
      guide('Wait for a decision', 'The same outcome must lead for ', window_, ' of chain time. A change in the lead restarts the wait. If neither market fills, no trades or minting occur. All scheduled stash carries over to the next round.'),
      guide('Settle orders', 'Only the winning market trades and mints stash. Scheduled sale proceeds are burned. Holder offers sell in full. If bids exceed supply, buyers share the stash in proportion to their bids.'),
      guide('How the buyback works', BUYBACK, ' ', h('a', { href: '#/buyback' }, 'What drives demand for stash?')),
    ),
  );
  root.append(h('div', { class: 'stack gov-page' }, banner('governance', 'Governance'), top, orders, schedule, competition, propose, how, h('h2', null, 'Past decisions'), decided));
  return {
    async refresh(alive) {
      const current = ++generation;
      const s = app.status;
      const address = me();
      const [open, competing, closed, account] = await Promise.all([
        api('proposals?status=open'), api('proposals?status=competing&limit=50'), api('proposals?status=closed&limit=20'),
        address ? api(`account/${address}`).catch(() => null) : null,
      ]);
      if (!alive() || current !== generation || address !== me()) return;
      const g = s.governance;
      const p = open[0];
      lead.textContent = governanceTime(g.leadSeconds);
      window_.textContent = governanceTime(g.windowSeconds);
      const leader = competing.find((x) => x.leading);
      fill(top, p ? openProposal(p, s, account, jump, previous) : competitionStatus(g, leader, previous));
      fill(schedule, stashSchedule(s, account));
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
        fill(decided, decisionTimeline(closed, expanded));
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
        if (alive()) fill(box, banner('governance', 'Proposal'), message('error', sentence(e.message)));
        return;
      }
      const account = me() && p.status === 'open' ? await api(`account/${me()}`).catch(() => null) : null;
      if (!alive()) return;
      const parts = [banner('governance', `Proposal ${p.id}`, statusPill(p))];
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
                [['Buyback', help(BUYBACK)], [hashes(p.buyback), ' · ', amount(r.buybackSpent, 'hashes'), ' paid for the stash it got, ', amount(r.buybackBurned, 'hashes'), ' left over']],
                [
                  ['Burned in all', help('The buyback burns its stash and unspent hashes. The chain also burns scheduled sale proceeds, any burn in the proposal and rounding dust.')],
                  [stash(r.stashBurned), ' and ', hashes(BigInt(r.baseBurned) + BigInt(r.buybackBurned) + BigInt(r.burnedByInstruction) + BigInt(r.dustBurned ?? 0))],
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
/** The box a memo is typed or pasted into: one line tall, and taller as it gets lines of its own. */
function memoField() {
  const box = h('textarea', { name: 'memo', rows: 1, autocomplete: 'off', placeholder: 'words, or 0x and hex' });
  box.addEventListener('input', () => (box.rows = Math.min(box.value.split('\n').length, 8)));
  return field('Memo', box);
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
    banner('wallet', 'Wallet'),
    h('div', { class: 'grid two setup' },
      h('section', { class: 'card hash stack' },
        h('div', { class: 'setup-title' }, h('span', { class: 'action-symbol' }, icon('offline')), h('h2', null, 'Cold wallet')),
        h('ol', null,
          h('li', null, 'Open the standalone wallet in a new tab or download the same file from this node.'),
          h('li', null, 'Check the ', h('a', { href: COLD_ON_GITHUB, target: '_blank', rel: 'noopener noreferrer' }, 'file on GitHub'), '. Only enter your passphrase on an offline device.'),
          h('li', null, 'Bring back your public address and choose ', h('strong', null, 'Watch address'), '.')),
        coldWalletLinks(true)),
      h('form', { class: 'card stash stack', onsubmit: watch },
        h('div', { class: 'setup-title' }, h('span', { class: 'action-symbol' }, icon('eye')), h('h2', null, 'Watch an existing address')),
        h('p', { class: 'muted' }, 'Track balances and prepare transactions here. Your passphrase stays on your offline device.'),
        field('Public address', address, 'This browser remembers the address until you stop watching.'),
        h('div', { class: 'row' }, h('button', { class: 'stash', type: 'submit' }, 'Watch address', icon('right'))), note))));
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
  const back = h('a', { href: '#/wallet', class: 'back-link' }, '← Overview');
  const activity = !panel || panel === 'activity';
  const title = { receive: 'Receive hashes', send: 'Send hashes', activity: 'Activity' }[panel] ?? 'Wallet';
  root.append(h('div', { class: 'stack wallet-desk' },
    banner('wallet', title, panel ? back : h('div', { class: 'row' }, h('span', { class: 'pill' }, 'Watch only'), coldWalletLinks())),
    panel && walletActions(panel),
    panel === 'receive' && h('section', { class: 'card stack' }, h('h2', null, 'Your public address'), copyBox(address),
      h('p', { class: 'muted' }, 'Check the full address before sharing it to receive hashes or mining rewards. Stash changes hands only in proposal markets.')),
    !panel && copyBox(address, false, stop),
    (!panel || panel === 'send') && balances,
    !panel && [walletActions(panel), detail],
    transfer && h('section', { class: 'card stack tight' }, h('h2', null, 'Transfer'),
      h('p', { class: 'muted small' }, 'Review first, then sign on your offline device.'), transfer.form),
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
            h('p', { class: 'muted small' }, 'For a transaction already reviewed and signed offline. This form sends it directly without matching it to a request.'),
            actionForm({ label: 'Broadcast signed transaction', fields: field('Signed transaction', raw),
              run: async () => sent(await api('tx', { hex: readSigned(raw.value) })) })))))));
  return {
    async refresh(alive) {
      const [a, data] = await Promise.all([api(`account/${address}`), activity ? api(`activity/${address}?limit=${panel ? 100 : 5}`) : null]);
      if (!alive()) return;
      if (transfer) fill(balances, h('div', { class: 'row spread send-balance' },
        h('span', { class: 'mono' }, 'From ', short(address)),
        h('span', null, 'Available balance · ', hashes(a.pending?.hashes ?? a.hashes))));
      else if (!panel) paintBalances(balances, detail, a);
      transfer?.update();
      if (activity) fill(recent, activityList(data));
      fill(account, facts([['Watching', addressLink(address, true)], ['Confirmed hashes', `${exa(a.hashes)} EH`], ['Confirmed stash', `${exa(a.stash)} stash`], a.exists && ['Since', blockLink(a.born)], a.exists && ['Sent', plural(a.nonce, 'transaction')]]));
    },
  };
}

// ---------------------------------------------------------------------------
// Mine

function miningSettings(mining, hostname, address) {
  if (!mining) return message('warn', 'This node has no mining server.');
  // A loopback address entered in the ASIC points back at the ASIC. An HTTP
  // proxy can also make the website reachable while Stratum is local only.
  const host = hostname.toLowerCase().replace(/\.$/, '');
  const local = ['', 'localhost', '0.0.0.0', '[::]', '[::1]'].includes(host)
    || host.endsWith('.localhost') || host.startsWith('127.') || host.startsWith('[::ffff:7f');
  const port = mining.stratumPort;
  const suggestHost = !local && mining.localOnly === false;
  return [
    label(suggestHost ? 'Suggested server' : 'Server'),
    suggestHost && copyBox(`stratum+tcp://${hostname}:${port}`),
    suggestHost && h('p', { class: 'hint' }, 'Check the Stratum host and port with the operator. A web proxy may use a different address.'),
    mining.localOnly && message('info', 'This node accepts miners only on its own computer. Enable LAN access to connect a separate ASIC.'),
    h('details', { open: !suggestHost },
      h('summary', null, 'Mining on your own node'),
      h('div', { class: 'stack tight' },
        h('p', { class: 'muted small' }, 'Use the node computer’s LAN IP in place of NODE_IP. Localhost on an ASIC points to the ASIC itself.'),
        h('p', { class: 'muted small' }, 'Restart your node with ', h('code', null, '--stratum-host NODE_IP'), ' in your usual command. Keep the same data directory and peer settings.'),
        h('p', { class: 'muted small' }, 'Allow the ASIC to reach TCP port ', String(port), ' and set its pool URL to ', h('code', null, `stratum+tcp://NODE_IP:${port}`), '.'))),
    label('Username · payout address'),
    address ? [copyBox(address), h('p', { class: 'hint' }, 'Your ASIC’s block rewards go to this address. Verify it against your own wallet before mining.')]
      : h('div', null, h('a', { class: 'button small hash', href: '#/wallet' }, 'Get an address')),
    label('Password'), copyBox('x'),
    h('p', { class: 'muted small' }, 'Any password works. The node adjusts share difficulty automatically. Use ', h('code', null, 'd=65536'), ' to start at 65,536. Version rolling is supported.'),
  ];
}

function mineView(root) {
  const helpers = { h, fill, full, when, since, rate, difficultyText, help };
  const stream = blockStream(helpers);
  const charts = trendCharts(helpers);
  const settings = h('div', { class: 'stack tight' });
  const stats = h('div', { class: 'hs-mine-stats' });
  const loading = skeleton('Loading mining data', 3);
  const content = h('div', { class: 'stack hs-monitor', hidden: true },
    stream.element, charts.element,
    h('div', { class: 'hs-mine-info' },
      h('section', { class: 'card stack' },
        h('div', { class: 'hs-section-head' }, h('h2', null, 'Connect an ASIC'), h('span', { class: 'hs-bounds' }, 'Solo · Stratum v1')),
        settings),
      h('section', { class: 'card stack' }, h('h2', null, 'Mining overview'), stats,
        h('details', { class: 'hs-payout' }, h('summary', null, 'How rewards work'),
          h('p', { class: 'muted small' }, 'The miner who finds a block earns its expected work in hashes plus a share of transaction fees. At 100 TH/s the expected base reward averages 8.64 EH a day. Actual solo payouts vary. Buy stash in the proposal markets.')))));
  root.append(h('div', { class: 'stack' }, banner('mine', 'Mine'), loading, content));
  let latest, connection;
  return {
    poll: true,
    async refresh(alive) {
      const s = app.status;
      const changed = latest?.[0]?.hash !== s.tip;
      const blocks = changed ? await api('blocks?limit=100') : latest;
      if (!alive()) return;
      latest = blocks;
      loading.remove();
      content.hidden = false;
      stream.update(blocks);
      if (changed) charts.update(networkHistory(blocks));
      const nextConnection = `${s.mining?.stratumPort}:${s.mining?.localOnly}:${me()}`;
      if (nextConnection !== connection) {
        connection = nextConnection;
        fill(settings, miningSettings(s.mining, location.hostname, me()));
      }
      const recent = blocks.filter((b) => b.height > 0).slice(0, 30);
      const speed = hashrateOf(recent);
      fill(stats, facts([
        ['Next block reward', hashes(s.nextBlock.reward)],
        ['Next difficulty', h('span', { title: String(s.nextBlock.difficulty) }, difficultyText(s.nextBlock.difficulty))],
        ['Target interval', `${full(s.nextBlock.blockTime)} s`],
        ['Block limit', `${full(s.nextBlock.maxBytes)} bytes`],
        ['Network average', speed === null ? '—' : `${rate(speed)} · ${plural(recent.length, 'block')}`],
        ['Miners on this node', s.mining ? full(s.mining.miners) : '—'],
        ['Node hashrate', s.mining ? rate(s.mining.hashrate) : '—'],
        ['Latest block', s.height > 0 ? [blockLink(s.height), ' · ', since(s.tipTime)] : 'Waiting'],
      ]));
    },
  };
}

// ---------------------------------------------------------------------------
// Pages and the clock

const ROUTES = [
  [/^(?:side-systems|how-it-works|buyback|example)?$/, homeView, ''],
  [/^wallet(?:\/(receive|send|activity))?$/, walletView, 'wallet'],
  [/^tx\/([0-9a-f]{64})$/, transactionView, 'explorer'],
  [/^governance$/, governanceView, 'governance'],
  [/^proposal\/(\d{1,10})$/, proposalView, 'governance'],
  [/^explorer$/, explorerView, 'explorer'],
  [/^block\/([0-9a-f]{64}|\d{1,15}|latest)$/, blockView, 'explorer'],
  [/^account\/([a-z0-9]{8,90})$/, accountView, 'explorer'],
  [/^mine$/, mineView, 'mine'],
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
  if (path === 'side-systems' || path === 'how-it-works' || path === 'buyback' || path === 'example') document.getElementById(path).scrollIntoView();
  else window.scrollTo(0, 0);
  refreshView();
}

let refreshing = 0;
function nodeNotice(status) {
  if (status.sync?.behind) {
    return status.peers === 0
      ? 'No peers connected. Sync is incomplete. Balances and markets may be out of date.'
      : 'This node is syncing. Wait for it to catch up before relying on balances or placing orders.';
  }
  return status.peers === 0 ? 'No peers connected. Solo mining can continue, but this node cannot exchange blocks or transactions with other nodes.' : '';
}

function connectionMessage(error) {
  const target = document.getElementById('connection');
  const text = error || nodeNotice(app.status);
  if (target.dataset.note === text) return;
  target.dataset.note = text;
  const kind = error || app.status.sync?.behind ? 'warn' : 'info';
  fill(target, text ? message(kind, text, error && h('button', { type: 'button', class: 'small', onclick: () => tick(true) }, 'Retry')) : null);
}

async function refreshView() {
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
    text.textContent = 'node not answering';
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
async function tick(force = false) {
  if (ticking && !force) return;
  const token = Symbol();
  ticking = token;
  try {
    const s = await api('status');
    if (token !== ticking) return;
    app.status = s;
    app.online = true;
    // Peer loss, reconnection and new headers can all happen between blocks.
    const now = `${s.tip}:${s.mempool}:${s.peers === 0}:${!!s.sync?.behind}`;
    if (force === true || now !== last || app.view?.poll) {
      last = now;
      refreshView();
    }
  } catch {
    if (token !== ticking) return;
    app.online = false;
    last = '';
    connectionMessage('Cannot reach the node. Displayed values may be out of date.');
  } finally {
    if (token === ticking) ticking = null;
  }
  paintTip();
}

for (const link of document.querySelectorAll('#nav a')) link.prepend(icon(link.dataset.route));
loadWallet();
window.addEventListener('hashchange', route);
route();
tick(true);
setInterval(tick, POLL_MS);
