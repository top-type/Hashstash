// Only the operator supplies DNS names and ports. We neither accept addresses
// over the peer protocol nor pass a DNS name on to the socket for a second lookup.
import { BlockList, isIP, SocketAddress } from 'node:net';

export const MAX_SEED_PEERS = 8;
const MAX_SEEDS = 8;
const MAX_RECORDS = 32; // per name and address family, before deduplication

export function parseSeeds(names, defaultPort) {
  if (!Array.isArray(names) || names.length > MAX_SEEDS) throw new Error(`at most ${MAX_SEEDS} DNS seeds may be given`);
  const seeds = new Map();
  for (const text of names) {
    const match = typeof text === 'string' && /^([a-z0-9.-]+)(?::([0-9]{1,5}))?$/i.exec(text);
    const host = match ? match[1].toLowerCase().replace(/\.$/, '') : '';
    const port = match?.[2] === undefined ? defaultPort : Number(match[2]);
    const labels = host.split('.');
    if (host.length > 253 || labels.length < 2 || labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
        /^(?:[0-9]+|localhost|local)$/.test(labels.at(-1)) || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('a seed must be a DNS name, optionally followed by :PORT. Use --peer for a specific address');
    }
    seeds.set(`${host}:${port}`, { host, port });
  }
  return [...seeds.values()];
}

// Skip non-public IPv4 space, including shared, documentation and benchmark
// ranges. For IPv6 accept only global unicast, excluding special assignments,
// documentation and transition prefixes. This also excludes IPv4-mapped IPs.
const reserved = new BlockList();
for (const [network, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) reserved.addSubnet(network, bits);
const unicast = new BlockList();
unicast.addSubnet('2000::', 3, 'ipv6');
for (const [network, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  reserved.addSubnet(network, bits, 'ipv6');
}

export function publicAddress(ip) {
  if (typeof ip !== 'string' || ip.includes('%')) return null;
  const family = isIP(ip);
  if (family === 4 && !reserved.check(ip)) return ip;
  if (family === 6 && unicast.check(ip, 'ipv6') && !reserved.check(ip, 'ipv6')) {
    return new SocketAddress({ address: ip, family: 'ipv6' }).address;
  }
  return null;
}

async function answers(lookup) {
  let records;
  try {
    records = await lookup();
  } catch {
    return []; // one missing family or failing seed must not hide all the others
  }
  // Change the starting point so unreachable addresses at the front of a
  // long answer cannot keep the rest out of the dial list on every attempt.
  const start = Math.floor(Math.random() * records.length);
  const ips = [];
  for (let i = 0; i < Math.min(records.length, MAX_RECORDS); i++) {
    const ip = publicAddress(records[(i + start) % records.length]);
    if (ip) ips.push(ip);
  }
  return ips;
}

/** Give every configured seed a turn before taking a second address from any
 * one seed. Alternate families so a long A answer cannot crowd out AAAA. */
export async function resolveSeeds(seeds, resolver) {
  const groups = await Promise.all(seeds.map(async ({ host, port }) => {
    const families = await Promise.all([answers(() => resolver.resolve4(host)), answers(() => resolver.resolve6(host))]);
    if (Math.random() < 0.5) families.reverse();
    const group = [];
    for (let i = 0; i < MAX_RECORDS; i++) {
      for (const ips of families) if (ips[i]) group.push({ host: ips[i], port, name: `${ips[i]}:${port}` });
    }
    return group;
  }));
  const targets = new Map();
  for (let i = 0; i < 2 * MAX_RECORDS; i++) {
    for (const group of groups) if (group[i]) targets.set(group[i].name, group[i]);
  }
  return [...targets.values()];
}
