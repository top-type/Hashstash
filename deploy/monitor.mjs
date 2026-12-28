// The service, installer and operator all derive the network ID from the same
// checkout. Constructing a chain without a data directory never opens a ledger.
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';
import { Chain } from '../src/chain.js';
import { parseSeeds } from '../src/discovery.js';
import { getLaunchParams, getPublicParams } from '../src/params.js';
import { displayHash } from '../src/pow.js';

export function chainId(params = getPublicParams()) {
  return displayHash(new Chain({ params }).chainId);
}

export function checkDirectory(dir, id, initialize = false) {
  if (!fs.lstatSync(dir).isDirectory()) throw new Error(`expected a directory at ${dir}`);
  const marker = path.join(dir, 'chain-id');
  // Never label an existing unmarked ledger as belonging to a new chain.
  if (initialize && fs.readdirSync(dir).length === 0) {
    fs.writeFileSync(marker, id + '\n', { flag: 'wx', mode: 0o644 });
  }
  if (!fs.lstatSync(marker, { throwIfNoEntry: false })?.isFile() || fs.readFileSync(marker, 'utf8').trim() !== id) {
    throw new Error(`missing or different chain ID in ${dir}. Preserve it and use a fresh launch directory for ${id}`);
  }
}

// This is an argument list for systemd, not shell input. Other node flags must
// never be able to override the service's data directory or bind addresses.
export function peerCount(text = '') {
  if (!text.trim()) return 0;
  const args = text.trim().split(/\s+/);
  const seeds = [];
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const addr = args[i + 1] || '';
    const port = addr.slice(addr.lastIndexOf(':') + 1);
    const withPort = /^[A-Za-z0-9:][A-Za-z0-9.:-]*:\d+$/.test(addr) && +port >= 1 && +port <= 65535;
    if (flag === '--peer' && withPort) continue;
    if (flag === '--seed') {
      seeds.push(addr);
      continue;
    }
    throw new Error('HASHSTASH_PEERS accepts --peer HOST:PORT or --seed HOST[:PORT] pairs');
  }
  try {
    parseSeeds(seeds, getPublicParams().p2pPort);
  } catch (err) {
    throw new Error(`HASHSTASH_PEERS: ${err.message}`);
  }
  return args.length / 2;
}

export function thresholds(env) {
  const n = (name, fallback) => {
    if (env[name] == null) return fallback;
    const value = Number(env[name]);
    if (!/^\d+$/.test(env[name]) || !Number.isSafeInteger(value)) throw new Error(`${name} must be a nonnegative whole number`);
    return value;
  };
  const wait = env.HASHSTASH_WAIT_FOR_FIRST_BLOCK ?? '0';
  if (!['0', '1'].includes(wait)) throw new Error('HASHSTASH_WAIT_FOR_FIRST_BLOCK must be 0 or 1');
  return {
    ...(wait === '1' ? { waitForFirstBlock: true } : {}),
    age: n('HASHSTASH_MAX_TIP_AGE', 900),
    peers: n('HASHSTASH_MIN_PEERS', peerCount(env.HASHSTASH_PEERS) ? 1 : 0),
    hashrate: n('HASHSTASH_MIN_HPS', 1),
    tls: n('HASHSTASH_TLS_HOURS', 24),
  };
}

export function checkIdentity(status, id) {
  if (status?.chainId !== id) throw new Error(`wrong chain, expected ${id}, received ${status?.chainId}`);
  if (!Number.isSafeInteger(status.height) || status.height < 0 || !Number.isSafeInteger(status.tipTime) ||
      !/^[0-9a-f]{64}$/.test(status.tip) || (status.height === 0 && status.tip !== id)) {
    throw new Error('invalid chain tip in /status');
  }
}

export function healthAlerts(status, limits, now) {
  const alerts = [];
  const waiting = limits.waitForFirstBlock && status.height === 0;
  if (!waiting && limits.age && now - status.tipTime >= limits.age) {
    alerts.push(`stale tip at height ${status.height}, ${now - status.tipTime}s old (limit ${limits.age}s)`);
  }
  if (limits.peers && (!Number.isInteger(status.peers) || status.peers < limits.peers)) {
    alerts.push(`peers ${status.peers ?? 'unknown'}, need ${limits.peers}`);
  }
  const rate = status.mining?.hashrate;
  if (!waiting && limits.hashrate && (!Number.isFinite(rate) || rate < limits.hashrate)) {
    alerts.push(`local Stratum hashrate ${rate ?? 'unknown'} H/s, need ${limits.hashrate} H/s`);
  }
  return alerts;
}

async function nodeStatus(params = getPublicParams()) {
  const url = `http://127.0.0.1:${params.apiPort}/status`;
  const result = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!result.ok) throw new Error(`HTTP ${result.status}`);
  return result.json();
}

// Inspect what nginx actually serves. Its public address won't match loopback.
// Keep trust-chain and validity checks, skip only the host name comparison.
function tlsExpiry() {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: '127.0.0.1', port: 443, checkServerIdentity: () => undefined });
    const timer = setTimeout(() => socket.destroy(new Error('TLS handshake timed out')), 5000);
    socket.once('error', reject);
    socket.once('close', () => clearTimeout(timer));
    socket.once('secureConnect', () => {
      const expiry = socket.getPeerCertificate().valid_to;
      socket.destroy();
      resolve(Date.parse(expiry) / 1000);
    });
  });
}

export async function monitor(id, limits, now, readStatus = nodeStatus, readExpiry = tlsExpiry) {
  const alerts = [];
  try {
    const status = await readStatus();
    checkIdentity(status, id);
    alerts.push(...healthAlerts(status, limits, now));
  } catch (err) {
    alerts.push(`/status: ${err.message}`);
  }
  if (limits.tls) {
    try {
      const expiry = await readExpiry();
      if (!Number.isFinite(expiry)) throw new Error('certificate has no readable expiry');
      if (expiry - now <= 3600 * limits.tls) alerts.push(`TLS certificate expires ${new Date(expiry * 1000).toISOString()}`);
    } catch (err) {
      alerts.push(`TLS: ${err.message}`);
    }
  }
  return alerts;
}

async function main(args) {
  const launch = args[0] === '--launch';
  const [command, value] = launch ? args.slice(1) : args;
  if (launch && command !== 'id' && command !== 'preflight') {
    throw new Error('The launch rehearsal allows read-only id and preflight checks only');
  }
  const params = launch ? getLaunchParams() : getPublicParams();
  const id = chainId(params);
  if (command === 'id') return console.log(id);
  if (command === 'init' || command === 'data') {
    if (command === 'data') {
      peerCount(process.env.HASHSTASH_PEERS);
      if (!['--no-stratum', '--stratum-host 0.0.0.0'].includes(process.env.HASHSTASH_MINING ?? '--no-stratum')) {
        throw new Error('HASHSTASH_MINING must be --no-stratum or --stratum-host 0.0.0.0');
      }
    }
    return checkDirectory(value, id, command === 'init');
  }
  if (command === 'preflight') {
    if (value !== undefined && id !== value) throw new Error(`installed release is for ${id}, expected ${value}`);
    // No mining, peers or HTTPS are required to stage the node before launch.
    const status = await nodeStatus(params);
    checkIdentity(status, id);
    if (launch && status.profile !== 'launch-rehearsal') throw new Error('not a launch rehearsal node');
    return console.log(`chain ${id} verified at height ${status.height}, tip ${status.tip}`);
  }
  if (command !== 'check') throw new Error('usage: monitor.mjs id | init DIR | data DIR | preflight [ID] | check');
  const alerts = await monitor(id, thresholds(process.env), Math.floor(Date.now() / 1000));
  if (alerts.length) throw new Error(alerts.join('\n'));
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
