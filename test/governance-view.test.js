import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { exa, exaShort, parseAmount, txSize } from '../web/lib/hashstash.js';
import { orderLock } from '../web/lib/review.js';

// Drive the page's market controls with local inputs. Keep the actual pricing and
// lock calculations, substituting only elements and helpers that need a browser.
const source = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const marketCode = source.slice(source.indexOf('function costAt('), source.indexOf('function proposeForm('));
const unit = 10n ** 18n;
const proposal = {
  id: 3, key: 'ab'.repeat(32), price: '2', raise: String(100n * unit), mint: String(50n * unit),
  buyback: '0', buybackBidsFor: '0', instruction: { pay: [] },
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
    facts: (pairs) => pairs, ago: String, sentence: String, help() {}, proposalTerms() {}, BUYBACK: '',
    actionForm: ({ fields, label }) => [fields, label], field: (_, input) => input, amountInput: () => h('input'),
  };
  const controls = new Function(...Object.keys(env), marketCode + '\nreturn { orderForms, openProposal };')(...Object.values(env));
  return { ...controls, status };
}

const flatten = (node) => Array.isArray(node) ? node.flatMap(flatten) : node?.children ? [node, ...flatten(node.children)] : [node];
const text = (node) => flatten(node).filter((x) => typeof x === 'string').join(' ');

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
  market.value = 'nonmint';
  market.change();
  assert.match(text(cost), /New lock 4 EH/);
  sell.value = '1.25';
  sell.input();
  assert.match(text(proceeds), /Sale proceeds 2.5 EH New lock 1.25 stash/);
  forms.update({ ...account, pending: { ...account, stash: '0', hashes: '0' } });
  assert.equal(buy.value, '2');
  assert.match(text(cost), /does not cover/);
  assert.match(text(proceeds), /does not cover/);
  sell.value = '0';
  sell.input();
  assert.match(text(proceeds), /more than zero/);
});
