// The hashstash site. It reads the chain from this server's node (under api/) and signs
// nothing: it holds no key. Its wallet watches an address, and whatever is sent from it is
// written out as a request for the cold wallet, which signs it somewhere else.
import { encodeAddress, decodeAddress, txSize, parseAmount, exa, exaShort, human, toHex, fromHex } from './lib/hashstash.js';
import { makeRequest, readRequest, describeRequest, readSigned, readAnswer, memoWords, cutCharacter, readHandoffFile, saveHandoffFile } from './lib/offline.js';
import { reviewCost, orderLock } from './lib/review.js';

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
  stash: "miners' stash per block",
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
  stash: 'The stash a block credits its miner, next to the hashes it mints. This is how stash is first handed out.',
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
 * (The pictures at the top of each page are set in style.css.)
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
    backing: [hashes(s.minimums.backing), 'to enter a proposal'],
    lead: [ago(s.governance.leadSeconds), `in the lead · ${plural(s.governance.leadPeriod, 'block time')}`],
    window: [ago(s.governance.windowSeconds), `of one outcome leading · ${plural(s.governance.stabilityWindow, 'block time')}`],
    miners: [`${s.feeSplit.miners} : ${s.feeSplit.buyback}`, 'miners to buyback'],
    stash: [stash(s.nextBlock.stash), `with ${exaShort(s.nextBlock.reward)} EH mined`],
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
  const button = h('button', { class: 'small', type: 'button' }, 'Copy');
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
    button.textContent = copied ? 'Copied' : 'Selected';
    setTimeout(() => (button.textContent = 'Copy'), 1500);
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
const walletMode = () => (app.watch ? 'watch' : 'none');

// The cold wallet is a file to keep and to use offline, so the button saves it. The same
// file is in the repository, where it comes over https and can be compared.
const COLD_ON_GITHUB = 'https://github.com/top-type/Hashstash/blob/main/web/cold.html';
const coldWalletButton = () => h('a', { class: 'button small', href: 'cold.html', download: 'hashstash-cold-wallet.html' }, 'Download cold wallet');

/**
 * Asks for a signature made somewhere else: shows the request for the cold wallet, takes
 * the signed transaction back and broadcasts it. Resolves like a transaction sent from here.
 */
function signElsewhere(request, fee, order, beforeBroadcast) {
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
        // Only the answer to this request is sent from here: what the page says next (the fee, where it went) is said of this request.
        const hex = readAnswer(answer.value, request);
        await beforeBroadcast();
        // While a signer is offline, a fork can replace the proposal under this number.
        if (order) {
          const [open] = await api('proposals?status=open');
          if (open?.id !== order.proposal || open.key !== order.key) throw new Error('That market is no longer open. Review the current proposal before placing another order.');
        }
        fill(note, 'Broadcasting…');
        const { id } = await api('tx', { hex });
        done = true;
        dialog.close();
        resolve({ id, fee });
      } catch (e) {
        fill(note, message('error', sentence(e.message)));
        cancel.disabled = open.disabled = save.disabled = answer.disabled = broadcast.disabled = false;
      }
    });
    dialog.append(
      h(
        'div',
        { class: 'stack' },
        h('div', { class: 'row spread' }, h('h2', { id: 'sign-title', tabindex: '-1', autofocus: true }, 'Sign it offline'), coldWalletButton()),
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
function confirmReview(request, cost) {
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
        cost.backing > 0n && ['Backing locked', eh(cost.backing)],
        ['Total debit', h('strong', { class: 'hash' }, eh(cost.total), cost.lock.stash > 0n ? ` + ${exa(cost.lock.stash)} stash` : '')],
        ['Available after', [eh(cost.remaining), terms && ` · ${exa(cost.remainingStash)} stash`]],
      ]),
      h('div', { class: 'stack tight' },
        cost.self && message('warn', 'This is your own address. The amount returns to you and you pay the fee.'),
        terms && message('warn', 'Orders cannot be cancelled. Funds stay locked until the proposal is decided.'),
        (tx.type === 'propose' || tx.type === 'back') && message('warn', 'Backing goes to the buyback if this proposal is selected. Otherwise it returns to you.'),
        tx.type === 'buyback' && message('warn', 'Payments into the buyback cannot be withdrawn.'),
        h('p', { class: 'muted small' }, 'Estimate after the next rent charge and pending transactions. Check the details again on the offline device.'),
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
  await confirmReview(request, cost);
  const beforeBroadcast = async () => {
    const [latest, wallet] = await current();
    if (address !== me()) throw new Error('The watched address changed. Start a new request');
    const check = reviewCost(request, wallet, latest, size);
    if (check.total !== cost.total || check.lock.stash !== cost.lock.stash) throw new Error('Your locked funds changed. Review a new request');
    if (tx.type === 'back') {
      const p = await api(`proposal/${tx.proposal}`);
      if (p.key !== tx.key || p.status !== 'competing') throw new Error('This proposal is no longer competing. Review the current proposals');
    }
  };
  return signElsewhere(text, fee, order ? tx : null, beforeBroadcast);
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

// The first page says what this is and where to go. How things work is on the page where they
// are used: mining numbers on Mine, how a proposal is decided on Governance.
function homeView(root) {
  const stats = h('div', { class: 'grid stats' });
  const artCard = (name, title, tone, text) => h('div', { class: 'card flat' }, picture(name), h('div', { class: 'body' }, h('h2', { class: tone }, title), h('p', { class: 'muted' }, text)));
  root.append(
    h(
      'div',
      { class: 'stack' },
      h(
        'section',
        { class: 'hero' },
        h(
          'div',
          { class: 'inner' },
          h('img', { class: 'emblem', src: 'logo-512.png?v=2', alt: '' }),
          h('h1', null, h('span', null, h('span', { class: 'grad-hash' }, 'Hashes'), ' to spend.'), h('br'), h('span', null, h('span', { class: 'grad-stash' }, 'Stash'), ' to hold.')),
          h('p', null, 'Mine hashes. Trade stash in markets that decide which proposals pass.'),
          h('div', { class: 'row' }, h('a', { class: 'button hash', href: '#/wallet' }, me() ? 'My wallet' : 'Set up a wallet'), h('a', { class: 'button stash', href: '#/mine' }, 'Start mining')),
        ),
      ),
      stats,
      h(
        'div',
        { class: 'grid three' },
        artCard('hashes', 'Hashes', 'grad-hash', 'One for every hash of work.'),
        artCard('stash', 'Stash', 'grad-stash', 'Bought when a proposal is decided. It cannot be sent.'),
        artCard('rig', 'Mining', '', 'Point a Bitcoin ASIC at it.'),
      ),
      h(
        'section',
        { class: 'card flat' },
        picture('pool', true),
        h(
          'div',
          { class: 'body stack' },
          h('h2', null, 'One proposal at a time'),
          h('p', { class: 'muted' }, 'Proposals compete for backing. The leader is put to the market at its own price. It passes only if buyers will pay that price for stash with the proposal, and will not without it.'),
          h('div', { class: 'row' }, h('a', { class: 'button', href: '#/governance' }, 'Proposals')),
        ),
      ),
      h('section', { class: 'card flat' }, picture('buyback', true), h('div', { class: 'body' }, h('h2', null, 'The buyback'), h('p', { class: 'muted' }, 'Part of every fee collects here. It buys stash and burns it.'))),
    ),
  );
  return {
    async refresh() {
      const s = app.status;
      const g = s.governance;
      fill(
        stats,
        stat('Hashes', hashes(s.hashes.circulating)),
        stat('Stash', stash(s.stash.supply)),
        stat('Buyback', hashes(s.buyback)),
        stat('Proposals', g.underConsideration ? `#${g.underConsideration}` : full(g.competing), g.underConsideration ? 'under consideration' : 'competing'),
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Explorer

const marketName = (auction) => (auction === 'mint' ? 'mint' : 'non-mint');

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
      return h('a', { class: 'activity-item', href: `#/tx/${item.id}` },
        h('div', null, h('strong', null, title), h('div', { class: 'muted mono' }, other)),
        h('div', { class: 'activity-amount' }, value),
        h('div', { class: 'activity-state' }, txBadge(item), h('div', { class: 'muted small' }, state)),
        h('span', { class: 'chevron', 'aria-hidden': 'true' }, '›'));
    })) : h('p', null, 'No recent transactions for this address.'),
    h('p', { class: 'muted small' }, 'Signed transactions and direct transfers only. ', indexRange(data), data.more ? ` Showing the latest ${items.length}.` : ''),
  ];
}

function transactionView(root, id) {
  const status = h('div', { role: 'status', class: 'row' }, 'Checking transaction…');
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
        tx.raise !== undefined && ['Raise', `${exa(tx.raise)} EH for ${exa(tx.mint)} stash`],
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
  else if (tx.type === 'propose') what = [from, ' proposed: raise ', hashes(tx.raise), ', mint ', stash(tx.mint), ', backed with ', hashes(tx.backing)];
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
  const search = h('input', { name: 'q', placeholder: 'Block, transaction ID or address', 'aria-label': 'Block, transaction ID or address', autocomplete: 'off', class: 'mono', spellcheck: 'false' });
  const searchNote = h('div');
  const body = h('tbody');
  const waiting = h('div');
  const form = h('form', { class: 'row', style: 'flex:1;min-width:min(100%,320px);max-width:520px' }, h('div', { style: 'flex:1' }, search), h('button', { type: 'submit', class: 'stash' }, 'Find'));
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
  const page = (direction) => {
    before = direction === 0 ? null : lowest;
    refreshView();
  };
  const older = h('button', { type: 'button', class: 'small', onclick: () => page(-1) }, 'Older');
  const newest = h('button', { type: 'button', class: 'small', onclick: () => page(0) }, 'Newest');
  // What the chain is set to now. Open where there is room for it, one line on a small screen.
  const numbers = h('div');
  let numbersFor = null; // what the cells were last made from: they are made anew only when a number has changed
  const set = h('details', { class: 'section', open: innerWidth >= 700 }, h('summary', null, 'Parameters'), numbers, h('p', { class: 'muted small' }, 'A proposal can halve any of these, or raise it by half.'));
  root.append(
    h(
      'div',
      { class: 'stack' },
      banner('explorer', 'Explorer', form),
      searchNote,
      set,
      h(
        'div',
        { class: 'card flat' },
        h('div', { class: 'scroll' }, h('table', null, h('thead', null, h('tr', null, h('th', null, 'Block'), h('th', null, 'Found'), h('th', null, 'Miner'), h('th', { class: 'num' }, 'Txs'), h('th', { class: 'num' }, 'Hashes'), h('th', { class: 'num' }, 'Stash'), h('th', { class: 'num' }, 'Difficulty'))), body)),
      ),
      h('div', { class: 'row' }, newest, older),
      h('h2', null, 'Waiting'),
      waiting,
    ),
  );
  async function refresh(alive) {
    const [blocks, mempool] = await Promise.all([api(`blocks?limit=25${before === null ? '' : `&before=${before}`}`), api('mempool')]);
    if (!alive()) return;
    const s = app.status;
    const made = JSON.stringify([s.rent.perBlock, s.minimums, s.governance.leadPeriod, s.governance.stabilityWindow, s.feeSplit, s.nextBlock.stash, s.nextBlock.reward, s.nextBlock.blockTime, s.nextBlock.maxBytes, s.steps]);
    if (made !== numbersFor) {
      numbersFor = made;
      fill(numbers, parameters(s));
    }
    lowest = blocks.length ? blocks.at(-1).height : 0;
    older.disabled = lowest <= 0;
    newest.disabled = before === null;
    // The numbers of a column are written to the same number of places, so that they line up.
    const rewards = lineUp(blocks.map((b) => exaShort(b.reward)));
    const stashes = lineUp(blocks.map((b) => exaShort(b.stash)));
    const difficulties = lineUp(blocks.map((b) => difficultyText(b.difficulty)));
    fill(
      body,
      blocks.map((b, i) =>
        h(
          'tr',
          null,
          h('td', null, h('a', { href: `#/block/${b.height}` }, full(b.height))),
          h('td', { title: when(b.time) }, b.height === 0 ? 'start' : since(b.time)),
          h('td', null, b.miner ? addressLink(b.miner) : '—'),
          h('td', { class: 'num' }, full(b.transactions)),
          h('td', { class: 'num' }, coin(b.reward, 'hashes', rewards[i])),
          h('td', { class: 'num' }, coin(b.stash, 'stash', stashes[i])),
          h('td', { class: 'num' }, difficulties[i]),
        ),
      ),
    );
    fill(waiting, mempool.length ? h('div', { class: 'card flat' }, mempool.map(txLine)) : h('p', { class: 'muted' }, 'Nothing.'));
  }
  return { refresh };
}

function blockView(root, which) {
  const box = h('div', { class: 'stack' });
  root.append(box);
  return {
    async refresh(alive) {
      let b;
      try {
        b = await api(`block/${which}`);
      } catch (e) {
        if (alive()) fill(box, banner('explorer', 'Block'), message('error', sentence(e.message)));
        return;
      }
      if (!alive()) return;
      fill(
        box,
        banner('explorer', `Block ${full(b.height)}`, h('div', { class: 'row' }, b.height > 0 ? h('a', { class: 'button small', href: `#/block/${b.height - 1}` }, 'Previous') : null, b.height < app.status.height ? h('a', { class: 'button small', href: `#/block/${b.height + 1}` }, 'Next') : null)),
        h(
          'div',
          { class: 'card' },
          facts([
            ['Hash', h('span', { class: 'mono' }, b.hash)],
            ['Found', b.height === 0 ? 'the start of the chain' : `${when(b.time)} · ${since(b.time)}`],
            b.miner && ['Miner', addressLink(b.miner, true)],
            ['Difficulty', difficultyText(b.difficulty)],
            b.height > 0 && ['Credited to the miner', [hashes(b.reward), ' and ', stash(b.stash)]],
            b.height > 0 && ['Fees', hashes(b.fees)],
            b.height > 0 && ['Rent', [hashes(b.rent), ' per account', b.accountsDeleted ? ` · ${plural(b.accountsDeleted, 'account')} deleted` : '']],
            b.stateRoot && ['Ledger root', h('span', { class: 'mono' }, b.stateRoot)],
          ]),
        ),
        h('h2', null, plural(b.txs.length, 'transaction')),
        b.txs.length ? h('div', { class: 'card flat' }, b.txs.map(txLine)) : null,
      );
    },
  };
}

/** An account's two balances. The whole numbers go under the short ones only where asked for. */
function balanceCards(a, whole, prefix = '') {
  return h(
    'div',
    { class: 'grid two' },
    h('div', { class: 'card hash stack tight' }, label(prefix + 'Hashes'), h('div', { class: 'big' }, hashes(a.hashes)), whole ? exact(a.hashes, 'hashes') : null),
    h('div', { class: 'card stash stack tight' }, label(prefix + 'Stash'), h('div', { class: 'big' }, stash(a.stash)), whole ? exact(a.stash, 'stash') : null),
  );
}

/** The rent an account owes, in full. Of an account that owes none, nothing is said about rent. */
function rentInFull(a) {
  if (!a.exists || !(BigInt(a.rentOwed) > 0n)) return null;
  return ['owes ', hashes(a.rentOwed), ' · paid by the first hashes it gets, or by stash sold when a mint wins'];
}

/** The same in a line, for the wallet. */
function rentInShort(a) {
  if (!a.exists || !(BigInt(a.rentOwed) > 0n)) return null;
  return ['Owes ', hashes(a.rentOwed), ' in rent. Stash is offered for it at the next proposal, and sold if the mint wins.'];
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
  const rent = rentInShort(a);
  const blocks = a.rentCoversBlocks;
  const low = blocks != null && BigInt(blocks) < 10n;
  const coverage = !a.exists ? 'No account yet' : blocks === null ? 'No current rent' : plural(blocks, 'block');
  const pending = a.pending;
  const available = pending && a.exists ? pending : a;
  return [
    balanceCards(available, true, 'Available '),
    h('div', { class: 'wallet-ledger' },
      h('div', null, label('Locked & backing'), h('div', { class: 'row' }, hashes(encumbered), stash(held))),
      h('div', null, label('Rent covered'), h('strong', { class: low ? 'hash' : '' }, coverage)),
      h('div', null, label('Rent per block'), hashes(a.rentPerBlock))),
    !a.exists ? message('ok', pending?.exists ? 'An incoming transaction is waiting for a block.' : 'Ready to receive. This address will appear on the ledger when it receives funds.') :
      rent ? message('warn', rent) : low && message('warn', 'Low rent coverage. ', BigInt(a.stash) || held ? 'Add hashes to avoid falling behind on rent.' : 'Add hashes to keep the account open.'),
    pending && a.exists && (BigInt(pending.hashes) !== BigInt(a.hashes) || BigInt(pending.stash) !== BigInt(a.stash)) &&
      h('p', { class: 'muted small' }, 'Confirmed balance of ', hashes(a.hashes), ' and ', stash(a.stash), '. Available amounts reflect the next rent charge and queued transactions.'),
    tied.length > 0 && h('div', { class: 'card' }, facts(tied)),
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
  competing: 'competing',
  dropped: 'dropped',
  open: 'under consideration',
  minted: 'mint won',
  rejected: 'status quo kept',
  unfilled: 'neither filled',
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
    ['Raise', [hashes(p.raise), ' for ', stash(p.mint)]],
    ['Price', [h('span', { class: 'coin hashes' }, glyph('hashes'), priceText(p)), ' EH per stash']],
    ['If Mint wins', instructionText(p)],
    p.memo && ['Memo', memoView(p.memo, p.memoBytes)],
    ['By', [addressLink(p.proposer), ' · ', blockLink(p.created)]],
  ]);
}

/** What the buyback is, for the question mark beside it. */
const BUYBACK = 'The buyback bids in both markets using fees, rent and this proposal’s backing. It burns the stash it gets and all unspent EH.';

/** The hashes that pay for so much stash at a proposal's price, rounded up the way the chain rounds what a buyer pays. */
function costAt(p, wanted) {
  const mint = BigInt(p.mint);
  return wanted === 0n ? 0n : (wanted * BigInt(p.raise) + mint - 1n) / mint;
}

/** The ledger rounds down the proceeds of a sale, and rounds a buyer's cost up. */
const saleAt = (p, quantity) => (quantity * BigInt(p.raise)) / BigInt(p.mint);

function governanceProgress(name, side, percent) {
  return h('div', { class: `bar ${side}`, role: 'progressbar', 'aria-label': name, 'aria-valuenow': percent }, h('span', { style: `width:${percent}%` }));
}

// Show exactly how long a lead still has to hold, even near the end of the window.
function governanceTime(seconds) {
  const n = Math.max(0, seconds);
  const units = [[Math.floor(n / 86400), 'd'], [Math.floor(n / 3600) % 24, 'h'], [Math.floor(n / 60) % 60, 'min'], [n % 60, 's']];
  return units.filter(([count]) => count).map(([count, unit]) => `${count} ${unit}`).join(' ') || '0 s';
}

/** Keep even a very small gap visible, without converting ledger quantities to floats. */
function coverage(part, whole) {
  if (part >= whole) return 100;
  return Number((part * 1000n) / whole) / 10;
}
const percentText = (part, whole) => part > 0n && coverage(part, whole) === 0 ? '<0.1%' : `${coverage(part, whole)}%`;

function marketCard(side, p) {
  const mint = side === 'mint';
  const name = mint ? 'Mint' : 'Non-mint';
  const a = mint ? p.mintAuction : p.nonmintAuction;
  const forSale = BigInt(mint ? a.forSale : a.offeredByHolders);
  const bids = BigInt(a.bids);
  // The buyback offers its whole balance. Other buyers bid in stash.
  const bidHashes = costAt(p, bids - BigInt(p.buybackBidsFor)) + BigInt(p.buyback);
  const gap = forSale - bids;
  const explanation = forSale === 0n
    ? 'No one is selling here. Non-mint counts as filled even with no bids.'
    : gap > 0n
      ? [h('strong', null, `${exa(gap)} more stash`), ' needed in bids to fill this market.']
      : gap < 0n
        ? `At current demand, buyers would get about ${percentText(forSale, bids)} of each bid if this market wins.`
        : 'Bids cover exactly the amount for sale.';
  return h(
    'section',
    { class: `gov-market card ${side} stack tight` },
    h('div', { class: 'row spread' },
      h('h2', { class: side }, name),
      h('span', { class: `pill ${a.filled ? side : ''}` }, p.leader === side ? 'Leading' : a.filled ? 'Filled' : 'Needs bids'),
    ),
    h('p', { class: 'muted' }, mint ? 'Pass the proposal and create new stash.' : 'Reject the proposal and trade only existing stash.'),
    h('div', { class: 'gov-coverage' }, h('strong', { class: side }, forSale === 0n ? 'No offers' : `${percentText(bids, forSale)} covered`), h('span', null, `${exaShort(bids)} stash bid`)),
    forSale > 0n && governanceProgress(`${name} supply covered by bids`, side, coverage(bids, forSale)),
    facts([
      ['Selling', [stash(forSale), mint && [` · ${exaShort(a.freshStash)} new, ${exaShort(a.offeredByHolders)} existing`]]],
      ['Buying', [hashes(bidHashes), ' · ', amount(p.buyback, 'hashes'), ' from the buyback']],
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
      ['If Mint wins', outcome('mint')],
      ['If Non-mint wins', outcome('nonmint')],
    ]),
    locked && h('p', { class: 'hint' }, 'Only confirmed orders are shown. Unused funds return to your account. If neither market fills, all locked amounts return.'),
    BigInt(account.rentOwed) > 0n && h('p', { class: 'hint' }, `Incoming EH first covers your ${exa(account.rentOwed)} EH of rent owed. Some Mint offers may cover unpaid rent.`),
  );
}

function openProposal(p, status, account, jump) {
  const duration = status.governance.windowSeconds;
  const elapsed = Math.min(duration, Math.max(0, duration - p.locksInAfter));
  const leader = p.leader;
  const title = leader === 'none' ? 'Neither market fills' : leader === 'mint' ? 'Mint leads' : 'Non-mint leads';
  const reason = leader === 'mint'
    ? 'Only Mint is filled. If this holds, the proposal passes and Mint orders settle.'
    : leader === 'nonmint'
      ? 'Non-mint wins whenever it fills, even if Mint fills too. If this holds, the proposal fails and only Non-mint orders settle.'
      : 'Both markets need more bids. If this holds, the proposal fails and all orders are refunded.';
  return [
    h('section', { class: 'card stack gov-decision' },
      h('div', { class: 'gov-head' },
        h('div', { class: 'stack tight' },
          h('div', { class: 'row' }, proposalLink(p.id), h('span', { class: 'pill live' }, 'Markets open')),
          h('h2', { class: leader }, title),
          h('p', null, reason),
        ),
        h('div', { class: 'stack tight gov-clock' },
          h('div', { class: 'row spread' }, h('strong', null, `${governanceTime(p.locksInAfter)} left`), h('span', { class: 'hint' }, `${governanceTime(elapsed)} of ${governanceTime(duration)}`)),
          governanceProgress('Time with this outcome in the lead', leader, Math.floor(elapsed / duration * 1000) / 10),
          h('p', { class: 'hint' }, 'Time advances with blocks. A change in the leading outcome restarts the timer.'),
        ),
      ),
      h('div', { class: 'gov-terms' },
        proposalTerms(p),
        h('div', { class: 'stack tight gov-actions' },
          jump ? h('button', { class: 'stash', type: 'button', onclick: jump }, 'Buy or sell stash') : h('a', { class: 'button stash', href: '#/governance' }, 'View markets'),
          h('div', { class: 'hint' }, `Buyback ${exaShort(p.buyback)} EH`, help(BUYBACK)),
        ),
      ),
    ),
    h('div', { class: 'grid two' }, marketCard('mint', p), marketCard('nonmint', p)),
    myCommitments(p, account),
  ];
}

/** Preserve both forms through block refreshes, but reprice their locks against pending orders. */
function orderForms(p) {
  let wallet;
  const balances = h('div', { class: 'hint' });
  function panel(type) {
    const buy = type === 'bid';
    const market = h('select', { name: 'auction' }, h('option', { value: 'mint' }, 'Mint · pass'), h('option', { value: 'nonmint' }, 'Non-mint · reject'));
    const quantity = amountInput('stash', '0.00');
    const preview = h('div', { class: 'gov-preview', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
    const order = () => {
      const size = parseAmount(quantity.value);
      if (size === 0n) throw new Error('Enter more than zero stash.');
      return { type, proposal: p.id, key: p.key, auction: market.value, stash: size };
    };
    const update = () => {
      if (!quantity.value.trim()) {
        fill(preview, h('p', { class: 'hint' }, buy ? 'Enter an amount to see the maximum cost and additional EH locked.' : 'Enter an amount to see proceeds and additional stash locked.'));
        return;
      }
      try {
        const tx = order();
        const fee = BigInt(app.status.minimums.feePerByte) * BigInt(txSize(tx));
        const added = orderLock(tx, p, wallet.locked);
        const value = buy ? costAt(p, tx.stash) : saleAt(p, tx.stash);
        const short = added.hashes + fee > BigInt(wallet.hashes) || added.stash > BigInt(wallet.stash);
        fill(preview,
          facts([
            [buy ? 'Full bid cost' : 'Sale proceeds', `${exa(value)} EH`],
            ['New lock', buy ? `${exa(added.hashes)} EH` : `${exa(added.stash)} stash`],
            ['Fee', `${exa(fee)} EH`],
          ]),
          short && h('p', { class: 'gov-caution' }, 'Your available balance does not cover this lock and fee.'),
          !buy && !value && h('p', { class: 'gov-caution' }, 'This sale rounds down to zero EH on its own.'),
        );
      } catch (e) {
        fill(preview, h('p', { class: 'gov-caution' }, sentence(e.message)));
      }
    };
    quantity.addEventListener('input', update);
    market.addEventListener('change', update);
    const form = actionForm({
      label: buy ? 'Review bid' : 'Review offer',
      kind: buy ? 'hash' : 'stash',
      fields: [h('div', { class: 'fields' }, field('Market', market), field('Amount in stash', quantity)), preview],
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
      h('div', { class: 'row spread' }, h('h2', null, 'Trade stash'), h('strong', { class: 'gov-price' }, perStash(p))),
      balances,
      h('p', { class: 'gov-policy' }, h('strong', null, 'Orders cannot be cancelled. '), 'Only one market can settle, so the same funds can cover both. The larger commitment stays locked until a decision. Fees apply even if your order never trades.'),
      h('div', { class: 'grid two' }, panels.map((panel) => panel.node)),
    ),
    update(account) {
      wallet = account.pending ?? account;
      const lock = wallet.locked.find((l) => l.proposal === p.id);
      fill(balances, 'Available ', hashes(wallet.hashes), ' and ', stash(wallet.stash),
        lock && [' · Locked ', hashes(lock.hashes), ' and ', stash(lock.stash)],
        account.pending && ' · After rent and pending transactions');
      for (const panel of panels) panel.update();
    },
  };
}

function proposeForm(status) {
  const payments = h('div', { class: 'stack tight' });
  const addPayment = () => payments.append(h('div', { class: 'fields' }, field('Recipient', h('input', { name: 'payTo', class: 'mono', placeholder: 'hash1…', autocomplete: 'off', spellcheck: 'false' })), field('Payment in EH', h('input', { name: 'payAmount', placeholder: '0.00', autocomplete: 'off', inputmode: 'decimal' }))));
  addPayment();
  const steps = h(
    'div',
    { class: 'fields' },
    Object.entries(PARAMETERS).map(([param, name]) => field(name, h('select', { name: `step-${param}` }, h('option', { value: '' }, '—'), h('option', { value: 'up' }, 'up 50%'), h('option', { value: 'halve' }, 'halve')))),
  );
  return actionForm({
    label: 'Review proposal',
    kind: 'hash',
    fields: [
      h('div', { class: 'fields' }, field('Raise', amountInput('raise', 'EH')), field('Price', amountInput('price', 'EH per stash')), field('Backing', amountInput('backing', `EH, at least ${exaShort(status.minimums.backing, true)}`))),
      h('p', { class: 'hint' }, 'Backing cannot be withdrawn. If your proposal reaches the markets, your backing goes to the buyback. Otherwise it returns to you.'),
      h('h3', null, 'If Mint wins'),
      h('p', { class: 'hint' }, 'Distribute the full raise between payments and the amount to burn. Leave the recipient blank to burn it all.'),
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
      const list = [];
      const to = form.querySelectorAll('[name=payTo]');
      const amounts = form.querySelectorAll('[name=payAmount]');
      to.forEach((input, i) => {
        if (!input.value.trim() && !amounts[i].value.trim()) return;
        list.push({ to: decodeAddress(input.value.trim()), amount: parseAmount(amounts[i].value) });
      });
      const paid = list.reduce((sum, p) => sum + p.amount, 0n);
      const burn = form.burn.value.trim() ? parseAmount(form.burn.value) : 0n;
      if (paid + burn !== raise) throw new Error(`Payments and burn must add up to the raise: they come to ${exa(paid + burn)} EH, the raise is ${exa(raise)} EH`);
      const chosen = Object.keys(PARAMETERS).flatMap((param) => (form[`step-${param}`].value ? [{ param, direction: form[`step-${param}`].value }] : []));
      return sent(await send({ type: 'propose', raise, mint, burn, payments: list, steps: chosen, backing: parseAmount(form.backing.value), memo: memoHex(form.memo.value) }));
    },
  });
}

function competitionStatus(g, leader) {
  return h('section', { class: 'card stack tight gov-contest' },
    label('Proposal competition'),
    h('h2', null, leader ? [proposalLink(leader.id), ' leads with ', hashes(leader.backing)] : 'No open market yet'),
    h('p', null, leader
      ? `Trading opens if this proposal keeps the lead for another ${governanceTime(g.leadSeconds - leader.ledFor)}.`
      : `Buy and sell stash when a proposal holds the most backing for ${governanceTime(g.leadSeconds)}. You can enter a proposal to start the competition.`),
    leader && governanceProgress('Time with the most backing', 'hash', Math.min(100, Math.floor(100 * leader.ledFor / Math.max(1, g.leadSeconds)))),
    !me() && needWallet(),
  );
}

/** Keep fields and focus while the amount backed and time in the lead change. */
function candidateCard(p) {
  const heading = h('div', { class: 'row spread' });
  const mine = h('div', { class: 'hint' });
  const node = h('div', { class: 'card stack tight' },
    heading,
    h('div', null, 'Raise ', hashes(p.raise), ' for ', stash(p.mint), ` · ${perStash(p)}`),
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

function governanceView(root) {
  const top = h('div', { class: 'stack' });
  const orders = h('section', { class: 'gov-trade', tabindex: '-1', 'aria-label': 'Trade stash' });
  const jump = () => {
    orders.focus({ preventScroll: true });
    orders.scrollIntoView({ block: 'start' });
  };
  const competition = h('div', { class: 'stack tight gov-list' });
  const decided = h('div');
  const propose = h('div', { class: 'stack tight gov-list' });
  let trading = null;
  let ordersFor = null;
  let candidatesFor = null;
  let cards = [];
  let generation = 0;
  const lead = h('span');
  const window_ = h('span');
  const guide = (title, ...text) => h('div', null, h('h3', null, title), h('p', null, ...text));
  const how = h('details', { class: 'card how' }, h('summary', null, 'How a proposal is decided'),
    h('div', { class: 'steps' },
      guide('Choose a proposal', 'Anyone can propose a change or back one with EH. The proposal with the most backing for ', lead, ' goes to market. Other backers get their EH back.'),
      guide('Trade at one price', 'Every proposal sets a price in EH per stash. Mint sells new stash plus any offered by holders. Non-mint sells only what holders offer. You can place orders in both.'),
      guide('Compare markets', 'A market fills when bids cover everything for sale. Non-mint wins if it fills, including when no one offers stash. Mint wins only if it fills and Non-mint does not.'),
      guide('Wait for a decision', 'The same outcome must lead for ', window_, ' of block time. If neither market fills for that long, no trades happen. A change in the lead restarts the wait.'),
      guide('Settle orders', 'Only the winning market trades. Sellers sell their entire offers. If bids exceed supply, buyers share the stash in proportion to their bids. Unused funds return to each address.'),
      guide('Spend the buyback', 'The buyback bids in both markets using rent, fees and the selected proposal’s backing. It burns the stash it buys and all unspent EH.'),
    ),
  );
  root.append(h('div', { class: 'stack gov-page' }, banner('governance', 'Governance'), top, orders, competition, propose, how, h('h2', null, 'Decided'), decided));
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
      fill(top, p ? openProposal(p, s, account, jump) : competitionStatus(g, competing.find((x) => x.leading)));
      const openId = p ? `${p.id}:${p.key}:${account?.address ?? ''}` : null;
      if (openId !== ordersFor) {
        ordersFor = openId;
        trading = p && account ? orderForms(p) : null;
        fill(orders, p && (trading?.node ?? (address
          ? message('error', 'Your balance could not be loaded. Refresh before placing an order.')
          : h('div', { class: 'card row spread' }, h('p', null, 'Open your wallet to buy or sell stash in either market.'), needWallet()))));
      }
      trading?.update(account);

      const entries = p ? [] : competing;
      const candidateKey = [address, ...entries.map((c) => `${c.id}:${c.key}`)].join('/');
      if (candidatesFor !== candidateKey) {
        candidatesFor = candidateKey;
        cards = entries.map(candidateCard);
        fill(competition, cards.map((card) => card.node));
      }
      cards.forEach((card, i) => card.update(entries[i], account));
      if (p || !address) fill(propose);
      else {
        if (!propose.firstChild) fill(propose, h('h2', null, 'New proposal'), h('div', { class: 'card' }, proposeForm(s)));
        propose.querySelector('[name=backing]').placeholder = `EH, at least ${exaShort(s.minimums.backing, true)}`;
      }
      const raises = lineUp(closed.map((p) => exaShort(p.raise)));
      fill(
        decided,
        closed.length
          ? h(
              'div',
              { class: 'card flat' },
              h(
                'div',
                { class: 'scroll' },
                h(
                  'table',
                  null,
                  h('thead', null, h('tr', null, h('th', null, 'Proposal'), h('th', null, 'Outcome'), h('th', { class: 'num' }, 'Raise'), h('th', { class: 'num' }, 'EH per stash'), h('th', null, 'Decided'))),
                  h('tbody', null, closed.map((p, i) => h('tr', null, h('td', null, proposalLink(p.id)), h('td', null, statusPill(p)), h('td', { class: 'num' }, coin(p.raise, 'hashes', raises[i])), h('td', { class: 'num' }, priceText(p)), h('td', null, blockLink(p.resolved))))),
                ),
              ),
            )
          : h('p', { class: 'muted' }, 'None yet.'),
      );
    },
  };
}

function proposalView(root, id) {
  const box = h('div', { class: 'stack gov-page' });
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
      if (p.status === 'open') parts.push(...openProposal(p, app.status, account));
      else parts.push(h('div', { class: 'card' }, proposalTerms(p)));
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
                [['Stash sold', help('All the stash that changed hands in the market that counted: new stash, if the mint won, and what holders offered there.')], stash(r.stashSold)],
                [['Stash minted', help('New stash made by this proposal. None unless the mint won.')], stash(r.stashMinted)],
                [['Raise paid out', help('Hashes from the raise that went to the addresses the proposal named.')], hashes(r.paidByInstruction)],
                [['Raise burned', help('Hashes from the raise that the proposal itself said to destroy.')], hashes(r.burnedByInstruction)],
                [['Buyback', help(BUYBACK)], [hashes(p.buyback), ' · ', amount(r.buybackSpent, 'hashes'), ' paid for the stash it got, ', amount(r.buybackBurned, 'hashes'), ' left over']],
                [
                  ['Burned in all', help('Stash: the share the buyback got. Hashes: what the buyback had left over, what the proposal said to burn out of its raise, and a few hashes of rounding. The hashes paid for stash are not burned: they went to whoever sold it.')],
                  [stash(r.stashBurned), ' and ', hashes(BigInt(r.buybackBurned) + BigInt(r.burnedByInstruction) + BigInt(r.dustBurned ?? 0))],
                ],
                r.allocations && r.allocations.length > 0 && ['Buyers', people(r.allocations, stash, 'stash')],
              ]),
            ),
          );
        }
        if (p.bids) {
          // Like the two markets above them: who sells, in stash, and who buys, in the hashes set aside for it.
          const setAside = (wanted) => hashes(costAt(p, BigInt(wanted)));
          parts.push(
            h(
              'div',
              { class: 'grid two' },
              h('div', { class: 'card mint stack tight' }, h('h2', { class: 'mint' }, 'Mint'), facts([['Selling', people(p.offers.mint, stash, 'stash')], ['Buying', people(p.bids.mint, setAside, 'stash')]])),
              h('div', { class: 'card nonmint stack tight' }, h('h2', { class: 'nonmint' }, 'Non-mint'), facts([['Selling', people(p.offers.nonmint, stash, 'stash')], ['Buying', people(p.bids.nonmint, setAside, 'stash')]])),
            ),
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
        h('h2', null, 'Create a wallet offline'),
        h('ol', null,
          h('li', null, 'Download the cold wallet and check it against the ', h('a', { href: COLD_ON_GITHUB, target: '_blank', rel: 'noopener noreferrer' }, 'file on GitHub'), '.'),
          h('li', null, 'Open the file on an offline device. Create your address there and verify it before receiving funds.'),
          h('li', null, 'Bring only your public address back here and choose Watch address.')),
        h('div', { class: 'row' }, h('a', { class: 'button hash', href: 'cold.html', download: 'hashstash-cold-wallet.html' }, 'Download cold wallet'))),
      h('form', { class: 'card stash stack', onsubmit: watch },
        h('h2', null, 'Watch an existing address'),
        h('p', { class: 'muted' }, 'Track balances and prepare transactions here. Your passphrase stays on your offline device.'),
        field('Public address', address, 'This browser remembers the address until you stop watching.'),
        h('div', { class: 'row' }, h('button', { class: 'stash', type: 'submit' }, 'Watch address')), note))));
  return { refresh() {} };
}

// These are links so that Back always returns to the dashboard or the last receipt.
function walletActions(selected) {
  const links = [
    ['receive', 'Receive', 'M5 5v14h14M5 19 19 5'],
    ['send', 'Send', 'M5 19 19 5M5 5h14v14'],
    ['governance', 'Buy stash', 'M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18M8 12h8M12 8v8'],
    ['activity', 'Activity', 'M2 12h5l3-8 4 16 3-8h5'],
  ];
  return h('div', { class: 'wallet-actions', role: 'group', 'aria-label': 'Wallet actions' },
    links.map(([name, title, d]) => {
      const icon = document.createElementNS(SVG, 'svg');
      icon.setAttribute('viewBox', '0 0 24 24');
      icon.setAttribute('aria-hidden', 'true');
      const path = document.createElementNS(SVG, 'path');
      path.setAttribute('d', d);
      icon.append(path);
      return h('a', { href: name === 'governance' ? '#/governance' : `#/wallet/${name}`, 'aria-current': selected === name ? 'page' : null }, icon, title);
    }));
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
  const balances = h('div', { class: 'stack tight' }, 'Loading balance…');
  const recent = h('div', { class: 'stack tight' }, 'Looking for transactions…');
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
    banner('wallet', title, panel ? back : h('span', { class: 'pill' }, 'Watch only')),
    walletActions(panel),
    panel === 'receive' && h('section', { class: 'card stack' }, h('h2', null, 'Your public address'), copyBox(address),
      h('p', { class: 'muted' }, 'Share this address to receive hashes or mining rewards. Check it against the address on your offline device. Stash cannot be sent directly.')),
    !panel && copyBox(address, false, stop),
    (!panel || panel === 'send') && balances,
    transfer && h('section', { class: 'card stack tight' }, h('h2', null, 'Transfer'), transfer.form),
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
      fill(balances, transfer ? h('div', { class: 'row spread send-balance' },
        h('span', { class: 'mono' }, 'From ', short(address)),
        h('span', null, 'Available after rent and pending transfers · ', hashes(a.pending?.hashes ?? a.hashes))) : walletBody(a));
      transfer?.update();
      if (activity) fill(recent, activityList(data));
      fill(account, facts([['Watching', addressLink(address, true)], ['Confirmed hashes', `${exa(a.hashes)} EH`], ['Confirmed stash', `${exa(a.stash)} stash`], a.exists && ['Since', blockLink(a.born)], a.exists && ['Sent', plural(a.nonce, 'transaction')]]));
    },
  };
}

// ---------------------------------------------------------------------------
// Mine

function mineView(root) {
  const settings = h('div', { class: 'stack tight' });
  const stats = h('div', { class: 'grid stats' });
  root.append(h('div', { class: 'stack' }, banner('mine', 'Mine'), h('div', { class: 'card stack' }, h('h2', null, 'Point an ASIC at it'), settings), stats));
  return {
    async refresh(alive) {
      const s = app.status;
      const blocks = await api('blocks?limit=30');
      if (!alive()) return;
      const port = s.mining ? s.mining.stratumPort : 3333;
      fill(
        settings,
        label('Server'),
        copyBox(`stratum+tcp://${location.hostname}:${port}`),
        label('Username: the address to pay'),
        me() ? copyBox(me()) : h('div', null, h('a', { class: 'button small hash', href: '#/wallet' }, 'Get an address')),
        label('Password: anything · d=65536 asks for that share difficulty'),
        h('p', { class: 'muted' }, 'Solo mining over Stratum v1, with version rolling. A block pays its finder one hash for every hash it was expected to take: 100 TH/s earns 8.64 exahashes (EH) a day. It also credits stash: that is how stash is first handed out.'),
      );
      const speed = hashrateOf(blocks);
      fill(
        stats,
        stat('Difficulty', difficultyText(s.nextBlock.difficulty), `a block every ${full(s.nextBlock.blockTime)} s, up to ${human(BigInt(s.nextBlock.maxBytes))} bytes`),
        stat('A block pays', hashes(s.nextBlock.reward), ['and ', stash(s.nextBlock.stash), ', plus fees']),
        stat('Hashrate', speed === null ? '—' : rate(speed), speed === null ? null : `last ${blocks.filter((b) => b.height > 0).length} blocks`),
        stat('Miners', s.mining ? full(s.mining.miners) : '—', s.mining && s.mining.miners ? rate(s.mining.hashrate) : 'connected here'),
        stat('Last block', s.height > 0 ? since(s.tipTime) : '—', `block ${full(s.height)}`),
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Pages and the clock

const ROUTES = [
  [/^$/, homeView, ''],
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
  for (const link of document.querySelectorAll('#nav a')) link.classList.toggle('here', link.dataset.route === section);
  window.scrollTo(0, 0);
  refreshView();
}

let refreshing = 0;
function connectionMessage(text) {
  const target = document.getElementById('connection');
  if (target.dataset.note === text) return;
  target.dataset.note = text;
  fill(target, text ? message('warn', text, h('button', { type: 'button', class: 'small', onclick: () => tick(true) }, 'Retry')) : null);
}

async function refreshView() {
  if (!app.view || !app.status) return;
  const token = ++refreshing;
  const mounted = app.mounted;
  const alive = () => mounted === app.mounted && token === refreshing;
  try {
    await app.view.refresh(alive);
    if (alive() && app.online) connectionMessage('');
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
    const now = `${s.tip}:${s.mempool}`;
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

loadWallet();
window.addEventListener('hashchange', route);
route();
tick(true);
setInterval(tick, POLL_MS);
