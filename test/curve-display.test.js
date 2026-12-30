import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCurveWallets, buildPublicWallets } from '../scripts/build-curve-wallets.js';
import { encodeAddress, signTx, txId } from '../web/lib/hashstash.js';
import { keyFromPassphrase } from '../web/lib/offline.js';
import { CURVE_ID } from '../web/curve/network.js';
import { activityCacheKey, buybackPause, hashUnits, headerAmount } from '../web/curve/wallet.js';
import { instructions, compactNumber, displayAmount, quantity, describeRequest, makeRequest, readRequest } from '../web/curve/handoff.js';

test('watched activity only reuses an empty queue on the same address, tip and sources', () => {
  const recent = { origin: 'recent', info: { mempool: 0 } };
  const full = { origin: 'archive', info: { mempool: 0 } };
  const view = { tip: { hash: 'a' }, peers: [recent], indexPeers: [] };
  const key = () => activityCacheKey(view, 'alice');
  const cached = key();
  assert.ok(cached);
  assert.notEqual(activityCacheKey(view, 'bob'), cached);
  view.tip.hash = 'b';
  assert.notEqual(key(), cached);
  view.tip.hash = 'a';
  recent.info.mempool = 1;
  assert.equal(key(), null);
  assert.equal(key(), null); // A replacement can have the same count.
  recent.info.mempool = 0;
  assert.equal(key(), cached);
  view.indexPeers.push(full);
  assert.notEqual(key(), cached);
  full.info.mempool = 1;
  assert.equal(key(), null);
});

const E = 10n ** 18n;

test('the header distinguishes dust, zero and rounded balances without changing full amounts', () => {
  assert.equal(headerAmount(0n), '0');
  assert.equal(headerAmount(1n), '<0.0001');
  assert.equal(headerAmount(10n ** 14n), '0.0001');
  assert.equal(headerAmount(E / 4n), '0.25');
  assert.equal(headerAmount(E + 1n), '≈1');
  assert.equal(headerAmount(12345n * E), '≈12.35K');
  const largest = (1n << 128n) - 1n;
  assert.equal(headerAmount(largest), '≈3.40e20');
  assert.equal(quantity(largest), '340,282,366,920,938,463,463.374607431768211455 EH');
});

test('public inputs default to EH and convert every digit, including the proposal floor and one hash', () => {
  const input = { value: '', focus() {} }, selector = { value: 'eh' };
  const amount = hashUnits(input, selector);
  const publicAmount = hashUnits(input, null);
  const { light } = buildPublicWallets();
  assert.doesNotMatch(light, /<select id="(?:swap|minimum)-unit"/);
  assert.match(light, /You pay · EH/);
  assert.equal(input.value, '');
  for (const [eh, exact] of [['0.00034722261719285', 347222617192850n], ['1', E], ['0.000000000000000001', 1n]]) {
    input.value = eh;
    assert.equal(publicAmount(), exact);
    assert.equal(amount(), exact);
    selector.value = 'hashes';
    selector.oninput();
    assert.equal(input.value, String(exact));
    assert.equal(amount(), exact);
    selector.value = 'eh';
    selector.oninput();
    assert.equal(input.value, eh);
  }
  input.value = '0,1';
  selector.value = 'hashes';
  selector.oninput();
  assert.equal(selector.value, 'eh');
  assert.throws(amount);
  input.value = '0';
  assert.throws(amount, /positive/);
  assert.throws(publicAmount, /positive/);
  const fee = hashUnits(input, null, true);
  assert.equal(fee(), 0n);
  input.value = '0.000005';
  assert.equal(fee(), 5000000000000n);
});

test('pool status follows confirmed stash supply, independent of pending trades or the pool balance', () => {
  const curve = supply => ({ spot: { supply } });
  const status = { buyback: 4n * E, curve: curve(0n), nextBlock: { curve: curve(E) } };
  assert.equal(buybackPause(status), 'Paused until stash is issued');
  assert.equal(buybackPause({ ...status, buyback: 0n }), 'Paused until stash is issued');
  assert.equal(buybackPause({ ...status, curve: curve(1n) }), '');
  assert.equal(buybackPause({ ...status, curve: { ...curve(E), round: {} } }), '');
  assert.equal(buybackPause({ ...status, curve: null }), '');
});

test('compact decimals round once, carry across display boundaries and flag only lost precision', () => {
  for (const [input, expected] of [
    ['0.0000', '0'], ['-0.04000100', '-0.040001'], ['999.9995', '≈ 1,000'],
    ['12345600', '12,345,600'], ['12345601', '≈ 12,345,600'],
    ['0.0000009999995', '≈ 0.000001'], ['0.0000000000426329', '4.26329 × 10⁻¹¹'],
    ['0.00000000004263299', '≈ 4.2633 × 10⁻¹¹'], ['-0.0000001', '-1 × 10⁻⁷'],
    ['10000049999999999999999', '≈ 1 × 10²²'],
    ['10000050000000000000000', '≈ 1.00001 × 10²²'],
  ]) assert.equal(compactNumber(input), expected, input);
});

test('read-only labels distinguish one hash, one stash atom and the exact EH boundary', () => {
  assert.equal(displayAmount(1n), '1 × 10⁻¹⁸ EH');
  assert.equal(displayAmount(0n), '0 EH');
  assert.equal(displayAmount(1n, 'stash'), '1 × 10⁻¹⁸ stash');
  assert.equal(displayAmount(E / 1000n - 1n), '≈ 0.001 EH');
  assert.equal(displayAmount(E / 1000000n), '0.000001 EH');
  assert.equal(displayAmount(999999n), '9.99999 × 10⁻¹³ EH');
  assert.equal(displayAmount(1000000n), '1 × 10⁻¹² EH');
  assert.equal(quantity(1000000n), '0.000000000001 EH');
  assert.equal(displayAmount(5000000000000n), '0.000005 EH');
  assert.equal(displayAmount(347222617192850n), '≈ 0.000347223 EH');
  assert.equal(quantity(347222617192850n), '0.00034722261719285 EH');
  assert.equal(displayAmount(E / 1000n), '0.001 EH');
  assert.equal(displayAmount(-E / 1000n), '-0.001 EH');
  assert.equal(displayAmount(E + 1n), '≈ 1 EH');
  assert.equal(quantity(E + 1n), '1.000000000000000001 EH');
  assert.equal(quantity(1n, 'stash'), '0.000000000000000001 stash');
  assert.equal(quantity((1n << 128n) - 1n, 'stash'), '340,282,366,920,938,463,463.374607431768211455 stash');
  assert.throws(() => quantity(Number.MAX_SAFE_INTEGER + 1), /exact integer/);
});

test('proposal browsing is compact while signed payment and rule values remain exact', () => {
  const p = { payments: [{ amount: E + 1n, to: '21'.repeat(20) }], burn: 0n, policy: { storage: E - 1n } };
  assert.match(instructions(p, displayAmount)[0], /^Pay ≈ 1 EH to hash1/);
  assert.match(instructions(p, displayAmount)[1], /→ ≈ 1 EH$/);
  assert.match(instructions(p)[0], /^Pay 1\.000000000000000001 EH to hash1/);
  assert.match(instructions(p)[1], /→ 0\.999999999999999999 EH$/);
  assert.equal(quantity(0n), '0 EH');
  assert.equal(quantity(-1n), '-0.000000000000000001 EH');
  assert.equal(quantity((1n << 128n) - 1n), '340,282,366,920,938,463,463.374607431768211455 EH');
});

test('conditional reviews preserve exact limits, signed proposal terms and both addresses', () => {
  const trader = keyFromPassphrase('test trader'), maker = keyFromPassphrase('test maker');
  const base = { fee: 1n, nonce: 0, born: 3, memo: null };
  const hex = signTx({ ...base, type: 'propose', policy: {}, backing: 5n, burn: 1n,
    payments: [{ amount: E + 1n, to: trader.id }], memo: '6869' }, maker, CURVE_ID);
  for (const market of ['pass', 'fail']) {
    const tx = { ...base, type: 'swap', market, side: 'sell', proposal: 3, key: txId(hex),
      amount: 1n, minOut: E - 1n, expiry: 123 };
    const review = describeRequest(readRequest(makeRequest(tx, trader.id, hex)));
    const lines = review.does.join('\n'), facts = Object.fromEntries(review.facts);
    assert.ok(lines.startsWith(market === 'pass' ? 'If approved' : 'If rejected'));
    assert.ok(lines.includes('Input 0.000000000000000001 stash'));
    assert.ok(lines.includes('Minimum output 0.999999999999999999 EH'));
    assert.ok(lines.includes('1.000000000000000002 EH from escrow'));
    assert.ok(lines.includes('Pay ' + quantity(E + 1n) + ' to ' + encodeAddress(trader.id)));
    assert.ok(lines.includes('One-time burn of 0.000000000000000001 EH at settlement'));
    assert.doesNotMatch(lines, /≈|×/);
    assert.equal(facts['Network fee'], '0.000000000000000001 EH');
    assert.equal(facts.From, encodeAddress(trader.id));
    assert.equal(facts['Proposed by'], encodeAddress(maker.id));
    assert.equal(facts['Proposal memo'], '"hi"');
    assert.equal(facts['Proposal key'], tx.key);
  }
});

test('local signer explains the public-address handoff and keeps its network restrictions', () => {
  const { cold } = buildCurveWallets();
  assert.match(cold, /id="phrase-label">Passphrase[\s\S]*id="phrase"[^>]*placeholder="New or existing"/);
  assert.match(cold, /Your public address[\s\S]*id="copy-address"[\s\S]*Paste this address into Wallet → Watcher and select Watch address\. Never paste your passphrase there/);
  assert.match(cold, /Never enter your cold wallet passphrase here/);
  assert.match(cold, /default-src 'none'/);
  assert.doesNotMatch(cold, /connect-src/);
});
