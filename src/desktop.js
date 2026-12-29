// The desktop app runs the normal full node. Its browser controls stay on
// loopback even when the operator opens the Stratum listener to other machines.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { isIPv4, isIPv6, SocketAddress } from 'node:net';
import { randomBytes } from 'node:crypto';
import { startNode } from './node.js';
import { defaultPeers, getPublicParams, privateIPv4, curvePeer } from './params.js';
export { privateIPv4 };
import { publicAddress } from './discovery.js';
import { checkPublicPort } from './port-check.js';

const LOCAL = '127.0.0.1';
const virtual = /virtual|vEthernet|vmware|virtualbox|hyper-v|docker|^veth|wsl|vpn|utun|^tun|^tap|^br-|^wg\d|tailscale|zerotier/i;

// Prefer ordinary Ethernet and Wi-Fi adapters. Keep other private interfaces
// selectable for hosts where a virtual adapter really is the intended LAN.
export function desktopInterfaces(network) {
  const found = new Map();
  for (const [name, rows] of Object.entries(network)) {
    for (const { internal, address } of rows || []) {
      if (!internal && privateIPv4(address) && !found.has(address)) found.set(address, { name, address });
    }
  }
  return [...found.values()].sort((a, b) => Number(virtual.test(a.name)) - Number(virtual.test(b.name)) ||
    a.name.localeCompare(b.name) || a.address.localeCompare(b.address));
}

class ControlError extends Error {
  constructor(status, message, workers) {
    super(message);
    this.status = status;
    this.workers = workers;
  }
}

// Direct peers may be on a LAN. Accept hostnames and literal addresses only,
// using the same spelling on disk, in the dashboard and in the retry list.
function peerAddress(input) {
  const match = typeof input === 'string' && /^(\[[a-f\d:.]+\]|[a-z\d.-]+)(?::(\d{1,5}))?$/i.exec(input.trim());
  const invalid = new ControlError(400, 'Enter a hostname, IPv4 address or [IPv6] address, optionally followed by :port.');
  if (!match) throw invalid;
  let host = match[1].toLowerCase().replace(/\.$/, '');
  const port = match[2] === undefined ? getPublicParams().p2pPort : Number(match[2]);
  if (port < 1 || port > 65535) throw new ControlError(400, 'Use a port from 1 to 65535.');
  if (host.startsWith('[')) {
    const address = host.slice(1, -1);
    if (!isIPv6(address)) throw invalid;
    host = '[' + new SocketAddress({ address, family: 'ipv6' }).address + ']';
  } else if (!isIPv4(host)) {
    const labels = host.split('.');
    if (host.length > 253 || /^(?:\d+|0x[\da-f]+)$/.test(labels.at(-1)) ||
        labels.some((label) => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label))) throw invalid;
  }
  if (host === '0.0.0.0' || host === '[::]') throw invalid;
  return host + ':' + port;
}

// Never accept an arbitrary bind host from a browser or a saved file.
function configuration(input, network) {
  if (input?.mode === 'local') return { mode: 'local' };
  if (input?.mode === 'lan') {
    const lan = desktopInterfaces(network).find((row) => row.address === input.lanAddress);
    if (!lan) throw new ControlError(400, 'Choose an available local network address.');
    return { mode: 'lan', lanAddress: lan.address, adapter: lan.name };
  }
  if (input?.mode === 'public') {
    if (!isIPv4(input.publicAddress) || !publicAddress(input.publicAddress)) {
      throw new ControlError(400, 'Enter your public IPv4 address.');
    }
    // A laptop may have moved to another network since public access was
    // enabled. Require a fresh choice if the IPv4 interfaces have changed.
    const addresses = Object.values(network).flat().filter((row) => row && !row.internal && isIPv4(row.address) &&
      !row.address.startsWith('169.254.')).map((row) => row.address).sort();
    if (!addresses.length) throw new ControlError(400, 'Connect to a network before enabling public access.');
    return { mode: 'public', publicAddress: input.publicAddress, addresses };
  }
  throw new ControlError(400, 'Choose a mining server mode.');
}

function bindHost(config) {
  if (config.mode === 'public') return '0.0.0.0';
  return config.lanAddress || LOCAL;
}

// Reuse the existing net.Server, template and chain subscriptions. Closing the
// HTTP server here would discard the very request that changed the setting.
async function rebind(stratum, host) {
  if (stratum.server.listening) {
    await new Promise((resolve) => {
      stratum.server.close(resolve);
      for (const c of stratum.clients) c.socket.destroy();
    });
  }
  stratum.server.listen(stratum.port, host);
  await once(stratum.server, 'listening');
  stratum.host = host;
}

async function readBody(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new ControlError(415, 'Expected JSON.');
  }
  const size = Number(req.headers['content-length']);
  if (!Number.isInteger(size) || size > 1024) throw new ControlError(413, 'Invalid request length.');
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* rejected below */ }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ControlError(400, 'Invalid settings.');
  return body;
}

function reply(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'Cross-Origin-Resource-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

export async function createDesktop({
  dataDir, settingsDir = dataDir, params = getPublicParams(), apiPort, p2pPort, stratumPort,
  peers = defaultPeers(params), offline = false,
  log = () => {}, onStop = () => {}, networkInterfaces = os.networkInterfaces, bind = rebind,
}) {
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const versionPattern = params.launch ? /^\d+\.\d+\.\d+(?:-rehearsal)?$/ : /^\d+\.\d+\.\d+$/;
  if (!versionPattern.test(version)) throw new Error('invalid desktop version');
  fs.mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
  const file = path.join(settingsDir, 'mining.json');
  const peerFile = path.join(settingsDir, 'peers.json');
  const indexFile = path.join(settingsDir, 'explorer.json');
  function checkedPeer(input) {
    const endpoint = peerAddress(input);
    if (!params.publicCurve && !curvePeer(params, endpoint)) throw new ControlError(400,
      params.launch ? 'Enter a loopback or private IP address for a rehearsal peer.' : 'Enter a loopback address.');
    return endpoint;
  }
  // Packaged smoke tests must not dial peers or restore a saved public listener.
  const defaults = offline ? [] : [...new Set(peers.map(checkedPeer))];
  const token = randomBytes(32).toString('hex');
  let node, pending, closing;
  let stopping = false;
  let warning = '';
  let peerWarning = '';
  let indexWarning = '';
  let config = { mode: 'local' };

  function indexChoice(settings) {
    if (typeof settings?.fullIndex !== 'boolean' || Object.keys(settings).length !== 1) {
      throw new ControlError(400, 'Choose whether to index the full history.');
    }
    return settings.fullIndex;
  }

  function loadIndex() {
    if (offline) return false;
    try {
      return indexChoice(JSON.parse(fs.readFileSync(indexFile, 'utf8')));
    } catch (err) {
      if (err.code !== 'ENOENT') {
        indexWarning = 'Could not read the saved history setting. Full indexing is off.';
        log(indexWarning);
      }
      return false;
    }
  }
  // The index is opened and closed with the chain. The saved choice is
  // separate from the running node's status until the next app launch.
  let fullIndex = loadIndex();

  function saveSetting(target, value, name) {
    const temp = target + '.' + randomBytes(8).toString('hex') + '.tmp';
    try {
      fs.writeFileSync(temp, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx', flush: true });
      fs.renameSync(temp, target);
    } catch (error) {
      log('Could not save ' + name + ': ' + error.message);
      if (error.code !== 'EEXIST') fs.rmSync(temp, { force: true });
      throw new ControlError(409, 'Could not save ' + name + '. Check the settings directory.');
    }
  }

  function loadPeers() {
    if (offline) return [];
    try {
      const saved = JSON.parse(fs.readFileSync(peerFile, 'utf8'));
      if (!Array.isArray(saved)) throw new Error('Expected a peer list.');
      return [...new Set(saved.map(checkedPeer))];
    } catch (err) {
      if (err.code === 'ENOENT') return defaults;
      // A broken file must not quietly re-enable peers the operator removed.
      peerWarning = 'Could not read the saved peer list. Add a peer or restore the defaults.';
      log(peerWarning);
      return [];
    }
  }

  function peerInfo() {
    return { peers: node.p2p.configuredPeers(), defaults, warning: peerWarning, token };
  }

  function changePeers({ action, address, allowEmpty }) {
    const current = new Set(node.p2p.configuredPeers().map((peer) => peer.address));
    const next = new Set(current);
    if (action === 'restore') {
      for (const peer of defaults) next.add(peer);
    } else if (action === 'add') {
      const peer = checkedPeer(address);
      if (current.has(peer)) throw new ControlError(409, 'This peer is already on the list.');
      next.add(peer);
    } else if (action === 'remove') {
      if (!next.delete(checkedPeer(address))) throw new ControlError(409, 'This peer is no longer on the list.');
      if (!next.size && allowEmpty !== true) throw new ControlError(409, 'Confirm removing the last peer to stop syncing.');
    } else {
      throw new ControlError(400, 'Unknown peer action.');
    }
    // Commit the list before changing any connections. Both steps are
    // synchronous so simultaneous edits from different tabs cannot race.
    saveSetting(peerFile, [...next], 'peers');
    for (const peer of current) if (!next.has(peer)) node.p2p.disconnect(peer);
    for (const peer of next) if (!current.has(peer)) node.p2p.connect(peer);
    peerWarning = '';
    return peerInfo();
  }

  const workers = () => node.stratum.miners().length;
  function info() {
    const interfaces = desktopInterfaces(networkInterfaces());
    const port = node.stratum.port;
    const host = config.publicAddress || config.lanAddress || LOCAL;
    return {
      mode: config.mode, interfaces, port, token, warning, workers: workers(), fullIndex, indexWarning,
      lanAddress: config.lanAddress || interfaces[0]?.address || '',
      publicAddress: config.publicAddress || '',
      endpoint: 'stratum+tcp://' + host + ':' + port,
      listening: node.stratum.server.listening,
    };
  }

  function checkWorkers(body) {
    const count = workers();
    if (count && body.disconnect !== true) throw new ControlError(409, 'This will disconnect active workers.', count);
  }

  async function apply(body, restore = false) {
    if (!params.publicCurve && body.mode !== 'local' && !(params.launch && body.mode === 'lan')) {
      throw new ControlError(400, 'Public mining is disabled on this test network.');
    }
    const next = configuration(body, networkInterfaces());
    if (restore && JSON.stringify(next) !== JSON.stringify(body)) {
      throw new ControlError(400, 'Network interfaces changed. Confirm your mining settings.');
    }
    const { stratum } = node;
    const change = !stratum.server.listening || bindHost(config) !== bindHost(next);
    if (change) checkWorkers(body);
    const temp = file + '.' + randomBytes(8).toString('hex') + '.tmp';
    // Reject new sockets during a transition, including while the settings
    // file is being committed. Only expose a new listener after success.
    let staged = false;
    try {
      if (!restore) {
        fs.writeFileSync(temp, JSON.stringify(next) + '\n', { mode: 0o600, flag: 'wx', flush: true });
        staged = true;
      }
      if (change) {
        stratum.acceptClient = () => false;
        await bind(stratum, bindHost(next));
      }
      if (staged) {
        fs.renameSync(temp, file);
        staged = false;
      }
      config = next;
      warning = '';
    } catch (error) {
      log('Stratum settings: ' + error.message);
      if (change && (!stratum.server.listening || stratum.host !== bindHost(config))) {
        try {
          await bind(stratum, bindHost(config));
        } catch {
          config = { mode: 'local' };
          warning = 'Could not restore the previous listener. Check your mining settings.';
          if (!stratum.server.listening) await bind(stratum, LOCAL);
        }
      }
      throw new ControlError(409, 'Could not apply mining settings. Check the network address, port and settings directory.');
    } finally {
      stratum.acceptClient = config.mode === 'lan' ? privateIPv4 : config.mode === 'local' ? (ip) => ip === LOCAL : undefined;
      if (staged) fs.rmSync(temp, { force: true });
    }
  }

  function close() {
    stopping = true;
    closing ??= (async () => {
      if (pending) await pending.catch(() => {});
      await node.close();
    })();
    return closing;
  }

  async function desktop(req, res) {
    try {
      if (!node || stopping) throw new ControlError(503, 'The node is starting or stopping.');
      const stop = req.url === '/api/desktop/stop';
      const check = req.url === '/api/desktop/check';
      const managePeers = req.url === '/api/desktop/peers';
      const manageIndex = req.url === '/api/desktop/index';
      const panel = (params.launch || params.publicCurve) && req.url === '/node';
      const host = LOCAL + ':' + node.api.port;
      const origin = 'http://' + host;
      const headers = req.headers;
      const forwarded = Object.keys(headers).some((k) => /^(forwarded$|via$|x-real-ip$|x-forwarded-)/.test(k));
      if ((!panel && !stop && !check && !managePeers && !manageIndex && req.url !== '/api/desktop') || forwarded || headers.host !== host ||
          req.socket.localAddress !== LOCAL || req.socket.remoteAddress !== LOCAL ||
          (headers.origin !== undefined && headers.origin !== origin) ||
          (headers['sec-fetch-site'] && headers['sec-fetch-site'] !== 'same-origin' &&
            !(panel && headers['sec-fetch-site'] === 'none'))) {
        throw new ControlError(404, 'Not found.');
      }
      if (panel) {
        if (req.method !== 'GET' && req.method !== 'HEAD') throw new ControlError(405, 'Method not allowed.');
        const { showPanel } = await import('./desktop-panel.js');
        return showPanel(req, res, params.publicCurve, version);
      }
      if (req.method === 'GET' && !stop && !check && !manageIndex) return reply(res, 200, managePeers ? peerInfo() : info());
      if (req.method !== 'POST') throw new ControlError(405, 'Method not allowed.');
      if (headers.origin !== origin || headers['x-hashstash-token'] !== token) {
        throw new ControlError(403, 'Reload the app and try again.');
      }
      const body = await readBody(req);
      if (stopping || pending) throw new ControlError(409, 'Another change is in progress.');
      if (offline && !stop) throw new ControlError(409, 'Desktop changes are disabled in offline mode.');
      if (managePeers) return reply(res, 200, changePeers(body));
      if (manageIndex) {
        const next = indexChoice(body);
        saveSetting(indexFile, { fullIndex: next }, 'the history setting');
        fullIndex = next;
        indexWarning = '';
        return reply(res, 200, { fullIndex });
      }
      if (check) {
        if (Object.keys(body).length) throw new ControlError(400, 'Unexpected check parameters.');
        if (config.mode !== 'public') throw new ControlError(409, 'Enable public mining before checking the connection.');
        pending = checkPublicPort(node.stratum, config.publicAddress);
        try {
          return reply(res, 200, { reachable: await pending });
        } catch (err) {
          throw new ControlError(503, err.message);
        } finally { pending = undefined; }
      }
      if (stop) {
        checkWorkers(body);
        stopping = true;
        res.once('close', () => close().then(() => onStop(), (err) => onStop(err)));
        return reply(res, 200, { stopping: true });
      }
      pending = apply(body);
      try { await pending; } finally { pending = undefined; }
      return reply(res, 200, info());
    } catch (err) {
      if (err instanceof ControlError) return reply(res, err.status, { error: err.message, workers: err.workers });
      log('Desktop controls: ' + err.message);
      return reply(res, 500, { error: 'Could not update the node.' });
    }
  }

  node = await startNode({ params, dataDir, apiPort, p2pPort, stratumPort, peers: loadPeers(), fullIndex, log, desktop });
  try {
    if (!offline && fs.existsSync(file)) {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      pending = apply(saved, true);
      await pending;
    }
  } catch (err) {
    if (!node.stratum.server.listening) {
      await node.close();
      throw err;
    }
    warning = 'Saved mining settings could not be restored. Only this computer can connect. Check your network settings.';
    log(warning);
  } finally { pending = undefined; }
  return { node, url: 'http://' + LOCAL + ':' + node.api.port + '/', close };
}
