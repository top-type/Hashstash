// Stratum v1 mining server: the protocol Bitcoin ASICs already speak.
//
// A miner connects, subscribes, and authorizes with its payout address as the username
// (optionally "address.workername"). The server then sends jobs; any share that also
// meets the network target is a block, and its reward goes to that address.
//
// Supported: mining.subscribe, mining.authorize, mining.submit, mining.configure with
// version rolling (BIP 310 / ASICBoost), mining.suggest_difficulty, mining.suggest_target,
// "d=<difficulty>" in the password, mining.extranonce.subscribe, and per-connection
// variable difficulty.
//
// A rented rig reaches the server through the rental market's proxy. Such a proxy may
// pass the rig's rolled version bits along in its shares without ever asking for version
// rolling itself, so those bits are accepted within the chain's mask from a connection
// that never negotiated one.
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { sha256d, toHex, fromHex, leToBigInt, bigMax, exa } from './util.js';
import { serializeHeader, hashHeader, difficulty, shareTarget, displayHash, work, DIFF1_TARGET } from './pow.js';
import { coinbaseParts } from './coinbase.js';
import { coinbaseBranch, rootFromBranch } from './merkle.js';
import { serializeBlock } from './block.js';
import { decodeAddress } from './keys.js';
import { BlockError } from './chain.js';
import { Places, addressOf } from './places.js';
import { createPortChecker } from './port-check.js';

const MAX_LINE = 16 * 1024; // longest message accepted from a miner
const MAX_JOBS = 256; // jobs remembered per connection for the current block
const MAX_SEEN = 50_000; // shares remembered per connection for duplicate detection
const MAX_BACKLOG = 1024 * 1024; // bytes queued for a client that is not reading
const HANDSHAKE_MS = 60 * 1000; // time allowed to subscribe and authorize
const IDLE_MS = 60 * 60 * 1000; // silence allowed from an authorized miner
const VARDIFF_SHARES = 24; // shares that are enough evidence to retarget
const HASHES_PER_DIFF1 = Number(work(DIFF1_TARGET));
const hashrate = (c, now) => Number(c.hashes) / Math.max((now - c.connected) / 1000, 1);

// Stratum error codes miners already understand.
const E_OTHER = 20;
const E_STALE = 21;
const E_DUPLICATE = 22;
const E_LOW_DIFFICULTY = 23;
const E_UNAUTHORIZED = 24;
const E_NOT_SUBSCRIBED = 25;

/** Stratum sends the previous block hash with every 4-byte word byte-swapped. */
export function swapWords(buf) {
  const out = Buffer.from(buf);
  for (let i = 0; i < out.length; i += 4) out.subarray(i, i + 4).reverse();
  return out;
}

const hex32 = (n) => (n >>> 0).toString(16).padStart(8, '0');
const isHex = (s, chars) => typeof s === 'string' && s.length === chars && /^[0-9a-fA-F]+$/.test(s);
// What a miner says about itself (its software, its worker name) ends up in the log and
// on an operator's terminal. Only plain printable characters are kept.
const printable = (text, most) => String(text).replace(/[^\x20-\x7e]/g, '').slice(0, most);

export class StratumServer extends EventEmitter {
  /**
   * chain             the Chain to mine on
   * host, port        where to listen (port 0 picks a free port)
   * startDifficulty   first share difficulty offered to a new connection
   * minDifficulty     lowest share difficulty ever sent. Defaults to 1, or to the
   *                   chain's easiest block difficulty when that is below 1 (the tests' chains).
   *                   ASIC firmware does not cope with difficulties below 1.
   * shareSeconds      share interval that variable difficulty aims for. Rental markets judge a
   *                   rig by its shares and ask pools for one every 10 to 60 seconds.
   * refreshSeconds    how often jobs are re-sent with a fresh timestamp
   * txRefreshMs       delay before new transactions are pushed to miners in a new job
   * maxConnections    places for miners. Who gets one, and who gives one up when they are
   *                   all taken, is in places.js: the same as for the nodes that call this one.
   * log               function receiving one-line log messages
   */
  constructor({
    chain,
    host = '127.0.0.1',
    port = 0,
    startDifficulty,
    minDifficulty,
    shareSeconds = 20,
    refreshSeconds = 30,
    txRefreshMs = 2000,
    maxConnections = 2000,
    log = () => {},
  }) {
    super();
    this.chain = chain;
    this.host = host;
    this.port = port;
    this.startDifficulty = startDifficulty ?? chain.params.startDifficulty;
    this.minDifficulty = minDifficulty ?? Math.min(1, difficulty(chain.limit));
    this.shareSeconds = shareSeconds;
    this.refreshSeconds = refreshSeconds;
    this.txRefreshMs = txRefreshMs;
    this.log = log;
    this.en1Size = chain.params.extranonce1Size;
    this.en2Size = chain.params.extranonce2Size;
    this.tag = Buffer.from(chain.params.coinbaseTag);
    if (this.tag.length > 24) throw new Error('coinbaseTag must be at most 24 bytes');
    this.clients = new Set();
    this.places = new Places(maxConnections);
    this.nextExtranonce = randomBytes(4).readUInt32BE();
    this.template = null;
    this.stats = { shares: 0, rejected: 0, blocks: 0 };
    this.txTimer = null;
    this.tickTimer = null;
    this.server = net.createServer((socket) => this.onConnection(socket));
    // Only an explicitly enabled public server can perform a callback.
    if (host === '0.0.0.0' && port === 3333 && process.env.HASHSTASH_CHECK_STRATUM === '1') {
      this.portChecker = createPortChecker();
    }
    this.onBlock = () => this.guard(() => this.refresh(true));
    this.onTx = () => {
      // Batch bursts of transactions into one job update.
      if (this.txTimer) return;
      this.txTimer = setTimeout(() => {
        this.txTimer = null;
        this.guard(() => this.refresh(false));
      }, this.txRefreshMs);
      this.txTimer.unref();
    };
  }

  /** Runs background work so that a bug in it is logged instead of stopping the node. */
  guard(fn) {
    try {
      fn();
    } catch (e) {
      this.log(`stratum: ${e.stack ?? e}`);
    }
  }

  listen() {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.off('error', reject);
        this.server.on('error', (e) => this.log(`stratum: server error: ${e.message}`));
        this.port = this.server.address().port;
        this.template = this.makeTemplate();
        this.chain.on('tip', this.onBlock);
        this.chain.on('tx', this.onTx);
        this.tickTimer = setInterval(() => this.guard(() => this.tick()), this.refreshSeconds * 1000);
        this.tickTimer.unref();
        resolve(this.port);
      });
    });
  }

  close() {
    this.chain.off('tip', this.onBlock);
    this.chain.off('tx', this.onTx);
    clearInterval(this.tickTimer);
    clearTimeout(this.txTimer);
    for (const c of this.clients) c.socket.destroy();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  // -------------------------------------------------------------------------
  // Jobs

  makeTemplate() {
    const t = this.chain.template();
    return { ...t, branch: coinbaseBranch(t.txids), netDifficulty: difficulty(t.target) };
  }

  /** Builds a new block template and sends it to every miner. `clean` tells them to drop older work. */
  refresh(clean) {
    this.template = this.makeTemplate();
    for (const c of this.clients) if (c.ready) this.sendJob(c, clean);
  }

  /** Periodic housekeeping: drop dead connections, retarget quiet miners, refresh the job timestamp. */
  tick() {
    const now = Date.now();
    for (const c of this.clients) {
      if (!c.ready) {
        if (now - c.connected > HANDSHAKE_MS) c.socket.destroy();
      } else if (now - c.lastSeen > IDLE_MS) {
        c.socket.destroy();
      } else {
        this.retarget(c, now); // any change goes out with the job below
      }
    }
    this.refresh(false);
  }

  /**
   * The share difficulty actually sent to a miner: never below the floor, never harder
   * than a block (or blocks would be thrown away), and a whole number whenever it is 1
   * or more, because some firmware reads it as an integer.
   */
  shareDifficulty(c, tpl) {
    const d = Math.min(Math.max(c.difficulty, this.minDifficulty), tpl.netDifficulty);
    return d >= 1 ? Math.floor(d) : d;
  }

  sendJob(c, clean) {
    const tpl = this.template;
    const diff = this.shareDifficulty(c, tpl);
    if (diff !== c.sentDifficulty) {
      // Takes effect with the job that follows, as miners expect.
      this.send(c, { id: null, method: 'mining.set_difficulty', params: [diff] });
      c.sentDifficulty = diff;
    }
    if (clean) {
      c.jobs.clear();
      c.seen.clear();
    }
    const jobId = (c.jobSeq++).toString(16);
    // The job id goes into the coinbase, so every job is new work even when the block
    // template itself has not changed (for example when only the difficulty did).
    const parts = coinbaseParts({
      height: tpl.height,
      minerId: c.minerId,
      extranonceSize: this.en1Size + this.en2Size,
      tag: Buffer.concat([this.tag, Buffer.from(`#${jobId}`)]),
      stateRoot: tpl.stateRootFor(c.minerId), // this miner's reward moves one leaf of the shared tree
    });
    c.jobs.set(jobId, { tpl, parts, difficulty: diff, target: bigMax(shareTarget(diff), tpl.target) });
    while (c.jobs.size > MAX_JOBS) c.jobs.delete(c.jobs.keys().next().value);
    this.send(c, {
      id: null,
      method: 'mining.notify',
      params: [
        jobId,
        toHex(swapWords(tpl.prevHash)),
        toHex(parts.coinb1),
        toHex(parts.coinb2),
        tpl.branch.map(toHex),
        hex32(tpl.version),
        hex32(tpl.bits),
        hex32(tpl.time),
        clean,
      ],
    });
  }

  // -------------------------------------------------------------------------
  // Connections

  onConnection(socket) {
    // Desktop LAN mode also checks the caller, in case a router forwards
    // outside connections to the selected private interface.
    if (this.acceptClient && !this.acceptClient(socket.remoteAddress)) return socket.destroy();
    const got = this.places.enter(addressOf(socket));
    if (got === null) {
      socket.destroy(); // its address holds its share of the places already
      return;
    }
    // Every place was taken: the miner that has been of least use makes way, one that has
    // sent no share before any that has.
    if (got.leaves !== null) got.leaves.who.socket.destroy();
    const extranonce1 = Buffer.alloc(this.en1Size);
    extranonce1.writeUIntBE(this.nextExtranonce % 2 ** (8 * Math.min(this.en1Size, 6)), 0, Math.min(this.en1Size, 6));
    this.nextExtranonce = (this.nextExtranonce + 1) >>> 0;
    const now = Date.now();
    const c = {
      socket,
      place: got.place, // its place among the miners connected (see places.js)
      remote: `${socket.remoteAddress}:${socket.remotePort}`,
      buffer: '',
      subscribed: false,
      authorized: false,
      ready: false,
      extranonce1,
      versionMask: 0,
      askedVersionRolling: false,
      difficulty: this.startDifficulty,
      sentDifficulty: null,
      jobs: new Map(),
      jobSeq: 1,
      seen: new Set(),
      minerId: null,
      address: null,
      worker: '',
      agent: '',
      connected: now,
      lastSeen: now,
      windowStart: now,
      windowShares: 0,
      windowWork: 0, // expected hashes behind the shares in the current window
      shares: 0,
      lastShareTime: null,
      rejected: 0,
      blocks: 0,
      hashes: 0n, // expected hashes behind all accepted shares
    };
    got.place.who = c;
    this.clients.add(c);
    socket.setEncoding('utf8');
    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.onData(c, chunk));
    socket.on('error', () => {});
    socket.on('close', () => {
      this.clients.delete(c);
      this.places.leave(c.place);
      if (c.ready) this.log(`miner ${c.address}${c.worker ? `.${c.worker}` : ''} disconnected (${c.remote})`);
    });
  }

  onData(c, chunk) {
    c.lastSeen = Date.now();
    c.buffer += chunk;
    let end;
    while ((end = c.buffer.indexOf('\n')) >= 0) {
      const line = c.buffer.slice(0, end).trim();
      c.buffer = c.buffer.slice(end + 1);
      if (!line) continue;
      if (line.length > MAX_LINE) {
        c.socket.destroy();
        return;
      }
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        c.socket.destroy();
        return;
      }
      try {
        this.onMessage(c, message);
      } catch (e) {
        this.log(`stratum: internal error handling ${message?.method}: ${e.stack ?? e}`);
        this.reply(c, message?.id ?? null, null, [E_OTHER, 'Internal error', null]);
      }
      if (c.socket.destroyed) return;
    }
    if (c.buffer.length > MAX_LINE) c.socket.destroy();
  }

  send(c, message) {
    if (c.socket.destroyed) return;
    if (c.socket.writableLength > MAX_BACKLOG) {
      c.socket.destroy(); // the other side is not reading what it is sent
      return;
    }
    c.socket.write(`${JSON.stringify(message)}\n`);
  }

  reply(c, id, result, error = null) {
    this.send(c, { id, result, error });
  }

  onMessage(c, message) {
    if (!message || typeof message !== 'object' || typeof message.method !== 'string') return;
    if (c.checking) return;
    const params = Array.isArray(message.params) ? message.params : [];
    const { id } = message;
    switch (message.method) {
      case 'hashstash.check':
        if (!this.portChecker || c.authorized || c.subscribed || id !== 1) {
          return this.reply(c, id, null, [E_OTHER, 'Port check unavailable', null]);
        }
        c.checking = true;
        this.portChecker(c.socket.remoteAddress, params).then(
          (result) => this.reply(c, id, result),
          () => this.reply(c, id, null, [E_OTHER, 'Port check failed', null]),
        );
        return;
      case 'mining.configure':
        return this.onConfigure(c, id, params);
      case 'mining.subscribe':
        return this.onSubscribe(c, id, params);
      case 'mining.authorize':
        return this.onAuthorize(c, id, params);
      case 'mining.submit':
        return this.onSubmit(c, id, params);
      case 'mining.suggest_difficulty':
        this.suggest(c, Number(params[0]));
        return this.reply(c, id, true);
      case 'mining.suggest_target':
        if (typeof params[0] === 'string' && params[0].length <= 64 && /^[0-9a-fA-F]+$/.test(params[0])) {
          const target = BigInt(`0x${params[0]}`);
          if (target > 0n) this.suggest(c, difficulty(target));
        }
        return this.reply(c, id, true);
      case 'mining.extranonce.subscribe':
        return this.reply(c, id, true);
      case 'mining.get_transactions':
        return this.reply(c, id, []);
      default:
        return this.reply(c, id, null, [E_OTHER, `Unsupported method ${message.method}`, null]);
    }
  }

  /** A miner asking for a particular share difficulty. Variable difficulty still applies afterwards. */
  suggest(c, value) {
    if (typeof value !== 'number' || !(value > 0) || !Number.isFinite(value)) return;
    c.difficulty = Math.max(value, this.minDifficulty);
    c.windowStart = Date.now();
    c.windowShares = 0;
    c.windowWork = 0;
    if (c.ready && this.shareDifficulty(c, this.template) !== c.sentDifficulty) this.sendJob(c, false);
  }

  /** BIP 310 extension negotiation. Version rolling is what ASICBoost miners ask for. */
  onConfigure(c, id, params) {
    const [extensions, options] = params;
    const result = {};
    for (const name of Array.isArray(extensions) ? extensions : []) {
      if (name === 'version-rolling') {
        const asked = parseInt(options?.['version-rolling.mask'] ?? 'ffffffff', 16);
        const mask = ((Number.isNaN(asked) ? 0xffffffff : asked) & this.chain.params.versionRollingMask) >>> 0;
        c.versionMask = mask;
        c.askedVersionRolling = true;
        result['version-rolling'] = true;
        result['version-rolling.mask'] = hex32(mask);
      } else {
        result[String(name)] = false;
      }
    }
    this.reply(c, id, result);
  }

  onSubscribe(c, id, params) {
    c.agent = printable(params[0] ?? '', 80);
    if (this.listenerCount('port-check')) this.emit('port-check', c.socket.remoteAddress, c.agent);
    c.subscribed = true;
    const subscription = toHex(c.extranonce1);
    this.reply(c, id, [
      [
        ['mining.set_difficulty', subscription],
        ['mining.notify', subscription],
      ],
      toHex(c.extranonce1),
      this.en2Size,
    ]);
    this.start(c);
  }

  onAuthorize(c, id, params) {
    const user = String(params[0] ?? '').trim();
    const dot = user.indexOf('.');
    const address = dot < 0 ? user : user.slice(0, dot);
    const worker = dot < 0 ? '' : user.slice(dot + 1);
    let minerId;
    try {
      minerId = decodeAddress(this.chain.params.hrp, address);
    } catch (e) {
      return this.reply(c, id, false, [
        E_UNAUTHORIZED,
        `Use your ${this.chain.params.hrp}1... address as the username (${e.message})`,
        null,
      ]);
    }
    if (c.authorized && !minerId.equals(c.minerId)) {
      return this.reply(c, id, false, [E_UNAUTHORIZED, 'One payout address per connection', null]);
    }
    // Common pool convention: "d=1024" in the password asks for a starting difficulty.
    const wanted = /(?:^|[\s,;])d=(\d+(?:\.\d+)?)/.exec(String(params[1] ?? ''));
    if (wanted && !c.ready) this.suggest(c, Number(wanted[1]));
    c.minerId = minerId;
    c.address = address;
    c.worker = printable(worker, 40);
    c.authorized = true;
    this.reply(c, id, true);
    this.start(c);
  }

  start(c) {
    if (c.ready || !c.subscribed || !c.authorized) return;
    c.ready = true;
    c.windowStart = Date.now();
    this.log(`miner ${c.address}${c.worker ? `.${c.worker}` : ''} connected from ${c.remote}${c.agent ? ` (${c.agent})` : ''}`);
    this.sendJob(c, true);
  }

  onSubmit(c, id, params) {
    if (!c.ready) {
      return this.reply(c, id, null, c.subscribed ? [E_UNAUTHORIZED, 'Unauthorized worker', null] : [E_NOT_SUBSCRIBED, 'Not subscribed', null]);
    }
    const reject = (code, text) => {
      c.rejected += 1;
      this.stats.rejected += 1;
      return this.reply(c, id, null, [code, text, null]);
    };
    const [, jobId, extranonce2, ntimeHex, nonceHex, versionHex] = params;
    const job = c.jobs.get(String(jobId));
    if (!job || !job.tpl.parent.equals(this.chain.tip.hash)) return reject(E_STALE, 'Job not found');
    if (!isHex(extranonce2, this.en2Size * 2) || !isHex(ntimeHex, 8) || !isHex(nonceHex, 8)) {
      return reject(E_OTHER, 'Malformed share');
    }
    let version = job.tpl.version;
    if (versionHex !== undefined && versionHex !== null) {
      if (!isHex(versionHex, 8)) return reject(E_OTHER, 'Malformed share');
      const bits = parseInt(versionHex, 16);
      // The mask the miner negotiated; the chain's whole mask if it never asked (a proxy).
      const mask = c.askedVersionRolling ? c.versionMask : this.chain.params.versionRollingMask;
      if ((bits & ~mask) !== 0) return reject(E_OTHER, 'Version bits outside the mask');
      version = (version & ~mask) | bits;
    }
    const ntime = parseInt(ntimeHex, 16);
    if (ntime < job.tpl.minTime || ntime > this.chain.clock() + this.chain.params.maxFutureTime) {
      return reject(E_OTHER, 'Time out of range');
    }

    // Rebuild exactly what the miner hashed.
    const coinbase = Buffer.concat([job.parts.coinb1, c.extranonce1, fromHex(extranonce2), job.parts.coinb2]);
    const header = serializeHeader({
      version,
      prevHash: job.tpl.prevHash,
      merkleRoot: rootFromBranch(sha256d(coinbase), job.tpl.branch),
      time: ntime,
      bits: job.tpl.bits,
      nonce: parseInt(nonceHex, 16),
    });
    const hash = hashHeader(header);
    const value = leToBigInt(hash);
    if (value > job.target) return reject(E_LOW_DIFFICULTY, 'Low difficulty share');
    // The header hash identifies the work itself, whatever job id it was submitted under.
    const key = hash.toString('latin1');
    if (c.seen.has(key)) return reject(E_DUPLICATE, 'Duplicate share');
    if (c.seen.size >= MAX_SEEN) c.seen.clear();
    c.seen.add(key);

    let block;
    if (value <= job.tpl.target) {
      try {
        block = this.chain.addBlock(serializeBlock(header, coinbase, job.tpl.txs));
      } catch (e) {
        if (!(e instanceof BlockError)) throw e;
        this.log(`block candidate from ${c.address} rejected: ${e.message}`);
        return reject(E_OTHER, `Block rejected: ${e.message}`);
      }
    }

    const shareWork = work(job.target);
    c.shares += 1;
    c.lastShareTime = Math.floor(Date.now() / 1000);
    this.places.used(c.place); // a share: what counts when every place is taken and one is wanted
    c.hashes += shareWork;
    c.windowShares += 1;
    c.windowWork += Number(shareWork);
    this.stats.shares += 1;

    if (block) {
      c.blocks += 1;
      this.stats.blocks += 1;
      this.log(`block ${block.height} ${displayHash(hash)} found by ${c.address}${c.worker ? `.${c.worker}` : ''}: ${exa(block.reward)} EH minted`);
      this.emit('block', { height: block.height, hash, address: c.address, reward: block.reward });
    }
    this.reply(c, id, true);
    if (this.retarget(c) && this.shareDifficulty(c, this.template) !== c.sentDifficulty) this.sendJob(c, false);
  }

  /**
   * Variable difficulty: steer each connection toward one share every `shareSeconds`.
   *
   * The miner's hashrate is estimated from the work behind its shares. Each share counts
   * for the difficulty of the job it was mined at, so shares still arriving for an
   * older, easier job cannot inflate the estimate. The difficulty moves only when it is
   * off by a factor of two, rises fourfold at most in one go, and backs off gradually
   * when a miner goes silent.
   * Returns true when the connection's difficulty changed.
   */
  retarget(c, now = Date.now()) {
    const elapsed = Math.max((now - c.windowStart) / 1000, 0.001);
    if (c.windowShares < VARDIFF_SHARES && elapsed < this.shareSeconds * VARDIFF_SHARES) return false;
    const current = c.sentDifficulty ?? c.difficulty;
    const ideal = c.windowShares === 0 ? current / 4 : ((c.windowWork / elapsed) * this.shareSeconds) / HASHES_PER_DIFF1;
    c.windowStart = now;
    c.windowShares = 0;
    c.windowWork = 0;
    // One window raises the difficulty fourfold at most. Shares that arrive in a bunch (a
    // proxy that batches them, a connection that stalled) look like a far faster miner
    // than is there; a miner that really is faster gets there in a few windows anyway.
    const next = Math.min(Math.max(ideal, this.minDifficulty), current * 4);
    if (next < current * 2 && next > current / 2) return false;
    c.difficulty = next;
    return true;
  }

  // -------------------------------------------------------------------------
  // Reporting

  /** Public totals for one payout address. All counters expire with their connections. */
  miningStats(minerId) {
    const now = Date.now();
    const totals = { workers: 0, hashrate: 0, accepted: 0, lastShareTime: null };
    for (const c of this.clients) {
      if (!c.ready || c.socket.destroyed || !c.minerId.equals(minerId)) continue;
      totals.workers++;
      totals.hashrate += hashrate(c, now);
      totals.accepted += c.shares;
      if (c.lastShareTime !== null) totals.lastShareTime = Math.max(totals.lastShareTime ?? 0, c.lastShareTime);
    }
    return totals;
  }

  miners() {
    const now = Date.now();
    return [...this.clients]
      .filter((c) => c.ready)
      .map((c) => {
        return {
          address: c.address,
          worker: c.worker,
          agent: c.agent,
          remote: c.remote,
          difficulty: c.sentDifficulty,
          shares: c.shares,
          rejected: c.rejected,
          blocks: c.blocks,
          hashrate: hashrate(c, now),
          versionRolling: c.versionMask !== 0,
        };
      });
  }
}
