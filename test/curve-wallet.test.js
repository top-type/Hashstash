import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Script } from 'node:vm';
import { Chain } from '../src/chain.js';
import { ApiServer } from '../src/api.js';
import { getCurveParams } from '../src/params.js';
import { mineBlock } from '../src/mining.js';
import { displayHash } from '../src/pow.js';
import { buildCurveWallets, buildLaunchWallets, buildPublicWallets } from '../scripts/build-curve-wallets.js';
import { LightWallet } from '../web/lib/light.js';
import { project, signedTransaction } from '../web/lib/transactions.js';
import { chargeQuote, settleCharge } from '../web/lib/curve.js';
import { NETWORK } from '../web/lib/wallet-state.js';
import { encodeAddress, signTx, txId } from '../web/lib/hashstash.js';
import { keyFromPassphrase, toBase64Url, fromBase64Url } from '../web/lib/offline.js';
import { CURVE_NETWORK, CURVE_ID } from '../web/curve/network.js';
import { describeRequest, makeRequest, readRequest, signRequest, readAnswer, openFile, policyNumber, policyText, POLICY_LABEL } from '../web/curve/handoff.js';
import { POLICY_FIELDS } from '../web/lib/curve-policy.js';
import { prepare, validate, settlement, policyValue, effectivePremiumText, canSellStash, quoteSwap, afterSwap, relaxedMinimum, draftPayment, transferLabel, estimateFeeSale, memoBytes, minimumBacking, signingContext, verifiedCandidates } from '../web/curve/wallet.js';

const key = keyFromPassphrase('disposable local wallet test key');
const other = keyFromPassphrase('other disposable local wallet test key');
const address = encodeAddress(key.id);
const proposal = {
  type: 'propose', burn: 0n, payments: [], backing: 1000n,
  policy: { ratio: 850000, adjustment: 90, halfLife: 5400, premium: 0, reverseHalfLife: 0, storage: 0n },
};
const spot = { type: 'swap', side: 'buy', market: 'spot', amount: 32000n, minOut: 1n, expiry: 40 };
const base = { fee: 300n, nonce: 3, born: 1, memo: null };

function edit(text, change) {
  const prefix = 'hashstash:curve:';
  const body = JSON.parse(fromBase64Url(text.slice(prefix.length)));
  change(body);
  return prefix + toBase64Url(JSON.stringify(body));
}

test('local wallet pins consensus and builds two separate self-contained pages', () => {
  const params = getCurveParams();
  const chain = new Chain({ params });
  try {
    assert.equal(displayHash(chain.chainId), CURVE_ID);
    for (const [k, v] of Object.entries(CURVE_NETWORK)) if (k !== 'chainId') assert.deepEqual(v, params[k], k);
  } finally { chain.close(); }
  const { light, cold } = buildCurveWallets(18555);
  assert.match(light, /<h2 id="send-title">Send hashes<\/h2>/);
  assert.doesNotMatch(light, /id="asset"/);
  assert.doesNotMatch(light, /Output stays locked|enough net Pass deposits|Pass net deposits|after rent|rent or fees/);
  assert.match(light, /Storage fee per new byte/);
  assert.doesNotMatch(light, /Raise 50%|id="steps"/);
  assert.equal(params.curveHalfLife, 21600);
  assert.equal(params.curveLead, 21600);
  assert.equal(params.curveWindow, 86400);
  assert.equal(params.curveReverseHalfLife, 0);
  assert.match(light, /Ongoing burns remove hashes each block \(0 = off\)/);
  assert.match(light, /One-time burn<input id="burn"/);
  assert.match(light, /value="buyback">Contribute to buyback pool/);
  assert.match(light, /No price yet/);
  assert.match(light, /First buy example · 1 EH → 100 stash before fees/);
  assert.doesNotMatch(light, /No stash outstanding|Stash outstanding|Network buyback|Reverse buyback half-life/);
  assert.match(cold, /One-time storage fee/);
  assert.match(light, /connect-src http:\/\/127\.0\.0\.1:18555/);
  assert.match(buildCurveWallets(18555, '::1').light, /connect-src http:\/\/localhost:18555/);
  assert.throws(() => buildCurveWallets(18442, '0.0.0.0'), /loopback/);
  assert.doesNotMatch(cold, /connect-src/);
  assert.equal(Buffer.from(light.match(/<template id="signer">([^<]+)<\/template>/)[1], 'base64').toString(), cold);
  for (const html of [light, cold]) {
    assert.match(html, /Buyback half-life/);
    assert.match(html, /Ongoing reserve burn half-life/);
    assert.doesNotMatch(html, /Reverse buyback per day|reverse rate burns/);
    assert.doesNotMatch(html, /following period|Collected for next period|Buyback and reverse buyback period/);
    assert.ok(html.includes(CURVE_ID));
    const source = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    assert.ok(html.includes("script-src 'sha256-" + createHash('sha256').update(source).digest('base64') + "'"));
    assert.doesNotMatch(html, /<script[^>]* src=|<link rel="stylesheet"/);
    new Script(source);
  }
});

test('market credits precede orders and only Overview contains node controls', () => {
  for (const build of [buildCurveWallets, buildLaunchWallets, buildPublicWallets]) {
    const { light } = build();
    const trade = light.match(/<section id="trade"[^>]*>([\s\S]*?)<\/section>/)[1];
    assert.match(trade, /id="markets"[\s\S]*id="obligations"[\s\S]*<form id="swap"/);
    assert.doesNotMatch(light, /Buybacks and network settings|id="policy"|\$\('policy'\)/);
    assert.match(trade, /id="trade-limits"/);
    assert.match(trade, /<option id="sell" value="sell" disabled>Sell stash<\/option>/);
    assert.equal(light.split('id="identity"').length, 2);
    if (build !== buildPublicWallets) {
      assert.doesNotMatch(light, /id="(?:node-settings|network-control|node-form)"/);
      continue;
    }
    const overview = light.match(/<section id="overview"[^>]*>([\s\S]*?)<\/section>/)[1];
    for (const id of ['node-settings', 'network-control', 'node-form']) {
      assert.ok(overview.includes('id="' + id + '"'));
      assert.equal(light.split('id="' + id + '"').length, 2);
    }
  }
});

test('Sell stash becomes available on the first purchase and stops after full redemption', () => {
  const empty = { ratio: 900000, spot: { supply: 0n, reserve: 0n }, round: null };
  assert.equal(canSellStash(null, 'spot'), false);
  assert.equal(canSellStash(empty, 'spot'), false);
  const buy = { market: 'spot', side: 'buy', amount: 10n ** 18n };
  const open = afterSwap(empty, quoteSwap(empty, null, buy));
  assert.equal(canSellStash(open, 'spot'), true);
  const sell = { market: 'spot', side: 'sell', amount: open.spot.supply };
  const closed = afterSwap(open, quoteSwap(open, null, sell));
  assert.equal(canSellStash(closed, 'spot'), false);
  assert.equal(canSellStash(afterSwap(closed, quoteSwap(closed, null, buy)), 'spot'), true);
});

test('Sell stash requires supply on each selected leg independently of the spot book', () => {
  for (const pass of [0n, 1n]) {
    for (const fail of [0n, 1n]) {
      const round = { pass: { supply: pass }, fail: { supply: fail } };
      const curve = { round, spot: { supply: 10n } };
      assert.equal(canSellStash(curve, 'pass'), pass > 0n);
      assert.equal(canSellStash(curve, 'fail'), fail > 0n);
      assert.equal(canSellStash(curve, 'both'), pass > 0n && fail > 0n);
      assert.equal(canSellStash(curve, 'spot'), false);
      assert.equal(canSellStash({ ...curve, round: null }, 'both'), false);
    }
  }
});

test('offline payment requests only allow hashes and bind the amount, recipient and fee', () => {
  const recipient = encodeAddress(other.id);
  const payment = draftPayment('transfer', recipient, '12000000000000000001', 'hi');
  assert.deepEqual(payment, { type: 'transfer', amount: 12000000000000000001n, to: other.id, memo: '6869' });
  const text = makeRequest({ ...base, ...payment }, key.id);
  const review = describeRequest(readRequest(text));
  assert.deepEqual(review.does, ['Send 12.000000000000000001 EH to ' + recipient, 'No expiry']);
  assert.deepEqual(review.facts[0], ['Network fee', '0.0000000000000003 EH']);
  assert.deepEqual(review.facts.slice(1), [['From', encodeAddress(key.id)]]);
  const signing = describeRequest(readRequest(text), { signer: true });
  assert.deepEqual(signing.facts[1], ['Fee source', 'Hashes, then available stash']);
  const free = readRequest(makeRequest({ ...base, ...payment, fee: 0n }, key.id));
  assert.ok(!describeRequest(free, { signer: true }).facts.some(([name]) => name === 'Fee source'));
  assert.equal(review.memo, '"hi"');
  assert.throws(() => readRequest(text.replace('hashstash:curve:', 'hashstash:tx:')));
  const signed = signRequest(text, key);
  assert.equal(readAnswer(signed, text), signTx({ ...base, ...payment }, key, CURVE_ID));
  for (const [field, replacement] of Object.entries({ amount: '1', fee: '400', to: key.id })) {
    assert.throws(() => readAnswer(signed, edit(text, (body) => body.tx[field] = replacement)), /does not match/);
  }
  assert.throws(() => signRequest(edit(text, (body) => body.tx.type = 'transferStash'), key));
  assert.throws(() => signRequest(edit(text, (body) => body.tx.asset = 'stash'), key));
  assert.throws(() => signedTransaction('ff' + readAnswer(signed, text).slice(2), CURVE_ID), /Unknown transaction type/);
  assert.throws(() => readRequest(edit(text, (body) => body.tx.amount = '0')));
  assert.throws(() => draftPayment('stash', recipient, '1', ''), /destination/);
  assert.throws(() => draftPayment('transfer', recipient, '0', ''), /positive/);
  assert.throws(() => draftPayment('transfer', recipient, '1.5', ''), /whole hashes/);
  assert.deepEqual(draftPayment('buyback', '', '1', ''), { type: 'buyback', amount: 1n, memo: null });
});

test('ordinary transfer expiry is optional, precisely signed and never carries over to a buyback', () => {
  const to = encodeAddress(other.id);
  const draft = last => draftPayment('transfer', to, '17', 'note', last);
  const plain = { ...base, ...draft() };
  assert.ok(!('expiry' in plain));
  assert.deepEqual(draft('  '), draft());
  for (const bad of ['0', '-1', '1.0', '1e3', '+1', '1 second', '9007199254740992']) {
    assert.throws(() => draft(bad), /block height/);
  }
  const request = makeRequest(plain, key.id);
  for (const bad of [0, -1, 1.5, true, '5', null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => signRequest(edit(request, b => b.tx.expiry = bad), key));
  }
  assert.throws(() => draftPayment('buyback', '', '1', '', '12'), /Only a transfer/);
  const contribution = makeRequest({ ...base, ...draftPayment('buyback', '', '1', '') }, key.id);
  assert.throws(() => signRequest(edit(contribution, b => b.tx.expiry = 12), key));
  const contributionText = describeRequest(readRequest(contribution)).does.join(' ');
  assert.doesNotMatch(contributionText, /expiry|through block/);
  assert.match(contributionText, /Contribute 0\.000000000000000001 EH to the buyback pool\. You receive no stash\./);
  for (const storage of [{}, { storageFee: 172000n }]) {
    const tx = { ...base, ...storage, ...draft(' 9007199254740991 ') };
    const text = makeRequest(tx, key.id);
    const signed = signRequest(text, key);
    const decoded = signedTransaction(readAnswer(signed, text), CURVE_ID);
    assert.equal(decoded.expiry, Number.MAX_SAFE_INTEGER);
    assert.equal(decoded.storageFee, storage.storageFee);
    assert.equal(describeRequest(readRequest(text)).does[1], 'Valid through block 9007199254740991');
    assert.throws(() => readAnswer(signed, edit(text, b => delete b.tx.expiry)), /does not match/);
    assert.throws(() => readAnswer(signed, edit(text, b => b.tx.expiry--)), /does not match/);
  }
});

test('cold wallet binds both fees and accepts storage only for accounts and memo growth', () => {
  const payment = draftPayment('transfer', encodeAddress(other.id), '3', '');
  for (const action of [payment, { type: 'setmemo', memo: '80' }]) {
    const fields = { ...base, ...action, storageFee: 20_000_000_000_000_000n };
    const request = makeRequest(fields, key.id);
    const review = describeRequest(readRequest(request));
    assert.match(review.facts[1][0], action.type === 'transfer' ? /new account/ : /memo growth/);
    assert.equal(review.facts[1][1], '0.02 EH');
    assert.deepEqual(review.facts[2], ['Total fees', '0.0200000000000003 EH']);
    const signed = signRequest(request, key);
    const hex = readAnswer(signed, request);
    assert.equal(signedTransaction(hex, CURVE_ID).storageFee, fields.storageFee);
    assert.throws(() => readAnswer(signed, edit(request, b => b.tx.storageFee = '1')), /does not match/);
    assert.throws(() => readAnswer(signed, edit(request, b => delete b.tx.storageFee)), /does not match/);
    for (const invalid of ['0', '01', '-4', false, 4, null, String(1n << 128n)]) {
      assert.throws(() => signRequest(edit(request, b => b.tx.storageFee = invalid), key));
    }
  }
  for (const action of [spot, proposal, { type: 'setmemo', memo: null }, { type: 'buyback', amount: 4n }]) {
    assert.throws(() => makeRequest({ ...base, ...action, storageFee: 1n }, key.id));
  }
});

test('curve signer pins its chain, validates the signed proposal and binds each swap limit', async () => {
  const proposalHex = signTx({ ...base, ...proposal }, key, CURVE_ID);
  const tx = { ...base, ...spot, market: 'both', proposal: 1, key: txId(proposalHex) };
  const request = makeRequest(tx, key.id, proposalHex);
  const signed = signRequest(request, key);
  assert.equal(await openFile(new Blob([request]), 'request'), request);
  assert.equal(await openFile(new Blob([signed]), 'signed'), signed);
  assert.throws(() => readRequest(request.replace('hashstash:curve:', 'hashstash:order:')));
  assert.throws(() => signRequest(request, other), /different address/);
  assert.throws(() => signRequest(edit(request, (b) => b.chain = NETWORK.chainId), key), /Wrong chain/);
  assert.throws(() => signRequest(edit(request, (b) => b.tx.key = 'ff'.repeat(32)), key), /transaction ID/);
  assert.throws(() => signRequest(edit(request, (b) => b.tx.market = 'spot'), key));
  assert.throws(() => signRequest(edit(request, (b) => b.tx.minOut = '0'), key));
  assert.throws(() => makeRequest({ ...base, ...proposal, policy: { invalid: 1 } }, key.id));
  const lines = describeRequest(readRequest(request)).does.join(' ');
  assert.match(lines, /Both markets.*Input 0\.000000000000032 EH.*Minimum output.*block 40.*85%.*90 seconds.*0%.*5400 seconds.*Ongoing reserve burn half-life → Off/);
  assert.match(lines, /credits first.*spendable immediately/);
  assert.match(lines, /Both markets must meet the same minimum before fees/);
  const pass = describeRequest(readRequest(edit(request, (b) => b.tx.market = 'pass')));
  assert.match(pass.does.join(' '), /trade the proceeds again in that market.*Fees apply either way/);
  assert.equal(readAnswer(signed, request), signTx(tx, key, CURVE_ID));
  for (const [k, v] of Object.entries({ side: 'sell', amount: '1900', minOut: '2', market: 'fail', proposal: 2, expiry: 41, fee: '400' })) {
    assert.throws(() => readAnswer(signed, edit(request, (b) => b.tx[k] = v)), /does not match/);
  }
});

test('the optional slippage allowance is at most half a percent on the smaller output', () => {
  for (const amount of [1n, 199n, 200n, 201n, 123456789012345678901234567890123456789n]) {
    const floor = relaxedMinimum(amount);
    assert.ok(floor > 0n && floor <= amount);
    assert.ok(floor * 200n >= amount * 199n && (floor - 1n) * 200n < amount * 199n);
  }
});

test('policy units, explicit zero settings and multi-recipient approvals are read back exactly', () => {
  assert.equal(policyValue('premium', '0.25'), 2500);
  assert.equal(effectivePremiumText(2500, 900000), '0.25%');
  assert.equal(effectivePremiumText(2500, 500000), '≈ 1.25627%');
  assert.equal(effectivePremiumText(2500, 950000), '≈ 0.124922%');
  assert.equal(effectivePremiumText(0, 999999), '0%');
  assert.notEqual(effectivePremiumText(1, 999999), '≈ 0%');
  assert.equal(policyValue('ratio', '99.9999'), 999999);
  assert.equal(policyValue('reverseHalfLife', '0'), 0);
  assert.equal(policyText('reverseHalfLife', 0), 'Off (0 seconds)');
  assert.equal(policyText('reverseHalfLife', 1), '1 second');
  assert.equal(policyValue('reverseHalfLife', '4294967295'), 0xffffffff);
  for (const invalid of ['-1', '1.5', '0.000000000000000123', '4294967296', '']) {
    assert.throws(() => policyValue('reverseHalfLife', invalid));
  }
  assert.equal(policyValue('storage', '0'), 0n);
  assert.equal(policyText('fee', 1n), '0.000000000000000001 EH');
  assert.equal(policyText('lead', 1), '1 second');
  assert.equal(policyText('window', 86400), '86400 seconds');
  assert.equal(policyValue('window', '1'), 1);
  assert.equal(policyValue('storage', '20000000000000000'), 20_000_000_000_000_000n);
  assert.throws(() => policyValue('storage', '0.01'));
  assert.throws(() => policyValue('storage', String(1n << 128n)));
  assert.throws(() => policyValue('ratio', '100'), /below 100%/);
  assert.throws(() => policyValue('miners', '100.01'), /0% to 100%/);
  assert.throws(() => policyValue('ratio', '0.00001'));
  assert.throws(() => policyValue('halfLife', '0'));
  assert.equal(policyValue('halfLife', '21600'), 21600);
  const tx = { ...base, ...proposal, burn: 2n,
    payments: [{ to: key.id, amount: 3n }, { to: other.id, amount: 6n }] };
  const request = makeRequest(tx, key.id);
  assert.equal(makeRequest({ ...tx, raise: 11n }, key.id), request);
  assert.ok(!('raise' in JSON.parse(fromBase64Url(request.slice('hashstash:curve:'.length))).tx));
  assert.equal(readRequest(request).tx.raise, 11n);
  assert.throws(() => signRequest(edit(request, b => b.tx.raise = '11'), key));
  assert.throws(() => signRequest(edit(request, b => b.tx.burn = String((1n << 128n) - 1n)), key), /amount range/);
  const lines = describeRequest(readRequest(request)).does.join(' ');
  assert.match(lines, /Pay 0\.000000000000000003 EH.*Pay 0\.000000000000000006 EH.*One-time burn of 0\.000000000000000002 EH at settlement/);
  assert.match(lines, /Storage fee per new byte → 0 EH/);
  assert.throws(() => signRequest(edit(request, b => b.tx.steps = []), key));
  assert.match(lines, /release 0\.000000000000000011 EH from escrow.*Buyback half-life → 5400 seconds/);
  assert.match(lines, /half the remaining pool/);
  assert.match(lines, /Ongoing reserve burn half-life → Off/);
  assert.doesNotMatch(lines, /without selling stash/);
  assert.throws(() => signRequest(edit(request, b => b.tx.policy.release = 5400), key));
  assert.throws(() => signRequest(edit(request, b => b.tx.policy.reverse = '1'), key));
  for (const invalid of ['0', -1, 2.5, 4294967296]) {
    assert.throws(() => signRequest(edit(request, b => b.tx.policy.reverseHalfLife = invalid), key));
  }
  assert.match(lines, /Pass premium at a 90% reserve ratio → 0%/);
  const hex = readAnswer(signRequest(request, key), request);
  assert.equal(hex, signTx(tx, key, CURVE_ID));
  const backing = { ...base, type: 'back', amount: 10n, proposal: 1, key: txId(hex) };
  const backReview = describeRequest(readRequest(makeRequest(backing, key.id, hex)));
  assert.match(backReview.does.join(' '), /buyback even if the proposal fails.*release 0\.000000000000000011 EH.*Pay 0\.000000000000000003 EH.*Pay 0\.000000000000000006 EH.*One-time burn of 0\.000000000000000002 EH at settlement/);
  const omitted = edit(request, b => delete b.tx.policy.reverseHalfLife);
  assert.doesNotMatch(describeRequest(readRequest(omitted)).does.join(' '), /Reverse buyback/);
  assert.throws(() => readAnswer(signRequest(request, key), omitted), /does not match/);
  const parsed = signedTransaction(hex, CURVE_ID);
  assert.deepEqual(parsed.policy, proposal.policy);
  assert.ok(!('steps' in parsed));
  assert.equal(parsed.raise, 11n);
  assert.equal(parsed.burn, 2n);
  assert.equal(parsed.backing, tx.backing);
  assert.deepEqual(parsed.payments, tx.payments);
  assert.ok(!('mint' in parsed));
  assert.throws(() => signRequest(edit(request, (b) => b.tx.mint = '0'), key));
  assert.throws(() => makeRequest({ ...tx, raise: 12n }, key.id), /do not match/);
  assert.throws(() => makeRequest({ ...base, ...proposal, policy: {} }, key.id), /rule change/);
});

test('all fourteen exact settings retain their units through the browser, cold signer and receipt', () => {
  const policy = {
    ratio: 1, adjustment: 1, premium: 0xffffffff, halfLife: 0xffffffff, reverseHalfLife: 0xffffffff, storage: 0n,
    fee: ((1n << 128n) - 1n) / 283n, backing: 0xffffffff, lead: 0, window: 24573, miners: 1000000, blocktime: 8191,
    blocksize: 686, candidates: 1,
  };
  assert.deepEqual(Object.keys(POLICY_LABEL).sort(), [...POLICY_FIELDS].sort());
  const request = makeRequest({ ...base, ...proposal, policy }, key.id);
  const display = describeRequest(readRequest(request)).does;
  assert.match(display.join(' '), /Ongoing reserve burn half-life → 4294967295 seconds.*burn reserve hashes gradually without selling stash/);
  assert.throws(() => policyValue('fee', String(policy.fee + 1n)), /governance trade/);
  assert.throws(() => signRequest(edit(request, b => b.tx.policy.fee = String(policy.fee + 1n)), key), /governance trade/);
  const signed = signRequest(request, key);
  const parsed = signedTransaction(readAnswer(signed, request), CURVE_ID);
  assert.deepEqual(parsed.policy, policy);
  assert.match(display.join(' '), /1,202,411,190,533,351,461\.001323701172325835 EH.*429496\.7295%.*0 seconds.*24573 seconds.*100%.*8191 seconds.*686 bytes/);
  assert.throws(() => signRequest(edit(request, b => b.tx.policy.window--), key), /24573 seconds/);
  for (const name of POLICY_FIELDS) {
    const value = policy[name];
    assert.equal(policyValue(name, policyNumber(name, value)), value);
    assert.ok(display.includes(POLICY_LABEL[name] + ' → ' + policyText(name, value)));
    assert.throws(() => readAnswer(signed, edit(request, b => delete b.tx.policy[name])), /does not match/);
  }
  for (const [name, value] of Object.entries({ fee: 0n, backing: 0, lead: 0, miners: 0 })) {
    assert.equal(policyValue(name, '0'), value);
  }
  for (const [name, value] of Object.entries({ miners: 1000001, lead: -1, window: 0, blocktime: 8192, blocksize: 685, candidates: 0 })) {
    assert.throws(() => policyValue(name, name === 'miners' ? '100.0001' : String(value)));
    assert.throws(() => signRequest(edit(request, b => b.tx.policy[name] = value), key));
  }
  assert.throws(() => signRequest(edit(request, b => b.tx.policy.fee = '1.5'), key));
});

test('curve wallet follows verified books, rejects stale terms and signs spot and conditional trades', async (t) => {
  // Long half-lives preserve the whole-hash trade amounts while the two
  // markets accumulate their own fractional burns.
  const params = getCurveParams({ curveLead: 60, curveWindow: 540, curveHalfLife: 86400000, curveReverseHalfLife: 1000000 });
  const chain = new Chain({ params });
  const api = new ApiServer({ chain });
  const port = await api.listen();
  t.after(async () => { await api.close(); chain.close(); });
  const wallet = new LightWallet({ origins: ['http://127.0.0.1:' + port], params: { ...params, chainId: displayHash(chain.chainId) }, cache: false });
  const genesis = (await wallet.sync()).status;
  assert.equal(genesis.curve, null);
  assert.equal(genesis.nextBlock.curve, null);
  assert.equal(genesis.governance.leadSeconds, 60);
  assert.equal(genesis.governance.windowSeconds, 540);
  for (const name of ['decisionWindow', 'leadPeriod', 'stabilityWindow']) assert.ok(!(name in genesis.governance));
  for (const field of ['stash', 'stashPerDay', 'stashPerSecond', 'pendingStash', 'rent']) assert.ok(!(field in genesis));
  assert.ok(!('stash' in genesis.nextBlock) && !('steps' in genesis));
  const step = () => chain.addBlock(mineBlock(chain, { minerId: Buffer.from(key.id, 'hex'), time: chain.tip.time + 60 }));
  step();
  async function send(fields) {
    const { request, text, estimate, balances } = await prepare(wallet, address, fields);
    const context = await wallet.signing(address, fields);
    validate(request, context);
    const { id } = await context.snapshot.broadcast(readAnswer(signRequest(text, key), text));
    await assert.rejects(prepare(wallet, address, fields), /pending/);
    step();
    const view = await wallet.sync();
    assert.deepEqual(view.status.curve, chain.state.curve);
    assert.equal((await view.api('tx/' + id)).status, 'confirmed');
    const account = await view.account(address);
    if (estimate) {
      // This fixture also mines the block. Its reward changes the hash balance
      // independently of the trade, but never the stash or either credit.
      assert.equal(balances.spendable.stash, account.stash);
      if (fields.market !== 'spot') {
        for (const side of ['pass', 'fail']) {
          const credit = settlement(account.locked[0], side);
          assert.equal(balances[side].stash, account.stash + credit.stash);
          assert.equal(balances[side].hashes, balances.spendable.hashes + credit.hashes);
        }
      }
    }
    return { view, account, estimate };
  }
  const swap = { ...spot, amount: 900n, expiry: 100 };
  const initial = await send(swap);
  assert.ok(!('steps' in initial.view.status));
  assert.equal(initial.account.stash, initial.estimate.immediate);
  await assert.rejects(prepare(wallet, address, { ...swap, expiry: 1 }), /expired/);
  await assert.rejects(prepare(wallet, address, { ...swap, minOut: 10n ** 18n }), /below your minimum/);
  const proposed = await send(proposal);
  const [competing] = await proposed.view.api('proposals?status=competing');
  assert.equal(competing.policy.ratio, proposal.policy.ratio);
  assert.ok(!('mint' in competing) && !('steps' in competing.instruction));
  const candidate = await proposed.view.candidate(1);
  const backed = await send({ type: 'back', proposal: 1, key: candidate.key, amount: 10n });
  assert.ok(chain.state.active);
  const open = await backed.view.api('proposal/1');
  assert.equal(open.status, 'open');
  for (const field of ['leader', 'leaderAt', 'leaderSince']) assert.ok(!(field in backed.view.active));
  assert.equal(open.takenUp, chain.state.active.takenUp);
  assert.deepEqual(open.curve, chain.state.curve.round);
  assert.equal(open.elapsed + open.remaining, open.curve.duration);
  assert.equal(open.backing, proposal.backing + 10n);
  assert.deepEqual(await backed.view.api('proposals?status=open'), [open]);
  for (const field of ['mint', 'bids', 'offers', 'totals', 'baseMint', 'collected', 'buybackStash']) assert.ok(!(field in open));
  await assert.rejects(prepare(wallet, address, swap), /market changed/);
  const branch = { ...swap, market: 'pass', proposal: 1, key: candidate.key, amount: 100n };
  await assert.rejects(prepare(wallet, address, { ...branch, key: '01'.repeat(32) }), /market changed/);
  const pass = await send(branch);
  const fail = await send({ ...branch, market: 'fail', amount: 50n });
  assert.equal(pass.estimate.immediate, 0n);
  assert.equal(pass.estimate.debit, 100n);
  assert.equal(pass.estimate.lock.failHashes, 100n);
  assert.equal(pass.estimate.lock.passStash, pass.estimate.minimum);
  assert.equal(fail.estimate.debit, 0n);
  assert.equal(fail.estimate.immediate, fail.estimate.minimum);
  assert.equal(fail.account.stash - pass.account.stash, fail.estimate.immediate);
  const lock = fail.account.locked[0];
  assert.deepEqual(lock, { proposal: 1, ...fail.estimate.lock });
  assert.deepEqual(fail.account.pending.locked, [lock]);
  assert.equal(settlement(lock, 'fail').hashes, 50n);
  assert.equal(settlement(lock, 'pass').hashes, 0n);
  assert.equal(settlement(lock, 'pass').stash, pass.estimate.minimum - fail.estimate.immediate);
  // Sell part of the still-conditional Pass output. The hash proceeds match
  // the unspent Fail input and become spendable without waiting for a winner.
  const resold = await send({ ...branch, side: 'sell', amount: lock.passStash / 2n });
  assert.equal(resold.estimate.debit, 0n);
  assert.ok(resold.estimate.immediate > 0n);
  assert.equal(resold.account.stash, fail.account.stash);
  assert.equal(resold.account.locked[0].failHashes, 50n - resold.estimate.immediate);
  const both = { ...branch, market: 'both' };
  const projection = quoteSwap(resold.account.pending.curve, resold.account.pending.locked[0], both);
  assert.notEqual(projection.legs[0].result, projection.legs[1].result);
  await assert.rejects(prepare(wallet, address, { ...both, minOut: projection.minimum + 1n }), /below your minimum/);
  const ordinary = await send(both);
  assert.equal(ordinary.account.stash - resold.account.stash, ordinary.estimate.immediate);
  assert.deepEqual(ordinary.account.locked, [{ proposal: 1, ...ordinary.estimate.lock }]);
  const sell = await send({ ...both, side: 'sell', amount: ordinary.account.stash / 10n });
  assert.ok(sell.estimate.immediate > 0n);
  const old = await prepare(wallet, address, branch);
  for (let n = 0; chain.state.active && !chain.nextState().curve.settling && n < 15; n++) step();
  const closing = await wallet.sync();
  assert.ok(closing.active && closing.status.curve.round);
  const { pass: passBook, fail: failBook } = closing.status.curve.round;
  assert.ok(passBook.burnFraction > 0n && failBook.burnFraction > 0n);
  assert.notEqual(passBook.burnFraction, failBook.burnFraction);
  assert.deepEqual(closing.status.curve.round, chain.state.curve.round);
  assert.equal(closing.status.nextBlock.curve.round, null);
  const current = await closing.account(address);
  assert.deepEqual(current.pending.locked, sell.account.locked);
  assert.equal(current.pending.stash, sell.account.stash);
  assert.deepEqual(current.pending.curve.spot, chain.nextState().curve.spot);
  await assert.rejects(prepare(wallet, address, branch), /market changed|closing|closed/);
  await assert.rejects(prepare(wallet, address, both), /market changed|closing|closed/);
  const price = quoteSwap(current.pending.curve, current.pending.locked[0], swap);
  const onClose = await prepare(wallet, address, { ...swap, minOut: price.minimum });
  assert.ok(!('proposal' in onClose.request.tx) && !('key' in onClose.request.tx));
  assert.equal(onClose.request.terms, undefined);
  assert.deepEqual(Object.keys(onClose.balances), ['spendable', 'net']);
  // The closing trade is spot. Its net excludes the credits that settle later.
  assert.equal(onClose.balances.net.stash, onClose.estimate.immediate);
  assert.equal(onClose.balances.net.hashes, -swap.amount - onClose.request.tx.fee);
  assert.equal(onClose.estimate.debit, swap.amount);
  const closingTx = await closing.broadcast(readAnswer(signRequest(onClose.text, key), onClose.text));
  step();
  const settled = await wallet.sync();
  assert.equal(settled.active, null);
  assert.equal((await settled.api('tx/' + closingTx.id)).status, 'confirmed');
  assert.deepEqual(settled.status.curve, chain.state.curve);
  const winner = settled.status.curve.target === proposal.policy.ratio ? 'pass' : 'fail';
  const closed = await settled.api('proposal/1');
  assert.equal(closed.status, winner === 'pass' ? 'approved' : 'rejected');
  assert.equal(closed.result.outcome, winner);
  const credited = settlement(sell.account.locked[0], winner);
  const after = await settled.account(address);
  assert.equal(after.stash, sell.account.stash + onClose.estimate.immediate + credited.stash);
  assert.deepEqual(after.locked, []);
  await assert.rejects(wallet.signing(address, old.request.tx), /market changed/);
  assert.ok((await prepare(wallet, address, swap)).estimate.immediate > 0n);
});

test('a full competition requires beating the least-backed candidate at review and again before broadcast', async t => {
  const params = getCurveParams({ maxCandidates: 2, maxBlockBytes: 686 });
  const chain = new Chain({ params });
  const api = new ApiServer({ chain });
  const port = await api.listen();
  t.after(async () => { await api.close(); chain.close(); });
  const wallet = new LightWallet({ origins: ['http://127.0.0.1:' + port], params: CURVE_NETWORK, cache: false });
  const step = (miner = key) => chain.addBlock(mineBlock(chain, { minerId: Buffer.from(miner.id, 'hex'), time: chain.tip.time + 60 }));
  async function send(draft, owner = key) {
    const from = encodeAddress(owner.id);
    const { text, request } = await prepare(wallet, from, draft);
    const context = await signingContext(wallet, from, request.tx);
    validate(request, context);
    await context.snapshot.broadcast(readAnswer(signRequest(text, owner), text));
    step();
    return request;
  }
  step(other);
  step();
  await send(spot);
  const payment = { ...proposal, policy: {}, payments: [{ to: other.id, amount: 40n }], burn: 5n };
  const first = await send({ ...payment, backing: 3000n });
  // A one-recipient payment fits even in the smallest legal block.
  assert.equal(first.tx.raise, 45n);
  assert.equal(first.tx.fee, 276n);
  await send({ ...payment, backing: 2000n });
  const view = await wallet.sync();
  const candidates = await verifiedCandidates(view);
  assert.deepEqual(candidates.map(p => p.raise), [45n, 45n]);
  assert.equal(minimumBacking(view.status, candidates), 2001n);
  assert.throws(() => minimumBacking(view.status, candidates.slice(1)), /verified competition/);
  await assert.rejects(prepare(wallet, address, { ...payment, backing: 2000n }), /0\.000000000000002001 EH/);
  const reviewed = await prepare(wallet, address, { ...payment, backing: 2001n });
  const second = candidates.find(p => p.id === 2);
  await send({ type: 'back', proposal: second.id, key: second.key, amount: 1200n }, other);
  const updated = await signingContext(wallet, address, reviewed.request.tx);
  assert.throws(() => validate(reviewed.request, updated), /0\.000000000000003001 EH/);
  await send({ ...payment, backing: 3001n });
  assert.deepEqual((await wallet.sync()).ids, [2, 3]);
});

test('verified network settings apply after settlement and zero settings are not replaced by defaults', async t => {
  const params = getCurveParams({ curveLead: 0, curveWindow: 240 });
  const chain = new Chain({ params });
  const api = new ApiServer({ chain });
  const port = await api.listen();
  t.after(async () => { await api.close(); chain.close(); });
  const wallet = new LightWallet({ origins: ['http://127.0.0.1:' + port], params: CURVE_NETWORK, cache: false });
  // Force the 240-second deadline to fall inside a header interval.
  const step = () => chain.addBlock(mineBlock(chain, { minerId: Buffer.from(key.id, 'hex'), time: chain.tip.time + 75 }));
  async function submit(tx) {
    const { text } = await prepare(wallet, address, tx);
    await (await wallet.sync()).broadcast(readAnswer(signRequest(text, key), text));
    step();
  }
  const policy = { fee: 0n, backing: 0, lead: 8, window: 135, miners: 0, blocktime: 45, blocksize: 8192, candidates: 3,
    halfLife: 300, reverseHalfLife: 600 };
  step();
  await submit({ ...spot, amount: 500n });
  await assert.rejects(prepare(wallet, address, { ...proposal, policy: { window: 135 } }), /180 seconds/);
  await assert.rejects(prepare(wallet, address, { ...proposal, policy: { blocktime: 81 } }), /243 seconds/);
  await submit({ ...proposal, policy });
  const opened = await wallet.sync();
  assert.deepEqual(opened.active.policy, policy);
  assert.equal(opened.status.minimums.feePerByte, 1n);
  assert.equal(opened.status.governance.windowSeconds, 240);
  assert.equal(opened.status.curve.halfLife, 21600);
  assert.equal(opened.status.curve.reverseHalfLife, 0);
  await submit({ ...spot, market: 'pass', proposal: 1, key: opened.active.key, amount: 7000n });
  for (let i = 0; i < 12 && !chain.nextState().curve.settling; i++) step();
  const closing = await wallet.sync();
  const deadline = closing.status.curve.round.opened + closing.status.curve.round.duration;
  assert.ok(closing.status.governance.clock < deadline && chain.nextState().clock > deadline);
  assert.equal(closing.status.nextBlock.curve.round, null);
  assert.equal(closing.status.nextBlock.curve.halfLife, 21600);
  assert.equal(closing.status.nextBlock.curve.reverseHalfLife, 0);
  assert.deepEqual(closing.status.nextBlock.curve.spot, chain.nextState().curve.spot);
  step();
  const settled = await wallet.sync();
  assert.equal(settled.active, null);
  assert.deepEqual(settled.status.curve, chain.state.curve);
  assert.deepEqual(settled.status.curve.spot, closing.status.nextBlock.curve.spot);
  assert.deepEqual(settled.status.minimums, { feePerByte: 0n, backing: 1n });
  assert.deepEqual(settled.status.feeSplit, { miners: 0n, buyback: 1000000n });
  assert.equal(settled.status.governance.maxCandidates, 3);
  assert.equal(settled.status.governance.leadSeconds, 8);
  assert.equal(settled.status.governance.windowSeconds, 135);
  assert.equal(settled.status.nextBlock.maxBytes, 8192);
  assert.equal(settled.status.curve.halfLife, 300);
  assert.equal(settled.status.curve.reverseHalfLife, 600);
  assert.deepEqual(settled.status.nextBlock.curve.spot, chain.nextState().curve.spot);
  const next = await prepare(wallet, address, { ...proposal, backing: 1n });
  assert.equal(next.request.tx.fee, 0n);
});

test('the wallet quotes the verified pool after one active half-life and ignores the node’s suggested rate', async (t) => {
  const chain = new Chain({ params: getCurveParams({ curveHalfLife: 60 }) });
  const api = new ApiServer({ chain });
  const port = await api.listen();
  t.after(async () => { await api.close(); chain.close(); });
  const wallet = new LightWallet({ origins: ['http://127.0.0.1:' + port], params: CURVE_NETWORK, cache: false });
  const transport = wallet.transport;
  wallet.transport = async (origin, path, ...rest) => {
    if (path.startsWith('stateproof?')) assert.ok(!path.split('=')[1].split(',').includes('r'));
    const response = await transport(origin, path, ...rest);
    if (path === 'status') {
      response.buyback = '0';
      response.curve.halfLife = 1;
      response.curve.reverseHalfLife = 1;
    }
    return response;
  };
  const step = () => chain.addBlock(mineBlock(chain, { minerId: Buffer.from(key.id, 'hex'), time: chain.tip.time + 60 }));
  const trade = { ...spot, amount: 20000n };
  async function submit(fields) {
    const { text } = await prepare(wallet, address, fields);
    const view = await wallet.sync();
    await view.broadcast(readAnswer(signRequest(text, key), text));
    step();
  }
  step();
  await submit({ type: 'buyback', amount: 50001n });
  const queued = (await wallet.sync()).status;
  assert.ok(queued.buyback > 50000n);
  assert.equal(queued.curve.halfLife, 60);
  assert.equal(queued.curve.reverseHalfLife, 0);
  assert.equal(queued.curve.spot.burnFraction, 0n);
  assert.deepEqual(queued.nextBlock.curve.spot, queued.curve.spot);
  for (let i = 0; i < 2; i++) step();
  const idle = (await wallet.sync()).status;
  assert.ok(idle.governance.clock > queued.governance.clock);
  assert.equal(idle.buyback, queued.buyback);
  assert.equal(idle.curve.spot.reserve, 0n);
  await submit(trade);
  const funded = (await wallet.sync()).status;
  assert.equal(funded.curve.spot.reserve, trade.amount);
  assert.equal(funded.buyback % 2n, 0n);
  // Median time advances on alternating blocks early in this chain.
  for (let i = 0; i < 3 && chain.state.buyback === funded.buyback; i++) step();
  const decayed = (await wallet.sync()).status;
  assert.equal(decayed.governance.clock - funded.governance.clock, 60);
  assert.equal(decayed.buyback, funded.buyback / 2n);
  assert.equal(decayed.curve.spot.reserve, trade.amount + funded.buyback / 2n);
  let moving = 0;
  for (let i = 0; i < 4; i++) {
    const view = await wallet.sync();
    const holder = await view.account(address);
    const tipQuote = quoteSwap(view.status.curve, null, trade).minimum;
    const nextQuote = quoteSwap(holder.pending.curve, null, trade).minimum;
    assert.deepEqual(holder.pending.curve.spot, chain.nextState().curve.spot);
    if (nextQuote < tipQuote) {
      moving++;
      await assert.rejects(prepare(wallet, address, { ...trade, minOut: tipQuote }), /below your minimum/);
    }
    await submit({ ...trade, minOut: nextQuote });
    assert.equal(chain.state.account(key.id).stash - holder.stash, nextQuote);
  }
  assert.ok(moving >= 2);
});

test('a reverse half-life burns reserve hashes on idle blocks and carries the fraction without selling stash', async t => {
  const params = getCurveParams({ curveReverseHalfLife: 60, minFee: 0n });
  const chain = new Chain({ params });
  const api = new ApiServer({ chain });
  const port = await api.listen();
  t.after(async () => { await api.close(); chain.close(); });
  const wallet = new LightWallet({ origins: ['http://127.0.0.1:' + port], params: CURVE_NETWORK, cache: false });
  const step = () => chain.addBlock(mineBlock(chain, { minerId: Buffer.from(key.id, 'hex'), time: chain.tip.time + 60 }));
  for (let i = 0; i < 3; i++) step();
  const start = await wallet.sync();
  assert.equal(start.status.hashes.burned, 0n);
  assert.equal(start.status.nextBlock.curve.spot.reserve, 0n);
  assert.equal(start.status.curve.reverseHalfLife, 60);
  assert.equal(start.status.curve.spot.burnFraction, 0n);
  assert.ok(!('reverseFraction' in start.status.curve));
  const purchase = { ...spot, amount: 32001n };
  const { text } = await prepare(wallet, address, purchase);
  await start.broadcast(readAnswer(signRequest(text, key), text));
  step();
  let view = await wallet.sync(), moved = 0;
  assert.equal(view.status.curve.spot.reserve, purchase.amount);
  const holdings = (await view.account(address)).stash;
  for (let i = 0; i < 4; i++) {
    const { curve, nextBlock, buyback, hashes } = view.status;
    assert.equal(buyback, 0n);
    const decrease = curve.spot.reserve - nextBlock.curve.spot.reserve;
    if (decrease > 0n) {
      moved++;
      if (moved === 1) assert.equal(decrease, 16000n);
    }
    step();
    view = await wallet.sync();
    assert.deepEqual(view.status.curve.spot, nextBlock.curve.spot);
    assert.equal(view.status.curve.spot.supply, curve.spot.supply);
    assert.equal((await view.account(address)).stash, holdings);
    assert.equal(view.status.hashes.burned, hashes.burned + decrease);
    const fraction = view.status.curve.spot.burnFraction;
    assert.ok(fraction >= 0n && fraction < (1n << 128n));
    if (moved === 1) assert.equal(fraction, 1n << 127n);
  }
  assert.ok(moved >= 2);
});

test('transfer review and preflight enforce the signed last block and show it in both parties’ activity', async t => {
  const chain = new Chain({ params: getCurveParams() });
  const api = new ApiServer({ chain });
  const port = await api.listen();
  t.after(async () => { await api.close(); chain.close(); });
  const wallet = new LightWallet({ origins: ['http://127.0.0.1:' + port], params: CURVE_NETWORK, cache: false });
  const step = () => chain.addBlock(mineBlock(chain, { minerId: Buffer.from(key.id, 'hex'), time: chain.tip.time + 60 }));
  for (let i = 0; i < 4; i++) step();
  const recipient = encodeAddress(other.id);
  const payment = height => draftPayment('transfer', recipient, '100', '', String(height));
  const last = () => chain.tip.height + 1;
  await assert.rejects(prepare(wallet, address, payment(chain.tip.height)), /expir/i);
  const delayed = await prepare(wallet, address, payment(last()));
  step();
  await assert.rejects(async () => validate(delayed.request, await signingContext(wallet, address, delayed.request.tx)), /expir/i);
  assert.equal(chain.mempool.length, 0);
  for (const storageFee of [172000n, undefined]) {
    const expiry = last();
    const { request, text } = await prepare(wallet, address, payment(expiry));
    assert.equal(request.tx.storageFee, storageFee);
    const ctx = await signingContext(wallet, address, request.tx);
    validate(request, ctx);
    const { id } = await ctx.snapshot.broadcast(readAnswer(signRequest(text, key), text));
    step();
    const after = await wallet.sync();
    for (const who of [address, recipient]) {
      const { items } = await after.api('activity/' + who);
      const entry = items.find(item => item.id === id);
      assert.equal(entry.height, expiry);
      assert.equal(entry.tx.expiry, expiry);
      assert.equal(entry.tx.storageFee, storageFee);
      assert.ok(transferLabel(entry.tx, who).endsWith(' · Valid through block ' + expiry));
    }
  }
});

test('both parties verify storage in receipts and the sender can pay both fees from stash', async (t) => {
  const params = getCurveParams();
  const chain = new Chain({ params });
  const api = new ApiServer({ chain });
  const port = await api.listen();
  t.after(async () => { await api.close(); chain.close(); });
  const wallet = new LightWallet({ origins: ['http://127.0.0.1:' + port], params: CURVE_NETWORK, cache: false });
  const step = () => chain.addBlock(mineBlock(chain, { minerId: Buffer.from(key.id, 'hex'), time: chain.tip.time + 60 }));
  async function send(view, sender, fields) {
    const review = await prepare(wallet, encodeAddress(sender.id), fields);
    const { id } = await view.broadcast(readAnswer(signRequest(review.text, sender), review.text));
    return { id, ...review };
  }
  for (let i = 0; i < 4; i++) step();
  const recipient = encodeAddress(other.id);
  const payment = draftPayment('transfer', recipient, '24000', '');
  const before = await wallet.sync();
  const initial = await send(before, key, payment);
  const { id } = initial;
  assert.deepEqual(initial.storage, { bytes: 43, rate: 4000n, fee: 172000n });
  assert.equal(initial.request.tx.storageFee, 172000n);
  assert.equal(initial.request.tx.fee, 257n);
  async function checkHistory(view, status) {
    for (const user of [recipient, address]) {
      const { items } = await view.api('activity/' + user);
      const entry = items.find((item) => item.id === id);
      assert.equal(entry.status, status);
      assert.equal(entry.tx.type, 'transfer');
      assert.equal(entry.tx.amount, payment.amount);
      assert.equal(entry.tx.storageFee, 172000n);
      assert.equal(transferLabel(entry.tx, user), '2.4 × 10⁻¹⁴ EH ' +
        (user === address ? 'to ' + recipient : 'from ' + address) + ' · No expiry');
    }
  }
  await checkHistory(before, 'pending');
  assert.equal((await before.account(recipient)).exists, false);
  step();
  const after = await wallet.sync();
  await checkHistory(after, 'confirmed');
  const incoming = await after.account(recipient);
  assert.equal(incoming.hashes, payment.amount);
  assert.equal(incoming.stash, 0n);
  const sendBack = { ...payment, to: key.id, amount: incoming.pending.hashes };
  await assert.rejects(prepare(wallet, recipient, sendBack), /cover the network fee/);
  const { estimate } = await send(after, other, { ...spot, amount: 18000n });
  step();
  const bought = await wallet.sync();
  const buyer = await bought.account(recipient);
  assert.equal(buyer.stash, estimate.immediate);
  sendBack.amount = buyer.pending.hashes;
  await assert.rejects(prepare(wallet, recipient, { ...sendBack, amount: sendBack.amount + 1n }), /Insufficient hashes/);
  const returned = await send(bought, other, sendBack);
  assert.equal(returned.request.tx.storageFee, undefined);
  assert.equal(returned.request.tx.fee, 241n);
  assert.ok(returned.feeSale.stash > 0n);
  assert.equal(returned.feeSale.hashes, returned.request.tx.fee);
  step();
  const spent = await wallet.sync();
  const holder = await spent.account(recipient);
  assert.equal(holder.hashes, 0n);
  assert.equal(holder.stash, buyer.stash - returned.feeSale.stash);
  assert.equal(holder.pending.stash, holder.stash);
  assert.ok(!('rentOwed' in holder.pending) && !('rentPerBlock' in holder));
  await assert.rejects(prepare(wallet, recipient, { ...sendBack, amount: 1n }), /Insufficient hashes/);
  const { request, feeSale } = await send(spent, other, { type: 'setmemo', memo: '6869' });
  assert.equal(request.tx.storageFee, 8000n);
  assert.ok(feeSale.stash > 0n);
  const combined = request.tx.fee + request.tx.storageFee;
  assert.equal(feeSale.hashes, combined);
  assert.deepEqual(feeSale, chargeQuote(holder.pending.curve, combined, holder.pending.stash));
  step();
  const settled = await wallet.sync();
  const sender = await settled.account(recipient);
  assert.equal(sender.memo, '6869');
  assert.equal(sender.stash, holder.pending.stash - feeSale.stash);
  assert.equal(settled.status.curve.spot.supply, spent.status.curve.spot.supply - feeSale.stash);
  for (let i = 0; i < 3; i++) step();
  const asleep = await (await wallet.sync()).account(recipient);
  assert.equal(asleep.hashes, 0n);
  assert.equal(asleep.stash, sender.stash);
  assert.equal(asleep.memo, sender.memo);
});

test('fee estimates preserve each principal and redeem only the shortfall after an explicit swap', () => {
  const book = { reserve: 10000n, supply: 500000n };
  const curve = { ratio: 900000, spot: book, round: null };
  const holder = { hashes: 20n, stash: 100000n };
  for (const type of ['transfer', 'back', 'buyback', 'propose']) {
    const tx = { type, fee: 30n, amount: 15n, backing: 15n };
    assert.deepEqual(estimateFeeSale(holder, curve, tx), chargeQuote(curve, 25n, holder.stash));
    assert.throws(() => estimateFeeSale(holder, curve, { ...tx, amount: 21n, backing: 21n }), /Insufficient hashes/);
  }
  assert.deepEqual(estimateFeeSale(holder, curve, { type: 'setmemo', fee: 21n }), chargeQuote(curve, 1n, holder.stash));
  const sell = { ...spot, side: 'sell', amount: 10000n, fee: 300n };
  const sale = quoteSwap(curve, null, sell);
  assert.ok(sale.immediate < sell.fee - holder.hashes);
  assert.equal(estimateFeeSale(holder, curve, { ...sell, fee: sale.immediate }, sale), null);
  const sold = { reserve: book.reserve - sale.immediate, supply: book.supply - sell.amount };
  assert.deepEqual(estimateFeeSale(holder, curve, sell, sale),
    chargeQuote({ ...curve, spot: sold }, sell.fee - holder.hashes - sale.immediate, holder.stash - sell.amount));
  const buy = { ...spot, amount: 2000n, fee: 150n };
  const buyer = { hashes: buy.amount, stash: 0n };
  const purchase = quoteSwap(curve, null, buy);
  const bought = { reserve: book.reserve + buy.amount, supply: book.supply + purchase.immediate };
  assert.deepEqual(estimateFeeSale(buyer, curve, buy, purchase),
    chargeQuote({ ...curve, spot: bought }, buy.fee, purchase.immediate));
  assert.throws(() => estimateFeeSale(holder, curve, buy, purchase), /Insufficient hashes/);
  assert.deepEqual(book, { reserve: 10000n, supply: 500000n });
});

test('fee estimates during governance use only guaranteed outputs and newly committed inputs', () => {
  const pass = { reserve: 10000n, supply: 500000n };
  const fail = { reserve: 15000n, supply: 500000n };
  const curve = { ratio: 900000, round: { pass, fail } };
  const holder = { hashes: 0n, stash: 100000n };
  const buy = { ...spot, market: 'pass', amount: 500n, fee: 100n };
  const locked = { passHashes: 500n, failHashes: 0n, passStash: 10000n, failStash: 0n };
  const single = quoteSwap(curve, locked, buy);
  assert.equal(single.debit, 0n);
  assert.equal(single.immediate, 0n);
  assert.throws(() => estimateFeeSale({ ...holder, stash: 0n }, curve, buy, single), /cover the network fee/);
  const charged = estimateFeeSale(holder, curve, buy, single);
  const bought = { reserve: pass.reserve + buy.amount, supply: pass.supply + single.minimum };
  const raw = chargeQuote({ ...curve, round: { pass: bought, fail } }, buy.fee, holder.stash);
  assert.ok(raw.failStash > 0n);
  assert.equal(charged.stash, raw.stash - raw.failStash);
  assert.equal(charged.lock.passStash, single.lock.passStash - raw.failStash);
  assert.equal(charged.lock.failStash, 0n);
  const sell = { ...buy, side: 'sell', amount: 11000n };
  const selling = quoteSwap(curve, locked, sell);
  assert.equal(selling.debit, 1000n);
  assert.throws(() => estimateFeeSale({ ...holder, stash: 0n }, curve, sell, selling), /Insufficient available stash/);
  const sold = { reserve: pass.reserve - selling.minimum, supply: pass.supply - sell.amount };
  assert.deepEqual(estimateFeeSale(holder, curve, sell, selling),
    settleCharge(selling.lock, chargeQuote({ ...curve, round: { pass: sold, fail } }, sell.fee, holder.stash - selling.debit)));
  assert.throws(() => estimateFeeSale({ ...holder, stash: selling.debit }, curve, sell, selling), /cover the network fee/);
  const both = { ...sell, market: 'both' };
  const sellingBoth = quoteSwap(curve, locked, both);
  assert.equal(estimateFeeSale(holder, curve, both, sellingBoth), null);
  const covering = quoteSwap(curve, { ...locked, failHashes: 500n }, sell);
  assert.ok(covering.immediate >= sell.fee);
  assert.equal(estimateFeeSale({ hashes: 0n, stash: covering.debit }, curve, sell, covering), null);
  const buyBoth = { ...buy, market: 'both' };
  const buyingBoth = quoteSwap(curve, locked, buyBoth);
  const buyer = { hashes: buyBoth.amount, stash: 0n };
  assert.ok(estimateFeeSale(buyer, curve, buyBoth, buyingBoth).stash > 0n);
  assert.equal(curve.round.pass.reserve, 10000n);
  assert.equal(curve.round.fail.reserve, 15000n);
});

test('projection preserves ordinary balances, contingent credits and the next book until settlement', () => {
  const pass = { reserve: 10000n, supply: 500000n };
  const fail = { reserve: 15000n, supply: 500000n };
  const curve = { ratio: 900000, round: { pass, fail } };
  const status = { curve, nextBlock: { curve } };
  const position = { proposal: 3, passHashes: 0n, failHashes: 0n, passStash: 2000n, failStash: 0n };
  const account = { stash: 3500n, hashes: 0n, exists: true, locked: [position], memo: '61', memoBytes: 1 };
  const { pending } = project(account, status);
  assert.equal(pending.memo, account.memo);
  assert.equal(pending.stash, account.stash);
  assert.deepEqual(pending.locked, account.locked);
  assert.deepEqual(pending.curve.round, { pass, fail });
  assert.throws(() => estimateFeeSale(account, curve, { type: 'setmemo', fee: 40n, storageFee: 60n }), /cover the network fee/);
  const closing = { ...status, nextBlock: { curve: { ratio: curve.ratio, round: null, spot: fail } } };
  const expired = project(account, closing).pending;
  assert.deepEqual(expired.locked, [position]);
  assert.equal(expired.curve.round, null);
  assert.deepEqual(expired.curve.spot, fail);
});

test('only verified growth is chargeable and a changed destination invalidates the signed payment', async t => {
  const chain = new Chain({ params: getCurveParams() });
  const api = new ApiServer({ chain });
  const port = await api.listen();
  t.after(async () => { await api.close(); chain.close(); });
  const wallet = new LightWallet({ origins: ['http://127.0.0.1:' + port], params: CURVE_NETWORK, cache: false });
  const step = (miner = key) => chain.addBlock(mineBlock(chain, { minerId: Buffer.from(miner.id, 'hex'), time: chain.tip.time + 60 }));
  for (let i = 0; i < 4; i++) step();
  const transport = wallet.transport;
  const payment = draftPayment('transfer', encodeAddress(other.id), '1', '');
  const recipient = 'a' + other.id;
  let forge = 'missing';
  wallet.transport = async (...args) => {
    const data = await transport(...args);
    if (args[1] === 'status') data.curve.storage = '123';
    if (data.leaves?.[recipient]) {
      if (forge === 'missing') delete data.leaves[recipient];
      if (forge === 'absent') data.leaves[recipient].value = null;
    }
    return data;
  };
  await assert.rejects(prepare(wallet, address, payment), /proof|leaf/i);
  forge = null;
  const fresh = await prepare(wallet, address, payment);
  assert.equal(fresh.storage.fee, 172000n);
  const signed = signRequest(fresh.text, key);
  step(other); // The recipient now exists while the sender's nonce and funds are unchanged.
  forge = 'absent';
  await assert.rejects(wallet.signing(address, fresh.request.tx), /proof|leaf/i);
  forge = null;
  const context = await wallet.signing(address, fresh.request.tx);
  assert.throws(() => validate(fresh.request, context), /storage fee changed/);
  assert.throws(() => validate(fresh.request, { ...context, account: { ...context.account, recipient: undefined } }), /verified recipient/);
  const existing = await prepare(wallet, address, payment);
  assert.equal(existing.storage.fee, 0n);
  assert.equal(existing.request.tx.storageFee, undefined);
  assert.throws(() => readAnswer(signed, existing.text), /does not match/);
  const self = await prepare(wallet, address, { ...payment, to: key.id });
  assert.equal(self.storage.fee, 0n);
  for (const [text, bytes] of [['猫', 3], ['fire', 1], ['word', 0], ['x', 0], ['', 0], ['hi', 2]]) {
    const memo = memoBytes(text);
    const action = { type: 'setmemo', memo };
    const { storage, request, text: envelope } = await prepare(wallet, address, action);
    assert.equal(storage.bytes, bytes);
    assert.equal(request.tx.storageFee, bytes ? BigInt(bytes) * 4000n : undefined);
    const signedMemo = signRequest(envelope, key);
    const ctx = await wallet.signing(address, request.tx);
    validate(request, ctx);
    const { id } = await ctx.snapshot.broadcast(readAnswer(signedMemo, envelope));
    step();
    const view = await wallet.sync();
    assert.equal((await view.account(address)).memo, memo);
    assert.equal((await view.api('tx/' + id)).tx.storageFee, request.tx.storageFee);
    await assert.rejects(prepare(wallet, address, action), /unchanged/);
  }
  const amount = 4222n; // One storage byte and its signed transaction.
  const grant = await prepare(wallet, address, { ...payment, to: '37'.repeat(20), amount });
  const view = await wallet.sync();
  await view.broadcast(readAnswer(signRequest(grant.text, key), grant.text));
  step();
  const funded = encodeAddress('37'.repeat(20));
  const last = await prepare(wallet, funded, { type: 'setmemo', memo: '01' });
  assert.equal(last.request.tx.storageFee + last.request.tx.fee, amount);
  assert.equal(last.memoAtRisk, true);
});
