// A disposable index of independently verifiable totals. Never used for
// consensus, mining or transaction admission. No transaction index needed.
import fs from 'node:fs';
import path from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { parseBlock } from './block.js';
import { coinbaseBranch } from './merkle.js';
import { displayHash } from './pow.js';
import { sha256, sha256d } from './util.js';

// Even a 256-deep state proof, a 32-level coinbase branch and the default
// candidate list fit. Bound the expanded page even if governance greatly
// increases the number of candidates in the totals leaf.
const MAX_PROOF = 32 * 1024;
const HOT_ROWS = 240;
const PREFIX = 2 + 32; // uint16 compressed length, checksum bound to the active block

function read(fd, offset, length) {
  const data = Buffer.allocUnsafe(length);
  if (fs.readSync(fd, data, 0, length, offset) !== length) throw new Error('short price index read');
  return data;
}

function write(fd, offset, data) {
  if (fs.writeSync(fd, data, 0, data.length, offset) !== data.length) throw new Error('short price index write');
}

// One compressed JSON proof per height in ascending order. A checksum over
// both the block hash and bytes lets startup check the active prefix without
// inflating any proofs. Only end offsets and a small hot set stay in memory.
class PriceFile {
  constructor(chain) {
    const file = path.join(chain.dataDir, 'price-history.dat');
    const header = Buffer.from('hashstash price history 1 ' + chain.genesis.hex + '\n');
    const before = fs.lstatSync(file, { throwIfNoEntry: false });
    if (before && (!before.isFile() || before.nlink !== 1)) throw new Error('unsafe price index path');
    const fd = fs.openSync(file, before ? fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0) : 'wx+', 0o600);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || (before && (before.ino !== stat.ino || before.dev !== stat.dev))) {
        throw new Error('price index file changed');
      }
      if (!before) write(fd, 0, header);
      else if (stat.size < header.length || !read(fd, 0, header.length).equals(header)) {
        throw new Error('unrecognized price index format or chain');
      }
      this.fd = fd;
      this.start = header.length;
      this.size = before ? stat.size : header.length;
    } catch (e) {
      fs.closeSync(fd);
      throw e;
    }
  }

  record(entry, at) {
    if (at + PREFIX > this.size) return null;
    const head = read(this.fd, at, PREFIX);
    const length = head.readUInt16LE();
    if (!length || at + PREFIX + length > this.size) return null;
    const body = read(this.fd, at + PREFIX, length);
    if (!sha256(Buffer.concat([entry.hash, body])).equals(head.subarray(2))) return null;
    return body;
  }

  truncate(end) {
    if (this.size === end) return;
    fs.ftruncateSync(this.fd, end);
    this.size = end;
  }

  append(entry, text) {
    const body = deflateRawSync(text, { level: 1 });
    const head = Buffer.allocUnsafe(PREFIX);
    head.writeUInt16LE(body.length);
    sha256(Buffer.concat([entry.hash, body])).copy(head, 2);
    write(this.fd, this.size, Buffer.concat([head, body]));
    this.size += PREFIX + body.length;
    return this.size;
  }
}

export class PriceHistory {
  constructor(chain, prove) {
    this.chain = chain;
    this.prove = prove;
    this.rows = []; // end offsets, or the proof text itself for memory-only chains
    this.hot = new Map();
  }

  // A status-only API object (e.g. offline recovery) opens no extra files.
  start() {
    if (this.started || this.closed) return;
    this.started = true;
    try {
      if (this.chain.dataDir) this.file = new PriceFile(this.chain);
      this.chain.on('tip', this.warm);
      this.chain.on('reorg', this.rewind);
      this.warm();
    } catch (e) { this.fail(e); }
  }

  cache(entry, text) {
    this.hot.set(entry, text);
    if (this.hot.size > HOT_ROWS) this.hot.delete(this.hot.keys().next().value);
    return text;
  }

  snapshot(entry, state, block) {
    if (this.hot.has(entry)) return this.hot.get(entry);
    // A null marker preserves the height without retaining unbounded leaves.
    // Candidate IDs alone consume eight hex characters each.
    let text = 'null';
    if (state.candidates.size * 8 < MAX_PROOF) {
      block ??= parseBlock(this.chain.rawOf(entry));
      const proof = this.prove(entry, state, {
        block: entry.height, header: block.headerBytes, coinbase: block.coinbase,
        coinbaseBranch: coinbaseBranch(block.txs.map(sha256d)),
      });
      text = JSON.stringify(proof);
      if (text.length > MAX_PROOF) text = 'null';
    }
    return this.cache(entry, text);
  }

  read(heights) {
    if (this.closed) return null;
    this.start();
    const proofs = [];
    let bytes = 0;
    for (const height of heights) {
      const entry = this.chain.index[height];
      let text = this.hot.get(entry);
      if (!text && height <= this.rows.length) {
        try {
          if (!this.file) text = this.rows[height - 1];
          else {
            const body = this.file.record(entry, this.rows[height - 2] ?? this.file.start);
            if (!body) {
              this.rewind({ fork: height - 1 });
              return null;
            }
            text = this.cache(entry, inflateRawSync(body, { maxOutputLength: MAX_PROOF }).toString());
          }
        } catch (e) { this.fail(e); return null; }
      }
      if (!text) {
        // Serve readily available snapshots while the worker catches up.
        // Never replay historical blocks on the HTTP request path.
        const state = this.chain.stateOf(entry);
        bytes += entry.length;
        if (!state || bytes > 256 * 1024) return null;
        text = this.snapshot(entry, state);
      }
      let proof;
      try { proof = JSON.parse(text); }
      catch (e) { this.hot.delete(entry); this.fail(e); return null; }
      if (!proof || proof.asOfBlock !== height || proof.blockHash !== displayHash(entry.hash)) return null;
      proofs.push(proof);
    }
    return proofs;
  }

  rewind = ({ fork }) => {
    if (fork > this.rows.length) return; // a fork ahead of the worker leaves its ledger intact
    // The old generator might still hold a ledger from the losing branch.
    // Drop it immediately. The replacement pass checks and trims the file.
    clearImmediate(this.task);
    this.task = null;
    this.rows.length = Math.min(this.rows.length, fork);
    this.warm();
  };

  warm = () => {
    if (this.task || this.failed || this.closed) return;
    const steps = this.backfill();
    const advance = () => {
      this.task = null;
      try {
        const until = performance.now() + 5;
        for (let n = 0; n < 64 && performance.now() < until; n++) {
          if (steps.next().done) return;
        }
        this.task = setImmediate(advance);
      } catch (e) { this.fail(e); }
    };
    this.task = setImmediate(advance);
  };

  *backfill() {
    const { chain, file, rows } = this;
    if (file) {
      let at = rows.at(-1) ?? file.start;
      while (rows.length < chain.tip.height && at < file.size) {
        const body = file.record(chain.index[rows.length + 1], at);
        if (!body) break;
        at += PREFIX + body.length;
        rows.push(at);
        yield;
      }
      file.truncate(at); // only a stale, damaged or partially written suffix
    }
    const first = rows.length + 1;
    if (first > chain.tip.height) return;
    // Find the closest available state for a missing suffix. Never evict a
    // node ledger: the replay owns at most one extra working state.
    let entry = chain.index[first], state, block;
    while (!(state = chain.stateOf(entry) ?? chain.ledgerOnDisk(entry))) {
      entry = entry.prev;
      yield;
    }
    for (;;) {
      if (entry.height >= first) {
        const text = this.snapshot(entry, state, block);
        rows.push(file ? file.append(entry, text) : text);
      }
      if (entry === chain.tip) return;
      yield;
      entry = chain.index[entry.height + 1];
      block = parseBlock(chain.rawOf(entry));
      state = chain.stateOf(entry) ?? chain.run(state, entry, block).state;
    }
  }

  fail(error) {
    this.failed = true;
    this.stop();
    this.chain.log('price history index unavailable: ' + error.message);
  }

  stop() {
    this.chain.off('tip', this.warm);
    this.chain.off('reorg', this.rewind);
    clearImmediate(this.task);
    this.task = null;
    this.rows.length = 0;
    if (this.file) {
      try { fs.closeSync(this.file.fd); } catch (e) { this.chain.log('price index close: ' + e.message); }
      this.file = null;
    }
  }

  close() {
    this.closed = true;
    this.stop();
    this.hot.clear();
  }
}
