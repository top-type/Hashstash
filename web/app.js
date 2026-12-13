// The hashstash site. It reads the chain from this server's node (under api/) and signs
// nothing: it holds no key. Its wallet watches an address, and whatever is sent from it is
// written out as a request for the cold wallet, which signs it somewhere else.
import { encodeAddress, decodeAddress, txSize, parseAmount, exa, exaShort, human, toHex, fromHex } from './lib/hashstash.js';
import { makeRequest, readSigned, readAnswer, memoWords, cutCharacter } from './lib/offline.js';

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
  if (!response.ok) throw new Error(data.error ?? `request failed (${response.status})`);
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
function signElsewhere(request, fee, order) {
  return new Promise((resolve, reject) => {
    const note = h('div');
    const answer = h('textarea', { class: 'mono', rows: 4, placeholder: 'hashstash:signed:…', spellcheck: 'false' });
    const broadcast = h('button', { class: 'hash', type: 'button' }, 'Broadcast');
    const dialog = h('dialog', { class: 'sheet' });
    let done = false;
    broadcast.addEventListener('click', async () => {
      broadcast.disabled = true;
      try {
        // Only the answer to this request is sent from here: what the page says next (the fee, where it went) is said of this request.
        const hex = readAnswer(answer.value, request);
        // While a signer is offline, a fork can replace the proposal under this number.
        if (order) {
          const [open] = await api('proposals?status=open');
          if (open?.id !== order.proposal || open.key !== order.key) throw new Error('That market is no longer open. Review the current proposal before placing another order.');
        }
        const { id } = await api('tx', { hex });
        done = true;
        dialog.close();
        resolve({ id, fee });
      } catch (e) {
        fill(note, message('error', sentence(e.message)));
        broadcast.disabled = false;
      }
    });
    dialog.append(
      h(
        'div',
        { class: 'stack' },
        h('div', { class: 'row spread' }, h('h2', null, 'Sign it offline'), coldWalletButton()),
        order && h('p', { class: 'muted' }, 'Use the updated cold wallet. Check the price, full order amount and fee offline before signing.'),
        h('div', { class: 'stack tight' }, label('1 · Request'), copyBox(request, true)),
        h('div', { class: 'stack tight' }, label('2 · Signed transaction'), answer),
        note,
        h('div', { class: 'row' }, broadcast, h('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel')),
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

/** Sends a transaction from the watched address: writes the request, has it signed elsewhere, and broadcasts what comes back. */
async function send(fields) {
  const address = me();
  if (!address) throw new Error('Open a wallet first');
  const status = await api('status');
  const account = await api(`account/${address}`);
  if (!account.exists) throw new Error('This address holds nothing yet, so there is no account to send from');
  const tx = { ...fields, nonce: account.nextNonce, born: account.born };
  // A transaction pays for its length: the smallest the chain takes for each of its bytes.
  // That rate is an amount of its own and does not move from block to block, so there is
  // nothing to allow for.
  const fee = fields.fee ?? BigInt(status.minimums.feePerByte) * BigInt(txSize(tx));
  const order = tx.type === 'bid' || tx.type === 'offer';
  const proposalHex = order ? (await api(`proposal/${tx.proposal}/transaction`)).proposalHex : undefined;
  return signElsewhere(makeRequest({ ...tx, fee }, address, status.chainId, proposalHex), fee, order ? tx : null);
}

/** A form that sends something. `run` gets the form and returns the text to show on success. */
function actionForm({ fields, label: text, kind = '', run }) {
  const note = h('div');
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

const sent = ({ id, fee }) => `Sent. Fee ${exaShort(fee)} EH. In the next block. ${id.slice(0, 16)}…`;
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
          h('p', null, 'Mined like Bitcoin. Governed by futarchy.'),
          h('div', { class: 'row' }, h('a', { class: 'button hash', href: '#/wallet' }, 'Open a wallet'), h('a', { class: 'button stash', href: '#/mine' }, 'Mine it')),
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
  return h('div', { class: 'txline' }, h('div', null, what), h('div', { class: 'muted mono' }, `fee ${exaShort(tx.fee)} EH · ${full(tx.size)} bytes · ${tx.id.slice(0, 24)}…`));
}

function explorerView(root) {
  let before = null;
  let lowest = 0;
  const search = h('input', { name: 'q', placeholder: 'block, hash or address', autocomplete: 'off', class: 'mono', spellcheck: 'false' });
  const searchNote = h('div');
  const body = h('tbody');
  const waiting = h('div');
  const form = h('form', { class: 'row', style: 'flex:1;min-width:min(100%,320px);max-width:520px' }, h('div', { style: 'flex:1' }, search), h('button', { type: 'submit', class: 'stash' }, 'Find'));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const q = search.value.trim();
    fill(searchNote);
    if (/^\d+$/.test(q) || /^[0-9a-fA-F]{64}$/.test(q)) location.hash = `#/block/${q.toLowerCase()}`;
    else {
      try {
        location.hash = `#/account/${encodeAddress(decodeAddress(q))}`;
      } catch {
        fill(searchNote, message('error', 'Not a block number, a block hash or an address.'));
      }
    }
  });
  const page = (direction) => {
    before = direction === 0 ? null : lowest;
    refresh(() => true);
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
  let loaded = null;
  return {
    async refresh(alive) {
      if (loaded !== null && loaded < app.status.height) return; // a block does not change, apart from getting a next one
      let b;
      try {
        b = await api(`block/${which}`);
      } catch (e) {
        if (alive()) fill(box, banner('explorer', 'Block'), message('error', sentence(e.message)));
        return;
      }
      if (!alive()) return;
      loaded = b.height;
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
function balanceCards(a, whole) {
  return h(
    'div',
    { class: 'grid two' },
    h('div', { class: 'card hash stack tight' }, label('Hashes'), h('div', { class: 'big' }, hashes(a.hashes)), whole ? exact(a.hashes, 'hashes') : null),
    h('div', { class: 'card stash stack tight' }, label('Stash'), h('div', { class: 'big' }, stash(a.stash)), whole ? exact(a.stash, 'stash') : null),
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

/** What the wallet shows at first: the balances, the rent it owes if it owes any, and what is tied up. */
function walletBody(a) {
  const rent = rentInShort(a);
  const tied = tiedUp(a).filter(Boolean);
  return [balanceCards(a, false), rent ? h('p', { class: 'muted' }, rent) : null, tied.length ? h('div', { class: 'card' }, facts(tied)) : null];
}

/** And what it keeps behind "More": the whole numbers, the rent it owes in full, and the account's history. */
function walletMore(a) {
  const rent = rentInFull(a);
  return facts([['Hashes', `${exa(a.hashes)} EH`], ['Stash', `${exa(a.stash)} stash`], rent && ['Rent', rent], a.exists && ['Since', blockLink(a.born)], a.exists && ['Sent', plural(a.nonce, 'transaction')]]);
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
      fill(box, banner('explorer', 'Account', mine ? null : h('button', { class: 'small', type: 'button', onclick: () => (setWallet({ watch: address }), (location.hash = '#/wallet')) }, 'Watch it')), copyBox(address), accountBody(a));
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
    ['If mint wins', instructionText(p)],
    p.memo && ['Memo', memoView(p.memo, p.memoBytes)],
    ['By', [addressLink(p.proposer), ' · ', blockLink(p.created)]],
  ]);
}

/** What the buyback is, for the question mark beside it. */
const BUYBACK = 'Everything the buyback had collected from fees and rent, with this proposal’s backing added. It bids for stash in both markets. The stash it gets is burned, and so are the hashes it has left over.';

/** The hashes that pay for so much stash at a proposal's price, rounded up the way the chain rounds what a buyer pays. */
function costAt(p, wanted) {
  const mint = BigInt(p.mint);
  return wanted === 0n ? 0n : (wanted * BigInt(p.raise) + mint - 1n) / mint;
}

function marketCard(side, p) {
  const a = side === 'mint' ? p.mintAuction : p.nonmintAuction;
  const forSale = BigInt(side === 'mint' ? a.forSale : a.offeredByHolders);
  const bids = BigInt(a.bids);
  // Each side is shown in what it brings: sellers stash, buyers hashes. The buyback brings
  // all it holds, and the other buyers the hashes that pay for the stash they asked for.
  const bidHashes = costAt(p, bids - BigInt(p.buybackBidsFor)) + BigInt(p.buyback);
  const share = forSale === 0n ? (bids > 0n ? 100 : 0) : Math.min(100, Number((bids * 1000n) / forSale) / 10);
  const leads = p.leader === side;
  const percent = (part, whole) => `${Number((part * 1000n) / whole) / 10}%`;
  // What the two totals mean for a buyer, in words: how far the market is from filled, or
  // what share of a bid would be met if it closed as it stands.
  const stands =
    forSale === 0n
      ? 'No holder offers stash here, so the status quo leads.' // only non-mint can have nothing for sale
      : bids >= forSale
        ? `Buyers cover all the stash being sold here. It is shared out among them: as it stands, each would get ${percent(forSale, bids)} of what they asked for.`
        : `Buyers cover ${percent(bids, forSale)} of the stash being sold here.`;
  const means =
    side === 'mint'
      ? 'The stash this proposal would mint is for sale here, with any stash that holders offer. If this is the market that counts, the stash is minted and the raise is paid out as the proposal says.'
      : 'Only stash that holders offer is for sale here, at the proposal’s price. If buyers want all of it, the status quo wins and nothing is minted. A mint can win only while holders offer more here than buyers take.';
  return h(
    'div',
    { class: `card ${side} stack tight` },
    h('div', { class: 'row spread' }, h('h2', { class: side }, side === 'mint' ? 'Mint' : 'Non-mint', help(means)), h('div', { class: 'row' }, leads ? h('span', { class: `pill ${side}` }, 'leading') : null, h('span', { class: `pill ${a.filled ? side : ''}` }, forSale === 0n ? 'nothing offered' : a.filled ? 'filled' : 'not filled'))),
    h('div', { class: `bar ${side}`, title: 'buying against selling' }, h('span', { style: `width:${share}%` })),
    facts([
      ['Selling', side === 'mint' ? [stash(a.forSale), ' · ', amount(a.freshStash, 'stash'), ' fresh, ', amount(a.offeredByHolders, 'stash'), ' offered'] : [stash(a.offeredByHolders), ' offered']],
      ['Buying', [hashes(bidHashes), ' · ', amount(p.buyback, 'hashes'), ' from the buyback']],
    ]),
    h('p', { class: 'muted small' }, stands),
  );
}

function openProposal(p, status) {
  // How long the leading outcome has to hold, and how much of that is still to come: both
  // in seconds, counted while blocks are coming.
  const window_ = status.governance.windowSeconds;
  const held = Math.min(100, Math.max(0, (1 - p.locksInAfter / window_) * 100));
  const leader = p.leader === 'none' ? 'Neither market is filled' : p.leader === 'mint' ? [h('span', { class: 'mint' }, 'Mint'), ' leads'] : [h('span', { class: 'nonmint' }, 'Non-mint'), ' leads'];
  return [
    h('div', { class: 'card stack' }, h('div', { class: 'row spread' }, h('h2', null, proposalLink(p.id), ' · under consideration'), h('span', { class: 'row' }, h('span', { class: 'pill' }, `buyback ${exaShort(p.buyback)} EH`), help(BUYBACK))), proposalTerms(p)),
    h('div', { class: 'grid two' }, marketCard('mint', p), marketCard('nonmint', p)),
    h('div', { class: 'card stack tight' }, h('div', { class: 'row spread' }, h('div', null, leader, ` · locks in after ${ago(window_)}`), h('span', { class: 'muted' }, `${ago(p.locksInAfter)} to go`)), h('div', { class: `bar ${p.leader === 'mint' ? 'mint' : p.leader === 'nonmint' ? 'nonmint' : 'none'}` }, h('span', { style: `width:${held}%` }))),
  ];
}

function orderForms(p) {
  if (walletMode() === 'none') return needWallet();
  const market = () => h('select', { name: 'auction' }, h('option', { value: 'mint' }, 'Mint'), h('option', { value: 'nonmint' }, 'Non-mint'));
  return h(
    'div',
    { class: 'grid two' },
    h(
      'div',
      { class: 'card stack tight' },
      h('h2', null, 'Buy'),
      actionForm({
        label: 'Buy stash',
        kind: 'hash',
        fields: h('div', { class: 'fields' }, field('Market', market()), field('Stash', amountInput('stash'), perStash(p))),
        run: async (form) => sent(await send({ type: 'bid', proposal: p.id, key: p.key, auction: form.auction.value, stash: parseAmount(form.stash.value) })),
      }),
    ),
    h(
      'div',
      { class: 'card stack tight' },
      h('h2', null, 'Sell'),
      actionForm({
        label: 'Sell stash',
        kind: 'stash',
        fields: h('div', { class: 'fields' }, field('Market', market()), field('Stash', amountInput('stash'), perStash(p))),
        run: async (form) => sent(await send({ type: 'offer', proposal: p.id, key: p.key, auction: form.auction.value, stash: parseAmount(form.stash.value) })),
      }),
    ),
  );
}

function proposeForm(status) {
  const payments = h('div', { class: 'stack tight' });
  const addPayment = () => payments.append(h('div', { class: 'fields' }, h('input', { name: 'payTo', class: 'mono', placeholder: 'pay to hash1…', autocomplete: 'off', spellcheck: 'false' }), h('input', { name: 'payAmount', placeholder: 'EH', autocomplete: 'off', inputmode: 'decimal' })));
  addPayment();
  const steps = h(
    'div',
    { class: 'fields' },
    Object.entries(PARAMETERS).map(([param, name]) => field(name, h('select', { name: `step-${param}` }, h('option', { value: '' }, '—'), h('option', { value: 'up' }, 'up 50%'), h('option', { value: 'halve' }, 'halve')))),
  );
  return actionForm({
    label: 'Enter proposal',
    kind: 'hash',
    fields: [
      h('div', { class: 'fields' }, field('Raise', amountInput('raise', 'EH')), field('Price', amountInput('price', 'EH per stash')), field('Backing', amountInput('backing', `EH, at least ${exaShort(status.minimums.backing, true)}`))),
      label('If the mint wins'),
      payments,
      h('div', { class: 'fields' }, h('input', { name: 'burn', placeholder: 'burn (EH)', autocomplete: 'off', inputmode: 'decimal' }), h('div', null, h('button', { type: 'button', class: 'small', onclick: addPayment }, 'Another payment'))),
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

function governanceView(root) {
  const top = h('div', { class: 'stack' });
  const orders = h('div');
  const competition = h('div', { class: 'stack tight' });
  const decided = h('div');
  const propose = h('div', { class: 'card stack' });
  let ordersFor = null;
  let proposeFor = null;
  // How a proposal is decided, for whoever wants it: closed until asked for.
  const lead = h('span', null, '…');
  const window_ = h('span', null, '…');
  const how = h(
    'details',
    { class: 'card how' },
    h('summary', null, 'How a proposal is decided'),
    h(
      'div',
      { class: 'steps' },
      h('div', null, h('h3', null, 'The competition'), h('p', null, 'Anyone can enter a proposal and back it with hashes, and anyone can add to the backing of one. The best-backed proposal is taken up once it has stayed in front for the lead period, now ', lead, '. The others get their backing back, and no new proposal is taken until this one is decided.')),
      h(
        'div',
        null,
        h('h3', null, 'Two markets, one price'),
        h('p', null, 'A proposal says how many hashes it wants to raise, and at what price it would mint stash for them. When it is taken up, two markets open at that price. In ', h('span', { class: 'mint' }, 'mint'), ' the new stash is for sale, with any stash that holders offer there. In ', h('span', { class: 'nonmint' }, 'non-mint'), ' only stash that holders offer is for sale. Buyers bid in either: they say how much stash they want and set aside the hashes to pay for it.'),
      ),
      h(
        'div',
        null,
        h('h3', null, 'Which market counts'),
        h('p', null, 'A market is filled when buyers want at least all the stash that is for sale in it. If non-mint is filled, the status quo wins and nothing is minted. If it is not, and mint is, the mint wins. So a mint can win only when holders offer more stash in non-mint than buyers there will take: until they do, the status quo stands. Whichever leads has to keep leading for the stability window, now ', window_, '. Then it is final, and only that market’s trades take place. Orders in the other one are returned. Both waits are counted only while blocks are coming: if mining stops, they stop with it.'),
      ),
      h('div', null, h('h3', null, 'Sharing it out'), h('p', null, 'In the market that counts, buyers want at least as much stash as there is, so everyone gets the same share of what they bid for. With 100 stash for sale and bids for 400, each buyer gets a quarter of their bid, pays for that quarter, and gets the rest of their hashes back. Sellers are paid for all the stash they offered.')),
      h('div', null, h('h3', null, 'If the mint wins'), h('p', null, 'The new stash is made and goes to the buyers. The hashes they paid for it are the raise: it is paid out, or burned, exactly as the proposal said. If the proposal also moves a parameter, that takes effect now.')),
      h(
        'div',
        null,
        h('h3', null, 'The buyback, and what is burned'),
        h('p', null, 'Part of every fee, and the rent accounts pay, collect in the buyback. When a proposal is taken up, its backing is added, and the whole buyback bids in both markets for as much stash as it can pay for. In the market that counts it gets its share like everyone else, and the hashes it pays go where every buyer’s go: to the holders who sold, and for new stash into the raise. The stash it gets is burned. The hashes it has left over are burned too, so the next buyback starts from nothing. If neither market is filled, it buys nothing and all of it is burned.'),
      ),
    ),
  );
  root.append(h('div', { class: 'stack' }, banner('governance', 'Governance'), how, top, orders, h('h2', null, 'Competition'), competition, h('h2', null, 'New proposal'), propose, h('h2', null, 'Decided'), decided));
  return {
    async refresh(alive) {
      const s = app.status;
      const [open, competing, closed] = await Promise.all([api('proposals?status=open'), api('proposals?status=competing&limit=50'), api('proposals?status=closed&limit=20')]);
      if (!alive()) return;
      const g = s.governance;
      lead.textContent = ago(g.leadSeconds);
      window_.textContent = ago(g.windowSeconds);
      fill(
        top,
        open.length ? openProposal(open[0], s) : g.leader ? h('div', { class: 'card' }, proposalLink(g.leader.proposal), ' leads with ', hashes(g.leader.backing), ` · taken up after leading for ${ago(g.leadSeconds)} · ${ago(g.leadSeconds - g.leader.ledFor)} to go`) : null,
      );
      // Forms are rebuilt only when what they act on changes, so typing is not lost to a new block.
      const mode = walletMode();
      const openId = open.length ? `${open[0].id}:${open[0].key}:${mode}` : mode;
      if (openId !== ordersFor) {
        ordersFor = openId;
        fill(orders, open.length ? orderForms(open[0]) : null);
      }
      fill(
        competition,
        competing.length
          ? competing.map((p) =>
              h(
                'div',
                { class: 'card stack tight' },
                h('div', { class: 'row spread' }, h('div', { class: 'row' }, h('h2', null, proposalLink(p.id)), p.leading ? h('span', { class: 'pill hash' }, `leading for ${ago(p.ledFor)}`) : null), h('div', { class: 'big', style: 'font-size:26px' }, hashes(p.backing))),
                h('div', null, 'raise ', hashes(p.raise), ' for ', stash(p.mint), ` · ${perStash(p)}`),
                h('div', { class: 'muted' }, instructionText(p)),
                mode !== 'none'
                  ? h(
                      'details',
                      null,
                      h('summary', null, 'Back it'),
                      actionForm({
                        label: 'Back',
                        kind: 'hash',
                        fields: field('Exahashes', amountInput('hashes')),
                        run: async (form) => sent(await send({ type: 'back', proposal: p.id, key: p.key, amount: parseAmount(form.hashes.value) })),
                      }),
                    )
                  : null,
              ),
            )
          : h('p', { class: 'muted' }, 'None.'),
      );
      // While a proposal is under consideration the chain takes no new one: a line says when it does again.
      const proposeKey = open.length ? `after ${open[0].id}` : mode;
      if (proposeFor !== proposeKey) {
        proposeFor = proposeKey;
        fill(propose, open.length ? h('p', { class: 'muted' }, 'New proposals are taken once ', proposalLink(open[0].id), ' is decided.') : mode === 'none' ? needWallet() : proposeForm(s));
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
  const box = h('div', { class: 'stack' });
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
      if (!alive()) return;
      const parts = [banner('governance', `Proposal ${p.id}`, statusPill(p))];
      if (p.status === 'open') parts.push(...openProposal(p, app.status));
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

function walletView(root) {
  const box = h('div', { class: 'stack' });
  root.append(box);
  const balances = h('div', { class: 'stack' });
  const more = h('div'); // the account's details, inside the fold: refilled without closing it
  let built = null;

  function open(wallet) {
    setWallet(wallet);
    build();
    tick(true);
  }

  function buildEmpty() {
    const note = h('div');
    const address = h('input', { class: 'mono', placeholder: 'hash1…', autocomplete: 'off', spellcheck: 'false' });
    const watch = (event) => {
      event.preventDefault();
      try {
        open({ watch: encodeAddress(decodeAddress(address.value.trim())) }); // kept in its one spelling, however it was typed
      } catch (e) {
        fill(note, message('error', sentence(e.message)));
      }
    };
    fill(
      box,
      banner('wallet', 'Wallet'),
      h(
        'form',
        { class: 'card stash stack', onsubmit: watch },
        h('h2', null, 'Your address'),
        address,
        h('div', { class: 'row' }, h('button', { class: 'stash', type: 'submit' }, 'Watch'), coldWalletButton()),
        h(
          'p',
          { class: 'muted small' },
          'The site holds no key. Your wallet is made in the cold wallet: a passphrase there gives you your address, and signs what you send from here. The same file is ',
          h('a', { href: COLD_ON_GITHUB, target: '_blank', rel: 'noopener noreferrer' }, 'on GitHub'),
          '.',
        ),
        note,
      ),
    );
  }

  function build() {
    built = walletMode();
    if (built === 'none') return buildEmpty();
    const address = me();
    const raw = h('textarea', { class: 'mono', rows: 3, placeholder: 'hashstash:signed:…', spellcheck: 'false' });
    fill(
      box,
      banner('wallet', 'Wallet'),
      // The address, and beside it the way to let go of it: the site keeps nothing else of a wallet.
      copyBox(address, false, h('button', { class: 'small', type: 'button', onclick: () => open() }, 'Remove')),
      balances,
      h(
        'div',
        { class: 'card stack tight' },
        h('h2', null, 'Send'),
        actionForm({
          label: 'Send',
          kind: 'hash',
          fields: [field('To', h('input', { name: 'to', class: 'mono', required: true, placeholder: 'hash1…', autocomplete: 'off', spellcheck: 'false' })), field('Exahashes', amountInput('amount')), memoField()],
          run: async (form) => sent(await send({ type: 'transfer', to: decodeAddress(form.to.value.trim()), amount: parseAmount(form.amount.value), memo: memoHex(form.memo.value) })),
        }),
      ),
      // What few come for: closed until asked for.
      h(
        'details',
        { class: 'card how' },
        h('summary', null, 'More'),
        h(
          'div',
          { class: 'stack' },
          more,
          h(
            'div',
            { class: 'grid two' },
            h(
              'div',
              { class: 'stack tight' },
              h('h2', null, 'Into the buyback'),
              actionForm({
                label: 'Pay',
                fields: [field('Exahashes', amountInput('amount')), memoField()],
                run: async (form) => sent(await send({ type: 'buyback', amount: parseAmount(form.amount.value), memo: memoHex(form.memo.value) })),
              }),
            ),
            h(
              'div',
              { class: 'stack tight' },
              h('h2', null, 'Broadcast'),
              actionForm({
                label: 'Broadcast',
                fields: raw,
                run: async () => `Sent. ${(await api('tx', { hex: readSigned(raw.value) })).id.slice(0, 16)}…`,
              }),
            ),
          ),
        ),
      ),
    );
  }

  build();
  return {
    async refresh(alive) {
      if (built !== walletMode()) build();
      if (walletMode() === 'none') return;
      const a = await api(`account/${me()}`);
      if (!alive()) return;
      fill(balances, walletBody(a));
      fill(more, walletMore(a));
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
  [/^wallet$/, walletView, 'wallet'],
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

function refreshView() {
  if (!app.view || !app.status) return;
  const token = app.mounted;
  Promise.resolve(app.view.refresh(() => app.mounted === token)).catch(() => {});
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
  text.textContent = s.height > 0 ? `block ${full(s.height)} · ${since(s.tipTime)}` : 'waiting for the first block';
  const chain = document.getElementById('chain');
  chain.textContent = `chain ${s.chainId.slice(0, 12)}…`;
  chain.title = s.chainId;
}

let last = '';
async function tick(force = false) {
  try {
    const s = await api('status');
    app.status = s;
    app.online = true;
    const now = `${s.tip}:${s.mempool}`;
    if (force === true || now !== last) {
      last = now;
      refreshView();
    }
  } catch {
    app.online = false;
  }
  paintTip();
}

loadWallet();
window.addEventListener('hashchange', route);
route();
tick(true);
setInterval(tick, POLL_MS);
