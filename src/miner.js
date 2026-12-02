// A small CPU miner that speaks Stratum v1, the same way mining firmware does. It mines
// through the very interface an ASIC would use, on one CPU core, so it is slow: about
// two hours for a block at the easiest difficulty. It is written independently of the
// server so that the tests check the two against each other.
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { sha256d, fromHex } from './util.js';
import { hashHeader, shareTarget, targetToBE, hashMeetsBE } from './pow.js';

function swap4(buf) {
  const out = Buffer.from(buf);
  for (let i = 0; i + 4 <= out.length; i += 4) {
    const a = out[i];
    const b = out[i + 1];
    out[i] = out[i + 3];
    out[i + 1] = out[i + 2];
    out[i + 2] = b;
    out[i + 3] = a;
  }
  return out;
}

/** Parses the params of a mining.notify message. */
export function parseNotify(params) {
  const [id, prevhash, coinb1, coinb2, branch, version, nbits, ntime, clean] = params;
  return {
    id: String(id),
    prevhash: fromHex(prevhash, 32),
    coinb1: fromHex(coinb1),
    coinb2: fromHex(coinb2),
    branch: branch.map((b) => fromHex(b, 32)),
    version: fromHex(version, 4),
    nbits: fromHex(nbits, 4),
    ntime: fromHex(ntime, 4),
    clean: Boolean(clean),
  };
}

/**
 * Builds the 80-byte block header for a Stratum job, with the nonce left at zero.
 * version and ntime are the 4 bytes as they appear in the hex strings on the wire.
 */
export function headerFromJob(job, extranonce1, extranonce2, { version = job.version, ntime = job.ntime } = {}) {
  let root = sha256d(Buffer.concat([job.coinb1, extranonce1, extranonce2, job.coinb2]));
  for (const sibling of job.branch) root = sha256d(Buffer.concat([root, sibling]));
  return Buffer.concat([swap4(version), swap4(job.prevhash), root, swap4(ntime), swap4(job.nbits), Buffer.alloc(4)]);
}

export class StratumMiner extends EventEmitter {
  /**
   * host, port       the Stratum server
   * address          payout address, sent as the username
   * worker           optional worker name
   * versionRolling   negotiate and use version rolling (as ASICBoost hardware does)
   * batch            hashes tried between checks for new work
   *
   * Events: 'share' { accepted, error, hash }, 'job', 'difficulty', 'hashrate', 'close', 'error'
   */
  constructor({ host = '127.0.0.1', port, address, worker = '', password = 'x', versionRolling = false, batch = 5000, agent = 'hashstash-cpuminer/0.1' }) {
    super();
    this.options = { host, port, address, worker, password, versionRolling, batch, agent };
    this.user = worker ? `${address}.${worker}` : address;
    this.socket = null;
    this.buffer = '';
    this.nextId = 1;
    this.waiting = new Map();
    this.extranonce1 = null;
    this.extranonce2Size = 0;
    this.versionMask = 0;
    this.difficulty = 1;
    this.job = null;
    this.generation = 0;
    this.extranonce2 = 0n;
    this.stopped = false;
    this.accepted = 0;
    this.rejected = 0;
    this.hashes = 0;
    this.started = Date.now();
    this.reportTimer = null;
  }

  /** Connects, subscribes and authorizes. Resolves once the server has accepted the address. */
  async connect() {
    const { host, port, password, versionRolling, agent } = this.options;
    await new Promise((resolve, reject) => {
      this.socket = net.connect({ host, port }, resolve);
      this.socket.once('error', reject);
    });
    this.socket.setEncoding('utf8');
    this.socket.setNoDelay(true);
    this.socket.on('data', (chunk) => this.onData(chunk));
    this.socket.on('error', (e) => this.emit('error', e));
    this.socket.on('close', () => {
      this.stopped = true;
      for (const { reject } of this.waiting.values()) reject(new Error('connection closed'));
      this.waiting.clear();
      this.emit('close');
    });

    if (versionRolling) {
      const config = await this.request('mining.configure', [['version-rolling'], { 'version-rolling.mask': '1fffe000', 'version-rolling.min-bit-count': 2 }]);
      if (config && config['version-rolling']) this.versionMask = parseInt(config['version-rolling.mask'], 16) >>> 0;
    }
    const subscription = await this.request('mining.subscribe', [agent]);
    this.extranonce1 = fromHex(subscription[1]);
    this.extranonce2Size = subscription[2];
    const ok = await this.request('mining.authorize', [this.user, password]);
    if (ok !== true) throw new Error('the server did not accept the address');
    this.started = Date.now();
    this.reportTimer = setInterval(() => {
      this.emit('hashrate', this.hashes / Math.max((Date.now() - this.started) / 1000, 0.001));
    }, 5000);
    this.reportTimer.unref();
  }

  stop() {
    this.stopped = true;
    this.generation += 1;
    clearInterval(this.reportTimer);
    if (this.socket) this.socket.destroy();
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject, raw: false });
      this.socket.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  onData(chunk) {
    this.buffer += chunk;
    let end;
    while ((end = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end + 1);
      if (line) this.onMessage(JSON.parse(line));
    }
  }

  onMessage(message) {
    if (message.method === 'mining.set_difficulty') {
      // Applies to jobs received from now on.
      this.difficulty = message.params[0];
      this.emit('difficulty', this.difficulty);
    } else if (message.method === 'mining.notify') {
      const job = parseNotify(message.params);
      job.targetBE = targetToBE(shareTarget(this.difficulty));
      const hadWork = this.job !== null;
      this.job = job;
      this.emit('job', job);
      if (job.clean || !hadWork) this.restart();
    } else if (message.id !== null && message.id !== undefined && this.waiting.has(message.id)) {
      const waiter = this.waiting.get(message.id);
      this.waiting.delete(message.id);
      if (waiter.share) waiter.resolve(message);
      else if (message.error) waiter.reject(new Error(Array.isArray(message.error) ? message.error[1] : String(message.error)));
      else waiter.resolve(message.result);
    }
  }

  /** Starts hashing the current job from a fresh extranonce2. */
  restart() {
    this.generation += 1;
    const generation = this.generation;
    let job = this.job;
    let header = null;
    let nonce = 0;
    let extranonce2Hex = '';
    let versionHex = null;

    const nextUnit = () => {
      job = this.job; // pick up jobs that arrived without the clean flag
      const extranonce2 = Buffer.alloc(this.extranonce2Size);
      extranonce2.writeUIntBE(Number(this.extranonce2 % 2n ** BigInt(8 * Math.min(this.extranonce2Size, 6))), 0, Math.min(this.extranonce2Size, 6));
      this.extranonce2 += 1n;
      extranonce2Hex = extranonce2.toString('hex');
      let version = job.version;
      versionHex = null;
      if (this.versionMask) {
        // Roll some version bits, as ASICBoost hardware does, and report them in the share.
        const bits = (Number(this.extranonce2 & 0xffffn) << 13) & this.versionMask;
        const rolled = ((job.version.readUInt32BE() & ~this.versionMask) | bits) >>> 0;
        version = Buffer.alloc(4);
        version.writeUInt32BE(rolled);
        versionHex = (bits >>> 0).toString(16).padStart(8, '0');
      }
      header = headerFromJob(job, this.extranonce1, extranonce2, { version });
      nonce = 0;
    };

    const run = () => {
      if (this.stopped || generation !== this.generation) return;
      if (header === null || nonce > 0xffffffff || job !== this.job) nextUnit();
      const limit = Math.min(nonce + this.options.batch, 0x100000000);
      const { targetBE } = job;
      for (; nonce < limit; nonce++) {
        header.writeUInt32LE(nonce, 76);
        const hash = hashHeader(header);
        if (hashMeetsBE(hash, targetBE)) this.submit(job, extranonce2Hex, nonce, versionHex, hash);
      }
      this.hashes += this.options.batch;
      setImmediate(run);
    };
    setImmediate(run);
  }

  submit(job, extranonce2Hex, nonce, versionHex, hash) {
    const id = this.nextId++;
    const params = [this.user, job.id, extranonce2Hex, job.ntime.toString('hex'), nonce.toString(16).padStart(8, '0')];
    if (versionHex !== null) params.push(versionHex);
    this.waiting.set(id, {
      share: true,
      reject: () => {},
      resolve: (message) => {
        const accepted = message.result === true;
        if (accepted) this.accepted += 1;
        else this.rejected += 1;
        this.emit('share', { accepted, error: message.error ?? null, hash });
      },
    });
    this.socket.write(`${JSON.stringify({ id, method: 'mining.submit', params })}\n`);
  }
}
