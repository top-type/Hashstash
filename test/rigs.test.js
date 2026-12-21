// Synthetic marketplace records only. No keys, saved profiles or live rigs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { btc, matches, perPhDay, plan, quote, request, satoshis, terahashes } from '../deploy/rental.mjs';
import { encodeAddress } from '../src/keys.js';

const address = encodeAddress('hash', Buffer.alloc(20, 1));
const host = 'pool.example.org';
const args = ['--hours', '72', '--host', host, '--address', address, '--max-btc', '0.00090002'];
const terms = request(args);
const rig = {
  id: '42', type: 'sha256ab', minhours: '2', maxhours: '96', status: { status: 'available' },
  hashrate: { advertised: { hash: '600', type: 'th' } },
  price: { type: 'ph', BTC: { enabled: true, price: '0.00050000', hour: '0.00001250' } },
};

test('offline plan derives initial work and explains coverage through settlement and beyond', () => {
  const script = fileURLToPath(new URL('../deploy/rigs.mjs', import.meta.url));
  const text = execFileSync(process.execPath, [script, 'plan'], { encoding: 'utf8' });
  assert.match(text, /72 hours at 578\.7 TH\/s.*50\.00 EH/);
  assert.match(text, /60\.0 seconds/);
  assert.match(text, /30 governance hours/);
  assert.match(text, /replacement hashrate before expiry/);
  assert.match(plan(['--hours', '24', '--th', '600']), /no margin/);
  assert.throws(() => plan(['--hours', '0']), /--hours/);
  assert.throws(() => plan(['--th', 'Infinity']), /--th/);
});

test('paid requests require explicit hours, destination, payout and a whole-satoshi cap', () => {
  assert.equal(terms.port, '3333');
  assert.equal(terms.min, 550);
  assert.equal(terms.max, 620);
  assert.equal(terms.cap, 90002n);
  for (let i = 0; i < args.length; i += 2) {
    assert.throws(() => request(args.toSpliced(i, 2)), new RegExp(args[i]));
  }
  for (const invalid of ['0', '0.000000001', '1e-8', 'Infinity']) {
    assert.throws(() => request([...args.slice(0, -1), invalid]), /--max-btc/);
  }
  for (const invalid of [['--port', '65536'], ['--max-btc', '1'], ['--profile', '0'], ['not-a-rig'], ['1', '2']]) {
    assert.throws(() => request([...args, ...invalid]));
  }
  assert.throws(() => request(args.with(1, '24.5')), /--hours/);
  assert.throws(() => request(args.with(3, '127.0.0.1')), /--host/);
  assert.throws(() => request(args.with(3, host + ':3333')), /--host/);
  assert.throws(() => request(args.with(5, address + 'a')));
});

test('explicit profile selection still requires the correct algorithm and a single matching payout pool', () => {
  const selected = request([...args, '--profile', '8']);
  const pool = { host, port: 3333, user: address + '.rental' };
  const profile = { id: 8, algo: { name: 'sha256ab' }, pools: [pool] };
  const ok = (p) => matches(p, rig.type, selected);
  assert.equal(ok(profile), true);
  assert.equal(ok({ ...profile, id: 9 }), false);
  assert.equal(ok({ ...profile, algo: { name: 'sha256' } }), false);
  assert.equal(ok({ ...profile, pools: [pool, pool] }), false);
  for (const change of [{ user: address + 'x' }, { port: '3334' }, { host: 'other.example.org' }]) {
    assert.equal(ok({ ...profile, pools: [{ ...pool, ...change }] }), false);
  }
});

test('cost ceiling includes the raised unit price and rounds the entire order up to satoshis', () => {
  // 0.6 PH/s × 3 days × 50,001 satoshis per PH/day = 90,001.8 satoshis.
  const result = quote(rig, 42, terms);
  assert.deepEqual(result.rate, { type: 'ph', price: 0.00050001 });
  assert.equal(result.maximum, 90002n);
  assert.equal(btc(result.maximum), '0.00090002');
  assert.equal(satoshis(1e-8), 1n);
  assert.equal(satoshis('0.00090002001', true), 90003n);
  for (const cap of [90000n, 90001n]) assert.throws(() => quote(rig, 42, { ...terms, cap }), /over --max-btc/);
  const copy = structuredClone(rig);
  copy.hashrate.advertised = { hash: 0.6, unit: 'PH' };
  copy.price.BTC.price = '0.000500000017';
  assert.deepEqual(quote(copy, 42, terms), result);
  copy.price.BTC.hour = '0.00001251';
  assert.throws(() => quote(copy, 42, terms), /over --max-btc/);
});

test('list and reservation convert raw H/s, TH/s and PH/s consistently', () => {
  const copy = structuredClone(rig);
  copy.hashrate.advertised = { hash: 600_000_000_000_000, type: 'hash' };
  assert.equal(terahashes(copy.hashrate.advertised), 600);
  assert.deepEqual(quote(copy, 42, terms), quote(rig, 42, terms));
  copy.price.type = 'th';
  copy.price.BTC.price = '0.00000050';
  assert.equal(perPhDay(copy.price), perPhDay(rig.price));
  // A full tick per TH/day is a much bigger increase than one per PH/day.
  assert.throws(() => quote(copy, 42, terms), /0.00091800 BTC/);
});

test('reject changed rig, unsupported units, unavailable hours and malformed pricing', () => {
  for (const changed of [{ id: 99 }, { type: 'other' }, { maxhours: '71' }, { status: { status: 'busy' } }]) {
    assert.throws(() => quote({ ...rig, ...changed }, 42, terms));
  }
  const copy = structuredClone(rig);
  copy.price.type = 'unknown';
  assert.throws(() => quote(copy, 42, terms), /unit/);
  copy.price.type = 'ph';
  copy.price.BTC.price = 0;
  assert.throws(() => quote(copy, 42, terms), /price/);
});
