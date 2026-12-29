// A node: the chain, the peer-to-peer network, the Stratum mining server and the HTTP
// API, wired together.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { getPublicParams, curveHost, curvePeer } from './params.js';
import { Chain } from './chain.js';
import { PeerNetwork } from './p2p.js';
import { publicAddress } from './discovery.js';
import { StratumServer } from './stratum.js';
import { ApiServer } from './api.js';
import { sha256, toHex } from './util.js';

async function holdSocket(name) {
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ path: name, exclusive: true }, () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.unref();
  return () => new Promise((resolve) => server.close(() => resolve()));
}

/** Linux only, while holding the abstract socket. Leave any uncertain path alone. */
async function clearStaleSocket(name) {
  const inspect = () => fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
  const before = inspect();
  if (!before?.isSocket()) return;
  const refused = await new Promise((resolve) => {
    const socket = net.connect(name);
    const finish = (err) => {
      socket.destroy();
      resolve(err?.code === 'ECONNREFUSED');
    };
    socket.once('connect', finish);
    socket.once('error', finish);
    socket.setTimeout(2000, finish);
  });
  if (!refused) return;
  const after = inspect();
  if (after?.isSocket() && after.dev === before.dev && after.ino === before.ino && after.ctimeNs === before.ctimeNs) fs.unlinkSync(name);
}

/**
 * One node to a data folder. Two would append to the same block file and write over each
 * other's records, and neither could start again afterwards.
 *
 * The folder is already resolved through links and junctions. Hold its local socket
 * from before opening the chain until after closing it. A failed listen always stops
 * startup. On Linux, keep a second lock in the abstract namespace. The kernel drops
 * it even after a crash, so only one restarting node can clean up the filesystem
 * socket. Keep that socket for compatibility with older nodes.
 */
async function holdFolder(dataDir) {
  const name =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\hashstash-${toHex(sha256(Buffer.from(dataDir.toLowerCase()))).slice(0, 32)}`
      : path.join(dataDir, 'in-use.sock');
  let releaseGuard;
  try {
    if (process.platform === 'linux') {
      const { dev, ino } = fs.statSync(dataDir, { bigint: true });
      releaseGuard = await holdSocket(`\0hashstash-${dev}-${ino}`);
      await clearStaleSocket(name);
    }
    const release = await holdSocket(name);
    return async () => {
      await release();
      await releaseGuard?.();
    };
  } catch (e) {
    await releaseGuard?.();
    if (e.code !== 'EADDRINUSE') throw e;
    const stale = process.platform === 'win32' ? '' : ` After a crash, verify that ${name} is a stale socket and every writer has stopped before removing it.`;
    const taken = new Error(`Cannot lock ${dataDir}. Check whether another node is already using it or choose a different folder with --data.${stale}`, { cause: e });
    taken.code = 'FOLDER_IN_USE';
    throw taken;
  }
}

/**
 * Starts a node and resolves once its servers are listening.
 * Ports default to the network's standard ports; pass 0 to pick free ones.
 * `peers` lists other nodes ("host:port") to connect to and stay connected to.
 * `seeds` lists trusted DNS names for periodic discovery.
 */
export async function startNode({
  params = getPublicParams(),
  dataDir = null,
  apiHost = '127.0.0.1',
  apiPort = params.apiPort,
  stratumHost = '127.0.0.1',
  stratumPort = params.stratumPort,
  noStratum = false,
  fullIndex = false,
  publicStratum,
  desktop,
  p2pHost = '127.0.0.1',
  p2pPort = params.p2pPort,
  peers = [],
  seeds = [],
  startDifficulty,
  log = () => {},
} = {}) {
  if (noStratum && (desktop || publicStratum)) throw new Error('disabled Stratum cannot run desktop controls or advertise a mining address');
  if (!params.publicCurve) {
    if (![apiHost, stratumHost, p2pHost].every(host => curveHost(params, host)) || seeds.length || publicStratum ||
        peers.some(entry => !curvePeer(params, entry))) {
      throw new Error(params.launch
        ? 'the launch rehearsal accepts only loopback or private IP listeners and peers. DNS seeds are disabled'
        : 'the local curve network accepts only loopback listeners and peers');
    }
  }
  // A web peer can advertise a different mining server. The address is
  // public, so accept only a numeric endpoint with no credentials or path.
  if (publicStratum !== undefined) {
    const match = typeof publicStratum === 'string' && /^(?:([\d.]+)|\[([\da-f:]+)\]):([1-9]\d{0,4})$/i.exec(publicStratum);
    if (!match || !publicAddress(match[1] || match[2]) || Number(match[3]) > 65535) {
      throw new Error('HASHSTASH_PUBLIC_STRATUM must be a public IP:PORT or [IPv6]:PORT');
    }
  }
  if (dataDir) {
    fs.mkdirSync(dataDir, { recursive: true });
    dataDir = fs.realpathSync.native(dataDir);
  }
  const letGo = dataDir ? await holdFolder(dataDir) : async () => {};
  let chain;
  let p2p;
  let stratum;
  let api;
  try {
    chain = new Chain({ params, dataDir, log });
    p2p = new PeerNetwork({ chain, host: p2pHost, port: p2pPort, peers, seeds, log });
    stratum = noStratum ? null : new StratumServer({ chain, host: stratumHost, port: stratumPort, startDifficulty, log });
    api = new ApiServer({ chain, fullIndex, log, stratum, publicStratum, desktop, p2p, host: apiHost, port: apiPort });
    if (stratum) await stratum.listen();
    await api.listen();
    await p2p.listen();
  } catch (e) {
    if (p2p) await p2p.close();
    if (stratum) await stratum.close();
    if (api) await api.close();
    if (chain) chain.close();
    await letGo();
    throw e;
  }
  return {
    params,
    chain,
    p2p,
    stratum,
    api,
    async close() {
      await api.close();
      if (stratum) await stratum.close();
      await p2p.close();
      chain.close();
      await letGo();
    },
  };
}
