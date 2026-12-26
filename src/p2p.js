// Peer-to-peer: how nodes learn of each other's blocks and transactions.
//
// A connection starts with a hello from each side that names the network by its genesis
// hash. After that the two sides are equals and speak eight messages:
//
//   getheaders   "this is where I am (a locator): send me the headers after that"
//   headers      the answer: up to 2000 block headers of the sender's chain, in order
//   getblocks    "send me these blocks", by hash
//   block        one whole block: an answer to getblocks, or a new block passed on
//   tip          the header of the sender's newest block, to announce it or confirm
//                that the sender has caught up
//   tx           one transaction passed on
//   ping, pong   to notice a dead connection
//
// Headers come first because a header is small and proves the work behind it. A node
// asks for bodies only along the header chain with the most work, so it never downloads
// or runs blocks for a branch that could not win. A new block is sent whole to every
// peer that has the block before it, and as a header to peers further behind, which
// then ask for what they are missing.
//
// Every message is framed as "BHP1" | type (1 byte) | payload length (4 bytes) | payload.
// Nothing a peer sends is trusted: sizes are capped, blocks and headers are checked by
// the chain before anything else happens, and a peer that sends something invalid is
// disconnected. Nor may a peer take up this node's memory: what it sends is not kept
// waiting for more than a message's worth, and what it asks for and does not read is
// not queued without end.
import net from 'node:net';
import crypto from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { toHex } from './util.js';
import { hashHeader } from './pow.js';
import { BlockError } from './chain.js';
import { TxError } from './consensus.js';
import { MAX_BLOCK_BYTES } from './block.js';
import { Places, addressOf } from './places.js';
import { MAX_SEED_PEERS, parseSeeds, resolveSeeds } from './discovery.js';

const MAGIC = Buffer.from('BHP1');
const HEAD = 9;
const HELLO = 1;
const GETHEADERS = 2;
const HEADERS = 3;
const GETBLOCKS = 4;
const BLOCK = 5;
const TX = 6;
const PING = 7;
const PONG = 8;
const TIP = 9;

const VERSION = 2;
const MAX_HEADERS = 2000; // headers in one message
const MAX_HASHES = 64; // hashes in a locator or a getblocks
const WINDOW = 16; // blocks asked for at a time, at most
const MAX_REPLY_BYTES = 8 * 1024 * 1024; // blocks sent in answer to one getblocks
const TX_BATCH_BYTES = 64 * 1024; // wait for a batch to drain before sending more (one larger tx may go alone)
const TX_BATCH_SIZE = 32;
const SEED_REFRESH_MS = 60_000;
const SEED_DEADLINE_MS = 6000;

/** Message types, by name. */
export const MESSAGE = { HELLO, GETHEADERS, HEADERS, GETBLOCKS, BLOCK, TX, PING, PONG, TIP };

function prefix(type, payload) {
  const head = Buffer.alloc(HEAD);
  MAGIC.copy(head, 0);
  head[4] = type;
  head.writeUInt32LE(payload.length, 5);
  return head;
}

/** One message as it goes over the wire. */
export function frame(type, payload) {
  return Buffer.concat([prefix(type, payload), payload]);
}

function encodeHashes(hashes) {
  const count = Buffer.alloc(2);
  count.writeUInt16LE(hashes.length);
  return Buffer.concat([count, ...hashes]);
}

/** Returns the hashes, or null if the payload is not a well-formed list of at most MAX_HASHES. */
function decodeHashes(payload) {
  if (payload.length < 2) return null;
  const count = payload.readUInt16LE(0);
  if (count > MAX_HASHES || payload.length !== 2 + 32 * count) return null;
  const out = [];
  for (let i = 0; i < count; i++) out.push(payload.subarray(2 + 32 * i, 34 + 32 * i));
  return out;
}

function parseAddress(text) {
  const name = String(text);
  const cut = name.lastIndexOf(':');
  const port = Number(name.slice(cut + 1));
  if (cut < 1 || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`a peer is given as HOST:PORT, not "${text}"`);
  let host = name.slice(0, cut);
  if (host.startsWith('[') && host.endsWith(']') && net.isIPv6(host.slice(1, -1))) host = host.slice(1, -1);
  return { host, port, name };
}

// A deep fork can run out of loose-header space before it catches up.
// Check its work without indexing it, saving one digest per page. Only
// after it overtakes the tip do we request those pages again, one at a
// time, checking each against the scan before fetching its blocks.
class ForkScan {
  constructor(chain, fork) {
    this.chain = chain;
    this.fork = fork;
    this.cursor = fork;
    this.width = Math.max(1, Math.min(MAX_HEADERS, Math.floor(chain.maxLoose / 2)));
    this.marks = [];
    this.digest = crypto.createHash('sha256');
    this.count = 0;
    this.end = null;
    this.page = null;
  }

  // Bound even the list of digests. On a fork over eight million blocks
  // deep, resume from the last page checked in full and scan the rest.
  mark() {
    if (this.marks.length < 4096) this.marks.push({ count: this.count, digest: this.digest.digest() });
    this.digest = crypto.createHash('sha256');
    this.count = 0;
  }

  read(payload) {
    for (let at = 2; at < payload.length; at += 80) {
      const bytes = payload.subarray(at, at + 80);
      if (!this.end) {
        this.cursor = this.chain.scanHeader(this.cursor, bytes);
        this.digest.update(bytes);
        if (++this.count === this.width) this.mark();
        if (this.cursor.work <= this.chain.tip.work) continue;
        if (this.count) this.mark();
        this.end = this.cursor;
        this.cursor = this.fork;
        this.buffer = Buffer.allocUnsafe(80 * this.width);
        return;
      }

      bytes.copy(this.buffer, 80 * this.count);
      this.digest.update(bytes);
      if (++this.count !== this.marks[0].count) {
        if (at + 80 === payload.length) this.cursor = { hash: hashHeader(bytes) };
        continue;
      }
      if (!this.digest.digest().equals(this.marks.shift().digest)) throw new BlockError('changed-fork', 'header page differs from the verified scan');
      // Defer eviction for at most one page. fetch() immediately selects
      // the best available download and runs any outstanding pruning.
      for (let i = 0; i < this.count; i++) {
        this.page = this.chain.addHeader(this.buffer.subarray(80 * i, 80 * i + 80), { deferPrune: true });
        if (this.page.status === 'invalid') throw new BlockError('invalid', 'invalid block on scanned fork');
      }
      this.cursor = this.page;
      this.digest = crypto.createHash('sha256');
      this.count = 0;
      return;
    }
  }
}

export class PeerNetwork extends EventEmitter {
  /**
   * chain   the Chain this node keeps
   * host    interface to accept peers on; port 0 picks a free one
   * peers   addresses ("host:port") to connect to and stay connected to
   * seeds   optional DNS names ("hostname" or "hostname:port") for discovering public peers
   */
  constructor({
    chain,
    host = '127.0.0.1',
    port = 0,
    peers = [],
    seeds = [],
    seedResolver = null, // a dedicated DNS resolver, replaceable in tests
    maxInbound = 32, // places for nodes that call this one: who gets one, and who gives one up, is in places.js
    maxQueued = null, // bytes that may wait for one peer to read them; by default one answer and two blocks of the size in force
    log = () => {},
    tickMs = 5000, // how often to look for dead peers and stuck requests
    requestMs = 20_000, // how long a peer gets to answer before someone else is asked
    pingMs = 30_000,
    deadMs = 90_000, // silence that ends a connection, and the longest one message may take to arrive
    handshakeMs = 10_000,
    retryMs = 1000, // first wait before dialling a lost peer again; doubles up to 30 seconds
    window = WINDOW,
    headersPerMessage = MAX_HEADERS,
  }) {
    super();
    Object.assign(this, { chain, host, port, maxQueued, log, tickMs, requestMs, pingMs, deadMs, handshakeMs, retryMs, window, headersPerMessage });
    this.nonce = crypto.randomBytes(8).toString('hex'); // tells this node apart from the others, and from itself
    this.targets = peers.map((text) => ({ ...parseAddress(text), peer: null, delay: retryMs, timer: null, twin: null }));
    this.seeds = parseSeeds(seeds, chain.params.p2pPort);
    this.seedResolver = this.seeds.length ? seedResolver ?? new Resolver({ timeout: 2000, tries: 2 }) : null;
    this.seedDeadline = null;
    this.nextDiscovery = 0;
    this.connections = new Set();
    this.places = new Places(maxInbound);
    this.inflight = new Map(); // block hash -> { peer, at, bytes } for each request still pending
    this.deferred = new Set(); // block hashes that came when there was no room to keep them: asked for again in their turn
    this.nextId = 1;
    this.server = null;
    this.timer = null;
    this.running = false;
    this.onTip = (event) => this.relayTip(event);
    this.onTx = (tx, source) => this.relayTx(tx, source);
  }

  listen() {
    return new Promise((resolve, reject) => {
      this.server = net.createServer((socket) => this.accept(socket));
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.off('error', reject);
        // From here on a failure of the listening socket (no file handles left, say) is logged. Left unheard it would end the process.
        this.server.on('error', (e) => this.log(`the listening socket reported an error: ${e.message}`));
        this.port = this.server.address().port;
        this.running = true;
        this.chain.on('tip', this.onTip);
        this.chain.on('tx', this.onTx);
        this.timer = setInterval(() => {
          try {
            this.tick();
          } catch (e) {
            this.log(`error in the periodic check: ${e.stack ?? e}`);
          }
        }, this.tickMs);
        this.timer.unref();
        for (const target of this.targets) this.dial(target);
        if (this.seedResolver) this.discover();
        resolve(this.port);
      });
    });
  }

  close() {
    this.running = false;
    clearInterval(this.timer);
    clearTimeout(this.seedDeadline);
    this.seedDeadline = null;
    this.seedResolver?.cancel();
    this.chain.off('tip', this.onTip);
    this.chain.off('tx', this.onTx);
    for (const target of this.targets) clearTimeout(target.timer);
    for (const peer of [...this.connections]) this.drop(peer, 'this node is stopping');
    return new Promise((resolve) => {
      if (!this.server) resolve();
      else this.server.close(() => resolve());
    });
  }

  /** Adds a node ("host:port") to connect to and stay connected to. */
  connect(address) {
    const target = { ...parseAddress(address), peer: null, delay: this.retryMs, timer: null, twin: null };
    this.targets.push(target);
    this.dial(target);
  }

  /** Stop dialling this address. Leave independent inbound connections alone. */
  disconnect(address) {
    const removed = this.targets.filter((target) => target.name === address);
    if (!removed.length) return false;
    this.targets = this.targets.filter((target) => target.name !== address);
    for (const target of removed) {
      clearTimeout(target.timer);
      if (target.peer) this.drop(target.peer, 'removed from the peer list');
    }
    return true;
  }

  /** Configured addresses include dials still waiting for a connection or a hello. */
  configuredPeers() {
    return this.targets.map((target) => {
      const linked = target.peer?.ready ? target.peer : this.connectedTwin(target);
      return {
        address: target.name,
        status: linked ? 'connected' : target.peer ? 'connecting' : 'retrying',
        height: linked?.height ?? null,
      };
    });
  }

  /** Discovered addresses live for a single dial. Connected peers can stay,
   * but a fresh lookup must vouch for an address before we try it again. */
  async discover() {
    if (!this.running || !this.seedResolver || this.seedDeadline) return;
    const deadline = setTimeout(() => this.seedResolver.cancel(), SEED_DEADLINE_MS);
    deadline.unref();
    this.seedDeadline = deadline;
    try {
      const addresses = await resolveSeeds(this.seeds, this.seedResolver);
      if (!this.running || this.seedDeadline !== deadline) return;
      if (!addresses.length) this.log('DNS seeds returned no public peer addresses. Will retry.');
      const known = new Set(this.targets.map((target) => target.name));
      let room = MAX_SEED_PEERS;
      for (const { target, host } of this.connections) {
        if (!target) continue;
        if (target.discovered) room--;
        known.add(target.name);
        if (host) known.add(`${host}:${target.port}`);
      }
      for (const target of addresses) {
        if (room <= 0) break;
        if (known.has(target.name)) continue;
        this.dial({ ...target, discovered: true });
        room--;
      }
    } catch (e) {
      this.log(`DNS seed lookup failed: ${e.message}`);
    } finally {
      clearTimeout(deadline);
      if (this.seedDeadline === deadline) {
        this.seedDeadline = null;
        this.nextDiscovery = Date.now() + SEED_REFRESH_MS;
      }
    }
  }

  /** Connected peers that have finished the handshake. */
  ready() {
    return [...this.connections].filter((peer) => peer.ready);
  }

  /** What the status page shows about each peer. */
  peers() {
    return this.ready().map((peer) => ({
      address: peer.address,
      direction: peer.inbound ? 'inbound' : 'outbound',
      height: peer.height,
      work: peer.work,
    }));
  }

  // -------------------------------------------------------------------------
  // Connections

  accept(socket) {
    const got = this.running ? this.places.enter(addressOf(socket)) : null;
    if (got === null) {
      socket.destroy(); // its address holds its share of the places already
      return;
    }
    // Every place was taken: the caller that has been of least use to this node makes way.
    if (got.leaves !== null) this.drop(got.leaves.who, 'made way for a new caller');
    const peer = this.setup(socket, null);
    peer.place = got.place;
    got.place.who = peer;
  }

  /** The peer has sent something this node did not have, and took: that counts when its place is wanted. */
  useful(peer) {
    if (peer.place !== null) this.places.used(peer.place);
  }

  dial(target) {
    if (!this.running || target.peer) return;
    const socket = net.connect({ host: target.host, port: target.port });
    target.peer = this.setup(socket, target);
  }

  setup(socket, target) {
    const inbound = target === null;
    const peer = {
      id: this.nextId++,
      socket,
      inbound,
      target,
      address: inbound ? `${socket.remoteAddress}:${socket.remotePort}` : target.name,
      host: inbound ? addressOf(socket) : null, // set for a dialled peer once it is connected
      place: null, // its place among the callers, if it called (see accept)
      ready: false,
      closed: false,
      reason: null,
      nonce: null,
      work: 0n, // the most work this peer's chain is known to have
      height: 0,
      reportsTip: false,
      txTip: null, // the peer's active tip, as distinct from headers it may have but not yet applied
      txSeen: new WeakSet(),
      txIndex: 0,
      sendingTx: false,
      largeReply: null, // one large write may exceed the usual reply budget until it drains
      downloading: null, // current partial frame, only for a block requested here
      chunks: [], // what has arrived of a message that is not complete yet
      buffered: 0, // bytes in chunks
      need: HEAD, // bytes that have to be there before anything can be read
      partialSince: 0, // when the first of those bytes arrived
      statedWork: 0n, // the work this node's hello told it of
      askedHeaders: 0, // when headers were last asked for and not yet answered
      askedFrom: null, // the header they were asked from
      lastHeader: null, // the last header it sent in an answer
      scan: null, // two-pass download only for a fork that outgrew the header cache
      scanRetried: false, // allow one restart if the peer changed branches during the scan
      offered: null, // end of the branch it can serve, identified by a checked header
      retraced: -1, // height its last answer ended at, if that answer held nothing new (see onHeaders)
      more: false, // it has more headers to give than it has sent so far
      answeredAt: 0, // when it last sent a block it had been asked for
      answering: false, // headers it asked for are on their way out to it (see onGetHeaders)
      lastHeard: Date.now(),
      lastPing: 0,
      handshake: null,
    };
    this.connections.add(peer);
    socket.setNoDelay(true);
    socket.on('data', (data) => this.guard(peer, () => this.read(peer, data)));
    socket.on('error', () => {}); // 'close' follows and does the work
    socket.on('close', () => this.guard(peer, () => this.gone(peer)));
    peer.handshake = setTimeout(() => this.drop(peer, 'said nothing'), this.handshakeMs);
    peer.handshake.unref();
    if (inbound) this.sendHello(peer);
    else {
      socket.once('connect', () =>
        this.guard(peer, () => {
          peer.host = addressOf(socket);
          this.sendHello(peer);
        }),
      );
    }
    return peer;
  }

  /** Nothing a peer does may take the node down: an unexpected error only costs that peer its connection. */
  guard(peer, action) {
    try {
      action();
    } catch (e) {
      this.log(`error while handling peer ${peer.address}: ${e.stack ?? e}`);
      this.drop(peer, 'internal error');
    }
  }

  drop(peer, reason) {
    if (peer.closed) return;
    peer.reason = reason;
    peer.socket.destroy();
    this.gone(peer);
  }

  gone(peer) {
    if (peer.closed) return;
    peer.closed = true;
    clearTimeout(peer.handshake);
    this.connections.delete(peer);
    if (peer.place !== null) this.places.leave(peer.place);
    peer.chunks = [];
    for (const [hex, asked] of this.inflight) if (asked.peer === peer.id) this.inflight.delete(hex);
    if (peer.ready) this.log(`peer ${peer.address} disconnected${peer.reason ? `: ${peer.reason}` : ''}`);
    else if (peer.reason && peer.reason !== 'this node is stopping') this.log(`peer ${peer.address} refused: ${peer.reason}`);
    this.emit('gone', peer);
    if (!this.running) return;
    if (peer.target && !peer.target.discovered && this.targets.includes(peer.target)) {
      peer.target.peer = null;
      this.redial(peer.target);
    }
    this.fetch(); // what it was asked for has to come from someone else
  }

  // Two nodes that list each other keep one connection between them, not two.
  connectedTwin({ twin }) {
    return twin && this.ready().find((peer) => peer.nonce === twin.nonce && peer.host === twin.host);
  }

  redial(target) {
    clearTimeout(target.timer);
    target.timer = setTimeout(() => {
      if (this.connectedTwin(target)) this.redial(target);
      else this.dial(target);
    }, target.delay);
    target.timer.unref();
    target.delay = Math.min(target.delay * 2, 30_000);
  }

  // -------------------------------------------------------------------------
  // Messages

  /** `sent`, if given, is called once all of the message has been handed on for the peer to read. */
  send(peer, type, payload, sent = undefined) {
    if (peer.closed) return;
    // A historical block can be much larger than today's limit. Allow the
    // largest outstanding write, never their sum. A TIP or PONG queued while
    // it drains still has the same allowance. Explicit operator limits win.
    const bytes = HEAD + payload.length;
    const reply = Math.max(MAX_REPLY_BYTES, peer.largeReply?.bytes ?? 0, type === BLOCK ? bytes : 0);
    const most = this.maxQueued ?? reply + 2 * this.chain.blockBytes();
    if (peer.socket.writableLength + bytes > most) return this.drop(peer, 'does not read what it is sent');
    let done = sent;
    if (type === BLOCK && bytes > MAX_REPLY_BYTES) {
      const token = { bytes };
      peer.largeReply = token;
      done = (error) => {
        if (peer.largeReply === token) peer.largeReply = null;
        sent?.(error);
      };
    }
    // Do not copy a large body into a second block-sized buffer per peer.
    if (payload.length > TX_BATCH_BYTES && (type === BLOCK || type === TX)) {
      peer.socket.write(prefix(type, payload));
      peer.socket.write(payload, done);
    } else peer.socket.write(frame(type, payload), done);
  }

  /** The largest payload a message of this type may have from this peer; undefined for an unknown type. */
  cap(type, peer) {
    switch (type) {
      case HELLO:
        return 1024;
      case GETHEADERS:
      case GETBLOCKS:
        return 2 + 32 * MAX_HASHES;
      case HEADERS:
        return 2 + 80 * MAX_HEADERS;
      case BLOCK: {
        // Only a request on this peer can extend the current size limit. As
        // soon as the header arrives, read() restricts that to its own request.
        let limit = this.chain.blockBytes();
        for (const request of this.inflight.values()) {
          if (request.peer === peer.id) limit = Math.max(limit, request.bytes);
        }
        return limit;
      }
      case TIP:
        return 80;
      case TX:
        // A transaction that could not fit in a block is not worth reading.
        return this.chain.blockBytes();
      case PING:
      case PONG:
        return 8;
      default:
        return undefined;
    }
  }

  // Only actual progress on a requested body counts towards the short
  // request timeout. Never move partialSince: a frame still has a hard deadline.
  progress(peer) {
    const part = peer.downloading;
    if (!part || peer.buffered < part.next || this.inflight.get(part.hash) !== part.request) return;
    part.next = peer.buffered + TX_BATCH_BYTES;
    peer.answeredAt = peer.lastHeard;
    // A header answer cannot overtake the body on the same TCP stream.
    if (peer.askedHeaders) peer.askedHeaders = peer.lastHeard;
  }

  read(peer, data) {
    peer.lastHeard = Date.now();
    if (peer.buffered === 0) peer.partialSince = peer.lastHeard;
    peer.chunks.push(data);
    peer.buffered += data.length;
    // Until all of a message is here its pieces are only collected. Joining them on
    // every arrival would copy a large block over and over as it comes in.
    if (peer.buffered < peer.need) return this.progress(peer);
    peer.downloading = null;
    const buf = peer.chunks.length === 1 ? peer.chunks[0] : Buffer.concat(peer.chunks);
    let at = 0;
    peer.need = HEAD;
    while (!peer.closed && buf.length - at >= HEAD) {
      if (!buf.subarray(at, at + 4).equals(MAGIC)) return this.drop(peer, 'does not speak this protocol');
      const type = buf[at + 4];
      const length = buf.readUInt32LE(at + 5);
      // Hello comes first. From a peer that has not said it, nothing else is waited for, of whatever size.
      if (!peer.ready && type !== HELLO) return this.drop(peer, 'spoke before saying hello');
      const cap = this.cap(type, peer);
      if (cap === undefined || length > cap) return this.drop(peer, 'sent an unknown or oversized message');
      if (type === BLOCK && (length > this.chain.blockBytes() || length > TX_BATCH_BYTES)) {
        if (buf.length - at < HEAD + 80) {
          peer.need = HEAD + 80;
          break;
        }
        const hash = toHex(hashHeader(buf.subarray(at + HEAD, at + HEAD + 80)));
        const asked = this.inflight.get(hash);
        if (asked?.peer === peer.id) {
          if (length > asked.bytes) return this.drop(peer, 'sent an oversized block');
          if (buf.length - at < HEAD + length) peer.downloading = { hash, request: asked, next: HEAD + TX_BATCH_BYTES };
        } else if (length > this.chain.blockBytes()) return this.drop(peer, 'sent an oversized block');
      }
      if (buf.length - at < HEAD + length) {
        peer.need = HEAD + length;
        break;
      }
      const payload = buf.subarray(at + HEAD, at + HEAD + length);
      at += HEAD + length;
      this.handle(peer, type, payload);
    }
    if (peer.closed) return undefined;
    // What is left is the start of the next message. It is copied out if it is small, so
    // that it does not keep a large message that came with it in memory.
    let rest = buf.subarray(at);
    if (at > 0 && rest.length > 0 && rest.length < buf.length / 2) rest = Buffer.from(rest);
    peer.chunks = rest.length > 0 ? [rest] : [];
    peer.buffered = rest.length;
    if (at > 0) peer.partialSince = rest.length > 0 ? Date.now() : 0;
    this.progress(peer);
    return undefined;
  }

  handle(peer, type, payload) {
    switch (type) {
      case HELLO:
        return this.onHello(peer, payload);
      case GETHEADERS:
        return this.onGetHeaders(peer, payload);
      case HEADERS:
        return this.onHeaders(peer, payload);
      case GETBLOCKS:
        return this.onGetBlocks(peer, payload);
      case BLOCK:
        return this.onBlock(peer, payload);
      case TIP:
        return this.onTipMessage(peer, payload);
      case TX:
        return this.onTxMessage(peer, payload);
      case PING:
        return this.send(peer, PONG, payload);
      default:
        return undefined; // pong: hearing it was the point
    }
  }

  sendHello(peer) {
    const hello = {
      v: VERSION,
      chain: toHex(this.chain.chainId),
      nonce: this.nonce,
      height: this.chain.tip.height,
      work: this.chain.tip.work.toString(16),
      tip: this.chain.tip.hex,
    };
    peer.statedWork = this.chain.tip.work;
    this.send(peer, HELLO, Buffer.from(JSON.stringify(hello)));
  }

  onHello(peer, payload) {
    let hello;
    try {
      hello = JSON.parse(payload.toString('utf8'));
    } catch {
      return this.drop(peer, 'sent a hello that cannot be read');
    }
    if (peer.ready) return this.drop(peer, 'said hello twice');
    const wellFormed =
      hello !== null &&
      typeof hello === 'object' &&
      typeof hello.nonce === 'string' &&
      typeof hello.work === 'string' &&
      /^[0-9a-f]{1,64}$/.test(hello.work) &&
      Number.isSafeInteger(hello.height) &&
      hello.height >= 0;
    if (!wellFormed) return this.drop(peer, 'sent a hello that cannot be read');
    if (hello.v !== VERSION) return this.drop(peer, 'speaks another version of the protocol');
    if (hello.chain !== toHex(this.chain.chainId)) return this.drop(peer, 'is on another chain');
    if (hello.nonce === this.nonce) return this.drop(peer, 'is this node itself');

    // Two nodes that dialled each other end up with two connections. Both sides keep the
    // one made by the node with the smaller nonce, so they agree on which one goes. That
    // is only said of two connections with the same address at the other end: a nonce is
    // sent in every hello, and a stranger repeating someone else's must not cost that
    // someone their connection.
    const twin = this.ready().find((other) => other.nonce === hello.nonce && other.host === peer.host);
    if (twin) {
      const keepInbound = hello.nonce < this.nonce;
      // Two outbound dials can meet the same node when a configured peer
      // is also a seed answer. Prefer the explicitly configured connection.
      const bothOutbound = !peer.inbound && !twin.inbound;
      const loser = bothOutbound ? (peer.target.discovered ? peer : twin) : (peer.inbound === keepInbound ? twin : peer);
      if (loser.target) loser.target.twin = { nonce: hello.nonce, host: peer.host };
      this.drop(loser, 'is already connected');
      if (loser === peer) return undefined;
    }

    clearTimeout(peer.handshake);
    peer.ready = true;
    peer.nonce = hello.nonce;
    peer.work = BigInt(`0x${hello.work}`);
    peer.height = hello.height;
    // Older v2 nodes only report work and height. Equal work alone need not mean the same branch.
    peer.reportsTip = typeof hello.tip === 'string' && /^[0-9a-f]{64}$/.test(hello.tip);
    if (peer.reportsTip) peer.txTip = hello.tip;
    else if (peer.work === this.chain.tip.work && peer.height === this.chain.tip.height) peer.txTip = this.chain.tip.hex;
    if (peer.target) peer.target.delay = this.retryMs;
    this.log(`peer ${peer.address} connected (${peer.inbound ? 'it called' : 'called it'}); it is at block ${hello.height}`);
    this.emit('peer', peer);
    // This node's hello may be out of date by now: a block that came in after it was sent
    // went only to the peers that were ready then.
    if (this.chain.tip.work > peer.statedWork && this.chain.tip.work > peer.work) this.send(peer, TIP, this.chain.headerOf(this.chain.tip));
    // Even a shorter branch may be the only one we can finish downloading.
    // Learn what this peer can serve independently of other peers' headers.
    if (peer.work > this.chain.tip.work) this.askHeaders(peer);
    this.flushTx(peer);
    return undefined;
  }

  askHeaders(peer) {
    if (peer.askedHeaders !== 0 || peer.closed) return;
    if (peer.scan) {
      const scan = peer.scan;
      if (scan.page?.status === 'header' && scan.end.work > this.chain.tip.work) return;
      if (scan.page?.status === 'valid') {
        peer.lastHeader = scan.page;
        peer.scanRetried = false;
      }
      if (scan.end && (!scan.marks.length || scan.end.work <= this.chain.tip.work || (scan.page && scan.page.status !== 'valid'))) {
        peer.scan = null;
      } else {
        peer.askedHeaders = Date.now();
        this.send(peer, GETHEADERS, encodeHashes([scan.cursor.hash]));
        return;
      }
    }
    peer.askedHeaders = Date.now();
    // Start from the checked tip, not another source's unfinished branch.
    // Subsequent batches continue from the end of this peer's own answer.
    const last = peer.lastHeader;
    const from = last && last.status !== 'invalid' && this.chain.entries.get(last.hex) === last ? last : this.chain.tip;
    peer.askedFrom = from;
    this.send(peer, GETHEADERS, encodeHashes(this.chain.locator(from).slice(0, MAX_HASHES)));
  }

  /** A tip can overtake a header batch in transit. The batch's last header
   * advances the pagination cursor without withdrawing the newer offer. */
  offer(peer, entry) {
    const last = peer.offered && this.chain.entries.get(peer.offered);
    if (!last || last.status === 'invalid' || entry.work > last.work) peer.offered = entry.hex;
  }

  /** A peer has shown this header: it should have the block, and its chain has at least that much work. */
  heard(peer, entry) {
    this.offer(peer, entry);
    if (entry.work > peer.work) {
      peer.work = entry.work;
      peer.height = entry.height;
    }
  }

  onGetHeaders(peer, payload) {
    const locator = decodeHashes(payload);
    if (locator === null) return this.drop(peer, 'sent a malformed request');
    // One question at a time. A node asks, waits for the answer, and asks again from where
    // that ended (see askHeaders): it never has two questions out. A question that comes
    // while the answer to the last one is still on its way out is from no such node, and a
    // few bytes of question would otherwise each fetch a large answer, one after another.
    if (peer.answering) return this.drop(peer, 'asked for headers again before its last answer had gone out');
    const theirs = locator.length > 0 ? this.chain.entries.get(toHex(locator[0])) : undefined;
    if (theirs && theirs.work > peer.work) peer.work = theirs.work; // the first hash is the best header it knows
    const headers = this.chain.headersAfter(locator, this.headersPerMessage); // a cut of what the chain keeps, copied in the lines that follow
    const count = Buffer.alloc(2);
    count.writeUInt16LE(headers.length / 80);
    peer.answering = true;
    return this.send(peer, HEADERS, Buffer.concat([count, headers]), () => {
      peer.answering = false;
    });
  }

  onHeaders(peer, payload) {
    if (payload.length < 2) return this.drop(peer, 'sent malformed headers');
    const count = payload.readUInt16LE(0);
    if (count > MAX_HEADERS || payload.length !== 2 + 80 * count) return this.drop(peer, 'sent malformed headers');
    // Headers are an answer, one to each question. (A new block's header comes as a tip message.)
    if (peer.askedHeaders === 0) return this.drop(peer, 'sent headers it was not asked for');
    const from = peer.askedFrom;
    peer.askedHeaders = 0;
    peer.askedFrom = null;
    if (peer.scan) {
      if (!count) {
        peer.scan = null;
        peer.more = false;
        peer.work = this.chain.tip.work;
        return this.fetch();
      }
      try {
        peer.scan.read(payload);
      } catch (e) {
        if (!(e instanceof BlockError)) throw e;
        // A peer can switch branches between requests, including in the
        // middle of a page. Retry from a normal locator once. No partial
        // page can authorize a block request.
        if (!peer.scanRetried && (e.code === 'orphan' || e.code === 'changed-fork')) {
          peer.scan = null;
          peer.scanRetried = true;
          peer.lastHeader = null;
          peer.retraced = -1;
          return this.askHeaders(peer);
        }
        if (e.code !== 'time-too-new') return this.drop(peer, `failed header scan: ${e.message}`);
        peer.scan = null;
        peer.work = this.chain.tip.work;
        return this.fetch();
      }
      peer.more = true;
      return this.fetch();
    }
    let last = null;
    let learned = false;
    for (let i = 0; i < count; i++) {
      const bytes = payload.subarray(2 + 80 * i, 82 + 80 * i);
      const known = this.chain.entries.has(toHex(hashHeader(bytes)));
      let entry;
      try {
        entry = this.chain.addHeader(bytes);
      } catch (e) {
        if (!(e instanceof BlockError)) throw e;
        // Dated in the future: nothing wrong with the peer, but the rest of this batch cannot be placed yet.
        if (e.code === 'time-too-new') break;
        // An answer starts from a block this node named, so every header in it has a place here. One without is no answer.
        if (e.code === 'orphan') return this.drop(peer, 'answered with headers that do not follow from what it was asked');
        if (e.code === 'low-work') {
          peer.scan = new ForkScan(this.chain, e.fork);
          peer.lastHeader = e.fork;
          peer.more = true;
          return this.fetch();
        }
        return this.drop(peer, `sent an invalid header: ${e.message}`);
      }
      if (entry.status === 'invalid') return this.drop(peer, 'follows a chain that breaks the rules');
      this.heard(peer, entry);
      if (!known) learned = true;
      last = entry;
    }
    // Did the answer lead anywhere: to headers this node did not have, or further along
    // the chain it was asked from?
    const further = last !== null && from !== null && last.height > from.height && this.chain.ancestor(last, from.height) === from;
    // An answer made only of headers this node has can still be the way to ones it has
    // not: when the peer has changed branch, its answer starts over from the last block
    // the two have in common. That is followed for as long as each such answer ends
    // higher than the one before, which cannot go on for ever.
    const onward = last !== null && !learned && !further && last.height > peer.retraced;
    if (last !== null && (learned || further || onward)) {
      peer.retraced = onward ? last.height : -1;
      // There may be more where these came from. That is asked from where these end, once
      // the blocks for these are in, and until an answer brings nothing: what the peer
      // said of its work earlier is no guide, since its chain may have changed since.
      peer.lastHeader = last;
      peer.more = true;
    } else {
      // It did not. Whatever the peer said, it has shown no more than this node already
      // knew, and it is not asked the same thing over and over.
      peer.more = false;
      peer.retraced = -1;
      if (peer.work > this.chain.downloadTip.work) peer.work = this.chain.downloadTip.work;
    }
    return this.fetch();
  }

  /** The header of a peer's newest block, sent without being asked. */
  onTipMessage(peer, payload) {
    if (payload.length !== 80) return this.drop(peer, 'sent a malformed header');
    let entry;
    try {
      entry = this.chain.addHeader(payload);
    } catch (e) {
      if (!(e instanceof BlockError)) throw e;
      if (e.code === 'time-too-new') return undefined;
      // This node is missing what comes before it: ask how to get there. One question at a
      // time, so a peer sending headers out of nowhere is asked once and has to answer.
      if (e.code === 'orphan') return this.askHeaders(peer);
      if (e.code === 'low-work') return this.drop(peer, 'sends headers of a branch with too little work behind it');
      return this.drop(peer, `sent an invalid header: ${e.message}`);
    }
    if (entry.status === 'invalid') return this.drop(peer, 'follows a chain that breaks the rules');
    this.heard(peer, entry);
    if (entry.work >= peer.work) {
      peer.txTip = entry.hex;
      this.flushTx(peer);
    }
    return this.fetch();
  }

  onGetBlocks(peer, payload) {
    const hashes = decodeHashes(payload);
    if (hashes === null) return this.drop(peer, 'sent a malformed request');
    let sent = 0;
    for (const hash of hashes) {
      const entry = this.chain.entries.get(toHex(hash));
      if (!entry || entry.status !== 'valid' || entry === this.chain.genesis) continue;
      // Check before reading a possibly large historical body from disk.
      if (sent > 0 && sent + entry.length > MAX_REPLY_BYTES) break;
      this.send(peer, BLOCK, this.chain.rawOf(entry));
      if (peer.closed) break;
      sent += entry.length;
      if (entry.work > peer.work) {
        peer.work = entry.work; // once this arrives, it has that much
        peer.height = entry.height;
      }
      // Older nodes do not confirm activation. Put the transactions after the block on this socket.
      if (!peer.reportsTip && entry === this.chain.tip) {
        peer.txTip = entry.hex;
        this.flushTx(peer);
      }
    }
    return undefined;
  }

  onBlock(peer, payload) {
    if (payload.length < 80) return this.drop(peer, 'sent a malformed block');
    const hex = toHex(hashHeader(payload.subarray(0, 80)));
    const asked = this.inflight.get(hex);
    if (asked && asked.peer === peer.id) peer.answeredAt = Date.now(); // it is sending what it was asked for
    this.inflight.delete(hex);
    let result;
    try {
      result = this.chain.receive(payload, { source: peer.id });
    } catch (e) {
      if (!(e instanceof BlockError)) throw e;
      if (e.code === 'orphan') return this.askHeaders(peer); // this node is missing what comes before it
      if (e.code === 'time-too-new') return undefined;
      return this.drop(peer, `sent an invalid block: ${e.message}`);
    }
    if (result.status === 'tip' || result.status === 'side') this.useful(peer); // a block this node did not have, checked
    // An unsolicited block can extend a branch before its parents' bodies arrive.
    if (!asked) this.offer(peer, result.entry);
    if (result.entry.work > peer.work) {
      peer.work = result.entry.work;
      peer.height = result.entry.height;
    }
    // A block from two peers changes our tip only once. The other sender is
    // caught up as well, even if our own copy crossed its copy on the wire.
    if (result.entry === this.chain.tip && result.entry.work === peer.work) {
      peer.txTip = result.entry.hex;
      this.flushTx(peer);
    }
    // Only its header was kept: the block came before the one it builds on, and there was
    // no room to hold it. Asking for it again right away would only bring it again.
    if (result.status === 'header' && result.entry.prev.status !== 'valid') {
      if (this.deferred.size >= 10_000) this.deferred.clear();
      this.deferred.add(hex);
    } else this.deferred.delete(hex);
    return this.fetch();
  }

  onTxMessage(peer, payload) {
    try {
      this.chain.addTx(payload, { source: peer.id });
      this.useful(peer); // a transaction this node did not have, in order
    } catch (e) {
      if (e.code === 'pending-storage') return undefined; // local disk failure
      if (!(e instanceof TxError)) throw e;
      // A node passes on what it has taken itself, and it takes nothing that cannot be read
      // or that its sender did not sign. Whoever sends such a thing is no node doing its work.
      if (e.code === 'malformed') return this.drop(peer, 'sent a transaction that cannot be read');
      if (e.code === 'bad-signature') return this.drop(peer, 'sent a transaction with a bad signature');
      // Anything else an honest peer sends too: one that is already waiting here, or that
      // is in order on its chain and not on this node's, a block apart.
      return undefined;
    }
    return undefined;
  }

  // -------------------------------------------------------------------------
  // Keeping up

  /** Asks for the next bodies this node needs, from peers that should have them. */
  fetch() {
    if (!this.running) return;
    const ready = this.ready();
    const scans = ready.map((p) => p.scan).filter((scan) => scan?.end);
    const target = this.chain.selectDownload(ready.map((p) => p.offered).filter(Boolean), scans);
    const missing = this.chain.missingBodies(this.window);
    // A request for a block that is no longer wanted (it came another way, or the header
    // chain with the most work is another one now) is not remembered.
    const wanted = new Set(missing.map((entry) => entry.hex));
    for (const hex of this.inflight.keys()) if (!wanted.has(hex)) this.inflight.delete(hex);
    if (missing.length === 0) {
      // Even if a different, unavailable branch has more work, continue a
      // reachable side branch across as many header batches as it needs.
      const peer = ready.find((p) => p.more && !p.askedHeaders);
      if (peer) {
        peer.more = false;
        this.askHeaders(peer);
      }
      return;
    }
    const now = Date.now();
    const byId = new Map(ready.map((peer) => [peer.id, peer]));
    // A request is waited on for as long as its peer keeps sending blocks it was asked
    // for: a long answer is not a missing one.
    const waiting = (asked) => now - Math.max(asked.at, byId.get(asked.peer)?.answeredAt ?? 0) < this.requestMs;
    // Only the peer that offered this branch (or another provider of the
    // same branch) is expected to have these blocks. Work alone cannot
    // establish this. Dropping a timed-out source calls fetch() again.
    for (const asked of this.inflight.values()) {
      const peer = byId.get(asked.peer);
      if (peer && !waiting(asked)) return this.drop(peer, 'did not send a block it was asked for');
    }
    const source = ready.find((p) => p.offered === target.hex || p.scan?.page === target);
    if (!source) return;
    // A fork may have larger blocks than our current branch. The first
    // missing body follows a checked parent. Replay only for an actual
    // download on the best header chain, never for arbitrary inbound data.
    const parent = missing[0].prev;
    if (parent.status !== 'valid') return; // held bodies are being released
    let bytes = this.chain.blockLimitAfter(parent);
    let height = parent.height + 1;
    let budget = MAX_REPLY_BYTES;
    const hashes = [];
    for (const entry of missing) {
      // At most one size step can land per intervening block. Start above
      // the rounded-down size to cover a fractional remainder. Stop before
      // a speculative limit would overrun a reply. One large body can go
      // alone when its actual parent is checked.
      while (height < entry.height && bytes <= budget) {
        bytes = Math.min(MAX_BLOCK_BYTES, Math.floor((bytes + 1) * 1.5));
        height++;
      }
      if (bytes > budget && entry !== missing[0]) break;
      budget -= bytes;
      if (this.deferred.has(entry.hex)) {
        if (entry.prev.status !== 'valid') continue; // wait until the previous block has been checked
        this.deferred.delete(entry.hex);
      }
      const pending = this.inflight.get(entry.hex);
      if (pending) {
        pending.bytes = bytes;
        continue;
      }
      this.inflight.set(entry.hex, { peer: source.id, at: now, bytes });
      hashes.push(entry.hash);
    }
    if (hashes.length) this.send(source, GETBLOCKS, encodeHashes(hashes));
  }

  tick() {
    const now = Date.now();
    if (this.seedResolver && now >= this.nextDiscovery) this.discover();
    for (const peer of this.ready()) {
      if (now - peer.lastHeard > this.deadMs) {
        this.drop(peer, 'went silent');
        continue;
      }
      // A message that has been arriving for that long is not going to: what there is of it is not kept.
      if (peer.partialSince !== 0 && now - peer.partialSince > this.deadMs) {
        this.drop(peer, 'did not finish a message');
        continue;
      }
      if (now - peer.lastHeard > this.pingMs && now - peer.lastPing > this.pingMs) {
        peer.lastPing = now;
        this.send(peer, PING, crypto.randomBytes(8));
      }
      if (peer.askedHeaders !== 0 && now - peer.askedHeaders > this.requestMs) {
        this.drop(peer, 'did not answer a request for headers');
        continue;
      }
      if (peer.work > this.chain.downloadTip.work) this.askHeaders(peer);
    }
    this.fetch(); // also asks someone else for what a slow peer did not send
  }

  /** The tip changed: pass the new block on to every peer that is behind it. */
  relayTip({ entry, source }) {
    const raw = this.chain.rawOf(entry);
    for (const peer of this.ready()) {
      // The chain has revalidated the queue. It can shrink or gain transactions at the front.
      peer.txIndex = 0;
      if (peer.id === source || peer.work >= entry.work) {
        if (peer.work > entry.work) continue;
        if (peer.id === source || !peer.reportsTip) peer.txTip = entry.hex;
        // Headers and even whole blocks can arrive out of order from different peers.
        // Only now can a sender safely replay transactions that spend this block's rewards.
        if (peer.reportsTip) this.send(peer, TIP, raw.subarray(0, 80));
      } else if (peer.work >= entry.prev.work) {
        // It has the block before this one: send the whole block.
        peer.work = entry.work;
        peer.height = entry.height;
        this.send(peer, BLOCK, raw);
        if (!peer.reportsTip) peer.txTip = entry.hex;
      } else {
        // It is further behind. The header is enough to tell it there is more, and it
        // will ask from where it is.
        this.send(peer, TIP, raw.subarray(0, 80)); // the block begins with its header
      }
      this.flushTx(peer);
    }
  }

  relayTx(tx, source) {
    for (const peer of this.ready()) {
      if (peer.id === source) peer.txSeen.add(tx);
      this.flushTx(peer);
    }
  }

  /** Catch-up and live relay share one cursor so new transactions cannot overtake earlier nonces. */
  flushTx(peer) {
    if (peer.closed || peer.sendingTx || peer.txTip !== this.chain.tip.hex) return;
    const pool = this.chain.mempool;
    const batch = [];
    let bytes = 0;
    while (peer.txIndex < pool.length && batch.length < TX_BATCH_SIZE) {
      const { tx, raw } = pool[peer.txIndex];
      // The chain keeps the same objects across tips, but decodes transactions from
      // displaced blocks anew. Weak references never keep a removed transaction alive.
      if (!peer.txSeen.has(tx)) {
        if (batch.length && bytes + HEAD + raw.length > TX_BATCH_BYTES) break;
        batch.push(raw);
        bytes += HEAD + raw.length;
        peer.txSeen.add(tx);
      }
      peer.txIndex++;
    }
    if (!batch.length) return;
    peer.sendingTx = true;
    const sent = () => setImmediate(() => this.guard(peer, () => {
      peer.sendingTx = false;
      this.flushTx(peer);
    }));
    for (let i = 0; i < batch.length; i++) this.send(peer, TX, batch[i], i === batch.length - 1 ? sent : undefined);
  }
}
