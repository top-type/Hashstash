// A node: the chain, the peer-to-peer network, the Stratum mining server and the HTTP
// API, wired together.
import { getParams } from './params.js';
import { Chain } from './chain.js';
import { PeerNetwork } from './p2p.js';
import { StratumServer } from './stratum.js';
import { ApiServer } from './api.js';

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
  const chain = new Chain({ params, dataDir });
  let p2p;
  let stratum;
  let api;
  try {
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
    chain.close();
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
    },
  };
}
