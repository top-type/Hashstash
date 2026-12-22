#!/usr/bin/env node
// Rented hashrate from MiningRigRentals: find rigs, save the server's settings, rent, watch a rental.
//
//   node deploy/rigs.mjs plan [--hours 72] [--th 579]               offline launch and handoff estimates
//   node deploy/rigs.mjs balance
//   node deploy/rigs.mjs list [--min 550] [--max 620] [--hours 72]  rigs free right now, cheapest first (TH/s)
//   node deploy/rigs.mjs profile                                    what is saved for this chain's server, and the address it pays
//   node deploy/rigs.mjs profile --host HOST --address hash1...     save this chain's server as a profile in the account;
//                        [--backup-host HOST] [--port 3333] [--difficulty N] [--name NAME]
//   node deploy/rigs.mjs rent [RIG] --hours N --host HOST --address hash1... --max-btc BTC
//                        [--backup-host HOST] [--port 3333] [--profile ID] [--min 550] [--max 620]
//   node deploy/rigs.mjs watch                                      rentals that are running, and what they deliver
//
// `rent` spends bitcoin from the account's balance, so it is for a person to run: it shows
// the rig, the length, the price and what will be left, and pays only when it runs in a
// terminal and the word RENT is typed there. Run any other way it shows the same and stops.
// Without a rig number it takes the cheapest good rig that is free right now.
//
// The key and secret are read from mining.txt (MRR_API_KEY=..., MRR_API_SECRET=...) or the environment.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  MARKETS, SEARCH, btc, matches, perPhDay, plan, poolHosts, profileEdits,
  profileRequest, quote, request, satoshis, terahashes, validId,
} from './rental.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [command, ...rest] = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 && rest[i + 1] ? rest[i + 1] : fallback;
};

function keys() {
  let text = '';
  const file = path.join(ROOT, 'mining.txt');
  if (fs.existsSync(file)) text = fs.readFileSync(file, 'utf8');
  const read = (name) => process.env[name]?.trim() ?? new RegExp(`${name}\\s*=\\s*(\\S+)`).exec(text)?.[1];
  const key = read('MRR_API_KEY');
  const secret = read('MRR_API_SECRET');
  if (!key || !secret) throw new Error('no MiningRigRentals key: put MRR_API_KEY=... and MRR_API_SECRET=... in mining.txt');
  return { key, secret };
}

let lastNonce = 0;
async function mrr(pathname, { method = 'GET', body } = {}) {
  const { key, secret } = keys();
  const nonce = Math.max(Date.now() * 1000, lastNonce + 1);
  lastNonce = nonce;
  const sign = createHmac('sha1', secret).update(key + nonce + pathname.split('?')[0]).digest('hex');
  const response = await fetch(`https://www.miningrigrentals.com/api/v2${pathname}`, {
    method,
    headers: { 'x-api-key': key, 'x-api-nonce': String(nonce), 'x-api-sign': sign, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await response.json().catch(() => null);
  if (!json?.success) {
    const error = new Error(`MiningRigRentals: ${json?.data?.message ?? JSON.stringify(json)?.slice(0, 300) ?? response.status}`);
    error.refused = json?.success === false; // the market answered, and its answer was no
    throw error;
  }
  return json.data;
}

/** The address of this chain's server, as `deploy.mjs` wrote it down when it made the server. */
function serverIp() {
  const file = path.join(ROOT, 'deploy', 'server.json');
  if (!fs.existsSync(file)) throw new Error('no server yet: deploy/server.json is missing');
  return JSON.parse(fs.readFileSync(file, 'utf8')).ip;
}

function poolUrl(host, port) {
  return `stratum+tcp://${host.includes(':') ? `[${host}]` : host}:${port}`;
}

function showProfile(p) {
  const pools = p.pools.map((pool, i) =>
    `${i ? 'backup ' + i : 'primary'} ${poolUrl(pool.host, pool.port)} as ${pool.user}`);
  return `${p.algo.name}: profile ${p.id} "${p.name}" -> ${pools.join(', ')}`;
}

/**
 * Every rig of `min` to `max` TH/s that is free right now and can be rented for `hours`,
 * cheapest per hash first. `list` shows these and `rent` takes the first good one, so the
 * two can never disagree about which rig is cheapest.
 */
async function freeRigs(min, max, hours) {
  const found = [];
  for (const market of MARKETS) {
    for (let offset = 0; offset < 2000; offset += 100) {
      const page = await mrr(`/rig?type=${market}&count=100&offset=${offset}&hash.min=${min}&hash.max=${max}&hash.type=th`);
      for (const rig of page.records ?? []) {
        const speed = terahashes(rig.hashrate.advertised);
        const price = rig.price?.BTC;
        if (rig.status?.status !== 'available' || !price?.enabled || !(speed >= min && speed <= max)) continue;
        if (Number(rig.minhours) > hours || Number(rig.maxhours) < hours) continue;
        const rate = perPhDay(rig.price);
        if (!Number.isFinite(rate) || rate <= 0) continue;
        found.push({ id: rig.id, market, speed, perPhDay: rate, cost: (rate * speed * hours) / 1000 / 24, rpi: rig.rpi, region: rig.region, minhours: rig.minhours, maxhours: rig.maxhours, name: String(rig.name).slice(0, 40), last: terahashes(rig.hashrate.last_30min) });
      }
      if ((page.records ?? []).length < 100) break;
    }
  }
  return found.sort((a, b) => a.perPhDay - b.perPhDay || Number(b.rpi) - Number(a.rpi));
}

const commands = {
  plan() {
    console.log(plan(rest));
  },

  async balance() {
    const balance = await mrr('/account/balance');
    for (const [coin, b] of Object.entries(balance)) if (Number(b.confirmed) > 0 || Number(b.unconfirmed) > 0) console.log(`${coin}  ${b.confirmed}${Number(b.unconfirmed) > 0 ? ` (+${b.unconfirmed} unconfirmed)` : ''}`);
  },

  async list() {
    const min = Number(flag('min', SEARCH.min));
    const max = Number(flag('max', SEARCH.max));
    const hours = Number(flag('hours', SEARCH.hours));
    const found = await freeRigs(min, max, hours);
    console.log(`free rigs of ${min} to ${max} TH/s that can be rented for ${hours} hours, cheapest per hash first:\n`);
    console.log('rig      market    TH/s   BTC per PH/day   BTC for the rental   score   hours     region       name');
    for (const r of found.slice(0, Number(flag('show', 25)))) {
      console.log(`${String(r.id).padEnd(8)} ${r.market.padEnd(9)} ${r.speed.toFixed(0).padStart(5)}   ${r.perPhDay.toFixed(8).padStart(12)}     ${r.cost.toFixed(8).padStart(12)}       ${String(r.rpi).padStart(5)}   ${`${r.minhours}-${r.maxhours}`.padEnd(8)}  ${String(r.region).padEnd(12)} ${r.name}`);
    }
    console.log(`\n${found.length} in all. A rig's page: https://www.miningrigrentals.com/rigs/<rig>`);
  },

  async profile() {
    const terms = rest.length ? profileRequest(rest) : null;
    const profiles = await mrr('/account/profile');
    if (!Array.isArray(profiles)) throw new Error('cannot read saved profiles');

    // Asked nothing: what is saved for this chain's server, which is where `rent` sends a rig and whom it pays.
    if (!terms) {
      const ip = serverIp();
      const saved = profiles.filter((p) => MARKETS.includes(p.algo?.name) && p.pools?.[0]?.host === ip);
      console.log(saved.length ? saved.map(showProfile).join('\n') : `no saved profile points at ${ip}`);
      return;
    }
    const { port, address, difficulty, name = `hashstash ${terms.host}` } = terms;
    const user = `${address}.rental`;
    const saved = [];
    for (const { market, profile } of profileEdits(profiles, terms)) {
      let profileId = profile?.id;
      if (!profileId) {
        const made = await mrr('/account/profile', { method: 'PUT', body: { name: `${name} (${market})`, algo: market } });
        profileId = made.id ?? made.pid;
      }
      if (!validId(profileId)) throw new Error('missing saved profile ID');
      for (const [priority, host] of poolHosts(terms).entries()) {
        const pool = profile?.pools[priority];
        if (pool) {
          // Adding a backup leaves the primary's password and share difficulty intact.
          if (difficulty || pool.user !== user) {
            await mrr(`/account/pool/${pool.id}`, { method: 'PUT', body: difficulty ? { user, pass: `d=${difficulty}` } : { user } });
          }
          continue;
        }
        // A new backup can inherit a share difficulty, never an arbitrary password.
        const primary = profile?.pools[0]?.pass;
        const pass = difficulty ? `d=${difficulty}` : priority && /^d=\d+$/.test(primary) ? primary : 'x';
        const created = await mrr('/account/pool', {
          method: 'PUT',
          body: {
            type: market, name: `${name}${priority ? ' backup' : ''} (${market})`, host, port: Number(port), user,
            pass, notes: 'hashstash: solo mining, the username is the address that is paid',
          },
        });
        if (!validId(created?.id)) throw new Error('missing saved pool ID');
        await mrr(`/account/profile/${profileId}`, { method: 'PUT', body: { poolid: created.id, priority } });
      }
      // Read back, because a rental pays whoever the profile names, whatever was sent here.
      const read = await mrr(`/account/profile/${profileId}`);
      const now = Array.isArray(read) ? read[0] : read;
      if (!matches(now, market, { ...terms, profile: String(profileId) }) || now.pools.some((p) => p.user !== user)) {
        throw new Error(`check pool order, destinations and payouts in profile ${profileId} before renting`);
      }
      saved.push(showProfile(now));
    }
    console.log(saved.join('\n'));
  },

  async rent() {
    const terms = request(rest);
    const { hours, min, max, host, backupHost, port, address, cap } = terms;

    // Which rig: the one named, or the cheapest per hash of the good ones that are free right now.
    let rigId = terms.rig;
    if (!rigId) {
      const free = (await freeRigs(min, max, hours)).filter((r) => Number(r.rpi) >= 95);
      if (!free.length) throw new Error(`no rig of ${min} to ${max} TH/s with a score of 95 or more is free for ${hours} hours right now. Try again in a while, or widen --min and --max.`);
      rigId = free[0].id;
    }

    const details = async () => {
      const found = await mrr(`/rig/${rigId}`);
      const rig = Array.isArray(found) ? found[0] : found;
      const { maximum, rate } = quote(rig, rigId, terms);
      const speed = terahashes(rig.hashrate.advertised);
      if (!terms.rig && !(speed >= min && speed <= max && Number(rig.rpi) >= 95)) throw new Error('rig no longer matches the search');
      const profile = (await mrr('/account/profile')).find((p) => matches(p, rig.type, terms));
      if (!profile) throw new Error(`expected a ${rig.type} profile with exactly ${poolHosts(terms).map((h) => poolUrl(h, port)).join(' then ')} paying ${address}`);
      const body = { rig: Number(rig.id), length: hours, profile: Number(profile.id), currency: 'BTC', rate };
      return { rig, profile, speed, maximum, body };
    };
    const { rig, profile, speed, maximum, body } = await details();
    const balance = satoshis((await mrr('/account/balance')).BTC?.confirmed ?? 0);
    console.log(`rig       ${rig.id} (${rig.type})`);
    console.log(`speed     ${speed} TH/s advertised, ${terahashes(rig.hashrate.last_30min).toFixed(0)} TH/s over its last 30 minutes`);
    console.log(`length    ${hours} hours`);
    console.log(`rate      up to ${body.rate.price} BTC per ${String(body.rate.type).toUpperCase()}/s per day`);
    console.log(`cost      up to ${btc(maximum)} BTC including rate rounding, budget ${btc(cap)} BTC`);
    console.log(`mines at  ${poolUrl(host, port)} paying ${address} (profile ${profile.id})`);
    if (backupHost) console.log(`backup    ${poolUrl(backupHost, port)} paying ${address}`);
    console.log(`page      https://www.miningrigrentals.com/rigs/${rig.id}`);
    if (maximum > balance) throw new Error('the balance does not cover that');
    console.log(`balance   ${btc(balance)} BTC, at least ${btc(balance - maximum)} BTC left`);

    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      console.log('\nNothing rented. This pays only when you run it yourself in a terminal and type RENT.');
      return;
    }
    const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await prompt.question(`\nType RENT to pay up to ${btc(maximum)} BTC for this rental, anything else to leave it: `);
    prompt.close();
    if (answer.trim() !== 'RENT') {
      console.log('Nothing rented.');
      return;
    }
    // Profile IDs refer to editable account settings. Check them again after the prompt.
    const latest = await details();
    if (latest.speed !== speed || latest.maximum !== maximum || latest.rig.type !== rig.type ||
        JSON.stringify(latest.body) !== JSON.stringify(body)) throw new Error('rental terms changed. Nothing rented.');
    let rental;
    try {
      rental = await mrr('/rental', { method: 'PUT', body });
    } catch (e) {
      if (e.refused) throw new Error(`${e.message}\nNothing rented and nothing paid. Run the command again: it shows the rig and its price as they are now.`);
      throw new Error(`${e.message}\nNo clear answer came back, so the rental may have been made. Look before trying again: node deploy/rigs.mjs watch`);
    }
    console.log(`\nrented: rental ${rental.id}, ${rental.start} to ${rental.end}, paid ${rental.price?.paid ?? '?'} ${rental.price?.currency ?? 'BTC'}`);
    console.log(`rental page  https://www.miningrigrentals.com/rental/${rental.id}`);
    if (rental.price?.currency !== 'BTC' || !rental.price.paid || satoshis(rental.price.paid, true) > maximum) {
      throw new Error('Rental was placed. Unexpected receipt. Check the amount paid before any further action.');
    }
    console.log('The rig connects within a minute or two. Follow it with: node deploy/rigs.mjs watch');
  },

  async watch() {
    const data = await mrr('/rental?type=renter&history=false');
    const rentals = data.rentals ?? [];
    if (!rentals.length) return console.log('no rental is running');
    for (const r of rentals) {
      const advertised = r.hashrate?.advertised ? `${terahashes(r.hashrate.advertised).toFixed(1)} TH/s advertised` : '';
      const average = r.hashrate?.average ? `, ${terahashes(r.hashrate.average).toFixed(1)} TH/s delivered so far` : '';
      console.log(`rental ${r.id}: rig ${r.rig?.id ?? '?'} "${r.rig?.name ?? ''}", ${r.length} h, started ${r.start}, ${advertised}${average}, paid ${r.price?.paid ?? '?'} ${r.price?.currency ?? ''}`);
    }
  },
};

if (!Object.hasOwn(commands, command)) {
  console.log('usage: node deploy/rigs.mjs plan [--hours N] [--th RATE] | balance | list [--min TH] [--max TH] [--hours N] | profile [--host HOST --address ADDR [--backup-host HOST]] | rent [RIG] --hours N --host HOST --address ADDR --max-btc BTC [--backup-host HOST] [--port 3333] | watch');
  process.exit(command ? 1 : 0);
}
try {
  await commands[command]();
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exit(1);
}
