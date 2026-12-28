// Pure checks for the operator's rental tool. No account access or network calls.
import { parseArgs } from 'node:util';
import { parseSeeds, publicAddress } from '../src/discovery.js';
import { decodeAddress } from '../src/keys.js';
import { getPublicParams } from '../src/params.js';
import { bitsToTarget, work } from '../src/pow.js';

const PARAMS = getPublicParams();
export const MARKETS = ['sha256', 'sha256ab'];
export const SEARCH = { min: 550, max: 620, hours: 72 };

function options(args, names, allowRig = false) {
  const options = Object.fromEntries(names.map((key) => [key, { type: 'string' }]));
  const { values, positionals, tokens } = parseArgs({ args, options, allowPositionals: allowRig, tokens: true });
  if (tokens.filter((t) => t.kind === 'option').length !== Object.keys(values).length) throw new Error('duplicate option');
  if (positionals.length > 1 || positionals.some((id) => !validId(id))) throw new Error('expected a single rig number');
  return { ...values, rig: positionals[0] };
}

export function validId(id) {
  return (typeof id === 'string' || typeof id === 'number') && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id));
}

function duration(hours) {
  if (!validId(hours)) throw new Error('supply --hours as a positive whole number');
  return Number(hours);
}

export function plan(args) {
  const o = options(args, ['hours', 'th']);
  const hours = duration(o.hours ?? SEARCH.hours);
  const reward = Number(work(bitsToTarget(PARAMS.initialBits)));
  const th = Number(o.th ?? reward / PARAMS.targetSpacing / 1e12);
  if (!Number.isFinite(th) || th <= 0) throw new Error('--th must be a positive rate in TH/s');
  const lead = PARAMS.curveLead / 3600;
  const window = PARAMS.curveWindow / 3600;
  return [
    'Offline launch plan. No account access, booking or automatic renewal.',
    `${hours} hours at ${th.toFixed(1)} TH/s. Expected work per day ${(th * 86400 / 1e6).toFixed(2)} EH.`,
    `At launch difficulty, expect a block every ${(reward / 1e12 / th).toFixed(1)} seconds on average.`,
    `At launch a proposal needs ${lead} hours in the lead, followed by a ${window}-hour decision window.`,
    `Allow at least ${lead + window} governance hours after it takes the lead. Changes in the market lead do not restart the decision window.`,
    ...(hours <= lead + window ? ['This run alone leaves no margin for the first settlement.'] : []),
    'Arrange replacement hashrate before expiry. Without blocks, governance stops.',
  ].join('\n');
}

function hostKey(host, flag) {
  const ip = publicAddress(host);
  if (ip) return ip;
  try {
    if (host?.includes(':')) throw new Error();
    return parseSeeds([host], PARAMS.stratumPort)[0].host;
  } catch {
    throw new Error(`${flag} must be a public IP or DNS name without a port`);
  }
}

export function validatePool({ host, backupHost, port, address }) {
  const primary = hostKey(host, '--host');
  if (backupHost !== undefined && hostKey(backupHost, '--backup-host') === primary) {
    throw new Error('--backup-host must differ from --host');
  }
  if (!validId(port) || Number(port) > 65535) throw new Error('--port must be 1 through 65535');
  if (!address) throw new Error('supply the payout --address');
  decodeAddress(PARAMS.hrp, address);
}

const poolFlags = ['host', 'backup-host', 'address', 'port'];

function destination({ 'backup-host': backupHost, port = String(PARAMS.stratumPort), ...rest }) {
  const terms = { ...rest, backupHost, port };
  validatePool(terms);
  return terms;
}

export function profileRequest(args) {
  return destination(options(args, [...poolFlags, 'difficulty', 'name']));
}

export function request(args) {
  const o = destination(options(args, [...poolFlags, 'hours', 'max-btc', 'min', 'max', 'profile'], true));
  const hours = duration(o.hours);
  if (o.profile !== undefined && !validId(o.profile)) throw new Error('invalid --profile ID');
  const min = Number(o.min ?? SEARCH.min);
  const max = Number(o.max ?? SEARCH.max);
  if (!(min > 0 && max >= min && Number.isFinite(max))) throw new Error('invalid --min or --max in TH/s');
  const cap = o['max-btc'];
  if (!/^\d+(?:\.\d{1,8})?$/.test(cap) || Number(cap) <= 0) throw new Error('supply a positive --max-btc with up to eight decimal places');
  return { ...o, hours, min, max, cap: satoshis(cap) };
}

export function poolHosts({ host, backupHost }) {
  return backupHost === undefined ? [host] : [host, backupHost];
}

function poolAt(pool, market, host, port, priority) {
  return pool?.host === host && validId(pool.port) && String(pool.port) === port && pool.type === market &&
    (pool.priority === undefined || pool.priority === priority || pool.priority === String(priority));
}

export function matches(profile, market, terms) {
  const hosts = poolHosts(terms);
  return MARKETS.includes(market) && validId(profile?.id) && (!terms.profile || String(profile.id) === terms.profile) &&
    profile.algo?.name === market && Array.isArray(profile.pools) && profile.pools.length === hosts.length &&
    hosts.every((host, i) => {
      const pool = profile.pools[i];
      // Legacy single-pool profiles may only specify the market on the profile.
      const expectedType = hosts.length === 1 && pool?.type === undefined ? undefined : market;
      return poolAt(pool, expectedType, host, terms.port, i) &&
        (!i || pool.id === undefined || String(pool.id) !== String(profile.pools[0].id)) &&
        typeof pool.user === 'string' && pool.user.split('.')[0] === terms.address;
    });
}

// Only update pools already attached to this exact profile. Check both markets
// before writing either, including the transition from one pool to two.
export function profileEdits(profiles, terms) {
  const hosts = poolHosts(terms);
  return MARKETS.map((market) => {
    const candidates = profiles.filter((p) => p.algo?.name === market &&
      p.pools?.[0]?.host === terms.host && String(p.pools[0].port) === terms.port);
    const [profile] = candidates;
    if (!profile) return { market };
    if (candidates.length !== 1 || !validId(profile.id) || !Array.isArray(profile.pools) ||
        profile.pools.length > hosts.length) throw new Error(`check the saved ${market} profile and backup settings`);
    for (const [i, pool] of profile.pools.entries()) {
      if (!validId(pool?.id) || !poolAt(pool, market, hosts[i], terms.port, i) ||
          typeof pool.user !== 'string' || profiles.some((p) =>
            p.pools?.some((other, j) => (p !== profile || j !== i) && String(other.id) === String(pool.id)))) {
        throw new Error(`unexpected or shared pool in ${market} profile ${profile.id}`);
      }
    }
    return { market, profile };
  });
}

// Work in exact decimal fractions. API amounts can have more than eight places.
const SAT = 100_000_000n;
const ceil = (n, d) => (n + d - 1n) / d;
function decimal(value) {
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(value);
  if (!match) throw new Error('invalid decimal in rental quote');
  const [, whole, fraction = '', exponent = '0'] = match;
  const shift = Number(exponent) - fraction.length;
  if (Math.abs(shift) > 50) throw new Error('invalid precision in rental quote');
  return [BigInt(whole + fraction) * 10n ** BigInt(Math.max(0, shift)), 10n ** BigInt(Math.max(0, -shift))];
}

export function satoshis(value, roundUp = false) {
  const [n, d] = decimal(value);
  return roundUp ? ceil(n * SAT, d) : n * SAT / d;
}

export function btc(sats) {
  return `${sats / SAT}.${String(sats % SAT).padStart(8, '0')}`;
}

const units = { hash: 1n, h: 1n, kh: 10n ** 3n, mh: 10n ** 6n, gh: 10n ** 9n, th: 10n ** 12n, ph: 10n ** 15n, eh: 10n ** 18n };
const unit = (type) => units[String(type).toLowerCase()];

// Listings use approximate rates for comparison. Reservations use exact units below.
export function terahashes(speed) {
  if (!speed) return 0;
  return Number(speed.hash) * Number(unit(speed.type ?? speed.unit)) / 1e12;
}

export function perPhDay(price) {
  return Number(price.BTC.price) * 1e15 / Number(unit(price.type));
}

export function quote(rig, id, terms) {
  const { hours, cap } = terms;
  if (!validId(id) || String(rig?.id) !== String(id) || !MARKETS.includes(rig.type)) throw new Error('unexpected rig or algorithm');
  if (rig.status?.status !== 'available' || !rig.price?.BTC?.enabled) throw new Error(`rig ${id} is unavailable for BTC`);
  if (!(Number(rig.minhours) <= hours && hours <= Number(rig.maxhours))) throw new Error(`rig ${id} is unavailable for ${hours} hours`);
  const price = rig.price.BTC;
  const speed = rig.hashrate.advertised;
  const from = unit(speed.type ?? speed.unit);
  const to = unit(rig.price.type);
  const [hash, dh] = decimal(speed.hash);
  const [daily, dd] = decimal(price.price);
  const [hourly, de] = decimal(price.hour);
  if (!from || !to || !hash || !daily || !hourly) throw new Error('invalid unit, speed or price');

  // The provider stores sub-satoshi rates. Reserve one tick above the displayed
  // rate, and round the full rental up. Honor the higher of the advertised
  // speed calculation and the provider's hourly quote at that same rate.
  const rate = (daily * SAT + dd / 2n) / dd + 1n;
  const bySpeed = ceil(rate * hash * from * BigInt(hours), dh * to * 24n);
  const byHour = ceil(rate * hourly * dd * BigInt(hours), de * daily);
  const maximum = bySpeed > byHour ? bySpeed : byHour;
  if (maximum > cap) throw new Error(`rental could cost ${btc(maximum)} BTC, over --max-btc ${btc(cap)}`);
  const limit = Number(btc(rate));
  if (satoshis(limit) !== rate) throw new Error('rate precision exceeds the supported range');
  return { maximum, rate: { type: rig.price.type, price: limit } };
}
