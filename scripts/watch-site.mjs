// Run outside the VPS. Check the same HTTPS endpoints a visitor uses.
import https from 'node:https';
import { pathToFileURL } from 'node:url';
import { chainId, monitor, thresholds } from '../deploy/monitor.mjs';
import { publicAddress } from '../src/discovery.js';

const launch = 'https://144.202.10.107/';

function site(value) {
  const url = new URL(value);
  // Deployments serve HTTPS directly at the public IP. Never follow a redirect
  // or use a configurable name that could resolve to the runner's own network.
  if (url.protocol !== 'https:' || !publicAddress(url.hostname.replace(/^\[|\]$/g, '')) ||
      url.port || url.href !== url.origin + '/') {
    throw new Error('expected an HTTPS root URL with a public IP address');
  }
  return url.href;
}

function read(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { agent: false, signal: AbortSignal.timeout(12000) }, async (res) => {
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

export async function watchSite({ env = process.env, get = read, now = Math.floor(Date.now() / 1000) } = {}) {
  const sites = [site(launch)];
  if (env.HASHSTASH_PEER_URL) {
    const peer = site(env.HASHSTASH_PEER_URL);
    if (sites.includes(peer)) throw new Error('peer must be a different site');
    sites.push(peer);
  }
  const requireBlocks = env.HASHSTASH_REQUIRE_BLOCKS || '0';
  if (!['0', '1'].includes(requireBlocks)) throw new Error('HASHSTASH_REQUIRE_BLOCKS must be 0 or 1');
  const id = chainId();
  const checks = await Promise.allSettled(sites.map(async (url, index) => {
    const [page, api] = await Promise.all([get(url), get(url + 'api/status')]);
    if (!page.body.includes('src="app.js"')) throw new Error('missing application on home page');
    const status = JSON.parse(api.body);
    const limits = thresholds({ HASHSTASH_MIN_PEERS: '1' });
    // Only the primary runs a mining pool. At genesis neither site has a block
    // timestamp yet. Pin REQUIRE_BLOCKS after launch to detect a return to zero.
    const waiting = status?.height === 0;
    if (index || waiting) limits.hashrate = 0;
    if (waiting) limits.age = 0;
    const alerts = await monitor(id, limits, now, () => status, () => Math.min(page.expires, api.expires));
    if (waiting && requireBlocks === '1') alerts.push('expected a mined chain, found height 0');
    if (typeof status?.stateRoot !== 'string' || !/^[0-9a-f]{64}$/.test(status.stateRoot)) alerts.push('invalid state root');
    if (alerts.length) throw new Error(alerts.join('; '));
    return status;
  }));
  const errors = checks.flatMap((r, i) => r.status === 'rejected' ? [`${sites[i]} ${r.reason.message}`] : []);
  if (errors.length) throw new Error(errors.join('; '));
  const [primary, peer] = checks.map((r) => r.value);
  // Different tip heights are normal while a block is propagating.
  if (peer && Math.min(primary.height, peer.height) === 0 && Math.max(primary.height, peer.height) > 1) {
    throw new Error('one node is still at genesis while the other has mined blocks');
  }
  if (peer && primary.height === peer.height && (primary.tip !== peer.tip || primary.stateRoot !== peer.stateRoot)) {
    throw new Error(`nodes disagree on the tip or state root at height ${primary.height}`);
  }
  return checks.map(({ value: s }, i) => {
    const stage = s.height === 0 ? 'waiting for first block' : `height ${s.height}, age ${now - s.tipTime}s`;
    const rate = Number.isFinite(s.mining?.hashrate) ? s.mining.hashrate : 0;
    return `${sites[i]} ${stage}, peers ${s.peers}` + (i ? '' : `, local hashrate ${rate} H/s`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  watchSite().then((logs) => logs.forEach((line) => console.log(line))).catch((err) => {
    console.error('Site check failed', JSON.stringify(err.message));
    process.exitCode = 1;
  });
}
