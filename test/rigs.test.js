// Synthetic marketplace records only. No keys, saved profiles or live rigs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { btc, matches, perPhDay, plan, profileEdits, profileRequest, quote, request, satoshis, terahashes } from '../deploy/rental.mjs';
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
  assert.match(text, /6 hours in the lead, followed by a 24-hour decision window/);
  assert.doesNotMatch(text, /NaN|resets the timer/);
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

const backup = '45.76.33.157';
const pair = request([...args, '--backup-host', backup]);
const primaryPool = { id: '1', host, type: rig.type, port: '3333', user: address + '.rental', priority: 0 };
const backupPool = { ...primaryPool, id: '2', host: backup, priority: 1 };
const profile = { id: '8', algo: { name: rig.type }, pools: [primaryPool, backupPool] };

test('profile and rent require an explicit, different public backup on the same port', () => {
  const save = ['--host', host, '--address', address];
  assert.equal(profileRequest([...save, '--backup-host', backup]).backupHost, backup);
  assert.equal(pair.backupHost, backup);
  for (const invalid of [host, host.toUpperCase() + '.', '', '10.1.2.3', '::1', backup + ':3333', 'https://pool.example.org']) {
    assert.throws(() => profileRequest([...save, '--backup-host', invalid]), /--backup-host/);
    assert.throws(() => request([...args, '--backup-host', invalid]), /--backup-host/);
  }
  for (const extra of [['--backup-host'], ['--backup-host', backup, '--backup-host', host], ['--backup-port', '4444']]) {
    assert.throws(() => profileRequest([...save, ...extra]));
    assert.throws(() => request([...args, ...extra]));
  }
});

test('failover quotes require both exact destinations, priorities, market and payout address', () => {
  const ok = (...pools) => matches({ ...profile, pools }, rig.type, pair);
  assert.equal(ok(primaryPool, backupPool), true);
  assert.equal(ok(primaryPool, { ...backupPool, priority: '1' }), true);
  assert.equal(ok(primaryPool, { ...backupPool, priority: undefined }), true);
  assert.equal(ok(primaryPool, { ...backupPool, id: primaryPool.id }), false);
  assert.equal(matches(profile, rig.type, terms), false);
  assert.equal(ok(primaryPool), false);
  assert.equal(ok(backupPool, primaryPool), false);
  assert.equal(ok(primaryPool, backupPool, primaryPool), false);
  assert.equal(matches({ ...profile, algo: { name: 'other' } }, 'other', pair), false);
  for (const change of [
    { host: 'elsewhere.example.org' }, { port: '3334' }, { priority: 2 }, { priority: null },
    { type: 'sha256' }, { type: undefined }, { user: address + 'x' }, { user: null }, { user: ['unknown'] },
  ]) {
    assert.equal(ok({ ...primaryPool, ...change }, backupPool), false);
    assert.equal(ok(primaryPool, { ...backupPool, ...change }), false);
  }
});

test('adding and re-saving a backup leaves other profiles alone and rejects ambiguous edits', () => {
  const single = { ...profile, pools: [primaryPool] };
  const elsewhere = { ...profile, id: '9', pools: [{ ...primaryPool, host: 'another.example.org', id: '3' }] };
  const edit = (profiles, options = pair) => profileEdits(profiles, options).find((p) => p.market === rig.type);
  assert.equal(edit([elsewhere]).profile, undefined);
  assert.equal(edit([elsewhere, single]).profile, single);
  assert.equal(edit([elsewhere, profile]).profile, profile);
  assert.equal(edit([single], terms).profile, single);
  assert.throws(() => edit([profile], terms), /backup/);
  assert.throws(() => edit([single, profile]), /profile/);
  assert.throws(() => edit([profile, { ...elsewhere, pools: [...elsewhere.pools, backupPool] }]), /shared/);
  for (const change of [{ host }, { id: 'bad' }, { type: 'sha256' }, { port: 3334 }, { priority: 0 }]) {
    assert.throws(() => edit([{ ...profile, pools: [primaryPool, { ...backupPool, ...change }] }]), /pool/);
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
