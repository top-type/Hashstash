// A self-check for a public desktop listener. The verifier never accepts a
// destination, port, or subscription payload from the caller.
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { publicAddress } from './discovery.js';

const VERIFIER = '144.202.10.107';
const PORT = 3333;
const PREFIX = 'HashstashCheck/';
const isPublic = (ip) => net.isIPv4(ip) && publicAddress(ip) === ip;

// A single, time- and size-bounded Stratum exchange. No DNS, redirects,
// worker authorization, jobs or shares.
function exchange(host, method, params, timeout) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port: PORT, family: 4 });
    const timer = setTimeout(() => finish(), timeout);
    let line = '';
    function finish(result) {
      clearTimeout(timer);
      socket.destroy();
      if (result === undefined) reject(new Error('No valid response from the port checker.'));
      else resolve(result);
    }
    socket.once('error', () => finish());
    socket.once('end', () => finish());
    socket.once('connect', () => socket.write(JSON.stringify({ id: 1, method, params }) + '\n'));
    socket.setEncoding('utf8');
    socket.on('data', (part) => {
      line += part;
      if (line.length > 1024) return finish();
      if (!line.includes('\n')) return;
      try {
        const reply = JSON.parse(line.split('\n', 1)[0]);
        finish(reply.id === 1 && !reply.error ? reply.result : undefined);
      } catch { finish(); }
    });
  });
}

// One check per address per 30 seconds, at most four in flight and 60 per
// interval. The fixed cap also bounds memory and the cost of expiry.
export function createPortChecker(request = exchange, clock = () => performance.now()) {
  const recent = new Map();
  let active = 0;
  return async (remote, params) => {
    if (!isPublic(remote) || params.length !== 1 || params[0] !== remote) return 'mismatch';
    const now = clock();
    for (const [ip, until] of recent) if (until <= now) recent.delete(ip);
    if (active >= 4 || recent.size >= 60 || recent.has(remote)) return 'busy';
    recent.set(remote, now + 30_000);
    active++;
    try {
      const agent = PREFIX + randomBytes(16).toString('hex');
      const result = await request(remote, 'mining.subscribe', [agent], 5000);
      const subscribed = Array.isArray(result?.[0]) && result[0].some((pair) => pair?.[0] === 'mining.notify');
      return subscribed && typeof result[1] === 'string' && /^[0-9a-f]{8}$/i.test(result[1]) &&
        Number.isInteger(result[2]) && result[2] > 0 ? agent : false;
    } catch {
      return false;
    } finally {
      active--;
    }
  };
}

export async function checkPublicPort(stratum, ip, request = exchange) {
  if (!stratum.server.listening || stratum.host !== '0.0.0.0' || stratum.port !== PORT || !isPublic(ip)) {
    throw new Error('Enable public mining on port 3333 before checking the connection.');
  }
  // A different machine behind the same router could also speak Stratum.
  // Success requires this exact instance to have received the new challenge.
  let seen;
  const observe = (source, agent) => {
    if (source === VERIFIER && /^HashstashCheck\/[0-9a-f]{32}$/.test(agent)) seen = agent;
  };
  stratum.on('port-check', observe);
  try {
    const result = await request(VERIFIER, 'hashstash.check', [ip], 8000);
    if (result === 'mismatch') throw new Error('The public IPv4 address differs from the address seen by the checker.');
    if (result === 'busy') throw new Error('Please wait 30 seconds before checking again.');
    return !!seen && result === seen;
  } finally {
    stratum.off('port-check', observe);
  }
}
