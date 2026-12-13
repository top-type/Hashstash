import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { standing } from '../src/consensus.js';
import { exa, exaShort, parseAmount, txSize } from '../web/lib/hashstash.js';
import { orderLock } from '../web/lib/review.js';

// Drive the page's market controls with local inputs. Keep the actual pricing and
// lock calculations, substituting only elements and helpers that need a browser.
const source = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const marketCode = source.slice(source.indexOf('const STATUS_TEXT ='), source.indexOf('function governanceView('));
const unit = 10n ** 18n;
const proposal = {
  id: 3, key: 'ab'.repeat(32), price: '2', raise: String(100n * unit), mint: String(50n * unit),
  buyback: '0', buybackBidsFor: '0', instruction: { pay: [], burn: '0', steps: [] }, created: 12, proposer: 'alice',
  mintAuction: { forSale: String(50n * unit), freshStash: String(50n * unit), offeredByHolders: '0', bids: String(30n * unit), filled: false },
  nonmintAuction: { offeredByHolders: '0', bids: '0', filled: true },
  leader: 'nonmint', locksInAfter: 90,
};
const locked = {
  proposal: 3, hashes: String(6n * unit), stash: String(unit),
  bids: { mint: '0', nonmint: String(3n * unit) }, offers: { mint: String(unit), nonmint: '0' },
};
const account = { address: 'holder', hashes: String(20n * unit), stash: String(5n * unit), locked: [], rentOwed: '0' };

function view() {
  const h = (tag, props, ...children) => ({
    tag, ...props, children, value: tag === 'select' ? 'mint' : '',
    addEventListener(name, handler) { this[name] = handler; },
  });
  const status = { minimums: { feePerByte: '1' }, governance: { windowSeconds: 180 } };
  const env = {
    app: { status }, exa, exaShort, txSize, parseAmount, orderLock,
    h, fill(el, ...children) { el.children = children; },
    hashes: exa, stash: exa, amount: exa, addressLink: String, proposalLink: String, perStash: (p) => p.price,
    facts: (pairs) => pairs, ago: String, sentence: String, help() {}, priceText: (p) => p.price, glyph() {},
    blockLink: String, full: String, me: () => null, needWallet() {}, label: String,
    actionForm: ({ fields, label }) => [fields, label], field: (_, input) => input, amountInput: () => h('input'),
  };
  const controls = new Function(...Object.keys(env), marketCode + '\nreturn { orderForms, openProposal, projectedOrder, competitionStatus, decisionTimeline };')(...Object.values(env));
  return { ...controls, status };
}

const flatten = (node) => Array.isArray(node) ? node.flatMap(flatten) : node?.children ? [node, ...flatten(node.children)] : [node];
const text = (node) => flatten(node).filter((x) => typeof x === 'string').join(' ').replace(/\s+/g, ' ');

test('market summaries distinguish a default Non-mint win, an unfilled outcome and a passing proposal', () => {
  const { openProposal, status } = view();
  const first = openProposal(proposal, status, { ...account, locked: [locked] });
  assert.match(text(first), /Non-mint leads/);
  assert.match(text(first), /No offers/);
  assert.match(text(first), /60% covered/);
  assert.match(text(first), /20 more stash/);
  assert.match(text(first), /sell 1 stash for 2 EH/);
  assert.match(text(first), /maximum cost of 6 EH/);
  const neither = { ...proposal, leader: 'none', nonmintAuction: { ...proposal.nonmintAuction, filled: false, offeredByHolders: String(unit) } };
  assert.match(text(openProposal(neither, status)), /all orders are refunded/);
  const passing = { ...neither, leader: 'mint', mintAuction: { ...proposal.mintAuction, bids: String(100n * unit), filled: true } };
  assert.match(text(openProposal(passing, status)), /Mint leads.*about 50%/);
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
  assert.match(text(cost), /Mint coverage 60% → 64% Non-mint leads · Clock continues/);
  market.value = 'nonmint';
  market.change();
  assert.match(text(cost), /New lock 4 EH/);
  assert.match(text(cost), /With no sellers, your bid would buy no stash/);
  sell.value = '1.25';
  sell.input();
  assert.match(text(proceeds), /Sale proceeds 2.5 EH New lock 1.25 stash/);
  assert.match(text(proceeds), /Mint coverage 60% → 58.5%/);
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
  assert.match(text(forms.node), /Full bid cost 40 EH Fee .*Mint coverage 60% → 100% Non-mint leads/);
  assert.doesNotMatch(text(forms.node), /New lock|Review bid|Review offer|available balance/);
});

test('preview matches the ledger at fill boundaries, including ties and buyback bids', () => {
  const { projectedOrder } = view();
  for (const auction of ['mint', 'nonmint']) {
    for (const type of ['bid', 'offer']) {
      for (const bidMint of [0n, 45n * unit - 1n, 45n * unit, 45n * unit + 1n]) {
        for (const offerNonmint of [0n, 5n * unit - 1n, 5n * unit, 5n * unit + 1n]) {
          const totals = { bidMint, offerMint: 0n, bidNonmint: 0n, offerNonmint };
          const ledger = { totals, mint: 50n * unit, buybackStash: 5n * unit };
          const live = standing(ledger);
          const p = {
            ...proposal, buybackBidsFor: String(ledger.buybackStash), buyback: String(10n * unit), leader: live.leader,
            mintAuction: { ...proposal.mintAuction, bids: String(bidMint + ledger.buybackStash), filled: live.mintFilled },
            nonmintAuction: { offeredByHolders: String(offerNonmint), bids: String(ledger.buybackStash), filled: live.nonmintFilled },
          };
          const result = projectedOrder(p, { type, auction, stash: 1n });
          totals[type + (auction === 'mint' ? 'Mint' : 'Nonmint')] += 1n;
          assert.equal(result.leader, standing(ledger).leader);
          assert.equal(result.after.supply, auction === 'mint' ? ledger.mint + totals.offerMint : totals.offerNonmint);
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
  assert.match(text(preview), /Mint leads · Clock resets/);
  forms.update(account, { ...bid, nonmintAuction: { ...bid.nonmintAuction, bids: String(unit) } });
  assert.match(text(preview), /No offers → 100% Non-mint leads · Clock continues/);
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
  assert.match(text(competitionStatus(g)), /Waiting for a proposal.*2 d.*1 d/);
});

test('past decisions are expandable, newest first and keyed by the proposal transaction', () => {
  const { decisionTimeline } = view();
  const minted = {
    ...proposal, status: 'minted', resolved: 14,
    result: { stashSold: proposal.mint, stashMinted: proposal.mint, paidByInstruction: proposal.raise, burnedByInstruction: '0', stashBurned: '0', buybackBurned: '0' },
  };
  const dropped = { ...proposal, id: 4, key: 'd', status: 'dropped', resolved: 19, backing: String(10n * unit) };
  const rows = flatten(decisionTimeline([minted, dropped], new Set([minted.key]))).filter((e) => e?.tag === 'details');
  assert.equal(rows.length, 2);
  assert.match(text(rows[0]), /Proposal 4 Dropped.*Block 19.*Backing returned 10/);
  assert.equal(rows[0].open, false);
  assert.equal(rows[1].open, true);
  assert.match(text(rows[1]), /Proposal 3 Mint won.*Block 14.*Settlement 50.*Raise 100/);
});
