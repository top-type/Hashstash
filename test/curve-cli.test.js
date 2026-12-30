import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { audit } from '../src/consensus.js';
import { decodeAddress, encodeAddress } from '../src/keys.js';
import { mineBlock } from '../src/mining.js';
import { startNode } from '../src/node.js';
import { getCurveParams } from '../src/params.js';
import { verifyBalanceProof } from '../src/proof.js';
import { decodeTotals } from '../src/statetree.js';
import { exa } from '../src/util.js';
import { effectivePremium, quote } from '../web/lib/curve.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const exec = promisify(execFile);
const run = async (cwd, ...args) => (await exec(process.execPath, [cli, ...args], { cwd, timeout: 20000 })).stdout;
function temp(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-local-curve-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

test('curve command profile isolates local wallets, listeners, clients and governance grammar', async (t) => {
  const cwd = temp(t);
  const local = (...args) => run(cwd, '--curve', ...args);
  const help = await local('help');
  assert.match(help, /18442/);
  assert.match(help, /--no-peers/);
  assert.match(help, /--no-stratum/);
  assert.doesNotMatch(help, /--full-index/);
  await assert.rejects(local('node', '--full-index'), /no option --full-index/);
  await assert.rejects(local('node', '--no-peers', '--peer', '127.0.0.1:18443'), /choose --no-peers/);
  assert.match(help, /send ADDRESS EH \[--expiry HEIGHT\]/);
  assert.match(await run(cwd, '--launch', 'help'), /send ADDRESS EH \[--expiry HEIGHT\]/);
  assert.match(await run(cwd, 'help'), /send ADDRESS EH \[--expiry HEIGHT\]/);
  await assert.rejects(local('buyback', '1', '--expiry', '100'), /no option --expiry/);
  await assert.rejects(local('propose', '--expiry', '100'), /no option --expiry/);
  await assert.rejects(local('setmemo', '--clear', '--expiry', '100'), /no option --expiry/);
  assert.match(help, /--storage HASHES/);
  assert.doesNotMatch(help, /send ADDRESS STASH|--asset stash|\brent\b|--up\b|--halve\b/);
  assert.match(help, /--tx-fee HASHES/);
  assert.match(help, /A stash sale can pay its own fee/);
  assert.match(help, /--min-backing PPM/);
  assert.match(help, /--half-life SECONDS/);
  assert.match(help, /--reverse-half-life SECONDS/);
  assert.match(help, /--lead SECONDS/);
  assert.match(help, /--window SECONDS/);
  assert.doesNotMatch(help, /--raise|--release|--reverse STASH|virtual stash/);
  await assert.rejects(local('send', 'address', '1', '--asset='), /only --asset hashes/);
  await assert.rejects(local('send', 'address', '0'), /amount must be positive/);
  await assert.rejects(run(cwd, 'send', 'address', '1', '--asset', 'stash'), /stash cannot be sent/);
  assert.match(await local('wallet', 'new'), /wallet-curve\.json/);
  assert.equal(fs.existsSync(path.join(cwd, 'wallet.json')), false);
  await assert.rejects(run(cwd, 'buy', '1'), /--min-out/);
  await assert.rejects(run(cwd, 'wallet', 'new', '--wallet', '--curve'), /needs a value/);
  await assert.rejects(run(cwd, 'propose', '--ratio', '1000000'), /999999/);
  await assert.rejects(run(cwd, 'propose', '--storage', '-1'), /whole number of hashes/);
  await assert.rejects(run(cwd, 'propose', '--tx-fee', '-1'), /whole number of hashes/);
  await assert.rejects(run(cwd, 'setmemo', '--max-storage-fee', '0'), /usage: setmemo/);
  await assert.rejects(local('node', '--api-host', '0.0.0.0'), /loopback/);
  await assert.rejects(local('node', '--seed', 'example.invalid'), /loopback/);
  await assert.rejects(local('mine', '--host', 'example.invalid'), /loopback/);
  await assert.rejects(local('status', '--api', 'http://example.invalid:18442'), /loopback/);
  await assert.rejects(local('status', '--api-port', '8442'), /separate ports/);
  await assert.rejects(local('bid', '1', 'pass'), /unknown command/);
  await assert.rejects(local('propose', '--price', '1'), /no option/);
  await assert.rejects(local('propose', '--mint', '1'), /no option/);
  await assert.rejects(local('propose', '--up', 'fee'), /no option/);
  await assert.rejects(local('propose', '--halve', 'window'), /no option/);
  await assert.rejects(local('propose', '--release', '7200'), /no option/);
  await assert.rejects(local('propose', '--reverse', '1'), /no option/);
  for (const bad of ['-1', '1.5', '4294967296']) {
    await assert.rejects(local('propose', '--reverse-half-life', bad), /whole number/);
  }
  await assert.rejects(local('propose', '--half-life', '0'), /whole number/);
  await assert.rejects(local('propose', '--tx-fee', '1', '--tx-fee', '2'), /more than once/);
  for (const invalid of ['-1', '1.5', String(1n << 128n)]) {
    await assert.rejects(local('propose', '--storage', invalid), /whole number of hashes/);
    await assert.rejects(local('propose', '--tx-fee', invalid), /whole number of hashes/);
  }
  for (const [flag, bad] of [['miners', '1000001'], ['blocktime', '8192'], ['blocksize', '685'],
    ['lead', '-1'], ['candidates', '0'], ['window', '0'], ['min-backing', '4294967296']]) {
    await assert.rejects(local('propose', '--' + flag, bad), /whole number/);
  }
  await assert.rejects(local('propose', '--ratio', '1000000'), /999999/);
  await assert.rejects(local('sell', '1', '--min-out', '0', '--expiry', '10'), /positive/);
});


test('curve CLI signs one-time storage charges for account creation and memo growth, and sells stash explicitly for hashes', async (t) => {
  const cwd = temp(t);
  const params = getCurveParams();
  const node = await startNode({ params, apiPort: 0, p2pPort: 0, stratumPort: 0 });
  t.after(() => node.close());
  const { chain } = node;
  chain.clock = () => params.genesisTime + 10000;
  const url = 'http://127.0.0.1:' + node.api.port;
  const cli = (...args) => run(cwd, '--curve', '--api', url, ...args);
  const get = async (route) => {
    const response = await fetch(url + route);
    assert.equal(response.status, 200, route);
    return response.json();
  };
  const mine = (minerId = Buffer.alloc(20, 2)) => {
    chain.addBlock(mineBlock(chain, { minerId, time: chain.tip.time + params.targetSpacing }));
    audit(chain.state);
  };
  await cli('wallet', 'new');
  const sender = (await cli('address')).trim();
  const recipient = encodeAddress(params.hrp, Buffer.alloc(20, 1));
  const opening = params.curveStorage * 43n;
  for (let i = 0; i < 4; i++) mine(decodeAddress(params.hrp, sender));
  await cli('buy', exa(40000n), '--min-out', exa(1n), '--expiry', '100');
  mine();
  const before = await get('/account/' + sender);
  const old = { ...chain.pendingState().curve.spot };
  const amount = 1000n;
  // Invalid selectors must never fall back to a hash transfer with the same amount.
  await assert.rejects(cli('send', recipient, exa(amount), '--asset', 'stash'), /stash cannot be sent/);
  await assert.rejects(cli('send', recipient, exa(amount), '--asset', 'stsh'), /only --asset hashes/);
  await assert.rejects(cli('send', recipient, exa(amount), '--fee', exa(300n), '--max-storage-fee', '0'), /43 new bytes.*above the 0 EH limit/);
  // The CLI must authenticate the recipient even with an explicit network fee.
  const proofFor = node.api.proof.bind(node.api);
  node.api.proof = address => proofFor(address === recipient ? sender : address);
  await assert.rejects(cli('send', recipient, exa(amount), '--fee', exa(300n)), /proof is for another address/);
  node.api.proof = proofFor;
  assert.equal(chain.mempool.length, 0);
  const said = await cli('send', recipient, exa(amount), '--memo-text', 'hello');
  assert.ok(said.includes(`sent ${exa(amount)} EH to ${recipient}`));
  assert.ok(said.includes(`storage ${exa(opening)} EH for 43 new bytes`));
  const [tx] = await get('/mempool');
  assert.equal(tx.type, 'transfer');
  assert.equal(tx.to, recipient);
  assert.equal(tx.from, sender);
  assert.equal(tx.amount, amount.toString());
  assert.equal(tx.fee, String(tx.size));
  assert.equal(tx.expiry, undefined);
  assert.equal(tx.storageFee, String(opening));
  assert.equal(tx.size, 241 + 16 + 5);
  assert.equal(tx.memo, Buffer.from('hello').toString('hex'));
  assert.equal((await get('/pending/' + sender)).transactions.length, 1);
  assert.deepEqual((await get('/pending/' + recipient)).transactions, []);
  const outgoing = await get('/account/' + sender);
  const incoming = await get('/account/' + recipient);
  assert.equal(outgoing.pending.stash, before.stash);
  assert.equal(outgoing.pending.hashes, String(BigInt(before.pending.hashes) - amount - BigInt(tx.fee) - opening));
  assert.equal(incoming.exists, false);
  assert.equal(incoming.pending.stash, '0');
  assert.equal(incoming.pending.hashes, tx.amount);
  assert.deepEqual(chain.pendingState().curve.spot, old);
  for (const address of [sender, recipient]) {
    const [item] = (await get('/activity/' + address)).items;
    assert.equal(item.status, 'pending');
    assert.deepEqual(item.tx, tx);
  }
  await assert.rejects(cli('send', recipient, exa(amount)), /pending account change/);
  assert.equal(chain.mempool.length, 1);
  mine();
  assert.deepEqual(chain.state.curve.spot, old);
  assert.deepEqual((await get('/block/latest')).txs, [tx]);
  assert.ok((await cli('block')).includes(`${exa(amount)} EH to ${recipient}, fee ${exa(tx.fee)} EH, storage ${exa(opening)} EH`));
  assert.equal((await get('/block/latest')).rent, undefined);
  assert.equal((await get('/account/' + recipient)).size, 43);
  assert.equal((await get('/tx/' + tx.id)).status, 'confirmed');
  for (const [address, balance] of [[sender, outgoing.pending], [recipient, incoming.pending]]) {
    const [item] = (await get('/activity/' + address)).items;
    assert.equal(item.status, 'confirmed');
    assert.deepEqual(item.tx, tx);
    const proof = verifyBalanceProof(await get('/proof/' + address), params, address);
    assert.equal(proof.stash, BigInt(balance.stash));
    assert.equal(proof.hashes, BigInt(balance.hashes));
  }
  // Leave enough hashes for the exact signed fee. The existing stash is
  // untouched even when the account reaches zero hashes.
  const available = (await get('/account/' + sender)).pending;
  const recipientBefore = (await get('/account/' + recipient)).pending;
  const preFee = { ...chain.pendingState().curve.spot };
  const max = BigInt(available.hashes) - 241n * params.minFee;
  await assert.rejects(cli('send', recipient, exa(max + 1n)), /not enough hashes.*including fees/);
  assert.equal(chain.mempool.length, 0);
  const result = await cli('send', recipient, exa(max), '--asset', 'hashes', '--max-storage-fee', '0');
  assert.match(result, /for 241 bytes/);
  const [queued] = await get('/mempool');
  assert.equal(queued.amount, String(max));
  assert.equal(queued.storageFee, undefined);
  assert.equal(queued.size, 241);
  const pending = (await get('/account/' + sender)).pending;
  assert.equal(pending.stash, available.stash);
  assert.equal(pending.hashes, '0');
  mine();
  assert.deepEqual(chain.state.curve.spot, preFee);
  const received = await get('/account/' + recipient);
  assert.equal(received.hashes, String(BigInt(recipientBefore.hashes) + BigInt(queued.amount)));
  assert.equal(received.stash, '0');
  const idle = await get('/account/' + sender);
  assert.equal(idle.hashes, '0');
  assert.equal(idle.pending.hashes, '0');
  assert.equal(idle.pending.stash, idle.stash);
  assert.equal(idle.rentOwed, undefined);
  mine();
  assert.equal((await get('/account/' + sender)).stash, idle.stash);
  const projected = await get('/status');
  assert.equal(projected.curve.spot.supply, idle.stash);
  assert.equal(projected.nextBlock.curve.spot.supply, idle.stash);
  assert.equal(projected.nextBlock.curve.spot.reserve, String(chain.nextState().curve.spot.reserve));
  assert.doesNotMatch(await cli('balance'), /rent|after rent/);
  await assert.rejects(cli('send', recipient, exa(1n)), /hashes/);
  await assert.rejects(cli('setmemo', '--memo-text', 'é'), /not enough hashes/);
  assert.equal(chain.mempool.length, 0);
  const sell = BigInt(idle.stash) / 2n;
  const { spot, ratio } = chain.nextState().curve;
  const gross = quote(spot, ratio, 'sell', sell);
  await cli('sell', exa(sell), '--min-out', exa(gross), '--expiry', '100');
  const [sale] = await get('/mempool');
  mine();
  const proceeds = gross - BigInt(sale.fee);
  assert.equal((await get('/account/' + sender)).hashes, String(proceeds));
  const afterSale = chain.nextState().curve;
  await cli('setmemo', '--memo-text', 'é', '--fee', exa(300n));
  assert.equal((await get('/mempool'))[0].storageFee, String(2n * params.curveStorage));
  await assert.rejects(cli('setmemo', '--memo-text', 'abc'), /pending update/);
  const afterMemo = (await get('/account/' + sender)).pending;
  assert.equal(BigInt(afterMemo.stash), BigInt(idle.stash) - sell);
  assert.equal(BigInt(afterMemo.hashes), proceeds - 300n - 2n * params.curveStorage);
  assert.deepEqual(chain.nextState().curve, afterSale);
  mine();
  const verified = verifyBalanceProof(await get('/proof/' + sender), params, sender);
  assert.equal(verified.stash, BigInt(afterMemo.stash));
  assert.equal(verified.hashes, BigInt(afterMemo.hashes));
  assert.equal(verified.memo, Buffer.from('é').toString('hex'));
  assert.equal(verified.size, 45);
  assert.equal(verified.curve.storage, params.curveStorage);
  for (const [memo, growth] of [['ab', 0n], ['abc', 1n], ['z', 0n], ['', 0n]]) {
    const cap = exa(growth * params.curveStorage);
    await cli('setmemo', ...(memo ? ['--memo-text', memo] : ['--clear']), '--max-storage-fee', cap);
    const [change] = await get('/mempool');
    assert.equal(change.storageFee, growth ? String(growth * params.curveStorage) : undefined);
    assert.equal(change.fee, String(change.size));
    mine();
    const updated = await get('/account/' + sender);
    assert.equal(updated.size, 43 + memo.length);
    assert.equal(updated.memo, memo ? Buffer.from(memo).toString('hex') : null);
  }
  assert.deepEqual((await get('/activity/' + recipient)).items.map(item => item.id), [queued.id, tx.id]);
});

test('curve CLI guards a high proven rate even if status understates it and accepts an explicit cap', async (t) => {
  const cwd = temp(t);
  const storage = 10n * getCurveParams().curveStorage + 1n;
  const params = getCurveParams({ curveStorage: storage });
  const node = await startNode({ params, apiPort: 0, p2pPort: 0, stratumPort: 0 });
  t.after(() => node.close());
  const { chain } = node;
  chain.clock = () => params.genesisTime + 10000;
  const cli = (...args) => run(cwd, '--curve', '--api', 'http://127.0.0.1:' + node.api.port, ...args);
  await cli('wallet', 'new');
  const minerId = decodeAddress(params.hrp, (await cli('address')).trim());
  chain.addBlock(mineBlock(chain, { minerId, time: chain.tip.time + params.targetSpacing }));
  const status = node.api.status.bind(node.api);
  node.api.status = () => {
    const view = status();
    view.curve.storage = 0n;
    return view;
  };
  const memo = ['setmemo', '--memo-text', 'A'];
  await assert.rejects(cli(...memo), /above the .* limit.*--max-storage-fee/);
  assert.equal(chain.mempool.length, 0);
  await cli(...memo, '--max-storage-fee', exa(storage));
  assert.equal(chain.mempool[0].tx.storageFee, storage);
});

async function curveFixture(t, options = {}) {
  const cwd = temp(t);
  // All fees to the miner, so the only additions to the pool come from
  // explicit payments. A regular interval after startup is one half-life.
  const params = getCurveParams({ curveHalfLife: 60, curveMiners: 1000000, ...options });
  const node = await startNode({ params, apiPort: 0, p2pPort: 0, stratumPort: 0 });
  t.after(() => node.close());
  const { chain } = node;
  chain.clock = () => params.genesisTime + 10000;
  const url = 'http://127.0.0.1:' + node.api.port;
  const cli = (...args) => run(cwd, '--curve', '--api', url, ...args);
  const get = async path => (await fetch(url + path)).json();
  await cli('wallet', 'new');
  const sender = (await cli('address')).trim();
  const minerId = decodeAddress(params.hrp, sender);
  const next = () => {
    chain.addBlock(mineBlock(chain, { minerId, time: chain.tip.time + params.targetSpacing }));
    audit(chain.state);
  };
  for (let i = 0; i < 12; i++) next();
  return { cli, next, get, sender, params, api: node.api };
}

test('curve send uses an optional inclusive transfer deadline with and without an account opening charge', async t => {
  const { cli, next, get, params, api } = await curveFixture(t);
  const to = encodeAddress(params.hrp, Buffer.alloc(20, 8));
  const send = (...args) => cli('send', to, exa(100n), ...args);
  const { height } = await get('/status');
  for (const value of ['0', '-1', '1.5', '9007199254740992', '']) {
    await assert.rejects(send('--expiry', value), /--expiry requires a whole number/);
  }
  await assert.rejects(send('--expiry', String(height), '--fee', exa(300n)), /transfer has already expired/);
  assert.deepEqual(await get('/mempool'), []);
  for (const offset of [1, 2]) {
    const expiry = height + offset;
    const valid = 'valid through block ' + expiry;
    const message = await send('--expiry', String(expiry));
    assert.ok(message.includes(valid));
    const [tx] = await get('/mempool');
    assert.equal(tx.expiry, expiry);
    assert.equal(tx.storageFee, offset === 1 ? String(params.curveStorage * 43n) : undefined);
    assert.equal(tx.size, 241 + 8 + (offset === 1 ? 16 : 0));
    assert.equal(tx.fee, String(BigInt(tx.size) * params.minFee));
    next();
    const block = await get('/block/latest');
    assert.equal(block.height, expiry);
    assert.equal(block.txs[0].expiry, expiry);
    assert.ok((await cli('block')).includes(valid));
    await assert.rejects(send('--expiry', String(expiry)), /transfer has already expired/);
  }
  assert.equal((await get('/account/' + to)).hashes, '200');
  assert.doesNotMatch(await send(), /valid through/);
  const [plain] = await get('/mempool');
  assert.equal(plain.expiry, undefined);
  assert.equal(plain.size, 241);
  next();
  assert.doesNotMatch(await cli('block'), /valid through/);

  // The last allowed block arrives after /status but before the sender
  // proof. The retry must recheck expiry even when the fee is explicit.
  const deadline = (await get('/status')).height + 1;
  const prove = api.proof.bind(api);
  t.mock.method(api, 'proof', address => {
    next();
    return prove(address);
  }, { times: 1 });
  await assert.rejects(send('--expiry', String(deadline), '--fee', exa(300n)), /transfer has already expired/);
  assert.deepEqual(await get('/mempool'), []);
});

test('curve API proves a single paused pool, then halves its remaining balance each active interval', async (t) => {
  const { cli, next, get, sender, params } = await curveFixture(t);
  await cli('buyback', exa(6000n));
  next();
  next();
  const idle = await get('/status');
  assert.equal(idle.buyback, '6000');
  assert.equal(idle.curve.spot.reserve, '0');
  assert.match(await cli('status'), /pause while stash supply is zero/);
  await cli('buy', exa(20000n), '--min-out', exa(1n), '--expiry', '100');
  next();
  const active = await get('/status');
  assert.equal(active.curve.halfLife, 60);
  assert.equal(active.curve.reverseHalfLife, 0);
  assert.equal(active.buyback, '6000');
  assert.equal(active.curve.spot.reserve, '20000');
  assert.equal(active.nextBlock.curve.spot.reserve, '23000');
  await cli('buyback', exa(900n));
  next();
  const partial = await get('/status');
  assert.equal(partial.buyback, '3900');
  assert.equal(partial.curve.spot.reserve, '23000');
  assert.equal(partial.curve.spot.supply, active.curve.spot.supply);
  assert.equal(partial.nextBlock.curve.spot.reserve, '24950');
  const proof = await get('/proof/' + sender);
  const proven = verifyBalanceProof(proof, params, sender);
  assert.equal(decodeTotals(Buffer.from(proof.totals.value, 'hex')).buyback, BigInt(partial.buyback));
  assert.equal(proven.curve.halfLife, 60);
  assert.equal(proven.curve.spot.reserve, 23000n);
  assert.equal((await get('/stateproof?keys=g')).leaves.g.schedule, undefined);
  const status = await cli('status');
  assert.ok(status.includes(exa(3900n) + ' EH in the pool, half-life 1 minute'));
  next();
  const decayed = await get('/status');
  assert.equal(decayed.curve.spot.reserve, '24950');
  assert.equal(decayed.buyback, '1950');
  assert.equal(decayed.curve.spot.supply, active.curve.spot.supply);
});

test('reserve burns halve backing without changing stash balances or supply', async (t) => {
  const { cli, next, get, sender, params } = await curveFixture(t, { curveReverseHalfLife: 60 });
  await cli('buy', exa(20000n), '--min-out', exa(1n), '--expiry', '100');
  next();
  const start = await get('/status');
  assert.equal(start.buyback, '0');
  assert.equal(start.hashes.burned, '0');
  assert.equal(start.curve.spot.reserve, '20000');
  assert.equal(start.curve.reverseHalfLife, 60);
  assert.equal(start.curve.reverseFraction, undefined);
  assert.equal(start.nextBlock.curve.spot.reserve, '10000');
  assert.match(await cli('status'), /reverse +reserve burn half-life 1 minute/);
  for (let i = 0; i < 3; i++) next();
  const active = await get('/status');
  assert.equal(active.curve.spot.reserve, '2500');
  assert.equal(active.hashes.burned, '17500');
  assert.equal(active.buyback, '0');
  assert.equal(BigInt(active.curve.spot.reserve) + BigInt(active.hashes.burned), 20000n);
  assert.equal(active.curve.spot.supply, start.curve.spot.supply);
  assert.equal((await get('/account/' + sender)).stash, start.curve.spot.supply);
  const proof = verifyBalanceProof(await get('/proof/' + sender), params, sender);
  assert.equal(proof.curve.reverseHalfLife, 60);
  assert.equal(proof.curve.spot.burnFraction, 0n);
});

test('a payment plus burn fits the smallest block, and candidate IDs are committed in ascending order', async (t) => {
  const { cli, next, get, sender, params } = await curveFixture(t, { maxBlockBytes: 686 });
  await cli('buy', exa(20000n), '--min-out', exa(1n), '--expiry', '100');
  next();
  const initial = await get('/status');
  assert.equal(initial.nextBlock.maxTxBytes, 283);
  assert.equal(initial.governance.leadSeconds, 21600);
  assert.equal(initial.governance.windowSeconds, 86400);
  assert.equal(initial.curve.spot.anchorH, undefined);
  assert.equal(initial.curve.spot.anchorS, undefined);
  const payment = ['--pay', sender + ':' + exa(10n), '--burn', exa(3n), '--backing', exa(1000n)];
  await assert.rejects(cli('propose', ...payment, '--raise', exa(10n)), /add up to/);
  await assert.rejects(cli('propose', '--backing', exa(1000n), '--window', '179'), /window/i);
  await assert.rejects(cli('propose', '--backing', exa(1000n), '--blocktime', '61', '--window', '182'), /window/i);
  const submitted = await cli('propose', ...payment);
  assert.ok(submitted.includes(exa(13n) + ' EH from the reserve'));
  const [tx] = await get('/mempool');
  assert.equal(tx.size, 276);
  assert.equal(tx.raise, '13');
  next();
  assert.equal((await get('/proposal/1')).raise, '13');
  assert.ok((await cli('block')).includes(exa(13n) + ' EH requested from reserve'));
  await cli('propose', '--backing', exa(2000n), '--burn', exa(7n), '--raise', exa(7n));
  next();
  const proof = await get('/proof/' + sender);
  verifyBalanceProof(proof, params, sender);
  const totals = decodeTotals(Buffer.from(proof.totals.value, 'hex'));
  assert.deepEqual(totals.candidateIds, [1, 2]);
  assert.equal(totals.lead.id, 2);
  const page = await get('/stateproof?keys=g,c1,c2');
  assert.equal(page.candidateIds, undefined);
  assert.equal(page.leaves.g.value, proof.totals.value);
  assert.deepEqual((await get('/proposals?status=competing')).map(p => p.id), [2, 1]);
});

test('local CLI and HTTP exercise spot, proposal, conditional swaps, proofs and decision history', async (t) => {
  const cwd = temp(t);
  // Shorten the decision window while retaining the local genesis and fee settings.
  const params = getCurveParams({ curveLead: 180, curveWindow: 600 });
  const node = await startNode({ params, apiPort: 0, p2pPort: 0, stratumPort: 0 });
  t.after(() => node.close());
  const { chain } = node;
  chain.clock = () => params.genesisTime + 10000;
  const url = 'http://127.0.0.1:' + node.api.port;
  const cli = (...args) => run(cwd, '--curve', '--api', url, ...args);
  const get = async (route) => {
    const response = await fetch(url + route);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body;
  };
  const initial = await get('/status');
  assert.equal(initial.curve, null);
  assert.equal(initial.nextBlock.curve, null);
  assert.equal(initial.governance.leadSeconds, params.curveLead);
  assert.equal(initial.governance.windowSeconds, params.curveWindow);
  assert.equal(initial.governance.leadPeriod, undefined);
  assert.equal(initial.governance.decisionWindow, undefined);
  assert.equal(initial.governance.stabilityWindow, undefined);
  assert.equal(initial.steps, undefined);
  assert.equal(initial.minimums.feePerByte, String(params.minFee));
  assert.equal(initial.minimums.backing, String(BigInt(initial.nextBlock.reward) * BigInt(params.curveBacking) / 1000000n));
  assert.equal(initial.rent, undefined);
  assert.equal(initial.nextBlock.stash, undefined);
  for (const name of ['stash', 'stashPerDay', 'stashPerSecond', 'pendingStash']) assert.equal(initial[name], undefined);
  const genesis = await cli('status');
  assert.match(genesis, /waiting for the first block/);
  assert.match(genesis, /0 EH in the pool, half-life 6 hours/);
  assert.match(genesis, /reverse +off/);
  await assert.rejects(cli('buy', '1', '--min-out', '1', '--expiry', '100'), /trading starts after the first block/);
  const page = await fetch(url + '/');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  const light = await page.text();
  assert.ok(light.includes('connect-src ' + url));
  assert.equal(await (await fetch(url + '/curve.html')).text(), light);
  assert.equal(await (await fetch(url + '/light.html')).text(), light);
  const cold = await (await fetch(url + '/signer.html')).text();
  assert.equal(await (await fetch(url + '/cold.html')).text(), cold);
  assert.equal(await (await fetch(url + '/curve-signer.html')).text(), cold);
  assert.ok(cold.includes('Local curve signer'));
  assert.ok(!cold.includes('connect-src ' + url));
  assert.equal(await (await fetch(url + '/curve-cold.html')).text(), cold);
  assert.equal((await fetch(url + '/lib/hashstash.js')).status, 404);
  await cli('wallet', 'new');
  const address = (await cli('address')).trim();
  const minerId = decodeAddress(params.hrp, address);
  const next = () => {
    const time = params.genesisTime + (chain.tip.height + 2) * params.targetSpacing;
    chain.addBlock(mineBlock(chain, { minerId, time }));
    audit(chain.state);
  };
  next();
  assert.match(await cli('status'), /900000 ppm/);
  assert.equal((await fetch(url + '/stateproof?keys=g,p,r')).status, 400);
  assert.equal((await fetch(url + '/stateproof?keys=g,p')).status, 200);
  assert.equal((await get('/proof/' + address)).order.value, null);
  const limit = ['--min-out', exa(1n), '--expiry', '100'];
  assert.match(await cli('buy', exa(10000n), ...limit), /spot buy/);
  next();
  const spot = (await get('/block/latest')).txs[0];
  assert.equal(spot.type, 'swap');
  assert.equal(spot.market, 'spot');
  assert.equal(spot.fee, String(spot.size));
  assert.match(await cli('block'), /spot buy .+ minimum .+ expiry 100, fee/);
  assert.equal(spot.amount, '10000');
  assert.equal(spot.minOut, '1');
  assert.equal(spot.expiry, 100);
  assert.equal(Object.hasOwn(spot, 'proposal'), false);
  const stash = BigInt((await get('/account/' + address)).stash);
  assert.equal((await get('/status')).curve.spot.supply, String(stash));
  assert.match(await cli('swap', 'sell', exa(stash / 10n), ...limit), /spot sell/);
  next();
  const submission = await cli('propose', '--backing', exa(2000n), '--pay', address + ':' + exa(100n),
    '--ratio', '880000', '--adjustment', '3600',
    '--half-life', '7200', '--premium', '1250', '--reverse-half-life', '14400', '--storage', '0',
    '--tx-fee', '3', '--min-backing', '0', '--lead', '120', '--window', '300',
    '--miners', '725000', '--blocktime', '61', '--blocksize', '65536', '--candidates', '15');
  assert.match(submission, /curve proposal/);
  assert.match(submission, /minimum network fee 3 hashes per transaction byte/);
  assert.match(submission, /minimum backing 0 ppm of reward/);
  next();
  const policy = { ratio: 880000, adjustment: 3600, halfLife: 7200, premium: 1250, reverseHalfLife: 14400, storage: '0',
    fee: '3', backing: 0, lead: 120, window: 300, miners: 725000, blocktime: 61, blocksize: 65536, candidates: 15 };
  const proposed = (await get('/block/latest')).txs[0];
  assert.deepEqual(proposed.policy, policy);
  assert.equal(proposed.mint, undefined);
  assert.equal(proposed.steps, undefined);
  assert.equal(proposed.fee, String(proposed.size)); // New rate takes effect only on approval.
  assert.equal(proposed.backing, '2000');
  assert.match(await cli('back', '1', '--hashes', exa(200n)), /backed proposal/);
  while (!chain.state.active && chain.tip.height < 12) next();
  const proposal = await get('/proposal/1');
  assert.equal(proposal.status, 'open');
  assert.deepEqual(proposal.policy, policy);
  assert.equal(proposal.backing, '2200');
  assert.deepEqual(proposal.instruction.pay, [{ to: address, amount: '100' }]);
  assert.equal(proposal.curve.ahead, 0);
  assert.equal(proposal.leader, 'fail');
  assert.equal(proposal.leaderAt, undefined);
  assert.equal(proposal.leaderSince, undefined);
  assert.equal(proposal.curve.duration, 600);
  assert.equal(proposal.nextMarket, 'conditional');
  assert.equal(proposal.effectivePremium, 2500);
  assert.equal(proposal.instruction.policy, undefined);
  assert.equal(proposal.instruction.steps, undefined);
  for (const name of ['mint', 'mintAuction', 'nonmintAuction', 'price', 'buyback', 'baseMint', 'bids', 'offers']) {
    assert.equal(proposal[name], undefined);
  }
  const status = await cli('status');
  assert.doesNotMatch(status, /at decision opening|stash in existence|pending|schedule|undefined/);
  assert.match(status, /committed.+900000 ppm/);
  assert.match(status, /2500 ppm at 90% reserve ratio, 2500 ppm effective now/);
  assert.match(status, /next prices.+before other trades/);
  assert.match(status, /storage +4000 hashes per new account byte/);
  assert.match(status, /in the pool, half-life 6 hours/);
  assert.match(await cli('proposals'), /buyback half-life 7200 seconds/);
  assert.match(await cli('proposals'), /reserve burn half-life 14400 seconds/);
  assert.doesNotMatch(status, /\brent\b/);
  assert.match(await cli('proposals'), /storage 0 hashes per new byte/);
  assert.match(await cli('proposals'), /maximum block size 65536 bytes/);
  assert.match(status, /pass  reserve .+ stash, .+ EH per stash/);
  assert.match(status, /fail  reserve .+ stash, .+ EH per stash/);
  assert.match(await cli('proposals'), /880000 ppm/);
  await assert.rejects(cli('buy', exa(100n), ...limit), /conditional/);
  const market = ['--proposal', '1', '--market'];
  await cli('buy', exa(7000n), ...limit, ...market, 'pass');
  next();
  const order = (await get('/block/latest')).txs[0];
  assert.equal(order.key, proposal.key);
  assert.equal(order.proposal, 1);
  const proof = await get('/proof/' + address);
  const checked = verifyBalanceProof(proof, params, address);
  assert.equal(checked.steps, undefined);
  assert.equal(checked.curve.fee, 1n);
  assert.ok(checked.order.passStash > 0n);
  const credits = { passHashes: 0n, passStash: checked.order.passStash, failHashes: 7000n, failStash: 0n };
  assert.deepEqual(checked.order, credits);
  const account = await get('/account/' + address);
  assert.deepEqual(account.locked, [{ proposal: 1, passHashes: '0', passStash: String(credits.passStash), failHashes: '7000', failStash: '0' }]);
  assert.match(await cli('balance'), /extra available to trade on pass/);
  assert.ok((await cli('proof')).includes('extra available to trade on fail: ' + exa(7000n) + ' EH'));
  const during = await get('/status');
  assert.equal(during.stash, undefined);
  assert.equal(during.curve.spot, undefined);
  assert.equal(during.nextBlock.curve.market, 'conditional');
  assert.equal(during.nextBlock.curve.proposal, 1);
  assert.equal(during.nextBlock.curve.spot, undefined);
  assert.ok(BigInt(during.nextBlock.curve.round.escrow) > BigInt(during.curve.round.escrow));
  assert.notEqual(during.curve.round.pass.supply, during.curve.round.fail.supply);
  assert.equal((await get('/proposal/1')).leader, 'pass');
  // Resell the proceeds on Pass. This should debit only the branch credit.
  const resold = credits.passStash / 10n;
  await cli('sell', exa(resold), ...limit, ...market, 'pass');
  const pending = (await get('/account/' + address)).pending;
  assert.equal(pending.stash, account.stash);
  assert.equal(pending.locked[0].passStash, String(credits.passStash - resold));
  next();
  assert.deepEqual((await get('/account/' + address)).locked, pending.locked);
  await cli('buy', exa(200n), ...limit, ...market, 'fail');
  next();
  await cli('sell', exa(stash / 20n), ...limit, ...market, 'both');
  next();
  // The committed state still has two books, but the next block freezes
  // the winner before accepting swaps. Reusing a conditional order now
  // must fail without silently repricing it as a spot order.
  while (chain.state.active && !chain.nextState().curve.settling && chain.tip.height < 30) next();
  const closing = await get('/status');
  assert.equal(closing.governance.underConsideration, 1);
  assert.ok(closing.curve.round);
  assert.equal(closing.nextBlock.curve.market, 'spot');
  assert.equal(closing.nextBlock.curve.round, null);
  assert.equal(closing.nextBlock.curve.proposal, undefined);
  assert.equal((await get('/proposal/1')).nextMarket, 'spot');
  assert.match(await cli('proposal', '1'), /settles in the next block. Use spot/);
  assert.match(await cli('status'), /proposal 1 closes in this block. Use spot/);
  await assert.rejects(cli('buy', exa(2000n), ...limit, ...market, 'pass'), /next block trades on spot/);
  assert.equal(chain.mempool.length, 0);
  const projected = closing.nextBlock.curve;
  const reserve = BigInt(projected.spot.reserve), supply = BigInt(projected.spot.supply);
  const expected = quote({ reserve, supply }, projected.ratio, 'buy', 2000n);
  await assert.rejects(cli('buy', exa(2000n), '--min-out', exa(expected + 1n), '--expiry', '100'), /signed minimum/);
  await cli('buy', exa(2000n), '--min-out', exa(expected), '--expiry', '100');
  const [spotTx] = await get('/mempool');
  assert.equal(spotTx.market, 'spot');
  assert.equal(spotTx.minOut, String(expected));
  assert.deepEqual((await get('/status')).nextBlock.curve, projected);
  next();
  const closed = await get('/proposal/1');
  assert.equal(closed.status, 'approved');
  assert.equal(closed.result.outcome, 'pass');
  assert.equal(closed.backing, '2200');
  assert.equal(closed.curve.escrow, '100');
  assert.equal(closed.result.paidByInstruction, '100');
  assert.ok(closed.curve.ahead * 2 > closed.curve.duration);
  assert.match(await cli('proposal', '1'), /resolved at block .+, pass settled/);
  assert.match(await cli('proposal', '1'), /decision window 300 seconds/);
  assert.equal(closed.result.steps, undefined);
  assert.ok((await cli('proposals', '--all')).includes('paid ' + exa(100n) + ' EH'));
  const settled = await get('/status');
  assert.equal(settled.curve.target, policy.ratio);
  assert.equal(settled.curve.halfLife, policy.halfLife);
  assert.equal(settled.curve.reverseHalfLife, policy.reverseHalfLife);
  assert.equal(settled.curve.storage, policy.storage);
  assert.equal(settled.steps, undefined);
  for (const name of ['fee', 'backing', 'lead', 'window', 'miners', 'blocktime', 'blocksize', 'candidates']) {
    assert.equal(settled.curve[name], policy[name]);
  }
  assert.equal(settled.minimums.feePerByte, '3');
  assert.equal(settled.minimums.backing, '1');
  assert.deepEqual(settled.feeSplit, { miners: '725000', buyback: '275000' });
  assert.equal(settled.governance.windowSeconds, 300);
  assert.equal(settled.governance.leadSeconds, 120);
  assert.equal(settled.governance.decisionWindow, undefined);
  assert.equal(settled.governance.leadPeriod, undefined);
  assert.equal(settled.governance.maxCandidates, 15);
  assert.equal(settled.nextBlock.blockTime, 61);
  assert.equal(settled.nextBlock.maxBytes, 65536);
  assert.equal(settled.curve.round, null);
  assert.equal(closed.curve.pass.supply, String(supply));
  assert.equal(settled.curve.spot.supply, String(supply + expected));
  assert.equal(settled.curve.spot.reserve, String(reserve + 2000n));
  assert.equal(settled.curve.premium, policy.premium);
  assert.equal(settled.nextBlock.curve.premium, policy.premium);
  assert.ok(settled.nextBlock.curve.ratio < settled.curve.ratio);
  assert.ok(settled.nextBlock.curve.effectivePremium > policy.premium);
  assert.equal(settled.nextBlock.curve.effectivePremium, effectivePremium(policy.premium, settled.nextBlock.curve.ratio));
  const prices = await cli('status');
  assert.match(prices, /reverse +reserve burn half-life 4 hours/);
  assert.match(prices, /lead period 2 minutes, decision window 5 minutes/);
  assert.doesNotMatch(prices, /block times|undefined/);
  assert.ok(prices.includes('1250 ppm at 90% reserve ratio'));
  assert.ok(prices.includes('effective premium ' + Number(settled.nextBlock.curve.effectivePremium.toPrecision(9)) + ' ppm'));
  assert.deepEqual((await get('/account/' + address)).locked, []);
  assert.equal((await get('/proof/' + address)).order.value, null);

  // A rule-only proposal with no price lead settles Fail, preserving policy.
  await cli('propose', '--ratio', '810000', '--tx-fee', '0', '--lead', '0', '--miners', '0', '--reverse-half-life', '0', '--backing', exa(1n));
  const [second] = await get('/mempool');
  assert.equal(second.fee, String(BigInt(second.size) * 3n));
  assert.deepEqual(second.policy, { ratio: 810000, fee: '0', lead: 0, miners: 0, reverseHalfLife: 0 });
  next();
  while (!chain.state.active && chain.tip.height < 40) next();
  const books = (await get('/status')).curve;
  const verified = verifyBalanceProof(await get('/proof/' + address), params, address);
  assert.equal(books.reverseHalfLife, policy.reverseHalfLife); // The proposed switch-off has not taken effect.
  for (const side of ['pass', 'fail']) {
    const fraction = verified.curve.round[side].burnFraction;
    assert.ok(fraction > 0n && fraction < 1n << 128n);
    assert.equal(books.round[side].burnFraction, String(fraction));
  }
  while (!chain.closed.has(2) && chain.tip.height < 45) next();
  const rejected = await get('/proposal/2');
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.result.outcome, 'fail');
  assert.equal(rejected.curve.ahead, 0);
  assert.equal(rejected.raise, '0');
  assert.equal(rejected.mint, undefined);
  const unchanged = await get('/status');
  assert.equal(unchanged.curve.target, policy.ratio);
  assert.equal(unchanged.curve.fee, policy.fee);
  assert.equal(unchanged.curve.lead, policy.lead);
  assert.equal(unchanged.curve.miners, policy.miners);
  assert.equal(unchanged.curve.reverseHalfLife, policy.reverseHalfLife);
  const summary = await cli('proposal', '2');
  assert.match(summary, /proposal 2: rejected/);
  assert.match(summary, /reserve burn off/);
  assert.match(summary, /resolved at block .+, fail settled/);
  await cli('setmemo', '--memo-text', 'free storage', '--max-storage-fee', '0');
  assert.equal((await get('/mempool'))[0].storageFee, undefined);
  next();
  assert.equal((await get('/account/' + address)).memo, Buffer.from('free storage').toString('hex'));
});
