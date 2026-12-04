// A node: the chain, the peer-to-peer network, the Stratum mining server and the HTTP
// API, wired together.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { getParams } from './params.js';
import { Chain } from './chain.js';
import { PeerNetwork } from './p2p.js';
import { StratumServer } from './stratum.js';
import { ApiServer } from './api.js';
import { sha256, toHex } from './util.js';

/**
 * One node to a data folder. Two would append to the same block file and write over each
 * other's records, and neither could start again afterwards.
 *
 * A node holds its folder by listening on a local socket named after it. The socket goes
 * away with the process however the process ends, so nothing is left to clear after a
 * crash or a power cut. Resolves with a function that lets the folder go.
 * Throws when another node answers there. When the socket cannot be made for some other
 * reason the node starts all the same and says so: this guard must never be what keeps
 * a chain from running.
 */
async function holdFolder(dataDir, log) {
  fs.mkdirSync(dataDir, { recursive: true });
  const name =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\hashstash-${toHex(sha256(Buffer.from(path.resolve(dataDir).toLowerCase()))).slice(0, 32)}`
      : path.join(dataDir, 'in-use.sock');
  const server = net.createServer((socket) => socket.destroy());
  const listen = () =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(name, () => {
        server.off('error', reject);
        resolve();
      });
    });
  const answers = () =>
    new Promise((resolve) => {
      const socket = net.connect(name);
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
    });
  try {
    try {
      await listen();
    } catch (e) {
      if (e.code !== 'EADDRINUSE') throw e;
      if (await answers()) {
        const taken = new Error(`another node is already using ${dataDir}. Two nodes on one data folder would write over each other's blocks. Give this one its own folder with --data.`);
        taken.code = 'FOLDER_IN_USE';
        throw taken;
      }
      // Nobody answers: the name was left behind by a process that is gone.
      if (process.platform !== 'win32') fs.rmSync(name, { force: true });
      await listen();
    }
  } catch (e) {
    if (e.code === 'FOLDER_IN_USE') throw e;
    log(`could not check whether another node is using ${dataDir} (${e.message}); starting anyway`);
    return async () => {};
  }
  server.unref();
  return () => new Promise((resolve) => server.close(() => resolve()));
}

/**
 * Starts a node and resolves once its servers are listening.
 * Ports default to the network's standard ports; pass 0 to pick free ones.
 * `peers` lists other nodes ("host:port") to connect to and stay connected to.
 */
export async function startNode({
  params = getParams(),
  dataDir = null,
  apiHost = '127.0.0.1',
  apiPort = params.apiPort,
  stratumHost = '127.0.0.1',
  stratumPort = params.stratumPort,
  p2pHost = '127.0.0.1',
  p2pPort = params.p2pPort,
  peers = [],
  startDifficulty,
  log = () => {},
} = {}) {
  const letGo = dataDir ? await holdFolder(dataDir, log) : async () => {};
  let chain;
  let p2p;
  let stratum;
  let api;
  try {
    chain = new Chain({ params, dataDir, log });
    p2p = new PeerNetwork({ chain, host: p2pHost, port: p2pPort, peers, log });
    stratum = new StratumServer({ chain, host: stratumHost, port: stratumPort, startDifficulty, log });
    api = new ApiServer({ chain, stratum, p2p, host: apiHost, port: apiPort });
    await stratum.listen();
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
      await stratum.close();
      await p2p.close();
      chain.close();
      await letGo();
    },
  };
}
