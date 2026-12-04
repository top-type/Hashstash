// The hashstash site. It reads the chain from this server's node (under api/) and signs
// transactions here in the browser: the key never leaves this page. A wallet that only
// watches an address signs nothing: it writes a request for the cold signer instead.
import { keyFromSeed, encodeAddress, decodeAddress, signTx, parseAmount, exa, exaShort, human, toHex, fromHex } from './lib/hashstash.js';
import { keyFromPassphrase, makeRequest, readSigned } from './lib/offline.js';

const POLL_MS = 5000;
const STORE_KEY = 'hashstash-wallet'; // a key this browser signs with
const STORE_WATCH = 'hashstash-watch'; // an address this browser only watches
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
  fee: 'The least a transaction has to pay. Every fee is shared between the miner of the block and the buyback.',
  backing: 'The fewest hashes a new proposal has to be backed with. The backing of the proposal that is taken up is not returned: it joins the buyback, which buys stash and burns it.',
  lead: 'How long a proposal has to stay the best-backed one before it is taken up: so many block times. The time is counted only while blocks are coming.',
  window: "How long one outcome has to keep leading a proposal's two markets before it is final: so many block times. The time is counted only while blocks are coming.",
  miners: 'How every transaction fee is shared: this much to the miner of the block, against this much to the buyback.',
  stash: 'The stash a block credits its miner, next to the hashes it mints. This is how stash is first handed out.',
  blocktime: 'The seconds between blocks that the difficulty aims for.',
  blocksize: 'The most bytes a block may hold.',
};
/** A price in words: "1 hash per stash", "2 hashes per stash". */
const perStash = (price) => `${price} ${String(price) === '1' ? 'hash' : 'hashes'} per stash`;
const atPrice = (price) => `at ${perStash(price)}`;
const stepText = (step) => (step.direction === 'up' ? `raise the ${PARAMETERS[step.param]} by half` : `halve the ${PARAMETERS[step.param]}`);

const app = { status: null, online: null, view: null, mounted: 0, key: null, watch: null };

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
    fee: [hashes(s.minimums.fee), 'each transaction'],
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

function copyBox(text, tall = false) {
  const button = h('button', { class: 'small', type: 'button' }, 'Copy');
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = 'Copied';
    } catch {
      // No clipboard on plain http: select the text so it can be copied by hand.
      const range = document.createRange();
      range.selectNodeContents(button.previousSibling);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      button.textContent = 'Selected';
    }
    setTimeout(() => (button.textContent = 'Copy'), 1500);
  });
  return h('div', { class: `copybox${tall ? ' tall' : ''}` }, h('span', null, text), button);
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
// The wallet: a key that signs here, or an address that is only watched

function loadWallet() {
  try {
    const seed = localStorage.getItem(STORE_KEY);
    if (seed) {
      app.key = keyFromSeed(seed);
      return;
    }
    const watch = localStorage.getItem(STORE_WATCH);
    if (watch) app.watch = encodeAddress(decodeAddress(watch));
  } catch {
    // Nothing stored that can be used.
  }
}

/**
 * Changes what the wallet is. A key this browser holds is never dropped or swapped for
 * something else without asking first: with no copy of it, what its address holds is
 * lost. That goes for a key another tab stored after this one was opened, too. Returns
 * false, and changes nothing, if the answer was no.
 */
function setWallet({ key = null, watch = null } = {}) {
  let held = app.key ? toHex(app.key.seed) : null;
  try {
    held = localStorage.getItem(STORE_KEY) ?? held;
  } catch {
    // Storage is off: the only key there can be is the one in this page.
  }
  if (held && (!key || toHex(key.seed) !== held)) {
    if (!confirm('Remove the key from this browser? Without its passphrase, or a copy of the key, what the address holds is lost.')) return false;
  }
  app.key = key;
  app.watch = watch;
  try {
    if (key) localStorage.setItem(STORE_KEY, toHex(key.seed));
    else localStorage.removeItem(STORE_KEY);
    if (watch) localStorage.setItem(STORE_WATCH, watch);
    else localStorage.removeItem(STORE_WATCH);
  } catch {
    // Storage is off (a private window): the wallet lives until the page is closed.
  }
  return true;
}

const me = () => (app.key ? encodeAddress(app.key.id) : app.watch);
const walletMode = () => (app.key ? 'key' : app.watch ? 'watch' : 'none');

/**
 * Asks for a signature made somewhere else: shows the request for the cold signer, takes
 * the signed transaction back and broadcasts it. Resolves like a transaction sent from here.
 */
function signElsewhere(request, fee) {
  return new Promise((resolve, reject) => {
    const note = h('div');
    const answer = h('textarea', { class: 'mono', rows: 4, placeholder: 'hashstash:signed:…', spellcheck: 'false' });
    const broadcast = h('button', { class: 'hash', type: 'button' }, 'Broadcast');
    const dialog = h('dialog', { class: 'sheet' });
    let done = false;
    broadcast.addEventListener('click', async () => {
      broadcast.disabled = true;
      try {
        const { id } = await api('tx', { hex: readSigned(answer.value) });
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
        h('div', { class: 'row spread' }, h('h2', null, 'Sign it offline'), h('a', { class: 'button small', href: 'cold.html', target: '_blank', rel: 'noopener' }, 'Cold signer')),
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

/** Sends a transaction from the wallet: signed here, or signed elsewhere when the wallet only watches. */
async function send(fields) {
  const address = me();
  if (!address) throw new Error('Open a wallet first');
  const status = await api('status');
  const account = await api(`account/${address}`);
  if (!account.exists) throw new Error('This address holds nothing yet, so there is no account to send from');
  // The smallest fee the chain takes. It is an amount of its own and does not move from
  // block to block, so there is nothing to allow for.
  const fee = fields.fee ?? BigInt(status.minimums.fee);
  const tx = { ...fields, fee, nonce: account.nextNonce, born: account.born };
  if (!app.key) return signElsewhere(makeRequest(tx, address, status.chainId), fee);
  const { id } = await api('tx', { hex: signTx(tx, app.key, status.chainId) });
  return { id, fee };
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

/** A memo is 32 bytes. If it reads as text, show the text; otherwise the hex. */
function memoText(hex) {
  const bytes = fromHex(hex);
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end -= 1;
  if (end > 0 && bytes.subarray(0, end).every((b) => b >= 0x20 && b < 0x7f)) return `"${String.fromCharCode(...bytes.subarray(0, end))}"`;
  return hex;
}

function txLine(tx) {
  const from = addressLink(tx.from);
  let what;
  if (tx.type === 'transfer') what = [from, ' sent ', hashes(tx.amount), ' to ', addressLink(tx.to)];
  else if (tx.type === 'buyback') what = [from, ' paid ', hashes(tx.amount), ' into the buyback', tx.memo ? [' · ', h('code', null, memoText(tx.memo))] : null];
  else if (tx.type === 'propose') what = [from, ' proposed: raise ', hashes(tx.raise), ', mint ', stash(tx.mint), ', backed with ', hashes(tx.backing), tx.memo ? [' · ', h('code', null, memoText(tx.memo))] : null];
  else if (tx.type === 'back') what = [from, ' backed ', proposalLink(tx.proposal), ' with ', hashes(tx.amount)];
  else if (tx.type === 'bid') what = [from, ' bid for ', stash(tx.stash), ` in ${marketName(tx.auction)}, `, proposalLink(tx.proposal)];
  else what = [from, ' offered ', stash(tx.stash), ` in ${marketName(tx.auction)}, `, proposalLink(tx.proposal)];
  return h('div', { class: 'txline' }, h('div', null, what), h('div', { class: 'muted mono' }, `fee ${exaShort(tx.fee)} EH · ${tx.id.slice(0, 24)}…`));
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

/** An account's rent in full: what it pays, how long that is covered and what follows, or what it owes. */
function rentInFull(a, status) {
  if (!a.exists) return null;
  if (BigInt(a.rentOwed) > 0n) return ['owes ', hashes(a.rentOwed), ' · paid by the first hashes it gets, or by selling stash at the next proposal'];
  if (a.rentCoversBlocks === null) return null;
  const covered = BigInt(a.rentCoversBlocks);
  return [hashes(a.rentPerBlock), ' a block · covered for ', plural(covered, 'block'), status ? ` (${ago(Number(covered) * status.nextBlock.blockTime)}) · then ` : ' · then ', BigInt(a.stash) > 0n ? 'it owes' : 'deleted'];
}

/** The same in a line, for the wallet: how long the rent is covered, or that it is owed. */
function rentInShort(a, status) {
  if (!a.exists) return null;
  if (BigInt(a.rentOwed) > 0n) return ['Owes ', hashes(a.rentOwed), ' in rent. Stash is sold for it at the next proposal.'];
  if (a.rentCoversBlocks === null) return null;
  const covered = BigInt(a.rentCoversBlocks);
  return [`Rent is covered for ${status ? ago(Number(covered) * status.nextBlock.blockTime) : plural(covered, 'block')}.`];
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
function accountBody(a, status) {
  const rent = rentInFull(a, status);
  return [
    balanceCards(a, true),
    rent || a.backing.length || a.locked.length || a.exists ? h('div', { class: 'card' }, facts([rent && ['Rent', rent], a.exists && ['Since', blockLink(a.born)], a.exists && ['Sent', plural(a.nonce, 'transaction')], ...tiedUp(a)])) : null,
  ];
}

/** What the wallet shows at first: the balances, the rent in a line, and what is tied up. */
function walletBody(a, status) {
  const rent = rentInShort(a, status);
  const tied = tiedUp(a).filter(Boolean);
  return [balanceCards(a, false), rent ? h('p', { class: 'muted' }, rent) : null, tied.length ? h('div', { class: 'card' }, facts(tied)) : null];
}

/** And what it keeps behind "More": the whole numbers, the rent in full, and the account's history. */
function walletMore(a, status) {
  const rent = rentInFull(a, status);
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
      fill(box, banner('explorer', 'Account', mine ? null : h('button', { class: 'small', type: 'button', onclick: () => setWallet({ watch: address }) && (location.hash = '#/wallet') }, 'Watch it')), copyBox(address), accountBody(a, app.status));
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
    ['Price', [h('span', { class: 'coin hashes' }, glyph('hashes'), p.price), ' per stash']],
    ['If mint wins', instructionText(p)],
    p.memo && ['Memo', h('code', null, memoText(p.memo))],
    ['By', [addressLink(p.proposer), ' · ', blockLink(p.created)]],
  ]);
}

/** What the buyback is, for the question mark beside it. */
const BUYBACK = 'Everything the buyback had collected from fees and rent, with this proposal’s backing added. It bids for stash in both markets. The stash it gets is burned, and so are the hashes it has left over.';

function marketCard(side, p) {
  const a = side === 'mint' ? p.mintAuction : p.nonmintAuction;
  const forSale = BigInt(side === 'mint' ? a.forSale : a.offeredByHolders);
  const bids = BigInt(a.bids);
  const share = forSale === 0n ? (bids > 0n ? 100 : 0) : Math.min(100, Number((bids * 1000n) / forSale) / 10);
  const leads = p.leader === side;
  const percent = (part, whole) => `${Number((part * 1000n) / whole) / 10}%`;
  // What the two totals mean for a buyer, in words: how far the market is from filled, or
  // what share of a bid would be met if it closed as it stands.
  const stands =
    forSale === 0n
      ? 'Nothing is offered here, so it counts as filled.'
      : bids >= forSale
        ? `Buyers want more than there is. As it stands, each bid would get ${percent(forSale, bids)} of what it asked for.`
        : `Buyers want ${percent(bids, forSale)} of what is for sale.`;
  const means =
    side === 'mint'
      ? 'The stash this proposal would mint is for sale here, with any stash that holders offer. If this is the market that counts, the stash is minted and the raise is paid out as the proposal says.'
      : 'Only stash that holders offer is for sale here, at the proposal’s price. If buyers want all of it, the status quo wins and nothing is minted. A mint can win only while holders offer more here than buyers take.';
  return h(
    'div',
    { class: `card ${side} stack tight` },
    h('div', { class: 'row spread' }, h('h2', { class: side }, side === 'mint' ? 'Mint' : 'Non-mint', help(means)), h('div', { class: 'row' }, leads ? h('span', { class: `pill ${side}` }, 'leading') : null, h('span', { class: `pill ${a.filled ? side : ''}` }, a.filled ? 'filled' : 'not filled'))),
    h('div', { class: `bar ${side}`, title: 'bids against what is for sale' }, h('span', { style: `width:${share}%` })),
    facts([
      ['For sale', side === 'mint' ? [stash(a.forSale), ' · ', amount(a.freshStash, 'stash'), ' fresh, ', amount(a.offeredByHolders, 'stash'), ' offered'] : [stash(a.offeredByHolders), ' offered']],
      ['Bids', [stash(a.bids), ' · ', amount(p.buybackBidsFor, 'stash'), ' from the buyback']],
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
      h('h2', null, 'Bid'),
      actionForm({
        label: 'Buy stash',
        kind: 'hash',
        fields: h('div', { class: 'fields' }, field('Market', market()), field('Stash', amountInput('stash', atPrice(p.price)))),
        run: async (form) => sent(await send({ type: 'bid', proposal: p.id, key: p.key, auction: form.auction.value, stash: parseAmount(form.stash.value) })),
      }),
    ),
    h(
      'div',
      { class: 'card stack tight' },
      h('h2', null, 'Offer'),
      actionForm({
        label: 'Sell stash',
        kind: 'stash',
        fields: h('div', { class: 'fields' }, field('Market', market()), field('Stash', amountInput('stash', atPrice(p.price)))),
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
      h('div', { class: 'fields' }, field('Raise', amountInput('raise', 'EH')), field('Price', h('input', { name: 'price', required: true, placeholder: 'hashes per stash', autocomplete: 'off', inputmode: 'decimal' })), field('Backing', amountInput('backing', `EH, at least ${exaShort(status.minimums.backing, true)}`))),
      label('If the mint wins'),
      payments,
      h('div', { class: 'fields' }, h('input', { name: 'burn', placeholder: 'burn (EH)', autocomplete: 'off', inputmode: 'decimal' }), h('div', null, h('button', { type: 'button', class: 'small', onclick: addPayment }, 'Another payment'))),
      // Most proposals only raise and pay. What else one can carry is closed until asked for.
      h('details', null, h('summary', null, 'Parameters and memo'), h('div', { class: 'stack tight' }, steps, h('div', { class: 'fields' }, field('Memo', h('input', { name: 'memo', autocomplete: 'off', maxlength: 64, placeholder: 'up to 32 characters' }))))),
    ],
    run: async (form) => {
      const raise = parseAmount(form.raise.value);
      const m = /^(\d+)(?:\.(\d+))?$/.exec(form.price.value.trim());
      if (!m) throw new Error('The price is a number of hashes per stash, like 2 or 0.25');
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
      h('div', null, h('h3', null, 'The competition'), h('p', null, 'Anyone can enter a proposal and back it with hashes, and anyone can add to the backing of one. The best-backed proposal is taken up once it has stayed in front for ', lead, '. The others get their backing back.')),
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
        h('p', null, 'A market is filled when buyers want at least all the stash that is for sale in it. If non-mint is filled, the status quo wins and nothing is minted. With nothing on offer there it counts as filled, so the status quo stands until holders offer more than buyers will take. If non-mint is not filled and mint is, the mint wins. Whichever leads has to keep leading for ', window_, '. Then it is final, and only that market’s trades take place. Orders in the other one are returned. Both waits are counted only while blocks are coming: if mining stops, they stop with it.'),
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
      const openId = open.length ? `${open[0].id}:${mode}` : mode;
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
                h('div', null, 'raise ', hashes(p.raise), ' for ', stash(p.mint), ` · ${perStash(p.price)}`),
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
      if (proposeFor !== mode) {
        proposeFor = mode;
        fill(propose, mode === 'none' ? needWallet() : proposeForm(s));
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
                  h('thead', null, h('tr', null, h('th', null, 'Proposal'), h('th', null, 'Outcome'), h('th', { class: 'num' }, 'Raise'), h('th', { class: 'num' }, 'Price'), h('th', null, 'Decided'))),
                  h('tbody', null, closed.map((p, i) => h('tr', null, h('td', null, proposalLink(p.id)), h('td', null, statusPill(p)), h('td', { class: 'num' }, coin(p.raise, 'hashes', raises[i])), h('td', { class: 'num' }, p.price), h('td', null, blockLink(p.resolved))))),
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
          parts.push(
            h(
              'div',
              { class: 'grid two' },
              h('div', { class: 'card mint stack tight' }, h('h2', { class: 'mint' }, 'Mint'), facts([['Bids', people(p.bids.mint, stash, 'stash')], ['Offers', people(p.offers.mint, stash, 'stash')]])),
              h('div', { class: 'card nonmint stack tight' }, h('h2', { class: 'nonmint' }, 'Non-mint'), facts([['Bids', people(p.bids.nonmint, stash, 'stash')], ['Offers', people(p.offers.nonmint, stash, 'stash')]])),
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

/** A memo as the 64 hex characters the transaction carries, or null for none. */
function memoHex(text) {
  const clean = text.trim();
  if (!clean) return null;
  if (/^[0-9a-fA-F]{64}$/.test(clean)) return clean.toLowerCase();
  const bytes = new TextEncoder().encode(clean);
  if (bytes.length > 32) throw new Error('A memo holds 32 bytes: that text is longer');
  const padded = new Uint8Array(32);
  padded.set(bytes);
  return toHex(padded);
}

function walletView(root) {
  const box = h('div', { class: 'stack' });
  root.append(box);
  const balances = h('div', { class: 'stack' });
  const more = h('div'); // the account's details, inside the fold: refilled without closing it
  let built = null;

  function open(wallet) {
    if (!setWallet(wallet)) return;
    build();
    tick(true);
  }

  function buildEmpty() {
    const phraseNote = h('div');
    const watchNote = h('div');
    // A wallet is a passphrase, as in the cold signer: the same one opens the same address in both.
    const phrase = h('input', { type: 'password', placeholder: 'your passphrase', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
    const gives = h('div', { class: 'gives mono' }); // the address that what is typed so far stands for
    const watchText = h('input', { class: 'mono', placeholder: 'hash1…', autocomplete: 'off', spellcheck: 'false' });
    let pending = null;
    phrase.addEventListener('input', () => {
      clearTimeout(pending);
      fill(phraseNote, null);
      pending = setTimeout(() => (gives.textContent = phrase.value ? encodeAddress(keyFromPassphrase(phrase.value).id) : ''), 150);
    });
    const show = h('button', { type: 'button', class: 'small' }, 'Show');
    show.addEventListener('click', () => {
      const hidden = phrase.type === 'password';
      phrase.type = hidden ? 'text' : 'password';
      show.textContent = hidden ? 'Hide' : 'Show';
    });
    const openPhrase = (event) => {
      event.preventDefault();
      try {
        open({ key: keyFromPassphrase(phrase.value) });
      } catch (e) {
        fill(phraseNote, message('error', sentence(e.message)));
      }
    };
    const openWatch = () => {
      try {
        open({ watch: encodeAddress(decodeAddress(watchText.value.trim())) }); // kept in its one spelling, however it was typed
      } catch (e) {
        fill(watchNote, message('error', sentence(e.message)));
      }
    };
    fill(
      box,
      banner('wallet', 'Wallet'),
      h(
        'div',
        { class: 'grid two' },
        h('form', { class: 'card hash stack', onsubmit: openPhrase }, h('h2', null, 'Passphrase'), phrase, h('div', { class: 'row' }, h('button', { class: 'hash', type: 'submit' }, 'Open'), show), h('p', { class: 'muted small' }, 'The key is SHA-256 of the passphrase, exactly as typed.'), gives, phraseNote),
        h('div', { class: 'card stash stack' }, h('h2', null, 'Watch only'), watchText, h('div', { class: 'row' }, h('button', { class: 'stash', type: 'button', onclick: openWatch }, 'Watch'), h('a', { class: 'button small', href: 'cold.html', target: '_blank', rel: 'noopener' }, 'Cold signer')), watchNote),
      ),
    );
  }

  function build() {
    built = walletMode();
    if (built === 'none') return buildEmpty();
    const address = me();
    const secret = h('div');
    const raw = h('textarea', { class: 'mono', rows: 3, placeholder: 'hashstash:signed:…', spellcheck: 'false' });
    fill(
      box,
      // A wallet with its key needs no label. One that only watches says so.
      banner('wallet', 'Wallet', built === 'watch' ? h('span', { class: 'pill stash' }, 'watch only') : null),
      copyBox(address),
      balances,
      h(
        'div',
        { class: 'grid two' },
        h(
          'div',
          { class: 'card stack tight' },
          h('h2', null, 'Send'),
          actionForm({
            label: 'Send',
            kind: 'hash',
            fields: [field('To', h('input', { name: 'to', class: 'mono', required: true, placeholder: 'hash1…', autocomplete: 'off', spellcheck: 'false' })), field('Exahashes', amountInput('amount'))],
            run: async (form) => sent(await send({ type: 'transfer', to: decodeAddress(form.to.value.trim()), amount: parseAmount(form.amount.value) })),
          }),
        ),
        built === 'key'
          ? h(
              'div',
              { class: 'card stack tight' },
              h('h2', null, 'Key'),
              h('p', { class: 'muted' }, 'Kept in this browser as plain text. Save a copy.'),
              h(
                'div',
                { class: 'row' },
                h('button', { type: 'button', onclick: () => fill(secret, secret.firstChild ? null : copyBox(toHex(app.key.seed))) }, 'Show'),
                h('button', { type: 'button', onclick: () => saveWallet(address) }, 'Save wallet.json'),
                h('button', { type: 'button', class: 'link', onclick: () => open() }, 'Remove'),
              ),
              secret,
            )
          : h(
              'div',
              { class: 'card stash stack tight' },
              h('h2', null, 'Watch only'),
              h('p', { class: 'muted' }, 'No key here. Whatever you send opens a request for the cold signer.'),
              h('div', { class: 'row' }, h('a', { class: 'button stash', href: 'cold.html', target: '_blank', rel: 'noopener' }, 'Cold signer'), h('button', { type: 'button', class: 'link', onclick: () => open() }, 'Stop watching')),
            ),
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
                fields: [field('Exahashes', amountInput('amount')), field('Memo', h('input', { name: 'memo', autocomplete: 'off', maxlength: 64, placeholder: 'up to 32 characters' }))],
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

  function saveWallet(address) {
    const blob = new Blob([`${JSON.stringify({ seed: toHex(app.key.seed), address }, null, 2)}\n`], { type: 'application/json' });
    const link = h('a', { href: URL.createObjectURL(blob), download: 'wallet.json' });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  build();
  return {
    async refresh(alive) {
      if (built !== walletMode()) build();
      if (walletMode() === 'none') return;
      const a = await api(`account/${me()}`);
      if (!alive()) return;
      fill(balances, walletBody(a, app.status));
      fill(more, walletMore(a, app.status));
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
        label('Pool'),
        copyBox(`stratum+tcp://${location.hostname}:${port}`),
        label('Username: the address to pay'),
        me() ? copyBox(me()) : h('div', null, h('a', { class: 'button small hash', href: '#/wallet' }, 'Get an address')),
        label('Password: anything · d=65536 asks for that share difficulty'),
        h('p', { class: 'muted' }, 'Solo mining over Stratum v1, with version rolling. A block pays its finder one hash for every hash it was expected to take: 100 TH/s earns 8.64 exahashes (EH) a day. It also credits stash, as much as hashes unless proposals have changed it: that is how stash is first handed out.'),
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
