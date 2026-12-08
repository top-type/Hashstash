// The chain: every block this node knows, the branch with the most work, the ledger
// state at its tip, block storage, and the pool of transactions waiting for a block.
//
// Blocks form a tree. Every block the node has seen with a valid header gets an entry
// that points at the block before it and carries the total work of its branch. The
// active chain is the branch with the most work among the blocks that have been fully
// checked. When another branch overtakes it, the node switches to that branch: a
// reorganisation. Overtaking takes more than a hair's breadth of work: the other branch
// has to be ahead by half a block (see displaces).
//
// What is checked when:
//   * A header is checked as soon as it arrives: its proof of work, the difficulty its
//     branch requires, and its timestamp. All three depend only on the headers before
//     it on its own branch.
//   * A block's body is checked by running it on the ledger state the block before it
//     produced. That state is at hand for the tip and for recent blocks. For an old fork
//     it has to be rebuilt by replaying blocks, which this node only does for the branch
//     with the most proven work.
//   * Only blocks that passed both are written to disk, so every stored block is valid
//     on its own branch.
//
// Beside the blocks a node with a data folder writes down the ledger after some of them,
// and what each block did (see ledgerfile.js). On start it takes the chain up from the
// newest of those ledgers and runs only the blocks after it, and a switch to a branch
// that parted long ago starts from the ledger nearest before the fork.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { sha256, sha256d, toHex, leToBigInt } from './util.js';
import { bitsToTarget, targetToBits, work, asertTarget, hashHeader, parseHeader, parentLink, headerBlockTime, difficulty } from './pow.js';
import { parseBlock, blockLength, genesis, listedBytes, longestListed, MAX_BLOCK_BYTES, BLOCK_OVERHEAD_BYTES } from './block.js';
import { parseCoinbase } from './coinbase.js';
import { merkleRoot, coinbaseBranch } from './merkle.js';
import { smtUpdate, smtProve, hashOf, keyPath, accountKey, accountValue, totalsPath, encodeTotals } from './statetree.js';
import { decodeTx } from './tx.js';
import { State, processBlock, startBlock, finishBlock, rewardEffect, applyTx, feePerByte, minimumBacking, rentPerBlock, stashPerBlock, blockTime, blockBytes, audit, TxError } from './consensus.js';
import { LEDGER_EVERY, ledgerHeights, listLedgers, writeLedger, readLedger, openOutcomes } from './ledgerfile.js';

/** A block that breaks a rule. `code` is a short machine-readable reason. */
export class BlockError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BlockError';
    this.code = code;
  }
}

const MAX_MEMPOOL = 5000;
// Bytes of transactions kept waiting, all together. A transaction may be as long as a block,
// so their number alone would not hold down what the node keeps in memory.
const MAX_MEMPOOL_BYTES = 16 * 1024 * 1024;
const MEDIAN_SPAN = 11;
const FULL_HISTORY = 500; // closed proposals kept with their full order books and backers
const MAX_HISTORY = 100_000; // closed proposals remembered at all; older ones are forgotten
// Ledger states of recently checked blocks kept in memory. A block that builds on one of
// them can be checked at once; anything older needs a replay (see receive).
const KEEP_STATES = 16;
const MAX_HELD_BYTES = MAX_BLOCK_BYTES; // block bodies kept while the block before them is still missing: room for one of the largest size
// Headers kept that have no block and are not on the way to the header with the most work
// (see prune). Each takes about a kilobyte.
const MAX_LOOSE_HEADERS = 50_000;
export const BLOCK_VERSION = 0x20000000;

// On disk every block is one record: "BHB1" | length (4 bytes) | checksum (4 bytes) | block.
const RECORD_MAGIC = Buffer.from('BHB1');
const RECORD_HEAD = 12;

function readFully(fd, buf, position) {
  let done = 0;
  while (done < buf.length) {
    const n = fs.readSync(fd, buf, done, buf.length - done, position + done);
    if (n === 0) throw new Error('unexpected end of file');
    done += n;
  }
}

function writeFully(fd, buf, position) {
  let done = 0;
  while (done < buf.length) done += fs.writeSync(fd, buf, done, buf.length - done, position + done);
}

export class Chain extends EventEmitter {
  /**
   * params   network parameters
   * dataDir  where blocks are stored; omit to keep everything in memory
   * clock    returns the current unix time in seconds
   * log      is told, in a line of text, what a person running the node may want to know
   */
  constructor({ params, dataDir = null, clock = () => Math.floor(Date.now() / 1000), maxLooseHeaders = MAX_LOOSE_HEADERS, log = () => {} }) {
    super();
    this.params = params;
    this.clock = clock;
    this.log = log;
    this.maxLoose = maxLooseHeaders;
    this.pruneAt = maxLooseHeaders; // how many blocks and headers are known when prune next looks
    const g = genesis(params);
    this.chainId = g.hash;
    this.limit = bitsToTarget(params.easiestBits); // the easiest target ever allowed
    this.start = bitsToTarget(params.initialBits); // block 1's target: where the difficulty schedule begins
    // One entry per known block:
    //   status  'header' (only the header is checked), 'valid' (fully checked), 'invalid'
    //   work    total work of the branch up to and including this block
    //   offset  where the block is in the block file, once it is stored
    //   raw     the block itself, when there is no block file
    //   body    the block, held in memory until the block before it has been checked
    this.genesis = {
      hash: g.hash,
      hex: toHex(g.hash),
      prev: null,
      height: 0,
      time: params.genesisTime,
      bits: params.initialBits,
      anchorTime: null,
      blockTime: 0, // the block time its header states, in seconds (the genesis block states none)
      scheduled: 0, // seconds the blocks after block 1, up to this one, were meant to take
      work: 0n,
      header: g.headerBytes,
      status: 'valid',
      offset: null,
      length: 0,
      raw: null,
      body: null,
    };
    this.entries = new Map([[this.genesis.hex, this.genesis]]); // every known block, by hash
    // Every known block again, by what a header that builds on it carries (see parentLink).
    this.links = new Map([[toHex(parentLink(this.genesis.hash)), this.genesis]]);
    this.children = new Map(); // hash -> the entries that build on it
    this.index = [this.genesis]; // the active chain, by height
    this.heightOf = new Map([[this.genesis.hex, 0]]); // hash -> height, for the active chain
    this.tip = this.genesis; // the last block of the active chain
    this.bestHeader = this.genesis; // the known header with the most work behind it, checked or not
    this.state = new State(); // the ledger after the tip
    this.states = new Map([[this.genesis.hex, this.state]]); // ledgers after recent blocks, by hash
    this.held = 0; // bytes of block bodies currently held
    this.holding = new Set(); // the entries those bodies belong to
    this.next = null; // { bits, target, reward } of the block after the tip
    this.stateRoot = this.state.root(); // commitment to the tip state, as carried in the tip block's coinbase
    this.closed = new Map(); // history: proposals that have resolved, by number
    this.recentClosed = [];
    this.mempool = []; // { raw, tx, idHex } in arrival order
    this.pending = null; // state with the mempool applied
    this.fd = null;
    this.fileEnd = 0;
    this.stored = 0; // blocks in the block file
    this.ledgers = new Map(); // ledgers on disk: block hash -> { height, file }
    this.outcomeLog = null; // where it is written down what each block did
    this.dataDir = dataDir;
    this.refreshNext();
    if (dataDir) this.load();
  }

  // -------------------------------------------------------------------------
  // Storage

  load() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const file = path.join(this.dataDir, 'blocks.dat');
    if (!fs.existsSync(file)) fs.writeFileSync(file, '');
    const fd = fs.openSync(file, 'r+');
    this.fd = fd;
    let pos = 0;
    try {
      const { size } = fs.fstatSync(fd);
      let problem = null;
      while (pos < size) {
        const record = this.readRecord(fd, pos, size);
        if (typeof record === 'string') {
          problem = record;
          break;
        }
        this.stored += 1;
        try {
          this.indexStored(record, pos + RECORD_HEAD);
        } catch (e) {
          throw new Error(`stored block ${this.stored} in ${file} is invalid: ${e.message}`);
        }
        pos += RECORD_HEAD + record.length;
      }
      if (problem !== null) {
        // A crash can leave one unfinished record at the very end, which is safe to
        // trim. Damage with intact blocks after it is not: stop instead of dropping them.
        // "After it" starts where the broken record ends. What lies inside it is its own
        // content, and a transaction in it can spell a whole record that looks intact.
        const from = this.endOfBrokenRecord(fd, pos, size);
        if (from < size && this.findRecordAfter(fd, from, size)) {
          throw new Error(
            `${file} is damaged at byte ${pos} (${problem}) and has intact blocks after that point. ` +
              'Restore the file from a backup, or remove it to start the chain over.',
          );
        }
        fs.ftruncateSync(fd, pos);
      }
      this.fileEnd = pos;
      // What was written down beside the blocks: what each of them did, and the ledger
      // after some of them. With no block stored the chain starts over, and so do these.
      this.outcomeLog = openOutcomes(this.dataDir, { chainId: toHex(this.chainId), fresh: this.stored === 0 });
      const { outcomes } = this.outcomeLog;
      for (const hex of outcomes.keys()) {
        const entry = this.entries.get(hex);
        if (entry !== undefined) entry.logged = true;
      }
      const onDisk = new Map();
      for (const found of listLedgers(this.dataDir)) onDisk.set(`${found.height}:${found.start}`, found.file);
      for (const entry of this.entries.values()) {
        if (onDisk.size === 0) break;
        if (entry.height % LEDGER_EVERY !== 0 || entry.status !== 'valid') continue;
        const name = `${entry.height}:${entry.hex.slice(0, 16)}`;
        if (!onDisk.has(name)) continue;
        this.ledgers.set(entry.hex, { height: entry.height, file: onDisk.get(name) });
        onDisk.delete(name);
      }
      for (const file of onDisk.values()) fs.rmSync(file, { force: true }); // ledgers of blocks that are not stored here
      // The chain is chosen again the way it was chosen while the node ran: the stored
      // blocks are gone through in the order they were checked, and a branch takes the
      // place of the one chosen so far on the same terms as then (see displaces). So a
      // restart comes back on the branch the node was on. Its ledger is taken from disk
      // as far up the branch as one is kept, and the blocks after that are run, which
      // also checks each of them again. With no ledger on disk that is every block.
      let best = this.tip;
      for (const entry of this.entries.values()) {
        if (entry.status === 'valid' && this.displaces(entry, best)) best = entry;
      }
      if (best !== this.tip) this.resume(best, outcomes);
      if (best !== this.tip) {
        try {
          this.activate(best, { live: false });
        } catch (e) {
          if (!(e instanceof BlockError)) throw e;
          throw new Error(`stored block ${e.entry ? e.entry.ordinal : '?'} in ${file} is invalid: ${e.message}`);
        }
      }
      outcomes.clear(); // every block of the chain has what it did on its entry now
    } catch (e) {
      this.close();
      throw e;
    }
  }

  /**
   * On start, before any block is run: takes the chain up from the newest ledger on disk
   * that belongs to the branch ending in `best`, so that only the blocks after it are left
   * to run. The blocks up to it are filled in from what they were written down to have
   * done. Does nothing when no ledger on disk can be used: then the whole branch is run,
   * as it is by a node that has none of these files.
   */
  resume(best, outcomes) {
    const branch = [];
    for (let e = best; e.height > 0; e = e.prev) branch.push(e);
    branch.reverse(); // block 1 first
    // How far up the branch it is on record what every block did. From the first gap on,
    // the blocks have to be run to know.
    let known = 0;
    while (known < branch.length && outcomes.has(branch[known].hex)) known += 1;
    for (let height = known - (known % LEDGER_EVERY); height >= LEDGER_EVERY; height -= LEDGER_EVERY) {
      const entry = branch[height - 1];
      const state = this.ledgerOnDisk(entry);
      if (state === null) continue;
      for (let i = 0; i < height; i++) {
        const below = branch[i];
        const did = outcomes.get(below.hex);
        this.index.push(below);
        this.heightOf.set(below.hex, below.height);
        below.minerId = did.minerId;
        below.reward = did.reward;
        below.stash = did.stash;
        below.fees = did.fees;
        below.rent = did.rent;
        below.deleted = did.deleted;
        below.txCount = did.txCount;
        below.decided = did.resolved.map((record) => record.id);
        for (const record of did.resolved) this.archive(record);
      }
      this.tip = entry;
      this.state = state;
      this.stateRoot = state.root();
      this.remember(entry, state);
      this.refreshNext();
      this.log(`the ledger of block ${height} was read from disk; ${branch.length - height} block(s) after it are run`);
      return;
    }
  }

  /** Writes down what a block did, once. `sync` waits until that is on disk. Returns whether a line was written. */
  record(entry, resolved, sync) {
    if (this.outcomeLog === null || entry.logged) return false;
    try {
      this.outcomeLog.add(entry, resolved);
      if (sync) this.outcomeLog.sync();
    } catch (e) {
      this.log(`could not write down what block ${entry.height} did: ${e.message}`);
      return false;
    }
    entry.logged = true;
    return true;
  }

  /** Writes the ledger after `entry` to disk, if it is one of those kept for a chain `tipHeight` blocks long. */
  keepLedger(entry, state, tipHeight) {
    if (this.outcomeLog === null || entry.height % LEDGER_EVERY !== 0 || this.ledgers.has(entry.hex)) return;
    if (!ledgerHeights(tipHeight).has(entry.height)) return;
    try {
      const file = writeLedger(this.dataDir, { chainId: toHex(this.chainId), height: entry.height, hex: entry.hex }, state);
      this.ledgers.set(entry.hex, { height: entry.height, file });
    } catch (e) {
      this.log(`could not write the ledger of block ${entry.height} to disk: ${e.message}`);
    }
  }

  /** Removes the ledgers on disk that are no longer among those kept: closer together than their age calls for, or of blocks the chain has left. */
  pruneLedgers() {
    if (this.ledgers.size === 0) return;
    const keep = ledgerHeights(this.tip.height);
    for (const [hex, { height, file }] of this.ledgers) {
      if (keep.has(height) && this.index[height] !== undefined && this.index[height].hex === hex) continue;
      this.ledgers.delete(hex);
      fs.rmSync(file, { force: true });
    }
  }

  /**
   * The ledger after `entry` as it was written to disk, or null when there is none that
   * can be used. One is used only if it has the state root its block commits to: a file
   * that is damaged, or that somebody else wrote, does not, and is removed.
   */
  ledgerOnDisk(entry) {
    const known = this.ledgers.get(entry.hex);
    if (known === undefined) return null;
    try {
      const state = readLedger(known.file, { chainId: toHex(this.chainId), height: entry.height, hex: entry.hex });
      const committed = parseCoinbase(parseBlock(this.rawOf(entry)).coinbase).stateRoot;
      if (!state.root().equals(committed)) throw new Error('it does not have the state root its block commits to');
      audit(state, { tree: false }); // its tree was built from this very data a moment ago
      return state;
    } catch (e) {
      this.log(`the ledger of block ${entry.height} on disk is not used: ${e.message}`);
      this.ledgers.delete(entry.hex);
      fs.rmSync(known.file, { force: true });
      return null;
    }
  }

  /** Reads the record at `pos`. Returns the raw block, or a string saying what is wrong. */
  readRecord(fd, pos, size) {
    if (size - pos < RECORD_HEAD) return 'incomplete record';
    const head = Buffer.alloc(RECORD_HEAD);
    readFully(fd, head, pos);
    if (!head.subarray(0, 4).equals(RECORD_MAGIC)) return 'not a block record';
    const length = head.readUInt32LE(4);
    if (length > MAX_BLOCK_BYTES) return 'impossible record length';
    if (pos + RECORD_HEAD + length > size) return 'incomplete record';
    const raw = Buffer.alloc(length);
    readFully(fd, raw, pos + RECORD_HEAD);
    if (!sha256d(raw).subarray(0, 4).equals(head.subarray(8, 12))) return 'checksum mismatch';
    return raw;
  }

  /**
   * Where the record that starts at `pos` and cannot be read ends: the first place a
   * later record could start. `size` (the end of the file) when the record is cut off.
   *
   * The record's own length cannot simply be believed, since it may be what is damaged.
   * A block says how long it is by its layout, so that is asked as well:
   *   - the block runs past the end of the file: it was being written when the node
   *     stopped, and nothing comes after it;
   *   - a whole block is there: the record ends where the block ends, whatever length
   *     the record states;
   *   - what is there is no block at all: the end is not known, and everything after
   *     the record's first byte is looked at, as it always was.
   */
  endOfBrokenRecord(fd, pos, size) {
    if (size - pos < RECORD_HEAD) return size; // not even a whole record head: cut off
    const head = Buffer.alloc(RECORD_HEAD);
    readFully(fd, head, pos);
    if (!head.subarray(0, 4).equals(RECORD_MAGIC)) return pos + 1;
    const start = pos + RECORD_HEAD;
    const bytes = Buffer.alloc(Math.min(size - start, MAX_BLOCK_BYTES));
    readFully(fd, bytes, start);
    let length;
    try {
      length = blockLength(bytes);
    } catch {
      return pos + 1;
    }
    if (length === null) return start + bytes.length === size ? size : pos + 1;
    return start + length;
  }

  /** True if an intact block record starts anywhere at or after `from`. */
  findRecordAfter(fd, from, size) {
    const chunk = Buffer.alloc(1 << 20);
    for (let base = from; base < size; base += chunk.length - 3) {
      const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, size - base), base);
      const view = chunk.subarray(0, n);
      for (let at = view.indexOf(RECORD_MAGIC); at >= 0; at = view.indexOf(RECORD_MAGIC, at + 1)) {
        const raw = this.readRecord(fd, base + at, size);
        if (typeof raw !== 'string' && this.looksLikeBlock(raw)) return true;
      }
    }
    return false;
  }

  /**
   * Whether these bytes are a block as one is stored: they parse as one, and the header
   * carries proof of work no easier than a block of this chain can have. A record's
   * marker and checksum are not enough to go by, because a transaction can carry any
   * bytes its sender likes, a made-up record among them.
   */
  looksLikeBlock(raw) {
    try {
      const { headerBytes, header } = parseBlock(raw);
      const target = bitsToTarget(header.bits);
      return target <= this.limit && leToBigInt(hashHeader(headerBytes)) <= target;
    } catch {
      return false;
    }
  }

  /**
   * Takes a block read back from the block file into the tree. Its header is checked
   * again. Its body was checked before it was written and is not run here: the blocks on
   * the branch that becomes the chain are all run again afterwards (see load).
   */
  indexStored(raw, offset) {
    let block;
    try {
      block = parseBlock(raw);
    } catch (e) {
      throw new Error(`malformed block: ${e.message}`);
    }
    if (this.entries.has(toHex(hashHeader(block.headerBytes)))) throw new Error('the same block is stored twice');
    const entry = this.addHeader(block.headerBytes, { live: false });
    const txids = [sha256d(block.coinbase), ...block.txs.map((tx) => sha256d(tx))];
    if (!merkleRoot(txids).equals(entry.merkleRoot)) throw new Error('merkle root does not match the transactions');
    entry.status = 'valid';
    entry.offset = offset;
    entry.length = raw.length;
    entry.ordinal = this.stored; // which record of the file it is, for error messages
  }

  /** Appends a block record and flushes it to disk. Returns the offset of the block bytes. */
  store(raw) {
    const head = Buffer.alloc(RECORD_HEAD);
    RECORD_MAGIC.copy(head, 0);
    head.writeUInt32LE(raw.length, 4);
    sha256d(raw).copy(head, 8, 0, 4);
    try {
      writeFully(this.fd, Buffer.concat([head, raw]), this.fileEnd);
      fs.fsyncSync(this.fd);
    } catch (e) {
      try {
        fs.ftruncateSync(this.fd, this.fileEnd); // do not leave half a record behind
      } catch {}
      throw new Error(`could not store the block: ${e.message}`);
    }
    const offset = this.fileEnd + RECORD_HEAD;
    this.fileEnd += RECORD_HEAD + raw.length;
    this.stored += 1;
    return offset;
  }

  close() {
    if (this.fd !== null) {
      fs.closeSync(this.fd);
      this.fd = null;
    }
    if (this.outcomeLog !== null) {
      this.outcomeLog.close();
      this.outcomeLog = null;
    }
  }

  /** The bytes of a fully checked block. */
  rawOf(entry) {
    if (entry.raw) return entry.raw;
    const out = Buffer.alloc(entry.length);
    readFully(this.fd, out, entry.offset);
    return out;
  }

  // -------------------------------------------------------------------------
  // Headers: what a block must satisfy on its own branch

  /** Median timestamp of the last 11 blocks up to `entry`; the next block must be later than this. */
  medianTimePast(entry = this.tip) {
    const times = [];
    for (let e = entry; e && times.length < MEDIAN_SPAN; e = e.prev) times.push(e.time);
    times.sort((a, b) => a - b);
    return times[Math.floor(times.length / 2)];
  }

  /**
   * The seconds the block after `parent` adds to the ledger's clock, before the ledger's
   * cap: how far the median date of recent blocks moved with `parent`. The median, because
   * one block can be dated up to two hours ahead and the median takes most of the last
   * eleven to move. And read off blocks that are already there, never off the new block's
   * own date: a miner sets that date while mining, and the ledger a block commits to must
   * not change with it.
   */
  elapsedBefore(parent) {
    if (!parent.prev) return 0;
    return Math.max(0, this.medianTimePast(parent) - this.medianTimePast(parent.prev));
  }

  /** Compact target the block after `prev` must carry. The schedule is anchored at block 1 of its branch. */
  bitsAfter(prev) {
    if (prev.height === 0) return this.params.initialBits;
    return targetToBits(
      asertTarget({
        anchorTarget: this.start,
        anchorTime: prev.anchorTime,
        parentTime: prev.time,
        scheduled: prev.scheduled, // each header states its own block time, so the plan is their sum
        halflife: this.params.asertHalflife,
        limit: this.limit,
      }),
    );
  }

  /** Works out the target and reward of the block after the tip. */
  refreshNext() {
    const bits = this.bitsAfter(this.tip);
    const target = bitsToTarget(bits);
    this.next = { bits, target, reward: work(target) };
  }

  /** Compact target the next block must carry. */
  nextBits() {
    return this.next.bits;
  }

  /** The block on `entry`'s branch at `height` (at or below its own). */
  ancestor(entry, height) {
    let e = entry;
    while (e.height > height) {
      if (this.index[e.height] === e) return this.index[height]; // on the active chain from here down
      e = e.prev;
    }
    return e;
  }

  /**
   * Whether the branch ending in `candidate` takes the place of the one ending in
   * `current` as the chain.
   *
   * A branch that builds on `current` does, as soon as it has more work. Any other has
   * to be ahead by more than half a block's work: half the work of the last block of
   * either branch, whichever is the lighter.
   *
   * Why not simply "more work": a block's difficulty follows from the timestamp of the
   * block before it, so whoever makes a branch decides, by dating its blocks early, that
   * its later blocks are a little harder and count for a little more. Two such blocks
   * outweigh two blocks dated honestly, and with "more work" a branch of the same length
   * would win: someone withholding blocks would only have to match the chain, not pass
   * it. Dates move a block's work by a few hundredths at most over a short branch, while
   * one more block always adds most of a block's work. Half a block lies between the two,
   * so a branch still has to bring a block more than the chain has.
   *
   * The lighter of the two last blocks, because blocks are not always alike: the first
   * block after mining has stood still is as hard as the ones before the stop, and the
   * next ones are far easier. Measured by such a hard block at its own tip, a node would
   * not follow a branch that is dozens of easy blocks ahead.
   *
   * This is how a node chooses, not a rule a block can break: every block stays as valid
   * as it was.
   */
  displaces(candidate, current = this.tip) {
    if (candidate.work <= current.work) return false;
    if (this.ancestor(candidate, current.height) === current) return true;
    const lastBlock = (entry) => entry.work - (entry.prev ? entry.prev.work : 0n);
    const lighter = lastBlock(candidate) < lastBlock(current) ? lastBlock(candidate) : lastBlock(current);
    return candidate.work - current.work > lighter / 2n;
  }

  /**
   * Checks an 80-byte header and adds it to the tree. Returns its entry (the existing
   * one if the header is already known). Throws BlockError: 'orphan' when the block
   * before it is unknown, otherwise the rule it breaks.
   */
  addHeader(headerBytes, { live = true } = {}) {
    const hash = hashHeader(headerBytes);
    const hex = toHex(hash);
    const known = this.entries.get(hex);
    if (known) return known;
    const header = parseHeader(headerBytes);
    const prev = this.links.get(toHex(header.prevHash));
    if (!prev) throw new BlockError('orphan', 'the block it builds on is not known');
    if (prev.status === 'invalid') throw new BlockError('invalid', 'it builds on a block that breaks the rules');
    // Two blocks that the next header would name the same way cannot both be built on.
    // Finding such a pair means matching 192 bits of two proofs of work; the first one
    // seen stays.
    const link = toHex(parentLink(hash));
    if (this.links.has(link)) throw new BlockError('link-taken', 'another block is already named by the same 192 bits');
    // The block time this block was mined for. Whether it is the one governance has set
    // is checked with the block's body, against the ledger (see run).
    const seconds = headerBlockTime(header.version);
    if (seconds < 1) throw new BlockError('bad-block-time', 'the header states no block time');

    // Proof of work, exactly as Bitcoin checks it.
    const bits = this.bitsAfter(prev);
    if (header.bits !== bits) throw new BlockError('bad-bits', `wrong difficulty bits, expected ${bits.toString(16)}`);
    const target = bitsToTarget(bits);
    if (leToBigInt(hash) > target) throw new BlockError('high-hash', 'proof of work does not meet the target');
    if (header.time <= this.medianTimePast(prev)) {
      throw new BlockError('time-too-old', 'timestamp is not later than the median of recent blocks');
    }
    if (live && header.time > this.clock() + this.params.maxFutureTime) {
      throw new BlockError('time-too-new', 'timestamp is too far in the future');
    }

    const height = prev.height + 1;
    const entry = {
      hash,
      hex,
      prev,
      height,
      time: header.time,
      bits,
      anchorTime: height === 1 ? header.time : prev.anchorTime, // timestamp of block 1 of this branch
      blockTime: seconds,
      scheduled: height === 1 ? 0 : prev.scheduled + seconds,
      work: prev.work + work(target),
      header: Buffer.from(headerBytes),
      merkleRoot: header.merkleRoot,
      status: 'header',
      offset: null,
      length: 0,
      raw: null,
      body: null,
    };
    this.entries.set(hex, entry);
    this.links.set(link, entry);
    if (!this.children.has(prev.hex)) this.children.set(prev.hex, []);
    this.children.get(prev.hex).push(entry);
    if (entry.work > this.bestHeader.work) this.bestHeader = entry;
    if (this.entries.size > this.pruneAt) {
      this.prune();
      // It may have been this very header that went: a branch with so little work behind it
      // that there are fifty thousand better ones to keep.
      if (entry.status === 'forgotten') throw new BlockError('low-work', 'too little work stands behind this branch for its headers to be kept');
    }
    return entry;
  }

  /**
   * Forgets headers that came to nothing. Anyone can show a node headers, and a branch
   * can date its blocks so that its headers cost next to nothing to make (see receive);
   * kept without limit they would fill the node's memory.
   *
   * Kept are every block this node has checked and the header chain with the most work.
   * Of the rest, headers without a block on other branches, as many are kept as
   * `maxLoose`: the ones with the most work behind them, whole branches at a time. A
   * header costs what its work costs, so cheap ones have next to none behind them and go
   * first, and an honest branch that is still catching up stays.
   */
  prune() {
    const best = new Set();
    for (let e = this.bestHeader; e.status !== 'valid'; e = e.prev) best.add(e);
    let loose = [];
    for (const e of this.entries.values()) if (e.status !== 'valid' && !best.has(e)) loose.push(e);
    if (loose.length > this.maxLoose) {
      // A branch is worth what its heaviest end is worth: each header gets the most work
      // of anything built on it, so a branch stays or goes from its end down.
      loose.sort((a, b) => b.height - a.height);
      const worth = new Map();
      for (const e of loose) {
        let most = e.work;
        for (const child of this.children.get(e.hex) ?? []) {
          const theirs = worth.get(child);
          if (theirs !== undefined && theirs > most) most = theirs;
        }
        worth.set(e, most);
      }
      loose.sort((a, b) => (worth.get(a) === worth.get(b) ? a.height - b.height : worth.get(a) > worth.get(b) ? -1 : 1));
      // Down to three quarters, so that this is not done again for every header that follows.
      for (const e of loose.slice(Math.floor((this.maxLoose * 3) / 4))) this.forget(e);
    }
    loose = null;
    // Looked at again when an eighth as many more have come in: often enough to hold the
    // number, seldom enough that the looking costs nothing to speak of.
    this.pruneAt = this.entries.size + Math.max(1, Math.floor(this.maxLoose / 8));
  }

  /** Takes a header that has no checked block out of the tree. Whatever is built on it has to go first. */
  forget(entry) {
    if (entry.body !== null) this.drop(entry);
    this.entries.delete(entry.hex);
    const link = toHex(parentLink(entry.hash));
    if (this.links.get(link) === entry) this.links.delete(link);
    const siblings = this.children.get(entry.prev.hex);
    if (siblings) {
      const at = siblings.indexOf(entry);
      if (at >= 0) siblings.splice(at, 1);
      if (siblings.length === 0) this.children.delete(entry.prev.hex);
    }
    this.children.delete(entry.hex);
    entry.status = 'forgotten';
  }

  // -------------------------------------------------------------------------
  // Blocks

  /**
   * Validates a block built on the current tip and appends it. Throws BlockError
   * otherwise, 'stale' if it builds on anything else. For blocks made here; blocks from
   * other nodes go through receive.
   */
  addBlock(raw) {
    return this.receive(raw, { mustExtendTip: true });
  }

  /**
   * Takes in a block from anywhere. Returns { status, entry } where status is:
   *   'tip'     checked, and it is now the tip of the active chain
   *   'side'    checked and stored, on a branch that has not overtaken the chain
   *   'known'   already had it
   *   'held'    kept until the block before it has been checked
   *   'header'  only its header was taken: checking the body now would mean replaying
   *             the chain, and its branch has not shown it is worth that
   * Throws BlockError if it breaks a rule; code 'orphan' if the block before it is unknown.
   */
  receive(raw, { live = true, mustExtendTip = false, source = null, cascade = true } = {}) {
    // Bigger than any block can be. Whether it fits the block size in force is checked with its body.
    if (raw.length > MAX_BLOCK_BYTES) throw new BlockError('too-large', 'block is too large');
    if (raw.length < 80) throw new BlockError('malformed', 'malformed block: shorter than a header');
    // The header first. It is 80 bytes and says whether the rest is worth reading: a block
    // that builds on nothing this node knows, or carries no proof of work, is refused
    // before its body is looked at, however long that body is. A block this node already
    // has is recognised the same way.
    const headerBytes = raw.subarray(0, 80);
    if (mustExtendTip && !parseHeader(headerBytes).prevHash.equals(parentLink(this.tip.hash))) {
      throw new BlockError('stale', 'block does not build on the current tip');
    }
    const entry = this.addHeader(headerBytes, { live });
    if (entry.status === 'valid') return { status: 'known', entry };
    if (entry.status === 'invalid') throw new BlockError('invalid', 'this block was already found to break the rules');
    let block;
    try {
      block = parseBlock(raw);
    } catch (e) {
      throw new BlockError('malformed', `malformed block: ${e.message}`);
    }

    // Is this the body the header commits to? A body that is not says nothing about the
    // block itself, so the header stays as it is. (Listing a transaction twice can give
    // the same merkle root as the real block; that is caught here too.)
    const txids = [sha256d(block.coinbase), ...block.txs.map((tx) => sha256d(tx))];
    if (!merkleRoot(txids).equals(entry.merkleRoot)) {
      throw new BlockError('bad-merkle', 'merkle root does not match the transactions');
    }
    if (new Set(txids.map(toHex)).size !== txids.length) throw new BlockError('bad-tx', 'duplicate transaction');
    // Nor does a merkle root tell a transaction from a node inside the tree: the 64 bytes
    // of two ids side by side hash to the same root as the two transactions they stand
    // for. No coinbase and no transaction is that short, so a body with an entry of 64
    // bytes is not this block's body either.
    if (block.coinbase.length === 64 || block.txs.some((tx) => tx.length === 64)) {
      throw new BlockError('bad-merkle', 'an entry of 64 bytes stands in for part of the merkle tree');
    }

    if (entry.prev.status !== 'valid') return this.hold(entry, raw);
    // Running a block costs work here, and so do storing it and keeping its ledger. A
    // block is worth that at once if it builds on the tip or its branch is close behind:
    // it has more work than the chain had as many blocks back as ledgers are kept. Any
    // other block only when its branch has the most proven work; until then its header
    // is all that is kept. A branch can date its blocks so that they become very cheap
    // to make (the schedule counts from the branch's own first block), and without this
    // every one of them would be run and written to disk here.
    const ahead = () => this.bestHeader.work > this.tip.work && this.ancestor(this.bestHeader, entry.height) === entry;
    const near = entry.prev === this.tip || entry.work > this.index[Math.max(this.tip.height - KEEP_STATES, 0)].work;
    if (!near && !ahead()) return { status: 'header', entry };
    let base = this.stateOf(entry.prev);
    if (base === null) {
      // The ledger before this block is not at hand, and rebuilding it means replaying
      // blocks. That is only worth doing for the branch with the most proven work.
      if (!ahead()) return { status: 'header', entry };
      base = this.replay(entry.prev);
    }

    let step;
    try {
      step = this.run(base, entry, block);
    } catch (e) {
      if (e instanceof BlockError) this.invalidate(entry); // this is the real body, and it breaks a rule
      throw e;
    }
    // The block is valid: store it, and make it the tip if its branch now overtakes the chain.
    if (this.fd !== null) entry.offset = this.store(raw);
    else entry.raw = Buffer.from(raw);
    entry.length = raw.length;
    entry.status = 'valid';
    this.describe(entry, step);
    this.record(entry, step.outcome.resolved, true);
    this.remember(entry, step.state);
    const result = { status: 'side', entry, height: entry.height, hash: entry.hash, ...step.outcome };
    if (this.displaces(entry)) {
      this.activate(entry, { live, source, fresh: step });
      result.status = 'tip';
    }
    if (cascade) this.release(entry, { live, source });
    return result;
  }

  /**
   * Runs a block on a copy of `base`, the ledger the block before it produced. Returns
   * the resulting state with what happened in it. Throws BlockError if it breaks a rule.
   */
  run(base, entry, block) {
    // Two numbers governance sets, as the ledger before this block has them.
    if (entry.blockTime !== blockTime(base, this.params)) {
      throw new BlockError('bad-block-time', `the header states a block time of ${entry.blockTime} seconds, and it is ${blockTime(base, this.params)}`);
    }
    if (block.size > blockBytes(base, this.params)) throw new BlockError('too-large', `block is larger than the ${blockBytes(base, this.params)} bytes a block may have`);
    let coinbase;
    try {
      coinbase = parseCoinbase(block.coinbase);
    } catch (e) {
      throw new BlockError('bad-coinbase', e.message);
    }
    if (coinbase.height !== entry.height) throw new BlockError('bad-coinbase', 'coinbase does not state the block height');
    const txs = [];
    for (const rawTx of block.txs) {
      try {
        txs.push(decodeTx(rawTx));
      } catch (e) {
        throw new BlockError('bad-tx', `malformed transaction: ${e.message}`);
      }
    }
    const minerId = toHex(coinbase.minerId);
    const state = base.clone();
    let outcome;
    try {
      outcome = processBlock(state, { height: entry.height, minerId, target: bitsToTarget(entry.bits), txs, elapsed: this.elapsedBefore(entry.prev) }, { params: this.params, chainId: this.chainId });
    } catch (e) {
      if (e instanceof TxError) throw new BlockError('bad-tx', `invalid transaction: ${e.message}`);
      throw e;
    }
    // The state commitment: the coinbase must name the root of the state this block produces.
    if (!coinbase.stateRoot.equals(state.root())) {
      throw new BlockError('bad-state-root', 'coinbase does not commit to the ledger state this block produces');
    }
    return { entry, state, outcome, txs, minerId };
  }

  /** Fills in what a block's summary shows. */
  describe(entry, step) {
    entry.minerId = step.minerId;
    entry.reward = step.outcome.reward;
    entry.stash = step.outcome.stash; // stash minted for the miner
    entry.fees = step.outcome.fees; // what the miner received on top of the reward
    entry.rent = step.outcome.rent.perAccount;
    entry.deleted = step.outcome.rent.deleted; // accounts that could not pay the rent
    entry.txCount = step.txs.length;
  }

  /** The ledger after a checked block, if it is at hand. */
  stateOf(entry) {
    return entry === this.tip ? this.state : (this.states.get(entry.hex) ?? null);
  }

  remember(entry, state) {
    this.states.delete(entry.hex);
    this.states.set(entry.hex, state);
    for (const hex of this.states.keys()) {
      if (this.states.size <= KEEP_STATES + 1) break;
      if (hex !== this.genesis.hex) this.states.delete(hex); // oldest first; the empty ledger always stays
    }
  }

  /**
   * The ledger after a checked block, rebuilt from the nearest one before it that is at
   * hand, in memory or on disk, by running the blocks in between.
   */
  replay(entry) {
    const path = [];
    let e = entry;
    let state = this.stateOf(e) ?? this.ledgerOnDisk(e);
    while (state === null) {
      path.push(e);
      e = e.prev;
      state = this.stateOf(e) ?? this.ledgerOnDisk(e);
    }
    for (const step of path.reverse()) state = this.run(state, step, parseBlock(this.rawOf(step))).state;
    this.remember(entry, state);
    return state;
  }

  /** Keeps a block whose parent has not been checked yet. */
  hold(entry, raw) {
    if (entry.body !== null) return { status: 'held', entry };
    // When there is no room, the bodies of branches the chain has left behind go first.
    if (this.held + raw.length > MAX_HELD_BYTES) this.letGo();
    if (this.held + raw.length > MAX_HELD_BYTES) return { status: 'header', entry };
    entry.body = Buffer.from(raw);
    this.held += raw.length;
    this.holding.add(entry);
    return { status: 'held', entry };
  }

  /** Stops holding an entry's body. */
  drop(entry) {
    this.held -= entry.body.length;
    entry.body = null;
    this.holding.delete(entry);
  }

  /**
   * Lets go of held bodies that would not be checked if they arrived now: their branch
   * is neither close behind the chain nor the one with the most proven work (see receive).
   */
  letGo() {
    const floor = this.index[Math.max(this.tip.height - KEEP_STATES, 0)].work;
    for (const entry of [...this.holding]) {
      if (entry.work > floor) continue;
      if (this.bestHeader.work > this.tip.work && this.ancestor(this.bestHeader, entry.height) === entry) continue;
      this.drop(entry);
    }
  }

  /** Once a block is checked, the held blocks that were waiting for it can be. */
  release(first, options) {
    const queue = [first];
    while (queue.length > 0) {
      const parent = queue.shift();
      for (const child of this.children.get(parent.hex) ?? []) {
        if (child.body === null) continue;
        const raw = child.body;
        this.drop(child);
        try {
          // A held block came from whoever sent it, not from whoever sent the block that
          // let it go: no peer is left out when it is passed on.
          this.receive(raw, { ...options, source: null, cascade: false });
        } catch (e) {
          if (!(e instanceof BlockError)) throw e;
        }
        if (child.status === 'valid') queue.push(child);
      }
    }
  }

  /** Marks a block and everything built on it as breaking the rules. */
  invalidate(entry) {
    const stack = [entry];
    while (stack.length > 0) {
      const e = stack.pop();
      e.status = 'invalid';
      if (e.body !== null) this.drop(e);
      for (const child of this.children.get(e.hex) ?? []) stack.push(child);
    }
    if (this.bestHeader.status === 'invalid') {
      this.bestHeader = this.tip;
      for (const e of this.entries.values()) {
        if (e.status !== 'invalid' && e.work > this.bestHeader.work) this.bestHeader = e;
      }
    }
  }

  /** The blocks of `path`, each run on the state before it, starting from the state after `fork`. */
  *walk(fork, path, fresh) {
    let state = this.stateOf(fork) ?? this.replay(fork);
    for (const entry of path) {
      let step;
      if (fresh && fresh.entry === entry) step = fresh;
      else {
        try {
          step = this.run(state, entry, parseBlock(this.rawOf(entry)));
        } catch (e) {
          e.entry = entry;
          throw e;
        }
      }
      state = step.state;
      yield step;
    }
  }

  /**
   * Makes `target`, a checked block, the tip of the active chain. If it does not build
   * on the current tip this is a reorganisation: the blocks after the fork point leave
   * the active chain, and the blocks of the other branch take their place.
   */
  activate(target, { live = true, source = null, fresh = null } = {}) {
    const path = [];
    let fork = target;
    while (this.index[fork.height] !== fork) {
      path.push(fork);
      fork = fork.prev;
    }
    path.reverse();
    const dropped = this.index.slice(fork.height + 1);
    const from = this.tip;

    // Work the new branch out before touching anything, so that a surprise leaves the
    // chain as it was. (Loading from disk is different: the branch is the whole chain,
    // nothing is running yet, and the blocks are taken in one by one.)
    let steps = null;
    if (live) {
      steps = [];
      for (const step of this.walk(fork, path, fresh)) {
        steps.push(step);
        const old = steps.length - 1 - KEEP_STATES;
        if (old >= 0) steps[old] = { ...steps[old], state: null }; // only the last few ledgers are kept
      }
    }

    // What the dropped blocks decided is no longer history.
    for (const entry of dropped) {
      this.heightOf.delete(entry.hex);
      for (const id of entry.decided ?? []) this.closed.delete(id);
      entry.decided = null;
    }
    if (dropped.length > 0) this.recentClosed = this.recentClosed.filter((id) => this.closed.has(id));
    this.index.length = fork.height + 1;

    let state = null;
    let written = false;
    for (const step of steps ?? this.walk(fork, path, null)) {
      const { entry, outcome } = step;
      this.index.push(entry);
      this.heightOf.set(entry.hex, entry.height);
      this.describe(entry, step);
      // Written down already unless the block came from disk without it (the line was lost, or the file is new).
      if (this.record(entry, outcome.resolved, false)) written = true;
      entry.decided = outcome.resolved.map((record) => record.id);
      for (const record of outcome.resolved) this.archive(record);
      if (step.state !== null) {
        this.remember(entry, step.state);
        this.keepLedger(entry, step.state, target.height);
        state = step.state;
      }
    }
    if (written) this.outcomeLog.sync();
    this.tip = target;
    this.state = state;
    this.stateRoot = state.root();
    this.refreshNext();
    this.pruneLedgers();
    if (!live) return;

    const included = new Set();
    for (const step of steps) for (const tx of step.txs) included.add(toHex(tx.id));
    if (dropped.length > 0) {
      // Transactions of the dropped blocks wait for a block again, ahead of what was already waiting.
      const back = [];
      for (const entry of dropped) {
        for (const rawTx of parseBlock(this.rawOf(entry)).txs) {
          const tx = decodeTx(rawTx);
          back.push({ raw: tx.raw, tx, idHex: toHex(tx.id) });
        }
      }
      const returning = new Set(back.map((m) => m.idHex));
      this.mempool = [...back, ...this.mempool.filter((m) => !returning.has(m.idHex))];
    }
    this.refreshMempool(included);
    if (dropped.length > 0) {
      this.emit('reorg', { fork: fork.height, dropped: dropped.length, added: path.length, from: from.hash, to: target.hash });
    }
    for (const step of steps) {
      const e = step.entry;
      this.emit('block', {
        height: e.height,
        hash: e.hash,
        time: e.time,
        bits: e.bits,
        minerId: e.minerId,
        reward: e.reward,
        stash: e.stash,
        fees: e.fees,
        rent: e.rent,
        deleted: e.deleted,
        txCount: e.txCount,
        resolved: step.outcome.resolved,
        reorg: dropped.length > 0,
      });
    }
    this.emit('tip', { entry: target, source });
  }

  // -------------------------------------------------------------------------
  // What other nodes ask for

  /** Hashes along a branch, dense near its end and sparser further back, so another node can find where the two part. */
  locator(from = this.bestHeader) {
    const out = [];
    let step = 1;
    for (let e = from; ; e = this.ancestor(e, Math.max(e.height - step, 0))) {
      out.push(e.hash);
      if (e.height === 0) break;
      if (out.length >= 10) step *= 2;
    }
    return out;
  }

  /** Headers of the active chain after the first hash of `locator` that is on it. */
  headersAfter(locator, limit) {
    let start = 0;
    for (const hash of locator) {
      const height = this.heightOf.get(toHex(hash));
      if (height !== undefined) {
        start = height;
        break;
      }
    }
    return this.index.slice(start + 1, start + 1 + limit).map((entry) => entry.header);
  }

  /**
   * The blocks this node still needs: bodies it does not have for the header chain with
   * the most work, earliest first. Empty unless that chain has more work than the tip.
   */
  missingBodies(limit) {
    if (this.bestHeader.work <= this.tip.work) return [];
    const path = [];
    for (let e = this.bestHeader; e.status !== 'valid'; e = e.prev) path.push(e);
    return path
      .reverse()
      .filter((e) => e.body === null)
      .slice(0, limit);
  }

  /** A fully checked block by hash, or null. */
  blockByHash(hex) {
    const entry = this.entries.get(hex);
    return entry && entry.status === 'valid' && entry !== this.genesis ? this.rawOf(entry) : null;
  }

  // -------------------------------------------------------------------------
  // Proposals

  /**
   * Keeps a proposal that left the ledger (decided or dropped) as history. Old ones lose
   * their per-account detail and their memo, which can be as long as a block: the block
   * that holds the proposal's transaction still has both.
   */
  archive(record) {
    this.closed.set(record.id, record);
    this.recentClosed.push(record.id);
    if (this.recentClosed.length > FULL_HISTORY) {
      const id = this.recentClosed.shift();
      const old = this.closed.get(id);
      if (old) {
        const trimmed = { ...old, backing: new Map(), memo: null, trimmed: true };
        if (old.result) {
          trimmed.bids = { mint: new Map(), nonmint: new Map() };
          trimmed.offers = { mint: new Map(), nonmint: new Map() };
          trimmed.result = { ...old.result, allocations: {} };
        }
        this.closed.set(id, trimmed);
      }
    }
    if (this.closed.size > MAX_HISTORY) this.closed.delete(this.closed.keys().next().value);
  }

  /** A proposal by number: competing, under consideration, or already history. */
  proposal(id) {
    return this.state.proposal(id) ?? this.closed.get(id) ?? null;
  }

  /** Minimums that apply to transactions in the next block: the fee for each byte of one, and the backing of a new proposal. */
  minimums() {
    return {
      feePerByte: feePerByte(this.state, this.next.reward, this.params),
      backing: minimumBacking(this.state, this.next.reward, this.params),
    };
  }

  /** Seconds between blocks the difficulty aims for, as the next block's header must state it. */
  blockTime() {
    return blockTime(this.state, this.params);
  }

  /** The most bytes the next block may have. */
  blockBytes() {
    return blockBytes(this.state, this.params);
  }

  /** Stash the next block credits its miner, on top of the reward. */
  stashReward() {
    return stashPerBlock(this.state, this.next.reward, this.params);
  }

  /** Hashes every account pays in the next block. */
  rent() {
    return rentPerBlock(this.state, this.next.reward, this.params);
  }

  /** The tip state with the next block begun: its rent charged, and the accounts that cannot pay it gone. */
  nextState() {
    const scratch = this.state.clone();
    startBlock(scratch, { height: this.tip.height + 1, target: this.next.target, elapsed: this.elapsedBefore(this.tip) }, this.params);
    return scratch;
  }

  // -------------------------------------------------------------------------
  // Mempool

  txContext() {
    return { height: this.tip.height + 1, params: this.params, chainId: this.chainId, reward: this.next.reward };
  }

  pendingState() {
    if (!this.pending) this.refreshMempool(new Set());
    return this.pending;
  }

  /** The longest transaction the next block has room for. */
  longestTx() {
    return longestListed(this.blockBytes() - BLOCK_OVERHEAD_BYTES);
  }

  /** Drops transactions that were just included or are no longer valid. */
  refreshMempool(included) {
    const scratch = this.nextState();
    const ctx = this.txContext();
    const kept = [];
    const longest = this.longestTx();
    let bytes = 0;
    for (const entry of this.mempool) {
      if (included.has(entry.idHex)) continue;
      // A switch of branches puts the dropped blocks' transactions back at the front, and
      // that can make more than the node keeps. The newest of what was waiting gives way.
      if (kept.length >= MAX_MEMPOOL || bytes + entry.raw.length > MAX_MEMPOOL_BYTES) break;
      // The block size can be governed down. What no block has room for any more would wait for ever.
      if (entry.raw.length > longest) continue;
      try {
        applyTx(scratch, entry.tx, ctx);
        kept.push(entry);
        bytes += entry.raw.length;
      } catch (e) {
        if (!(e instanceof TxError)) throw e;
      }
    }
    this.mempool = kept;
    this.pending = scratch;
  }

  /**
   * Accepts a signed transaction into the mempool. Returns its id; throws TxError if it
   * is not valid. `source` says which peer it came from, if any.
   */
  addTx(raw, { source = null } = {}) {
    let tx;
    try {
      tx = decodeTx(raw);
    } catch (e) {
      throw new TxError(`malformed transaction: ${e.message}`);
    }
    const idHex = toHex(tx.id);
    if (this.mempool.some((entry) => entry.idHex === idHex)) throw new TxError('transaction is already waiting');
    if (this.mempool.length >= MAX_MEMPOOL) throw new TxError('the node has too many waiting transactions');
    // One that no block has room for would wait for ever.
    const longest = this.longestTx();
    if (tx.size > longest) throw new TxError(`the transaction is ${tx.size} bytes, and a block has room for one of ${longest} at most`);
    if (this.mempool.reduce((sum, entry) => sum + entry.raw.length, 0) + tx.size > MAX_MEMPOOL_BYTES) throw new TxError('the node has too many bytes of waiting transactions');
    const pending = this.pendingState();
    // The next block charges rent before it takes transactions. An account that cannot pay
    // that is gone by then, and saying "holds nothing" of an account that shows a balance
    // would only puzzle its owner.
    if (!pending.accounts.has(tx.sender) && this.state.accounts.has(tx.sender)) {
      throw new TxError("the sending address cannot pay the next block's rent, so it will be gone before this could be mined");
    }
    applyTx(pending, tx, this.txContext());
    this.mempool.push({ raw: tx.raw, tx, idHex });
    this.emit('tx', tx, source);
    return idHex;
  }

  /** Everything a miner needs to build the next block. */
  template() {
    const height = this.tip.height + 1;
    const { bits, target, reward } = this.next;
    const minTime = this.medianTimePast() + 1;
    const scratch = this.nextState();
    const ctx = this.txContext();
    const txs = [];
    const txids = [];
    let fees = 0n; // the miner's part of the fees
    const limit = blockBytes(this.state, this.params);
    let size = BLOCK_OVERHEAD_BYTES;
    for (const entry of this.mempool) {
      if (size + listedBytes(entry.raw.length) > limit) continue;
      try {
        fees += applyTx(scratch, entry.tx, ctx);
      } catch (e) {
        if (!(e instanceof TxError)) throw e;
        continue;
      }
      txs.push(entry.raw);
      txids.push(entry.tx.id);
      size += listedBytes(entry.raw.length);
    }
    // Finish the block for nobody in particular: this is the state every miner's block
    // shares. A given miner's block adds the reward to that miner's account, which moves
    // a single leaf of the state tree (and the totals leaf too, if the miner owed rent).
    const { pending } = finishBlock(scratch, { height, minerId: null, target, fees }, this.params);
    scratch.root();
    return {
      height,
      version: BLOCK_VERSION | blockTime(this.state, this.params), // the low bits state the block time
      parent: this.tip.hash, // the block this one builds on
      prevHash: parentLink(this.tip.hash), // how the header names it
      bits,
      target,
      minTime,
      time: Math.max(this.clock(), minTime),
      txs,
      txids,
      fees,
      reward,
      /** State root of the block if `minerId` (20 bytes) mines it. */
      stateRootFor: (minerId) => minerRoot(scratch, pending, toHex(minerId)),
    };
  }

  // -------------------------------------------------------------------------
  // Lookups

  /**
   * State root of the block that would result from mining exactly these raw
   * transactions on the current tip, paid to `minerId` (20 bytes). Throws TxError if a
   * transaction is not valid there.
   */
  stateRootAfter(rawTxs, minerId) {
    const next = this.state.clone();
    const txs = rawTxs.map((raw) => decodeTx(raw));
    processBlock(next, { height: this.tip.height + 1, minerId: toHex(minerId), target: this.next.target, txs, elapsed: this.elapsedBefore(this.tip) }, { params: this.params, chainId: this.chainId });
    return next.root();
  }

  /**
   * Everything needed to check an account against the tip block: its record as of the
   * tip (or the fact that the address has no account) with the Merkle proof to the state
   * root, the ledger totals with their own proof (an account stores a level, and the
   * rent total in the totals turns it into a balance), and the tip block's header,
   * coinbase (which holds the root) and coinbase merkle branch.
   * Returns null before the first block.
   */
  balanceProof(id) {
    if (this.tip.height === 0) return null;
    const stateRoot = this.state.root();
    const proof = smtProve(this.state.tree, keyPath(accountKey(id)));
    const block = parseBlock(this.rawBlock(this.tip.height));
    return {
      asOfBlock: this.tip.height,
      exists: this.state.accounts.has(id),
      account: this.state.account(id), // hashes, stash, nonce, birth block
      record: this.state.accounts.get(id) ?? null, // as stored: level instead of hashes
      stateRoot,
      siblings: proof.siblings,
      terminal: proof.terminal,
      totals: { value: encodeTotals(this.state), siblings: smtProve(this.state.tree, totalsPath()).siblings },
      commitment: {
        block: this.tip.height,
        header: block.headerBytes,
        coinbase: block.coinbase,
        coinbaseBranch: coinbaseBranch(block.txs.map((raw) => sha256d(raw))),
      },
    };
  }

  /** A block of the active chain. */
  rawBlock(height) {
    if (!Number.isInteger(height) || height < 1 || height > this.tip.height) return null;
    return this.rawOf(this.index[height]);
  }

  /** Height, on the active chain, for a block hash given as 64 hex characters in display (reversed) order. */
  heightOfDisplayHash(hex) {
    const internal = Buffer.from(hex, 'hex').reverse().toString('hex');
    return this.heightOf.get(internal);
  }

  blockSummary(height) {
    if (!Number.isInteger(height) || height < 0 || height > this.tip.height) return null;
    const entry = this.index[height];
    const target = bitsToTarget(entry.bits);
    return {
      height,
      hash: Buffer.from(entry.hash).reverse().toString('hex'),
      time: entry.time,
      bits: entry.bits.toString(16).padStart(8, '0'),
      difficulty: difficulty(target),
      blockTime: entry.blockTime ?? 0, // seconds, as its header states
      expectedHashes: height === 0 ? 0n : work(target),
      miner: entry.minerId ?? null,
      reward: entry.reward ?? 0n,
      stash: entry.stash ?? 0n, // stash minted for the miner
      fees: entry.fees ?? 0n,
      rent: entry.rent ?? 0n,
      accountsDeleted: entry.deleted ?? 0,
      transactions: entry.txCount ?? 0,
    };
  }
}

/**
 * Root of the state tree once `pending` (what a block's miner is owed, in hashes and in
 * stash) is credited to one miner on top of the state all miners share.
 */
function minerRoot(base, pending, id) {
  const { record, repaid } = rewardEffect(base, id, pending);
  let tree = smtUpdate(base.tree, keyPath(accountKey(id)), sha256(accountValue(record)));
  // A miner who owed rent pays it out of the reward, and that part is in the buyback.
  if (repaid > 0n) tree = smtUpdate(tree, totalsPath(), sha256(encodeTotals({ ...base, buyback: base.buyback + repaid })));
  return hashOf(tree);
}
