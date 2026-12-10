#!/usr/bin/env node
// Rented hashrate from MiningRigRentals: find rigs, save the pool settings, rent, watch a rental.
//
//   node deploy/rigs.mjs balance
//   node deploy/rigs.mjs list [--min 50] [--max 500] [--hours 24]   rigs free right now, cheapest first (TH/s)
//   node deploy/rigs.mjs profile                                    what is saved for this chain's server, and the address it pays
//   node deploy/rigs.mjs profile --host HOST --address hash1...     save this chain's pool as a profile in the account;
//                        [--port 3333] [--difficulty N] [--name NAME]   saved again, it changes the address that is paid
//   node deploy/rigs.mjs rent [RIG] [--hours 96] [--min 95] [--max 125]
//                                                                   rent a rig for this chain's server and pay for it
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

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MARKETS = ['sha256', 'sha256ab']; // plain and ASICBoost rigs; this chain takes both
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

/** A hashrate as the site gives it ({ hash, type }) in TH/s. */
function terahashes(h) {
  const scale = { h: 1e-12, kh: 1e-9, mh: 1e-6, gh: 1e-3, th: 1, ph: 1e3, eh: 1e6 }[String(h.type ?? h.unit).toLowerCase()] ?? 1;
  return Number(h.hash) * scale;
}

/** How many of each unit of hashrate make one PH/s. A rig's price is per day for one of the unit its owner chose, so two prices compare only through this. */
const PER_PH = { hash: 1e15, h: 1e15, kh: 1e12, mh: 1e9, gh: 1e6, th: 1e3, ph: 1, eh: 1e-3 };

/** The market shows a price to eight decimals: this many steps to a bitcoin. */
const PRICE_STEPS = 1e8;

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
        const perPhDay = Number(price.price) * PER_PH[String(rig.price.type).toLowerCase()];
        if (!(perPhDay > 0)) continue; // a price in a unit not known here cannot be compared
        found.push({ id: rig.id, market, speed, perPhDay, cost: (perPhDay * speed * hours) / 1000 / 24, rpi: rig.rpi, region: rig.region, minhours: rig.minhours, maxhours: rig.maxhours, name: String(rig.name).slice(0, 40), last: terahashes(rig.hashrate.last_30min) });
      }
      if ((page.records ?? []).length < 100) break;
    }
  }
  return found.sort((a, b) => a.perPhDay - b.perPhDay || Number(b.rpi) - Number(a.rpi));
}

const commands = {
  async balance() {
    const balance = await mrr('/account/balance');
    for (const [coin, b] of Object.entries(balance)) if (Number(b.confirmed) > 0 || Number(b.unconfirmed) > 0) console.log(`${coin}  ${b.confirmed}${Number(b.unconfirmed) > 0 ? ` (+${b.unconfirmed} unconfirmed)` : ''}`);
  },

  async list() {
    const min = Number(flag('min', 50));
    const max = Number(flag('max', 500));
    const hours = Number(flag('hours', 24));
    const found = await freeRigs(min, max, hours);
    console.log(`free rigs of ${min} to ${max} TH/s that can be rented for ${hours} hours, cheapest per hash first:\n`);
    console.log('rig      market    TH/s   BTC per PH/day   BTC for the rental   score   hours     region       name');
    for (const r of found.slice(0, Number(flag('show', 25)))) {
      console.log(`${String(r.id).padEnd(8)} ${r.market.padEnd(9)} ${r.speed.toFixed(0).padStart(5)}   ${r.perPhDay.toFixed(8).padStart(12)}     ${r.cost.toFixed(8).padStart(12)}       ${String(r.rpi).padStart(5)}   ${`${r.minhours}-${r.maxhours}`.padEnd(8)}  ${String(r.region).padEnd(12)} ${r.name}`);
    }
    console.log(`\n${found.length} in all. A rig's page: https://www.miningrigrentals.com/rigs/<rig>`);
  },

  async profile() {
    const host = flag('host');
    const address = flag('address');
    const pools = (await mrr('/account/pool')) ?? [];
    const profiles = (await mrr('/account/profile')) ?? [];
    const line = (p) => `${p.algo?.name}: profile ${p.id} "${p.name}" -> stratum+tcp://${p.pools[0].host}:${p.pools[0].port} as ${p.pools[0].user}`;

    // Asked nothing: what is saved for this chain's server, which is where `rent` sends a rig and whom it pays.
    if (!host && !address) {
      const ip = serverIp();
      const saved = profiles.filter((p) => MARKETS.includes(p.algo?.name) && p.pools?.[0]?.host === ip);
      console.log(saved.length ? saved.map(line).join('\n') : `no saved pool profile points at ${ip}`);
      return;
    }
    if (!host || !address) throw new Error('usage: profile [--host HOST --address hash1... [--port 3333] [--difficulty N] [--name NAME]]');
    const port = flag('port', '3333');
    const difficulty = flag('difficulty');
    const name = flag('name', `hashstash ${host}`);
    const user = `${address}.rental`;
    const saved = [];
    for (const market of MARKETS) {
      // One pool and one profile for a server and a kind of rig. Saved again with another
      // address, they are changed where they are: `rent` takes the profile it finds for the
      // server, and that must never be one left over with an address of before.
      let pool = pools.find((p) => p.type === market && p.host === host && String(p.port) === String(port));
      if (pool) {
        await mrr(`/account/pool/${pool.id}`, { method: 'PUT', body: difficulty ? { user, pass: `d=${difficulty}` } : { user } });
      } else {
        pool = await mrr('/account/pool', {
          method: 'PUT',
          body: { type: market, name: `${name} (${market})`, host, port: Number(port), user, pass: difficulty ? `d=${difficulty}` : 'x', notes: 'hashstash: solo mining, the username is the address that is paid' },
        });
      }
      const profile = profiles.find((p) => p.algo?.name === market && p.pools?.[0]?.host === host);
      let profileId = profile?.id;
      if (!profileId) {
        const made = await mrr('/account/profile', { method: 'PUT', body: { name: `${name} (${market})`, algo: market } });
        profileId = made.id ?? made.pid;
      }
      if (String(profile?.pools?.[0]?.id) !== String(pool.id)) await mrr(`/account/profile/${profileId}`, { method: 'PUT', body: { poolid: pool.id, priority: 0 } });
      // Read back, because a rental pays whoever the profile names, whatever was sent here.
      const read = await mrr(`/account/profile/${profileId}`);
      const now = Array.isArray(read) ? read[0] : read;
      if (now?.pools?.[0]?.user !== user) throw new Error(`profile ${profileId} names ${now?.pools?.[0]?.user ?? 'no pool'}, not ${user}. Set it on the site, under Pool Profiles, before renting.`);
      saved.push(line(now));
    }
    console.log(saved.join('\n'));
  },

  async rent() {
    const hours = Number(flag('hours', 96));
    if (!(hours > 0)) throw new Error('--hours must be a number of hours');
    const ip = serverIp();

    // Which rig: the one named, or the cheapest per hash of the good ones that are free right now.
    let rigId = /^\d+$/.test(rest[0] ?? '') ? rest[0] : null;
    if (!rigId) {
      const min = Number(flag('min', 95));
      const max = Number(flag('max', 125));
      const free = (await freeRigs(min, max, hours)).filter((r) => Number(r.rpi) >= 95);
      if (!free.length) throw new Error(`no rig of ${min} to ${max} TH/s with a score of 95 or more is free for ${hours} hours right now. Try again in a while, or widen --min and --max.`);
      rigId = free[0].id;
    }

    const found = await mrr(`/rig/${rigId}`);
    const rig = Array.isArray(found) ? found[0] : found;
    if (!rig?.id) throw new Error(`rig ${rigId} was not found`);
    const price = rig.price?.BTC;
    if (rig.status?.status !== 'available') throw new Error(`rig ${rig.id} is not free right now (${rig.status?.status}). Run the command again without a rig number to take another.`);
    if (!price?.enabled) throw new Error(`rig ${rig.id} cannot be paid for in BTC`);
    if (hours < Number(rig.minhours) || hours > Number(rig.maxhours)) throw new Error(`rig ${rig.id} rents for ${rig.minhours} to ${rig.maxhours} hours, not ${hours}`);
    const cost = Number(price.hour) * hours;
    if (!(cost > 0)) throw new Error(`could not work out what rig ${rig.id} costs`);

    // Where it will mine: the saved profile for this kind of rig that points at this chain's server.
    const wanted = flag('profile');
    const profiles = await mrr('/account/profile');
    const profile = profiles.find((p) => (wanted ? String(p.id) === String(wanted) : p.algo?.name === rig.type && p.pools?.[0]?.host === ip));
    if (!profile) throw new Error(`no saved pool profile for ${rig.type} rigs points at ${ip}. Make one first: node deploy/rigs.mjs profile --host ${ip} --address <hash1...>`);
    const pool = profile.pools[0];

    const balance = Number((await mrr('/account/balance')).BTC?.confirmed ?? 0);
    const btc = (n) => n.toFixed(8);
    console.log(`rig       ${rig.id} "${rig.name}" (${rig.type}, ${rig.region}, score ${rig.rpi})`);
    console.log(`speed     ${terahashes(rig.hashrate.advertised).toFixed(0)} TH/s advertised, ${terahashes(rig.hashrate.last_30min).toFixed(0)} TH/s over its last 30 minutes`);
    console.log(`length    ${hours} hours`);
    console.log(`price     ${price.price} BTC per ${String(rig.price.type).toUpperCase()}/s per day`);
    console.log(`cost      ${btc(cost)} BTC, from a balance of ${btc(balance)} BTC: ${btc(balance - cost)} BTC left`);
    console.log(`mines at  stratum+tcp://${pool.host}:${pool.port} as ${pool.user}  (profile ${profile.id} "${profile.name}")`);
    console.log(`page      https://www.miningrigrentals.com/rigs/${rig.id}`);
    if (cost > balance) throw new Error('the balance does not cover that');

    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      console.log('\nNothing rented. This pays only when you run it yourself in a terminal and type RENT.');
      return;
    }
    const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await prompt.question(`\nType RENT to pay ${btc(cost)} BTC for this rental, anything else to leave it: `);
    prompt.close();
    if (answer.trim() !== 'RENT') {
      console.log('Nothing rented.');
      return;
    }
    // The price shown is passed along as the most to pay, one step up: if the owner raised it a moment
    // ago, the rental fails instead. The step is needed because the market holds a price less exactly
    // than it shows it, and for about half of all prices a hair above: 0.00047400 is held as
    // 0.000474000017, which "exceeds" a cap of 0.000474. On a rig of 100 TH/s for four days one step
    // is less than a hundred-millionth of a bitcoin.
    const most = (Math.round(Number(price.price) * PRICE_STEPS) + 1) / PRICE_STEPS;
    let rental;
    try {
      rental = await mrr('/rental', { method: 'PUT', body: { rig: Number(rig.id), length: hours, profile: Number(profile.id), currency: 'BTC', rate: { type: rig.price.type, price: most } } });
    } catch (e) {
      if (e.refused) throw new Error(`${e.message}\nNothing rented and nothing paid. Run the command again: it shows the rig and its price as they are now.`);
      throw new Error(`${e.message}\nNo clear answer came back, so the rental may have been made. Look before trying again: node deploy/rigs.mjs watch`);
    }
    console.log(`\nrented: rental ${rental.id}, ${rental.start} to ${rental.end}, paid ${rental.price?.paid ?? '?'} ${rental.price?.currency ?? 'BTC'}`);
    console.log(`rental page  https://www.miningrigrentals.com/rental/${rental.id}`);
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

if (!commands[command]) {
  console.log('usage: node deploy/rigs.mjs balance | list [--min TH] [--max TH] [--hours N] | profile [--host HOST --address ADDR] | rent [RIG] [--hours N] | watch');
  process.exit(command ? 1 : 0);
}
try {
  await commands[command]();
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exit(1);
}
