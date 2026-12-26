import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { standing } from '../src/consensus.js';
import { exa, exaShort, parseAmount, txSize } from '../web/lib/hashstash.js';
import { orderLock } from '../web/lib/review.js';

// Drive the page's market controls with local inputs. Keep the actual pricing and
// lock calculations, substituting only elements and helpers that need a browser.
const source = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const marketCode = [
  /^function videoLink\([\s\S]*?^}/m.exec(source)[0],
  /^function homeView\([\s\S]*?^}/m.exec(source)[0],
  /^const marketName = .*$/m.exec(source)[0],
  source.slice(source.indexOf('const RENT_SALE ='), source.indexOf('function rentInFull(')),
  source.slice(source.indexOf('const STATUS_TEXT ='), source.indexOf('function governanceView(')),
  /^function governanceView\([\s\S]*?^}/m.exec(source)[0],
  /^function parameters\([\s\S]*?^}/m.exec(source)[0],
  /^function proposalView\([\s\S]*?^}/m.exec(source)[0],
  /^function memoHex\([\s\S]*?^}/m.exec(source)[0],
].join('\n');
const unit = 10n ** 18n;
const proposal = {
  id: 3, key: 'ab'.repeat(32), price: '2', raise: String(100n * unit), mint: String(50n * unit),
  baseMint: '0',
  buyback: '0', buybackBidsFor: '0', instruction: { pay: [], burn: '0', steps: [] }, created: 12, proposer: 'alice',
  mintAuction: { forSale: String(50n * unit), freshStash: String(50n * unit), offeredByHolders: '0', bids: String(30n * unit), filled: false },
  nonmintAuction: { forSale: '0', freshStash: '0', offeredByHolders: '0', bids: '0', filled: true },
  leader: 'nonmint', locksInAfter: 90,
};
const locked = {
  proposal: 3, hashes: String(6n * unit), stash: String(unit),
  bids: { mint: '0', nonmint: String(3n * unit) }, offers: { mint: String(unit), nonmint: '0' },
};
const account = { address: 'holder', hashes: String(20n * unit), stash: String(5n * unit), locked: [], rentOwed: '0' };

function view(detail, request = async () => detail) {
  const h = (tag, props, ...children) => ({
    tag, ...props, children, value: tag === 'select' ? 'mint' : '',
    append(child) { this.children.push(child); },
    addEventListener(name, handler) { this[name] = handler; },
    setAttribute(name, value) { this[name] = value; },
    querySelectorAll() { return []; },
  });
  const status = { minimums: { feePerByte: '1' }, governance: { windowSeconds: 180 } };
  const env = {
    app: { status }, exa, exaShort, txSize, parseAmount, orderLock, api: request, banner() {}, PARAMETERS: { stash: 'stash', candidates: 'competing proposal limit' },
    refreshView() {}, hideTip() {}, MEANINGS: {}, coin: exa, plural: String,
    h, fill(el, ...children) { el.children = children; },
    hashes: exa, stash: exa, amount: exa, addressLink: String, proposalLink: String, perStash: (p) => p.price,
    facts: (pairs) => pairs, ago: String, sentence: String, help() {}, priceText: (p) => p.price, glyph() {},
    blockLink: String, full: String, me: () => null, needWallet() {}, label: String, icon() {}, skeleton() {}, stat: (name, value) => [name, value], when: (t) => new Date(t * 1000).toISOString(),
    actionForm: ({ fields, label, run }) => h('form', { run }, fields, label),
    field: (_, input) => input, amountInput: (name) => h('input', { name }), memoField: () => h('textarea', { name: 'memo' }),
    decodeAddress: String, send: (tx) => tx, sent: (tx) => tx,
  };
  const controls = new Function(...Object.keys(env), marketCode + '\nreturn { homeView, orderForms, openProposal, projectedOrder, competitionStatus, decisionTimeline, stashSchedule, proposalView, proposeForm, proposalEstimate, governanceView, parameters };')(...Object.values(env));
  return { ...controls, status };
}

const flatten = (node) => Array.isArray(node) ? node.flatMap(flatten) : node?.children ? [node, ...flatten(node.children)] : [node];
const text = (node) => flatten(node).filter((x) => typeof x === 'string').join(' ').replace(/\s+/g, ' ');

test('overview switches between network activity and real proposal markets', async () => {
  const requests = [];
  const { homeView, status } = view(null, async (url) => {
    requests.push(url);
    if (url === 'blocks?limit=8') return [{ height: 23, transactions: 1, time: 60, reward: String(unit) }];
    if (url === 'proposals?status=open') return [proposal];
    throw new Error(url);
  });
  const root = { children: [], append(child) { this.children.push(child); } };
  Object.assign(status, { tip: 'a', hashes: { circulating: String(unit) }, stash: { supply: '0' }, pendingStash: '0', buyback: '0' });
  const page = homeView(root);
  const intro = flatten(root).find((node) => node?.class === 'intro-link');
  assert.match(text(intro), /What is Hashstash\?/);
  assert.equal(intro['aria-haspopup'], 'dialog');
  assert.ok(!flatten(root).some((node) => node?.tag === 'video'));
  await page.refresh(() => true);
  assert.match(text(root), /Circulating hashes.*Stash supply.*Pending issuance.*Next buyback.*No active proposals.*Latest blocks/);
  assert.ok(flatten(root).some((node) => node?.href === '#/block/23'));
  assert.ok(!flatten(root).some((node) => node?.tag === 'img'));
  assert.doesNotMatch(text(root), /simulator/i);
  await page.refresh(() => true);
  assert.deepEqual(requests, ['blocks?limit=8']);
  status.tip = 'b';
  status.governance.underConsideration = proposal.id;
  await page.refresh(() => false);
  assert.match(text(root), /No active proposals/);
  await page.refresh(() => true);
  assert.ok(flatten(root).some((el) => el?.href === '#/governance' && text(el).includes('Trade')));
  assert.match(text(root), /Proposal #3.*60%.*No offers.*Fail leads/);
  status.tip = 'c';
  status.governance.underConsideration = null;
  await page.refresh(() => true);
  assert.match(text(root), /No active proposals/);
  assert.ok(!flatten(root).some((el) => el?.role === 'progressbar'));
});

test('overview and governance contain no simulated proposals or simulator links', () => {
  assert.doesNotMatch(source, /governanceExample|proposal simulator|#\/example/i);
});

test('market summaries distinguish a default Fail win, an unfilled outcome and a passing proposal', () => {
  const { openProposal, status } = view();
  const first = openProposal(proposal, status, { ...account, locked: [locked] });
  assert.match(text(first), /Fail leads/);
  assert.match(text(first), /No offers/);
  assert.match(text(first), /60% covered/);
  assert.match(text(first), /20 more stash/);
  assert.match(text(first), /sell 1 stash for 2 EH/);
  assert.match(text(first), /maximum cost of 6 EH/);
  const neither = { ...proposal, leader: 'none', nonmintAuction: { ...proposal.nonmintAuction, filled: false, offeredByHolders: String(unit), forSale: String(unit) } };
  assert.match(text(openProposal(neither, status)), /locked funds back.*Fees still apply/);
  const owing = { ...account, rentOwed: String(unit), locked: [locked] };
  assert.match(text(openProposal(neither, status, owing)), /only offers stash for unpaid rent if the buyback covers the scheduled supply.*only if Pass wins/);
  const passing = { ...neither, leader: 'mint', mintAuction: { ...proposal.mintAuction, bids: String(100n * unit), filled: true } };
  assert.match(text(openProposal(passing, status)), /Pass leads.*about 50%/);
});

test('scheduled supply needs bids in both markets even if no one has stash to sell yet', () => {
  const { openProposal, status, projectedOrder } = view();
  const opening = (quantity) => ({
    freshStash: String(quantity * unit), forSale: String(quantity * unit), offeredByHolders: '0',
    bids: String(3n * unit), filled: false,
  });
  const p = {
    ...proposal, leader: 'none', baseMint: String(10n * unit),
    mintAuction: opening(60n), nonmintAuction: opening(10n),
    buybackBidsFor: String(3n * unit), buyback: String(6n * unit),
  };
  const screen = text(openProposal(p, status));
  assert.doesNotMatch(screen, /No offers|Fail leads/);
  assert.match(screen, /Neither market fills.*no stash is minted/);
  assert.match(screen, /5% covered.*For sale 60.*10 scheduled.*50 extra.*0 from holders.*57 more stash/);
  assert.match(screen, /30% covered.*For sale 10.*10 scheduled.*0 from holders.*3 from the buyback.*7 more stash/);
  assert.equal(projectedOrder(p, { type: 'bid', auction: 'nonmint', stash: 7n * unit - 1n }).leader, 'none');
  assert.equal(projectedOrder(p, { type: 'bid', auction: 'nonmint', stash: 7n * unit }).leader, 'nonmint');
  assert.equal(projectedOrder(p, { type: 'bid', auction: 'mint', stash: 57n * unit }).leader, 'mint');
});

test('the schedule shows the exact daily rate and keeps accrued stash intact after a rate cut', () => {
  const { stashSchedule } = view();
  const rate = 1_000n * unit;
  const pendingStash = String(3n * rate);
  for (const current of [rate, rate / 2n, 1n, 0n]) {
    const next = text(stashSchedule({ pendingStash, stashPerDay: String(current), stashPerSecond: String(current / 86400n) }));
    assert.match(next, /Scheduled stash 3000 pending/);
    assert.ok(next.includes(exa(current) + ' / day'));
  }
});

test('the governance empty state shows the current windows', () => {
  const page = view().competitionStatus({ leadSeconds: 21600, windowSeconds: 86400 });
  assert.match(text(page), /No active proposals.*Backing · 6 h.*Decision · 1 d/);
});

test('the parameter panel uses the live proposal capacity, and paging keeps the leader visible', async () => {
  const entries = Array.from({ length: 51 }, (_, i) => ({
    ...proposal, id: i + 1, key: String(i), ledFor: 2, backing: '50', leading: i === 0,
  }));
  const { governanceView, parameters, status } = view(null, async (path) => {
    const q = new URLSearchParams(path.split('?')[1]);
    if (q.get('status') !== 'competing') return [];
    const offset = Number(q.get('offset'));
    return entries.slice(offset, offset + Number(q.get('limit')));
  });
  Object.assign(status.governance, { competing: 51, maxCandidates: 75, leadSeconds: 60 });
  Object.assign(status, { pendingStash: '0', stashPerDay: '0', rent: { perBlock: '1' }, feeSplit: { miners: 1, buyback: 1 },
    nextBlock: { blockTime: 60, maxBytes: 16384 }, steps: new Proxy({}, { get: () => ({ up: 0, halve: 0 }) }) });
  status.minimums.backing = '5';
  assert.match(text(parameters(status)), /competing proposal limit 75 proposals competing at once/);
  const root = { children: [], append(child) { this.children.push(child); } };
  const screen = governanceView(root);
  await screen.refresh(() => true);
  const pager = flatten(root).find((el) => el?.role === 'navigation');
  const [previous, range, next] = pager.children;
  assert.equal(previous.disabled, true);
  assert.equal(range.textContent, '1–50 of 51');
  next.onclick();
  await screen.refresh(() => true);
  assert.equal(range.textContent, '51–51 of 51');
  assert.equal(next.disabled, true);
  assert.match(text(root), /1 leads with/);
  assert.match(text(root), /51/);
  status.governance.competing = entries.length = 1;
  await screen.refresh(() => true);
  assert.equal(pager.hidden, true);
  assert.match(text(root), /1 leads with/);
});

test('proposal burns are optional under Advanced and stay visible once entered', async () => {
  const { proposeForm, status } = view();
  status.minimums.backing = String(unit);
  const { form, update } = proposeForm();
  const elements = flatten(form);
  const advanced = elements.find((el) => el?.tag === 'details');
  assert.ok(!advanced.open);
  assert.equal(text(advanced.children[0]), 'Advanced');
  for (const el of elements.filter((el) => el?.name)) {
    form[el.name] = el;
    el.value = '';
  }
  form.querySelectorAll = (selector) => elements.filter((el) => el?.name && selector === '[name=' + el.name + ']');
  assert.ok(flatten(advanced).includes(form.burn));
  assert.ok(flatten(advanced).includes(form['step-stash']));
  assert.ok(!form.burn.required);
  const visible = () => text(form.children[0].filter((child) => child !== advanced));
  form.raise.value = form.payAmount.value = '10';
  form.price.value = form.backing.value = '1';
  form.payTo.value = 'recipient';
  update();
  assert.doesNotMatch(visible(), /burn/i);
  assert.equal((await form.run(form)).burn, 0n);
  form.burn.value = '2';
  update();
  assert.match(visible(), /Burn 2 EH/);
  await assert.rejects(form.run(form), /must match the raise/);
  form.payAmount.value = '8';
  const split = await form.run(form);
  assert.equal(split.burn, 2n * unit);
  assert.deepEqual(split.payments, [{ to: 'recipient', amount: 8n * unit }]);
  form.payTo.value = form.payAmount.value = '';
  form.burn.value = '10';
  form['step-stash'].value = 'halve';
  const only = await form.run(form);
  assert.deepEqual(only.payments, []);
  assert.equal(only.burn, only.raise);
  assert.deepEqual(only.steps, [{ param: 'stash', direction: 'halve' }]);
  form.burn.value = '';
  update();
  assert.doesNotMatch(visible(), /burn/i);
});

test('proposal estimate uses exact live backing and fees for the selected payments, steps and memo', () => {
  const { proposalEstimate } = view();
  const recipient = { value: '' };
  const form = {
    backing: { value: '' }, memo: { value: '' }, 'step-stash': { value: '' }, 'step-candidates': { value: '' },
    querySelectorAll: (name) => [name === '[name=payTo]' ? recipient : { value: '' }],
  };
  const minimums = { backing: '34722261719285059', feePerByte: '5000000000000' };
  const quote = () => text(proposalEstimate(form, minimums));
  assert.match(quote(), /Minimum backing 0\.034722261719285059 EH · Fee 0\.001355 EH · Minimum total 0\.036077261719285059 EH/);
  form.backing.value = '0.03472';
  assert.match(quote(), /Increase your backing/);
  form.backing.value = '0.05';
  recipient.value = 'partly entered address';
  form['step-stash'].value = 'up';
  form.memo.value = '0x01';
  // 271 bytes plus one payment (36), one step (2), and one memo byte.
  assert.match(quote(), /Fee 0\.00155 EH · Total 0\.05155 EH/);
  minimums.feePerByte = '10000000000000';
  minimums.backing = String(unit);
  assert.match(quote(), /Fee 0\.0031 EH · Minimum total 1\.0031 EH.*Increase your backing/);
  form['step-candidates'].value = 'halve';
  assert.match(quote(), /Fee 0\.00312 EH/);
});

test('an order preview updates as the market and pending collateral change without clearing the form', () => {
  const { orderForms } = view();
  const forms = orderForms(proposal);
  forms.update({ ...account, pending: { ...account, locked: [locked] } });
  const elements = flatten(forms.node);
  const [buy, sell] = elements.filter((e) => e?.tag === 'input');
  const [market] = elements.filter((e) => e?.tag === 'select');
  const [cost, proceeds] = elements.filter((e) => e?.role === 'status');
  buy.value = '2';
  buy.input();
  assert.match(text(cost), /Full bid cost 4 EH New lock 0 EH Fee 0\.000000000000000258 EH/);
  assert.match(text(cost), /one bid in Pass and one in Fail.*two fees total 0\.000000000000000516 EH/);
  assert.match(text(cost), /Pass coverage 60% → 64% Fail leads · Clock continues/);
  market.value = 'nonmint';
  market.change();
  assert.match(text(cost), /New lock 4 EH/);
  assert.match(text(cost), /With no sellers, your bid would buy no stash/);
  sell.value = '1.25';
  sell.input();
  assert.match(text(proceeds), /Sale proceeds 2.5 EH New lock 1.25 stash/);
  assert.match(text(proceeds), /Pass coverage 60% → 58.5%/);
  forms.update({ ...account, pending: { ...account, stash: '0', hashes: '0' } });
  assert.equal(buy.value, '2');
  assert.match(text(cost), /does not cover/);
  assert.match(text(proceeds), /does not cover/);
  sell.value = '0';
  sell.input();
  assert.match(text(proceeds), /more than zero/);
});

test('a public preview has market effects and fees without signing or account-specific locks', () => {
  const { orderForms } = view();
  const forms = orderForms(proposal, true);
  forms.update(null);
  const elements = flatten(forms.node);
  const [buy] = elements.filter((e) => e?.tag === 'input');
  buy.value = '20';
  buy.input();
  assert.match(text(forms.node), /Full bid cost 40 EH Fee .*Pass coverage 60% → 100% Fail leads/);
  assert.doesNotMatch(text(forms.node), /New lock|Review bid|Review offer|available balance/);
});

test('preview matches the ledger at fill boundaries, including ties and buyback bids', () => {
  const { projectedOrder } = view();
  for (const baseMint of [0n, 4n * unit, 5n * unit, 6n * unit]) {
    const passGap = 45n * unit + baseMint;
    const spare = 5n * unit - baseMint;
    for (const bidMint of [0n, passGap - 1n, passGap, passGap + 1n]) {
      for (const offerNonmint of [0n, spare - 1n, spare, spare + 1n].filter((x) => x >= 0n)) {
        for (const [type, auction] of [['bid', 'mint'], ['bid', 'nonmint'], ['offer', 'mint'], ['offer', 'nonmint']]) {
          const totals = { bidMint, offerMint: 0n, bidNonmint: 0n, offerNonmint };
          const ledger = { totals, baseMint, mint: 50n * unit, buybackStash: 5n * unit };
          const live = standing(ledger);
          const p = {
            ...proposal, baseMint: String(baseMint), buybackBidsFor: String(ledger.buybackStash), buyback: String(10n * unit), leader: live.leader,
            mintAuction: { forSale: String(baseMint + ledger.mint), bids: String(bidMint + ledger.buybackStash), filled: live.mintFilled },
            nonmintAuction: { forSale: String(baseMint + offerNonmint), bids: String(ledger.buybackStash), filled: live.nonmintFilled },
          };
          const result = projectedOrder(p, { type, auction, stash: 1n });
          totals[type + (auction === 'mint' ? 'Mint' : 'Nonmint')] += 1n;
          assert.equal(result.leader, standing(ledger).leader);
          assert.equal(result.after.supply, baseMint + (auction === 'mint' ? ledger.mint + totals.offerMint : totals.offerNonmint));
          assert.equal(result.after.bids, ledger.buybackStash + (auction === 'mint' ? totals.bidMint : totals.bidNonmint));
        }
      }
    }
  }
});

test('incoming blocks reprice the open form and a change in lead resets the projected clock', () => {
  const { orderForms } = view();
  const forms = orderForms(proposal);
  forms.update(account);
  const elements = flatten(forms.node);
  const [, sell] = elements.filter((e) => e?.tag === 'input');
  const [, market] = elements.filter((e) => e?.tag === 'select');
  const [, preview] = elements.filter((e) => e?.role === 'status');
  market.value = 'nonmint';
  sell.value = '1';
  sell.input();
  assert.match(text(preview), /No offers → 0% Neither market fills · Clock resets/);
  const bid = { ...proposal, mintAuction: { ...proposal.mintAuction, bids: proposal.mint, filled: true } };
  forms.update(account, bid);
  assert.equal(sell.value, '1');
  assert.equal(market.value, 'nonmint');
  assert.match(text(preview), /Pass leads · Clock resets/);
  forms.update(account, { ...bid, nonmintAuction: { ...bid.nonmintAuction, bids: String(unit) } });
  assert.match(text(preview), /No offers → 100% Fail leads · Clock continues/);
});

test('the block clock and coverage bars advance from the preceding confirmed proposal only', () => {
  const { openProposal, competitionStatus, status } = view();
  const p = { ...proposal, locksInAfter: 45, mintAuction: { ...proposal.mintAuction, bids: String(40n * unit) } };
  const screen = openProposal(p, status, null, null, proposal);
  const meters = (node) => flatten(node).filter((e) => e?.role === 'progressbar');
  assert.match(text(screen), /00:00:45/);
  assert.deepEqual(meters(screen).map((el) => el['aria-valuenow']), [75, 80]);
  assert.deepEqual(meters(screen).map((el) => el.children[0].style), ['--from:50%;width:75%', '--from:60%;width:80%']);
  const fork = openProposal(p, status, null, null, { ...proposal, key: 'new' });
  assert.ok(meters(fork).every((el) => el.children[0].style.startsWith('--from:0%;')));
  const g = { leadSeconds: 172800, windowSeconds: 86400 };
  const leader = { key: 'one', id: 1, ledFor: 3599, backing: '80' };
  assert.match(text(competitionStatus(g, leader)), /1d\s+23:00:01/);
  assert.match(text(competitionStatus(g)), /No active proposals.*2 d.*1 d/);
});

test('past decisions are expandable, newest first and keyed by the proposal transaction', () => {
  const { decisionTimeline } = view();
  const minted = {
    ...proposal, status: 'minted', resolved: 14,
    result: { stashSold: proposal.mint, stashMinted: proposal.mint, baseMinted: '0', baseBurned: '0', paidByInstruction: proposal.raise, burnedByInstruction: '0', stashBurned: '0', buybackSpent: '0', buybackCarried: '0' },
  };
  const dropped = { ...proposal, id: 4, key: 'd', status: 'dropped', resolved: 19, backing: String(10n * unit) };
  const rows = flatten(decisionTimeline([minted, dropped], new Set([minted.key]))).filter((e) => e?.tag === 'details');
  assert.equal(rows.length, 2);
  assert.match(text(rows[0]), /Proposal 4 Dropped.*Block 19.*Backing returned 10/);
  assert.equal(rows[0].open, false);
  assert.equal(rows[1].open, true);
  assert.match(text(rows[1]), /Proposal 3 Passed.*Block 14.*Settlement 50.*Raise 100/);
});

test('settlement separates scheduled issuance, burnt proceeds and any Pass-only mint', () => {
  const { decisionTimeline } = view();
  const settled = (status, scheduled, extra) => text(decisionTimeline([{
    ...proposal, status, resolved: 15, baseMint: String(5n * unit), buyback: String(3n * unit),
    result: {
      stashSold: String((scheduled + extra) * unit), stashMinted: String((scheduled + extra) * unit),
      baseMinted: String(scheduled * unit), baseBurned: String(scheduled * 2n * unit),
      paidByInstruction: String(extra * 2n * unit), burnedByInstruction: '0', stashBurned: String(scheduled ? unit : 0n),
      buybackSpent: String(scheduled ? 2n * unit : 0n), buybackCarried: String(scheduled ? unit : 3n * unit),
    },
  }], new Set()));
  const pass = settled('minted', 5n, 50n);
  const fail = settled('rejected', 5n, 0n);
  const none = settled('unfilled', 0n, 0n);
  assert.match(pass, /55 newly minted.*Scheduled 5 minted.*10 in proceeds burned.*Extra minted 50/);
  assert.match(fail, /5 newly minted.*Scheduled 5 minted.*10 in proceeds burned/);
  assert.doesNotMatch(fail, /Extra minted/);
  for (const outcome of [pass, fail]) assert.match(outcome, /Buyback 2 spent to buy and burn 1.*1 carried forward/);
  assert.match(none, /No stash was minted.*5 returned in full to the pending amount.*Buyback 3 carried forward in full/);
});

test('proposal details include scheduled sales in the burn total and show final demand on each side', async () => {
  const amt = (n) => String(BigInt(n) * unit);
  const p = {
    ...proposal, status: 'minted', resolved: 18, baseMint: amt(5), buyback: amt(4), buybackBidsFor: amt(2),
    instruction: { pay: [{ to: 'alice', amount: amt(96) }], burn: amt(4), steps: [] },
    bids: { mint: [{ address: 'bob', stash: amt(108) }], nonmint: [] }, offers: { mint: [], nonmint: [] },
    mintAuction: { bids: amt(110), forSale: amt(55) }, nonmintAuction: { bids: amt(2), forSale: amt(5) },
    result: {
      stashSold: amt(55), stashMinted: amt(55), baseMinted: amt(5), baseBurned: amt(10),
      paidByInstruction: amt(96), burnedByInstruction: amt(4), stashBurned: amt(1),
      buybackSpent: amt(2), buybackCarried: amt(2), dustBurned: '0',
    },
  };
  let box;
  const page = view(p).proposalView({ append(el) { box = el; } }, p.id);
  await page.refresh(() => true);
  assert.match(text(box), /Buyback 2 spent to buy and burn 1.*2 carried forward.*Burned in all 1 and 14.*Pass At close 110 bid for 55 offered.*bob 216.*Fail At close 2 bid for 5 offered/);
});
