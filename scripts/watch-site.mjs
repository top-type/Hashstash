// Check the same public endpoints visitors use, from the operator's computer
// or from each server. The systemd service also keeps its local node checks.
import { lookup } from 'node:dns';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chainId, checkIdentity, monitor, thresholds } from '../deploy/monitor.mjs';
import { publicAddress } from '../src/discovery.js';
import { getParams } from '../src/params.js';

const launch = 'https://hashstash.org/';
const primaryIP = '144.202.10.107';
const stratum = { host: primaryIP, port: getParams().stratumPort };

function peerSite(value) {
  const url = new URL(value);
  // Only the fixed launch site uses DNS. An operator-supplied peer must
  // still be a different public IP, with no credentials, path or redirect.
  if (url.protocol !== 'https:' || !publicAddress(url.hostname.replace(/^\[|\]$/g, '')) ||
      url.port || url.href !== url.origin + '/') {
    throw new Error('expected an HTTPS root URL with a public IP address');
  }
  if (url.hostname === primaryIP) throw new Error('peer must be a different site');
  return url.href;
}

// Check the domain's DNS and certificate together. Only connect to the
// expected public address, even if the resolver returns a different one.
function lookupPrimary(hostname, options, done) {
  lookup(hostname, 4, (err, address) => {
    if (err) return done(err);
    if (address !== primaryIP) return done(new Error(`${hostname} did not resolve to ${primaryIP}`));
    done(null, address, 4);
  });
}

function read(url) {
  return new Promise((resolve, reject) => {
    const options = { agent: false, signal: AbortSignal.timeout(12000), autoSelectFamily: false, lookup: lookupPrimary };
    https.get(url, options, async (res) => {
      try {
        if (res.statusCode !== 200) throw new Error(`HTTP ${res.statusCode}`);
        const expires = Date.parse(res.socket.getPeerCertificate().valid_to) / 1000;
        let body = '';
        res.setEncoding('utf8');
        for await (const chunk of res) {
          body += chunk;
          if (body.length > 256 * 1024) throw new Error('unexpectedly large response');
        }
        resolve({ body, expires });
      } catch (err) {
        res.destroy();
        reject(err);
      }
    }).on('error', reject);
  });
}

// Test subscription only. Never authorize a worker, request a payout or send shares.
export function checkStratum(endpoint = stratum) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(endpoint);
    const timer = setTimeout(() => finish(new Error('subscription timed out')), 8000);
    let line = '';
    function finish(err) {
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve();
    }
    socket.once('error', finish);
    socket.once('end', () => finish(new Error('connection closed before subscription')));
    socket.once('connect', () => {
      socket.write(JSON.stringify({ id: 1, method: 'mining.subscribe', params: ['HashstashMonitor'] }) + '\n');
    });
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      line += chunk;
      if (line.length > 8192) return finish(new Error('oversized reply'));
      if (!line.includes('\n')) return;
      try {
        const { id, result, error } = JSON.parse(line.split('\n', 1)[0]);
        if (id !== 1 || error || !Array.isArray(result?.[0]) ||
            !result[0].some(([key]) => key === 'mining.notify') ||
            !/^[a-f0-9]{8}$/i.test(result[1]) || !Number.isInteger(result[2]) || result[2] <= 0) {
          throw new Error('invalid subscription');
        }
        finish();
      } catch {
        finish(new Error('invalid subscription reply'));
      }
    });
  });
}

export async function watchSite({ env = process.env, get = read, subscribe = checkStratum, now = Math.floor(Date.now() / 1000) } = {}) {
  const sites = [launch];
  if (env.HASHSTASH_PEER_URL) sites.push(peerSite(env.HASHSTASH_PEER_URL));
  for (const key of ['HASHSTASH_REQUIRE_BLOCKS', 'HASHSTASH_CHECK_STRATUM']) {
    if (!['0', '1'].includes(env[key] || '0')) throw new Error(`${key} must be 0 or 1`);
  }
  const id = chainId();
  // A new chain starts empty. Remember the first mined block across reboots
  // and deploys, independent of the chain's own files and backup process.
  const marker = env.HASHSTASH_WATCH_DIR && path.join(env.HASHSTASH_WATCH_DIR, id + '.started');
  const requireBlocks = env.HASHSTASH_REQUIRE_BLOCKS === '1' || (marker && fs.existsSync(marker));
  const tasks = sites.map(async (url, index) => {
    const [page, api] = await Promise.all([get(url), get(url + 'api/status')]);
    if (!page.body.includes('src="app.js"')) throw new Error('missing application on home page');
    const status = JSON.parse(api.body);
    const limits = thresholds({ HASHSTASH_MIN_PEERS: '1' });
    // Only the primary accepts public miners. Before block one there can be
    // no fresh tip or active worker.
    const waiting = status?.height === 0;
    checkIdentity(status, id);
    if (typeof status.stateRoot !== 'string' || !/^[0-9a-f]{64}$/.test(status.stateRoot)) throw new Error('invalid state root');
    if (marker && !waiting && !fs.existsSync(marker)) {
      fs.mkdirSync(env.HASHSTASH_WATCH_DIR, { recursive: true, mode: 0o700 });
      fs.writeFileSync(marker, String(status.height) + '\n', { mode: 0o600 });
    }
    if (index || waiting) limits.hashrate = 0;
    if (waiting) limits.age = 0;
    const alerts = await monitor(id, limits, now, () => status, () => Math.min(page.expires, api.expires));
    if (waiting && requireBlocks) alerts.push('expected a mined chain, found height 0');
    if (env.HASHSTASH_CHECK_STRATUM === '1') {
      const mining = status.mining;
      const host = url === launch ? primaryIP : new URL(url).hostname;
      const advertised = mining?.publicStratum ?? (mining?.localOnly === false && `${host}:${mining.stratumPort}`);
      if (advertised !== `${stratum.host}:${stratum.port}`) alerts.push('wrong public Stratum endpoint');
    }
    if (alerts.length) throw new Error(alerts.join('; '));
    return status;
  });
  if (env.HASHSTASH_CHECK_STRATUM === '1') tasks.push(subscribe());
  const checks = await Promise.allSettled(tasks);
  const errors = checks.flatMap((r, i) => r.status === 'rejected' ? [`${sites[i] ?? 'Stratum'} ${r.reason.message}`] : []);
  if (errors.length) throw new Error(errors.join('; '));
  const [primary, peer] = sites.map((_, i) => checks[i].value);
  // Different tip heights are normal while a block is propagating.
  if (peer && Math.min(primary.height, peer.height) === 0 && Math.max(primary.height, peer.height) > 1) {
    throw new Error('one node is still at genesis while the other has mined blocks');
  }
  if (peer && primary.height === peer.height && (primary.tip !== peer.tip || primary.stateRoot !== peer.stateRoot)) {
    throw new Error(`nodes disagree on the tip or state root at height ${primary.height}`);
  }
  if (peer && Math.abs(primary.height - peer.height) >= 6) {
    throw new Error(`nodes are at heights ${primary.height} and ${peer.height}`);
  }
  return sites.map((url, i) => {
    const s = checks[i].value;
    const stage = s.height === 0 ? 'waiting for first block' : `height ${s.height}, age ${now - s.tipTime}s`;
    const rate = Number.isFinite(s.mining?.hashrate) ? s.mining.hashrate : 0;
    return `${url} ${stage}, peers ${s.peers}` + (i ? '' : `, local hashrate ${rate} H/s`);
  });
}

export async function serviceCheck(env, local = monitor, external = watchSite) {
  const localCheck = local(chainId(), thresholds(env), Math.floor(Date.now() / 1000));
  const alerts = [];
  if (env.HASHSTASH_PEER_URL) {
    try {
      await external({ env: { ...env, HASHSTASH_WATCH_DIR: env.STATE_DIRECTORY } });
    } catch (err) {
      alerts.push(err.message);
    }
  }
  alerts.push(...await localCheck);
  if (alerts.length) throw new Error(alerts.join('; '));
  return [];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const run = process.argv[2] === '--service' ? serviceCheck(process.env) : watchSite();
  run.then((logs) => logs.forEach((line) => console.log(line))).catch((err) => {
    console.error('Site check failed', JSON.stringify(err.message));
    process.exitCode = 1;
  });
}
