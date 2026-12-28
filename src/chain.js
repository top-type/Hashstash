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
import { sha256, sha256d, toHex, leToBigInt, ownCopy } from './util.js';
import { bitsToTarget, targetToBits, work, asertTarget, hashHeader, parseHeader, parentLink, headerBlockTime, difficulty, LINK_ZERO_BYTES } from './pow.js';
import { parseBlock, blockLength, genesis, listedBytes, longestListed, MAX_BLOCK_BYTES, BLOCK_OVERHEAD_BYTES } from './block.js';
import { parseCoinbase } from './coinbase.js';
import { merkleRoot, coinbaseBranch } from './merkle.js';
import { smtUpdate, smtProve, hashOf, keyPath, accountKey, accountValue, totalsPath, encodeTotals, orderProof } from './statetree.js';
import { decodeTx, MIN_TX_BYTES } from './tx.js';
import { State, processBlock, startBlock, finishBlock, rewardEffect, applyTx, feePerByte, minimumBacking, rentPerBlock, blockTime, blockBytes, audit, TxError } from './consensus.js';
import { LEDGER_EVERY, ledgerHeights, listLedgers, writeLedger, readLedger, openOutcomes } from './ledgerfile.js';

/** A block that breaks a rule. `code` is a short machine-readable reason. */
export class BlockError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BlockError';
    this.code = code;
  }
}

// Local queue budgets for small blocks. Both grow to hold a full template, even
// when every transaction is minimal (see waitingCount).
const BASE_MEMPOOL = 5000;
const BASE_MEMPOOL_BYTES = 16 * 1024 * 1024;
const MEDIAN_SPAN = 11;
const FULL_HISTORY = 500; // closed proposals kept with their full order books and backers
const MAX_HISTORY = 100_000; // closed proposals remembered at all; older ones are forgotten
// Ledger states of recently checked blocks kept in memory. A block that builds on one of
// them can be checked at once; anything older needs a replay (see receive).
const KEEP_STATES = 16;
// Only for out-of-order bodies. Larger ones are requested again after their parent.
const MAX_HELD_BYTES = 32 * 1024 * 1024;
// Headers kept that have no block and are not on the way to the header with the most work
// (see prune). Each takes some 650 bytes.
const MAX_LOOSE_HEADERS = 50_000;
export const BLOCK_VERSION = 0x20000000;

// On disk every block is one record: "BHB1" | length (4 bytes) | checksum (4 bytes) | block.
const RECORD_MAGIC = Buffer.from('BHB1');
const RECORD_HEAD = 12;
// Before reading anything larger, recover the actual size limit from its parent.
// Ordinary indexing can skip this replay and keep the ledger checkpoint fast path.
const RECORD_PRECHECK = 32 * 1024 * 1024;

// Unconfirmed transactions are only a cache. Keep their original signed bytes, in
// arrival order. Each length is followed by exactly one transaction.
function pendingRecord({ raw }) {
  const record = Buffer.allocUnsafe(4 + raw.length);
  record.writeUInt32LE(raw.length, 0);
  raw.copy(record, 4);
  return record;
}

function readFully(fd, buf, position) {
  let done = 0;
  while (done < buf.length) {
    const n = fs.readSync(fd, buf, done, Math.min(buf.length - done, 1 << 20), position + done);
    if (n === 0) throw new Error('unexpected end of file');
    done += n;
  }
}

function writeFully(fd, buf, position) {
  let done = 0;
  while (done < buf.length) done += fs.writeSync(fd, buf, done, Math.min(buf.length - done, 1 << 20), position + done);
}

/** Keep totals in old history. Payment lists of arbitrary size remain in the original blocks. */
function cutDown(record) {
  const less = { ...record, backing: new Map(), memo: null, trimmed: true };
  if (record.payments.length) {
    less.paymentCount = record.payments.length;
    less.payments = [];
  }
  if (record.result && !record.policy) {
    less.bids = { mint: new Map(), nonmint: new Map() };
    less.offers = { mint: new Map(), nonmint: new Map() };
    less.result = { ...record.result, allocations: {} };
  }
  return less;
}

/** The proposals a block closed, for the many blocks that closed none: one empty list for all of them. */
const NONE = Object.freeze([]);
// A header names the block before it by the first 24 bytes of that block's hash, with
// zeros after them (see parentLink). As text that is this many characters of the hash.
const LINK_HEX = 2 * (32 - LINK_ZERO_BYTES);
const LINK_ZEROS = '0'.repeat(2 * LINK_ZERO_BYTES);

/**
 * What the node keeps in memory of one block, for as long as it knows the block. There is
 * one of these for every block there ever was, so it holds only what is asked of a block
 * all the time: what the header after it is checked against, the work behind it, and where
 * the block is on disk. The rest is read from disk when it is asked for (see
 * Chain.headerOf and Chain.blockSummary).
 *
 *   status   'header' (only the header is checked), 'valid' (fully checked), 'invalid',
 *            or 'forgotten' (taken out of the tree again, see Chain.forget)
 *   next     what builds on it: nothing, one block, or a list of blocks (see builtOn)
 *   work     total work of the branch up to and including this block
 *   offset   where the block is in the block file, once it is stored
 *   raw      the block itself, when there is no block file
 *   body     the block, held in memory until the block before it has been checked
 *   header   its 80 bytes, until the block is stored: after that they are read from it.
 *            (The headers of the blocks on the active chain are kept besides, all in one
 *            piece of memory and not one by one here: see Chain.headers.)
 *   did      what the block credited and charged, until that is written down (see Chain.record)
 *   decided  the numbers of the proposals it closed, while it is on the active chain
 *   logAt, logLength   where its line is in outcomes.log, once it has one
 */
class Entry {
  constructor(hex, prev, time, bits, blockTime, total) {
    this.hex = hex; // its hash, as text
    this.prev = prev;
    this.next = null;
    this.height = prev === null ? 0 : prev.height + 1;
    this.time = time;
    this.bits = bits;
    this.anchorTime = this.height > 1 ? prev.anchorTime : this.height === 1 ? time : null; // timestamp of block 1 of this branch
    this.blockTime = blockTime; // the block time its header states, in seconds (the genesis block states none)
    this.scheduled = this.height > 1 ? prev.scheduled + blockTime : 0; // seconds the blocks after block 1, up to this one, were meant to take
    this.work = total;
    this.status = 'header';
    this.offset = null;
    this.length = 0;
    this.raw = null;
    this.body = null;
    this.header = null;
    this.did = null;
    this.decided = NONE;
    this.logAt = null;
    this.logLength = 0;
  }

  /** The hash as bytes: made when asked for, in memory of its own, so that keeping one keeps 32 bytes. */
  get hash() {
    const out = Buffer.allocUnsafeSlow(32); // filled in the next line
    out.write(this.hex, 'hex');
    return out;
  }

  /** Where its line is in outcomes.log, the way the log takes it; null while it has none. */
  get logged() {
    return this.logAt === null ? null : [this.logAt, this.logLength];
  }
}

/**
 * Every block the node knows, found by its hash. They are kept under the first 24 bytes of
 * the hash: that is how the header after a block names it, and no two known blocks have
 * the same (see Chain.addHeader). So the one map answers both questions, which block has
 * this hash and which block a header builds on. It gives them in the order they came.
 */
class Known {
  constructor() {
    this.byLink = new Map(); // the first 48 characters of a hash as text -> the block's entry
  }

  get size() {
    return this.byLink.size;
  }

  /** The block with this hash, given as 64 characters of text; undefined when it is not known. */
  get(hex) {
    const entry = this.byLink.get(hex.slice(0, LINK_HEX));
    return entry !== undefined && entry.hex === hex ? entry : undefined;
  }

  has(hex) {
    return this.get(hex) !== undefined;
  }

  /** The block a header names as the one before it, by the 32 bytes the header carries; undefined when no known block is named so. */
  named(prevHash) {
    const hex = toHex(prevHash);
    return hex.endsWith(LINK_ZEROS) ? this.byLink.get(hex.slice(0, LINK_HEX)) : undefined;
  }

  /** Whether a known block is named the way a block with this hash would be. */
  linked(hex) {
    return this.byLink.has(hex.slice(0, LINK_HEX));
  }

  add(entry) {
    this.byLink.set(entry.hex.slice(0, LINK_HEX), entry);
  }

  delete(entry) {
    const link = entry.hex.slice(0, LINK_HEX);
    if (this.byLink.get(link) === entry) this.byLink.delete(link);
  }

  values() {
    return this.byLink.values();
  }
}

/** The blocks that build on `entry`, in the order they came. Nearly always one, so a list is only kept where there are more. */
export function builtOn(entry) {
  const next = entry.next;
  if (next === null) return NONE;
  return Array.isArray(next) ? next : [next];
}

/** Notes that `entry` builds on `prev`. */
function adopt(prev, entry) {
  if (prev.next === null) prev.next = entry;
  else if (Array.isArray(prev.next)) prev.next.push(entry);
  else prev.next = [prev.next, entry];
}

/** Takes back that `entry` builds on `prev`. */
function disown(prev, entry) {
  const next = prev.next;
  if (next === entry) prev.next = null;
  else if (Array.isArray(next)) {
    const at = next.indexOf(entry);
    if (at >= 0) next.splice(at, 1);
    if (next.length === 1) prev.next = next[0];
  }
}

/** What a block that was just run credited its miner and charged the accounts: what its summary shows, and its line says. */
function summaryOf(step) {
  return {
    minerId: step.minerId,
    reward: step.outcome.reward,
    stash: step.outcome.stash, // legacy miner stash field, always zero
    fees: step.outcome.fees, // what the miner received on top of the reward
    rent: step.outcome.rent?.perByte ?? step.outcome.rent?.perAccount ?? 0n,
    deleted: step.outcome.deleted ?? step.outcome.rent.deleted,
    txCount: step.txs.length,
  };
}

export class Chain extends EventEmitter {
  /**
   * params   network parameters
   * dataDir  where blocks are stored; omit to keep everything in memory
   * clock    returns the current unix time in seconds
   * log      is told, in a line of text, what a person running the node may want to know
   */
  constructor({ params, dataDir = null, clock = () => Math.floor(Date.now() / 1000), maxLooseHeaders = MAX_LOOSE_HEADERS, maxHistory = MAX_HISTORY, log = () => {} }) {
    super();
    this.params = params;
    this.clock = clock;
    this.log = log;
    this.maxLoose = maxLooseHeaders;
    this.maxHistory = maxHistory; // closed proposals remembered at all
    this.pruneAt = maxLooseHeaders; // how many blocks and headers are known when prune next looks
    const g = genesis(params);
    this.chainId = g.hash;
    this.limit = bitsToTarget(params.easiestBits); // the easiest target ever allowed
    this.start = bitsToTarget(params.initialBits); // block 1's target: where the difficulty schedule begins
    // One entry per known block (see Entry). The genesis block is stored nowhere, so its header stays with it.
    this.genesis = new Entry(toHex(g.hash), null, params.genesisTime, params.initialBits, 0, 0n);
    this.genesis.status = 'valid';
    this.genesis.header = g.headerBytes;
    this.entries = new Known(); // every known block, by hash
    this.entries.add(this.genesis);
    this.index = [this.genesis]; // the active chain, by height
    this.mined = new Map(); // payout address ID -> gross earnings on the active chain, independent of account life
    // The headers of the active chain end to end in one piece of memory, 80 bytes a block:
    // the header of the block at height h starts at byte 80 × h. A node that is catching up
    // asks for runs of them, as often as it likes, and an answer is a cut of this piece:
    // nothing is read from disk for it (see extend and headersAfter).
    this.headers = ownCopy(g.headerBytes); // room for the genesis block's to begin with, and for twice as many whenever it is full
    this.tip = this.genesis; // the last block of the active chain
    this.bestHeader = this.genesis; // strongest header to pursue, restricted to live sources during sync
    this.scanned = null; // matching page whose later headers have already been checked
    this.scanTip = null; // includes scans waiting for the next matching page
    this.state = new State(); // the ledger after the tip
    this.states = new Map([[this.genesis.hex, this.state]]); // ledgers after recent blocks, by hash
    this.held = 0; // bytes of block bodies currently held
    this.holding = new Set(); // the entries those bodies belong to
    this.next = null; // { bits, target, reward } of the block after the tip
    this.stateRoot = this.state.root(); // commitment to the tip state, as carried in the tip block's coinbase
    this.closed = new Map(); // history: proposals that have resolved, by number, in the order they closed
    this.recentClosed = []; // the newest of them, kept whole (see archive)
    this.forgotten = 0; // proposals the chain has closed that are too old to be remembered here
    this.mempool = []; // { raw, tx, idHex } in arrival order
    this.mempoolIds = new Set(); // their ids, and
    this.mempoolBytes = 0; // their bytes all together: kept, so that neither is counted afresh for every transaction that comes
    this.pending = null; // state with the mempool applied
    this.pendingFile = dataDir ? path.join(dataDir, 'pending.dat') : null;
    this.pendingDirty = false; // retry a failed rewrite before appending anything else
    this.fd = null;
    this.fileEnd = 0;
    this.stored = 0; // blocks in the block file
    this.ledgers = new Map(); // ledgers on disk: block hash -> { height, file }
    this.ledgerCleanup = new Set(); // obsolete files whose removal is retried on the next block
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
          const hint = this.stored === 1 && e.code === 'orphan'
            ? ' The first block may belong to another network. Keep the original files and use --data with a separate directory.'
            : '';
          throw new Error(`stored block ${this.stored} in ${file} is invalid: ${e.message}${hint}`);
        }
        pos += RECORD_HEAD + record.length;
      }
      if (problem !== null) {
        // Neither a damaged record's length nor its internal fields can be trusted to
        // locate the next one. A later intact block makes even an apparent cut ambiguous.
        const later = this.findRecordAfter(fd, pos + 1, size);
        if (later || !this.unfinishedTail(fd, pos, size, problem)) {
          throw new Error(
            `${file} is damaged at byte ${pos} (${problem})${later ? ' and has intact blocks after that point' : ''}. ` +
              'The file was left unchanged. Restore a backup or attempt recovery on a separate copy.',
          );
        }
      }
      this.fileEnd = pos;
      // What was written down beside the blocks: what each of them did, and the ledger
      // after some of them. With no block stored the chain starts over, and so do these.
      this.outcomeLog = openOutcomes(this.dataDir, { chainId: toHex(this.chainId), fresh: this.stored === 0 });
      // Each block's entry is told where its line is. What the lines say stays on disk until it is asked for.
      for (const [hex, where] of this.outcomeLog.lines) {
        const entry = this.entries.get(hex);
        if (entry === undefined) continue;
        entry.logAt = where[0];
        entry.logLength = where[1];
      }
      this.outcomeLog.lines.clear();
      const onDisk = new Map();
      for (const found of listLedgers(this.dataDir, (file) => this.removeLedger(file))) onDisk.set(`${found.height}:${found.start}`, found.file);
      for (const entry of this.entries.values()) {
        if (onDisk.size === 0) break;
        if (entry.height % LEDGER_EVERY !== 0 || entry.status !== 'valid') continue;
        const name = `${entry.height}:${entry.hex.slice(0, 16)}`;
        if (!onDisk.has(name)) continue;
        this.ledgers.set(entry.hex, { height: entry.height, file: onDisk.get(name) });
        onDisk.delete(name);
      }
      for (const file of onDisk.values()) this.removeLedger(file); // ledgers of blocks that are not stored here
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
      if (best !== this.tip) this.resume(best);
      if (best !== this.tip) {
        try {
          this.activate(best, { live: false });
        } catch (e) {
          if (!(e instanceof BlockError)) throw e;
          throw new Error(`stored block ${e.entry ? this.ordinalOf(e.entry) : '?'} in ${file} is invalid: ${e.message}`);
        }
      }
      // Even a clear partial write is trimmed only after the preceding chain loaded.
      if (problem !== null) fs.ftruncateSync(fd, pos);
      this.loadPending();
    } catch (e) {
      this.close();
      throw e;
    }
  }

  /**
   * On start, before any block is run: takes the chain up from the newest ledger on disk
   * that belongs to the branch ending in `best`, so that only the blocks after it are left
   * to run. Of the blocks up to it, the proposals they closed are taken from what was
   * written down. Does nothing when no ledger on disk can be used: then the whole branch
   * is run, as it is by a node that has none of these files.
   */
  resume(best) {
    const branch = [];
    for (let e = best; e.height > 0; e = e.prev) branch.push(e);
    branch.reverse(); // block 1 first
    // How far up the branch it is on record what every block did. From the first gap on,
    // the blocks have to be run to know.
    let known = 0;
    while (known < branch.length && branch[known].logAt !== null) known += 1;
    for (let height = known - (known % LEDGER_EVERY); height >= LEDGER_EVERY; height -= LEDGER_EVERY) {
      const entry = branch[height - 1];
      const state = this.ledgerOnDisk(entry);
      if (state === null) continue;
      for (let i = 0; i < height; i++) {
        const below = branch[i];
        // One line at a time: a line holds whole proposals, and only the newest of them are kept (see archive).
        const did = this.outcomeLog.read(below.logged);
        this.extend(below, did);
        // What it credited and charged stays on its line (see blockSummary).
        below.decided = did.resolved.length > 0 ? did.resolved.map((record) => record.id) : NONE;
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

  /**
   * Writes down what a block did, once: what it credited and charged (`entry.did`) and the
   * proposals it closed. `sync` waits until that is on disk. Returns whether a line was
   * written. What a block credited and charged stays in memory until it is written down,
   * and is read from its line after that: so a chain that keeps nothing on disk keeps it
   * in memory for good, and so does a block whose line could not be written.
   */
  record(entry, resolved, sync) {
    if (this.outcomeLog === null || entry.logAt !== null) return false;
    let where;
    try {
      where = this.outcomeLog.add(entry.hex, entry.did, resolved);
      if (sync) this.outcomeLog.sync();
    } catch (e) {
      this.log(`could not write down what block ${entry.height} did: ${e.message}`);
      return false;
    }
    // Where its line is, to read it back from.
    entry.logAt = where[0];
    entry.logLength = where[1];
    entry.did = null;
    return true;
  }

  /** What a block credited and charged (see summaryOf): null for a block that was not run here, and for the genesis block. */
  didOf(entry) {
    if (entry.did !== null) return entry.did;
    if (entry.logAt === null || this.outcomeLog === null) return null;
    return this.outcomeLog.summary(entry.logged);
  }

  /** Writes the ledger after `entry` to disk, if it is one of those kept for a chain `tipHeight` blocks long. */
  keepLedger(entry, state, tipHeight) {
    if (this.outcomeLog === null || entry.height % LEDGER_EVERY !== 0 || this.ledgers.has(entry.hex)) return;
    if (!ledgerHeights(tipHeight).has(entry.height)) return;
    try {
      const file = writeLedger(this.dataDir, { chainId: toHex(this.chainId), height: entry.height, hex: entry.hex }, state);
      // A replay or a switch back to an old branch can replace a file queued for removal.
      this.ledgerCleanup.delete(file);
      this.ledgerCleanup.delete(`${file}.tmp`);
      this.ledgers.set(entry.hex, { height: entry.height, file });
    } catch (e) {
      this.log(`could not write the ledger of block ${entry.height} to disk: ${e.message}`);
    }
  }

  /** An obsolete or unreadable file must not interrupt block acceptance or replay. */
  removeLedger(file) {
    try {
      fs.rmSync(file, { force: true });
      this.ledgerCleanup.delete(file);
    } catch (e) {
      if (!this.ledgerCleanup.has(file)) this.log(`could not remove ${file} (will retry): ${e.message}`);
      this.ledgerCleanup.add(file);
    }
  }

  /** Removes the ledgers on disk that are no longer among those kept: closer together than their age calls for, or of blocks the chain has left. */
  pruneLedgers() {
    for (const file of this.ledgerCleanup) this.removeLedger(file);
    if (this.ledgers.size === 0) return;
    const keep = ledgerHeights(this.tip.height);
    for (const [hex, { height, file }] of this.ledgers) {
      if (keep.has(height) && this.index[height] !== undefined && this.index[height].hex === hex) continue;
      this.ledgers.delete(hex);
      this.removeLedger(file);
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
      if (state.byteRent !== this.rentPerByte(entry.height)) throw new Error('ledger uses different rent rules');
      const committed = parseCoinbase(parseBlock(this.rawOf(entry)).coinbase).stateRoot;
      if (!state.root().equals(committed)) throw new Error('it does not have the state root its block commits to');
      audit(state, { tree: false }); // its tree was built from this very data a moment ago
      this.checkMemos(state, entry);
      return state;
    } catch (e) {
      this.log(`the ledger of block ${entry.height} on disk is not used: ${e.message}`);
      this.ledgers.delete(entry.hex);
      this.removeLedger(known.file);
      return null;
    }
  }

  /**
   * No leaf of the state tree holds a proposal's memo: no rule looks at a memo, and the
   * ledger carries it only for whoever reads the proposal. So a ledger from disk, the one
   * after `entry`, is held against the blocks for it: every open proposal must carry the
   * memo of the transaction that entered it. Throws where one does not. (The list of who
   * backed the proposal under consideration is in no leaf either, and is not checked.)
   */
  checkMemos(state, entry) {
    const open = [...state.candidates.values()];
    if (state.active !== null) open.push(state.active);
    const entered = new Map(); // block height -> the memo of each proposal entered in that block, by its transaction's id
    for (const p of open) {
      if (!entered.has(p.created)) {
        const memos = new Map();
        for (const rawTx of parseBlock(this.rawOf(this.ancestor(entry, p.created))).txs) {
          const tx = decodeTx(rawTx);
          if (tx.type === 'propose') memos.set(toHex(tx.id), tx.memo ?? null);
        }
        entered.set(p.created, memos);
      }
      const memo = entered.get(p.created).get(p.key);
      if (memo === undefined || memo !== (p.memo ?? null)) throw new Error(`proposal ${p.id} in it does not carry the memo of the transaction that entered it`);
    }
  }

  /** Size in force after a checked parent, possibly on an older, larger branch. */
  blockLimitAfter(parent) {
    if (parent.status !== 'valid') throw new Error('block size needs a checked parent');
    return blockBytes(this.stateOf(parent) ?? this.replay(parent), this.params);
  }

  /** A length on disk cannot on its own justify a large allocation. */
  recordFits(fd, offset, length) {
    if (length <= RECORD_PRECHECK) return true;
    const header = Buffer.alloc(80);
    readFully(fd, header, offset);
    try {
      const entry = this.checkedHeader(header, false);
      return length <= this.blockLimitAfter(entry.prev);
    } catch (e) {
      if (e instanceof BlockError) return false;
      throw e;
    }
  }

  /** Reads the record at `pos`. Returns the raw block, or a string saying what is wrong. */
  readRecord(fd, pos, size) {
    if (size - pos < RECORD_HEAD) return 'incomplete record';
    const head = Buffer.alloc(RECORD_HEAD);
    readFully(fd, head, pos);
    if (!head.subarray(0, 4).equals(RECORD_MAGIC)) return 'not a block record';
    const length = head.readUInt32LE(4);
    if (pos + RECORD_HEAD + length > size) return 'incomplete record';
    if (!this.recordFits(fd, pos + RECORD_HEAD, length)) return 'impossible record length';
    const raw = Buffer.alloc(length);
    readFully(fd, raw, pos + RECORD_HEAD);
    if (!sha256d(raw).subarray(0, 4).equals(head.subarray(8, 12))) return 'checksum mismatch';
    return raw;
  }

  /** Only a plausible prefix of a single record, or zero padding after valid blocks, is safe to trim. */
  unfinishedTail(fd, pos, size, problem) {
    if (size - pos > RECORD_HEAD + MAX_BLOCK_BYTES) return false;
    if (problem !== 'incomplete record' && problem !== 'not a block record') return false;
    if (size - pos > RECORD_HEAD + RECORD_PRECHECK) {
      // A torn large record still has a full header. For other ambiguous tails
      // leave the file intact instead of loading arbitrary amounts of padding.
      if (problem !== 'incomplete record') return false;
      const head = Buffer.alloc(RECORD_HEAD);
      readFully(fd, head, pos);
      if (!this.recordFits(fd, pos + RECORD_HEAD, head.readUInt32LE(4))) return false;
    }
    const tail = Buffer.alloc(size - pos);
    readFully(fd, tail, pos);
    if (pos > 0 && tail.every((byte) => byte === 0)) return true;
    if (!tail.subarray(0, RECORD_MAGIC.length).equals(RECORD_MAGIC.subarray(0, tail.length))) return false;
    if (tail.length >= 8 && tail.readUInt32LE(4) > RECORD_PRECHECK && tail.length < RECORD_HEAD + 80) return false;
    if (tail.length < RECORD_HEAD) return true;
    const length = tail.readUInt32LE(4);
    const body = tail.subarray(RECORD_HEAD);
    try {
      if (body.length >= 80) {
        const entry = this.checkedHeader(body.subarray(0, 80), false);
        if (length > this.blockLimitAfter(entry.prev)) return false;
      }
      // A complete body with a record length extending past EOF is corruption.
      // Every length already present must agree with the declared record size.
      return blockLength(body, length) === null;
    } catch {
      return false;
    }
  }

  /** True if an intact block record starts anywhere at or after `from`. */
  findRecordAfter(fd, from, size) {
    const chunk = Buffer.alloc(1 << 20);
    for (let base = from; base < size; base += chunk.length - 3) {
      const view = chunk.subarray(0, Math.min(chunk.length, size - base));
      readFully(fd, view, base);
      for (let at = view.indexOf(RECORD_MAGIC); at >= 0; at = view.indexOf(RECORD_MAGIC, at + 1)) {
        const raw = this.readRecord(fd, base + at, size);
        // A large record beyond a damaged parent may have no reconstructible
        // size limit. Avoid discarding it on the assumption it is only padding.
        if (raw === 'impossible record length' || (typeof raw !== 'string' && this.looksLikeBlock(raw))) return true;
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
      const { headerBytes, header, coinbase, txs } = parseBlock(raw);
      parseCoinbase(coinbase);
      if (!merkleRoot([sha256d(coinbase), ...txs.map((tx) => sha256d(tx))]).equals(header.merkleRoot)) return false;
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
    if (!merkleRoot(txids).equals(block.header.merkleRoot)) throw new Error('merkle root does not match the transactions');
    entry.status = 'valid';
    entry.offset = offset;
    entry.length = raw.length;
    entry.header = null; // it is in the block file
  }

  /** Which record of the block file a stored block is, counted from 1: for what is said about the file. */
  ordinalOf(entry) {
    let before = 0;
    for (const e of this.entries.values()) if (e.offset !== null && e.offset < entry.offset) before += 1;
    return before + 1;
  }

  /** Appends a block record and flushes it to disk. Returns the offset of the block bytes. */
  store(raw) {
    const head = Buffer.alloc(RECORD_HEAD);
    RECORD_MAGIC.copy(head, 0);
    head.writeUInt32LE(raw.length, 4);
    sha256d(raw).copy(head, 8, 0, 4);
    try {
      writeFully(this.fd, head, this.fileEnd);
      writeFully(this.fd, raw, this.fileEnd + RECORD_HEAD);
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
  addHeader(headerBytes, { live = true, deferPrune = false } = {}) {
    const hash = hashHeader(headerBytes);
    const hex = toHex(hash);
    const known = this.entries.get(hex);
    if (known) return known;
    const entry = this.checkedHeader(headerBytes, live, hash, hex);
    // Kept until its block is stored, which for a header that comes to nothing is as long
    // as the header is known: in memory of its own.
    entry.header = ownCopy(headerBytes);
    this.entries.add(entry);
    adopt(entry.prev, entry);
    if (entry.work > this.downloadTip.work) this.bestHeader = entry;
    if (!deferPrune && this.entries.size > this.pruneAt) {
      this.prune();
      if (entry.status === 'forgotten') {
        // A solicited history may simply be longer than the cache. Give the
        // downloader a fully checked place to start a bounded scan.
        const error = new BlockError('low-work', 'too little work stands behind this branch for its headers to be kept');
        let fork = entry.prev;
        while (fork.status !== 'valid') fork = fork.prev;
        error.fork = fork;
        throw error;
      }
    }
    return entry;
  }

  /** Check a new header without adding it to the tree, including during file recovery. */
  checkedHeader(headerBytes, live, hash = hashHeader(headerBytes), hex = toHex(hash), cursor = null) {
    const header = parseHeader(headerBytes);
    const prev = cursor ?? this.entries.named(header.prevHash);
    if (cursor && !header.prevHash.equals(parentLink(cursor.hash))) throw new BlockError('orphan', 'header scan changed branch');
    if (!prev) throw new BlockError('orphan', 'the block it builds on is not known');
    if (prev.status === 'invalid') throw new BlockError('invalid', 'it builds on a block that breaks the rules');
    // Two blocks that the next header would name the same way cannot both be built on.
    // Finding such a pair means matching 192 bits of two proofs of work; the first one
    // seen stays.
    if (this.entries.linked(hex) && !(cursor && this.entries.has(hex))) throw new BlockError('link-taken', 'another block is already named by the same 192 bits');
    if (cursor && this.entries.get(hex)?.status === 'invalid') throw new BlockError('invalid', 'this block was already found to break the rules');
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

    return new Entry(hex, prev, header.time, bits, seconds, prev.work + work(target));
  }

  /** Verify a detached header stream with the ordinary rules. Only the last
   * eleven dates and the cumulative fields on its tip are needed. Never cut
   * links in the block tree: only these private scan entries can be trimmed. */
  scanHeader(cursor, bytes) {
    const hash = hashHeader(bytes);
    const entry = this.checkedHeader(bytes, true, hash, toHex(hash), cursor);
    entry.status = 'scan';
    let tail = entry;
    for (let i = 1; i < MEDIAN_SPAN && tail.status === 'scan'; i++) tail = tail.prev;
    if (tail.status === 'scan') tail.prev = null;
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
        for (const child of builtOn(e)) {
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
    this.entries.delete(entry);
    disown(entry.prev, entry);
    entry.next = null;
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
    if (!merkleRoot(txids).equals(block.header.merkleRoot)) {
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
    const ahead = () => this.downloadTip.work > this.tip.work && this.ancestor(this.bestHeader, entry.height) === entry;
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
    else entry.raw = ownCopy(raw);
    entry.length = raw.length;
    entry.status = 'valid';
    entry.header = null; // it is in the block now (see headerOf)
    entry.did = summaryOf(step);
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
    entry.body = ownCopy(raw);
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
      if (this.downloadTip.work > this.tip.work && this.ancestor(this.bestHeader, entry.height) === entry) continue;
      this.drop(entry);
    }
  }

  /** Once a block is checked, the held blocks that were waiting for it can be. */
  release(first, options) {
    const queue = [first];
    while (queue.length > 0) {
      const parent = queue.shift();
      for (const child of builtOn(parent)) {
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
      for (const child of builtOn(e)) stack.push(child);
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

    // The dropped blocks' mining payouts and decisions leave the active history.
    let undone = 0;
    for (const entry of dropped) {
      this.undoPayout(entry);
      for (const id of entry.decided) {
        if (!this.closed.delete(id)) this.forgotten -= 1; // it was too old to be remembered already
        undone += 1;
      }
      entry.decided = NONE;
    }
    if (dropped.length > 0) this.recentClosed = this.recentClosed.filter((id) => this.closed.has(id));
    this.index.length = fork.height + 1;

    let state = null;
    let written = false;
    for (const step of steps ?? this.walk(fork, path, null)) {
      const { entry, outcome } = step;
      const did = entry.did ?? summaryOf(step);
      this.extend(entry, did);
      // Written down already unless the block came from disk without it (the line was lost, or the file is new).
      if (entry.logAt === null) {
        entry.did = did;
        if (this.record(entry, outcome.resolved, false)) written = true;
      }
      entry.decided = outcome.resolved.length > 0 ? outcome.resolved.map((record) => record.id) : NONE;
      for (const record of outcome.resolved) this.archive(record);
      if (step.state !== null) {
        this.remember(entry, step.state);
        this.keepLedger(entry, step.state, target.height);
        state = step.state;
      }
    }
    if (written) this.outcomeLog.sync();
    // Closings were taken back. Where the new blocks closed fewer, older proposals are among the newest again.
    if (undone > 0) this.restoreHistory();
    this.tip = target;
    this.state = state;
    this.stateRoot = state.root();
    this.refreshNext();
    this.pruneLedgers();
    if (!live) return;

    const previousCount = this.mempool.length;
    const included = new Set();
    for (const step of steps) for (const tx of step.txs) included.add(toHex(tx.id));
    this.refreshMempool(included, dropped);
    // On a straight extension the queue can only shrink. A reorg can replace entries
    // without changing its length.
    if (this.pendingFile && (this.pendingDirty || this.mempool.length !== previousCount || dropped.length)) {
      this.rewritePending();
    }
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
        ...summaryOf(step), // minerId, reward, stash, fees, rent, deleted, txCount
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

  /**
   * Puts a block at the end of the active chain, and its header at the end of the piece
   * the chain's headers are kept in. (A switch of branches cuts the chain back first; what
   * is left in the piece beyond the chain's end is written over as the chain grows again.)
   */
  extend(entry, { minerId, reward, fees }) {
    const at = 80 * this.index.length;
    if (at + 80 > this.headers.length) {
      const larger = Buffer.allocUnsafeSlow(2 * this.headers.length); // room for as many again
      this.headers.copy(larger, 0, 0, at);
      this.headers = larger;
    }
    this.headerOf(entry).copy(this.headers, at); // not on the chain yet: from where it has been kept so far
    this.index.push(entry);
    // Both replay and checkpoint restore already have this summary in hand.
    // Only canonical blocks count. The miner's share of fees is already split.
    if (this.mined !== null) {
      const totals = this.mined.get(minerId) ?? { blocksFound: 0, totalEarned: 0n };
      totals.blocksFound++;
      totals.totalEarned += reward + fees;
      this.mined.set(minerId, totals);
    }
  }

  undoPayout(entry) {
    if (this.mined === null) return;
    try {
      const { minerId, reward, fees } = this.didOf(entry);
      const totals = this.mined.get(minerId);
      const paid = reward + fees;
      if (!totals || (totals.blocksFound === 1 ? totals.totalEarned !== paid : totals.totalEarned <= paid)) {
        throw new Error('inconsistent payout summary');
      }
      totals.totalEarned -= paid;
      if (--totals.blocksFound === 0) this.mined.delete(minerId);
    } catch (e) {
      // An unreadable local history cache must never prevent a reorg or
      // leave partial earnings on display. Startup rebuilds the index.
      this.mined = null;
      this.log(`mining history unavailable after undoing block ${entry.height}: ${e.message}`);
    }
  }

  miningHistory(id) {
    if (this.mined === null) return { blocksFound: null, totalEarned: null };
    const totals = this.mined.get(id);
    return { blocksFound: totals?.blocksFound ?? 0, totalEarned: totals?.totalEarned ?? 0n };
  }

  /**
   * Headers of the active chain after the first hash of `locator` that is on it, `limit`
   * of them at most, end to end: 80 bytes each. They are a cut of the piece the chain's
   * headers are kept in, and that piece changes when the chain does. Whoever wants them
   * for longer than that copies them.
   */
  headersAfter(locator, limit) {
    let start = 0;
    for (const hash of locator) {
      const height = this.heightOnChain(toHex(hash));
      if (height !== undefined) {
        start = height;
        break;
      }
    }
    return this.headerRange(start + 1, limit);
  }

  /** From a height, inclusive. Never expose unused capacity or headers of a displaced branch. */
  headerRange(from, limit) {
    const start = Math.min(from, this.index.length);
    return this.headers.subarray(80 * start, 80 * Math.min(start + limit, this.index.length));
  }

  /** Where on the active chain the block with this hash (64 characters of text) is; undefined when it is not on it. */
  heightOnChain(hex) {
    const entry = this.entries.get(hex);
    return entry !== undefined && this.index[entry.height] === entry ? entry.height : undefined;
  }

  /**
   * The 80 bytes of a block's header. Of a block on the active chain they are a copy from
   * the piece the chain's headers are kept in. Of any other they come from memory until
   * the block is stored, and from the block after that.
   */
  headerOf(entry) {
    if (this.index[entry.height] === entry) return ownCopy(this.headers.subarray(80 * entry.height, 80 * entry.height + 80));
    if (entry.header !== null) return entry.header;
    if (entry.raw !== null) return entry.raw.subarray(0, 80);
    const out = Buffer.allocUnsafeSlow(80); // filled in the next line
    readFully(this.fd, out, entry.offset);
    return out;
  }

  /**
   * Choose a download target among headers actually shown by connected peers.
   * A lost source does not invalidate a header. A later announcement, even of
   * an already known header, can put the same branch back in contention.
   * Only receive() can activate a branch, after checking its blocks.
   */
  selectDownload(headers, scans = []) {
    let best = this.tip;
    for (const hex of headers) {
      const entry = this.entries.get(hex);
      if (entry?.status !== 'header') continue;
      if (entry.work > best.work || (entry.work === best.work && entry === this.bestHeader && best !== this.tip)) best = entry;
    }
    // A scanned fork may have only one page in the tree. Its page must
    // match the scan before it can be offered here. No peer-reported work
    // enters this comparison or the work stored in any block.
    this.scanned = null;
    this.scanTip = null;
    for (const scan of scans) {
      if (scan.page && scan.page.status !== 'valid' && scan.page.status !== 'header') continue;
      if (!this.scanTip || scan.end.work > this.scanTip.work) this.scanTip = scan.end;
      if (scan.page?.status !== 'header' || scan.end.work <= (this.scanned?.end.work ?? best.work)) continue;
      this.scanned = scan;
      best = scan.page;
    }
    this.bestHeader = best;
    if (this.entries.size > this.pruneAt) this.prune();
    return best;
  }

  get downloadTip() {
    return this.scanned?.page === this.bestHeader ? this.scanned.end : this.bestHeader;
  }

  /** Keep showing the verified lead between pages, even though no bodies
   * can be requested until the next page has matched its digest. */
  get syncTip() {
    return this.scanTip?.work > this.bestHeader.work ? this.scanTip : this.bestHeader;
  }

  /**
   * The blocks this node still needs: bodies it does not have for the header chain with
   * the most work, earliest first. Empty unless that chain has more work than the tip.
   */
  missingBodies(limit) {
    if (this.downloadTip.work <= this.tip.work) return [];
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
      if (old) this.closed.set(id, cutDown(old));
    }
    if (this.closed.size > this.maxHistory) {
      this.closed.delete(this.closed.keys().next().value);
      this.forgotten += 1;
    }
  }

  /**
   * After blocks that closed proposals have left the chain, and the blocks that took their
   * place closed fewer: older proposals are among the newest once more, and a node says
   * the same of a proposal whichever branches it has seen. Those that were forgotten for
   * being too old are remembered again, and those that lost their detail and their memo
   * get them back. They are read from what was written down beside the blocks. A chain
   * that keeps nothing on disk has nowhere to read them from, and there they stay as they are.
   */
  restoreHistory() {
    if (this.outcomeLog === null) return;
    this.recall(Math.min(this.forgotten, this.maxHistory - this.closed.size));
    const missing = FULL_HISTORY - this.recentClosed.length;
    if (missing <= 0) return;
    // Those not kept in full, in the order they closed, which is the order the map holds them in. The newest of them are wanted.
    const full = new Set(this.recentClosed);
    const older = [];
    for (const record of this.closed.values()) if (!full.has(record.id)) older.push(record);
    const back = [];
    let line = null; // the block last read: proposals that closed in one block follow one another
    for (const record of older.slice(-missing)) {
      const entry = this.index[record.resolved];
      try {
        if (!entry || entry.logAt === null) throw new Error('nothing is written down for the block that closed it');
        if (line === null || line.entry !== entry) line = { entry, did: this.outcomeLog.read(entry.logged) };
        const whole = line.did.resolved.find((r) => r.id === record.id);
        if (!whole) throw new Error('its block is not written down as having closed it');
        this.closed.set(record.id, whole);
      } catch (e) {
        this.log(`proposal ${record.id} stays without its detail: ${e.message}`);
      }
      back.push(record.id);
    }
    this.recentClosed = [...back, ...this.recentClosed];
  }

  /**
   * Remembers again the newest `count` of the closed proposals that were forgotten, cut
   * down as old ones are. They closed before the oldest one still remembered: in its block
   * ahead of it, or in the blocks before that one.
   */
  recall(count) {
    if (count <= 0) return;
    const oldest = this.closed.values().next().value;
    const back = []; // newest first
    try {
      for (let height = oldest ? oldest.resolved : this.index.length - 1; height > 0 && back.length < count; height -= 1) {
        const entry = this.index[height];
        if (entry.decided.length === 0) continue;
        const ids = entry.decided.filter((id) => !this.closed.has(id));
        if (ids.length === 0) continue;
        if (entry.logAt === null) throw new Error(`nothing is written down for block ${height}`);
        const did = this.outcomeLog.read(entry.logged);
        for (let i = ids.length - 1; i >= 0 && back.length < count; i--) {
          const record = did.resolved.find((r) => r.id === ids[i]);
          if (!record) throw new Error(`block ${height} is not written down as having closed proposal ${ids[i]}`);
          back.push(cutDown(record));
        }
      }
    } catch (e) {
      this.log(`some older closed proposals stay forgotten: ${e.message}`);
    }
    if (back.length === 0) return;
    const again = new Map();
    for (let i = back.length - 1; i >= 0; i--) again.set(back[i].id, back[i]);
    for (const [id, record] of this.closed) again.set(id, record);
    this.closed = again;
    this.forgotten -= back.length;
  }

  /** A proposal by number: competing, under consideration, or already history. */
  proposal(id, { summary = false } = {}) {
    const p = this.state.proposal(id) ?? this.closed.get(id) ?? null;
    if (summary || !p?.paymentCount) return p;
    // Only an individual detail request needs the original payees. Never
    // repopulate the bounded history cache with the reconstructed list.
    const raw = parseBlock(this.rawBlock(p.created)).txs.find((tx) => toHex(sha256d(tx)) === p.key);
    if (!raw) throw new Error('the archived proposal is missing from its block');
    return { ...p, payments: decodeTx(raw).payments };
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

  /** Kept for callers that display both reward fields. Mining only awards hashes. */
  stashReward() {
    return 0n;
  }

  rentPerByte(height = this.tip.height + 1) {
    return this.params.byteRentHeight !== null && height >= this.params.byteRentHeight;
  }

  /** Hashes per rent unit in the next block. */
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

  // Only after the best chain has been restored. A crash may have left a partial
  // final record, or a completely written block whose transactions are still here.
  loadPending() {
    const file = this.pendingFile;
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile()) throw new Error(`invalid pending transaction file: ${file}`);
    const count = this.waitingCount();
    const longest = this.longestTx();
    const limit = Math.min(stat.size, this.waitingRoom() + 4 * count);
    const head = Buffer.alloc(4);
    let pos = 0;
    let skipped = 0;
    const fd = fs.openSync(file, 'r');
    try {
      // Check each length against the restored ledger before allocating space.
      for (let n = 0; n < count && pos + 4 <= limit; n++) {
        readFully(fd, head, pos);
        const length = head.readUInt32LE();
        const end = pos + 4 + length;
        if (!length || end > limit) break;
        if (length < MIN_TX_BYTES || length > longest) skipped++;
        else {
          const raw = Buffer.allocUnsafe(length);
          readFully(fd, raw, pos + 4);
          try {
            this.#queueTx(raw, true);
          } catch (e) {
            if (!(e instanceof TxError)) throw e;
            skipped++;
          }
        }
        pos = end;
      }
    } finally {
      fs.closeSync(fd);
    }
    if (skipped || pos !== stat.size) {
      this.log(`discarding ${skipped} stale or invalid pending transaction(s) and ${stat.size - pos} trailing byte(s)`);
      this.rewritePending();
    }
  }

  // The block file has priority. If replacing the cache fails, keep processing
  // blocks and retry from the live queue. Never append behind a torn record.
  rewritePending() {
    const file = this.pendingFile;
    try {
      if (this.mempool.length) {
        const fd = fs.openSync(file + '.tmp', 'w', 0o600);
        try {
          const head = Buffer.alloc(4);
          let pos = 0;
          for (const { raw } of this.mempool) {
            head.writeUInt32LE(raw.length);
            writeFully(fd, head, pos);
            writeFully(fd, raw, pos + 4);
            pos += 4 + raw.length;
          }
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(file + '.tmp', file);
      } else {
        fs.rmSync(file, { force: true });
      }
      this.pendingDirty = false;
    } catch (e) {
      this.pendingDirty = true;
      this.log(`could not update pending transactions (will retry): ${e.message}`);
    }
  }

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

  /** Bytes of transactions the node keeps waiting, all together: never less than the longest one a block has room for. */
  waitingRoom() {
    return Math.max(BASE_MEMPOOL_BYTES, this.longestTx());
  }

  /** Always allow one full mining template, even at the smallest transaction size. */
  waitingCount() {
    return Math.max(BASE_MEMPOOL, Math.floor((this.blockBytes() - BLOCK_OVERHEAD_BYTES) / listedBytes(MIN_TX_BYTES)));
  }

  /** On a reorg, try returning transactions first, without buffering a whole branch. */
  *waitingAfter(dropped) {
    for (const entry of dropped) {
      for (const rawTx of parseBlock(this.rawOf(entry)).txs) {
        const tx = decodeTx(rawTx);
        yield { raw: tx.raw, tx, idHex: toHex(tx.id) };
      }
    }
    yield* this.mempool;
  }

  /** Drops transactions that were just included or are no longer valid. */
  refreshMempool(included, dropped = []) {
    const scratch = this.nextState();
    const ctx = this.txContext();
    const kept = [];
    const longest = this.longestTx();
    const room = this.waitingRoom();
    const count = this.waitingCount();
    const ids = new Set();
    let bytes = 0;
    for (const entry of this.waitingAfter(dropped)) {
      if (included.has(entry.idHex) || ids.has(entry.idHex)) continue;
      // The block size can be governed down. What no block has room for any more would wait
      // for ever. It goes before the room is counted, so that it takes none from those behind it.
      if (entry.raw.length > longest) continue;
      // A switch of branches puts the dropped blocks' transactions back at the front, and
      // that can make more than the node keeps. The newest of what was waiting gives way.
      if (bytes + entry.raw.length > room) break;
      try {
        applyTx(scratch, entry.tx, ctx);
        kept.push(entry);
        ids.add(entry.idHex);
        bytes += entry.raw.length;
        if (kept.length === count) break;
      } catch (e) {
        if (!(e instanceof TxError)) throw e;
      }
    }
    this.mempool = kept;
    this.mempoolIds = ids;
    this.mempoolBytes = bytes;
    this.pending = scratch;
  }

  /**
   * Accepts a signed transaction into the mempool. Returns its id; throws TxError if it
   * is not valid. `source` says which peer it came from, if any.
   */
  addTx(raw, { source = null } = {}) {
    const entry = this.#queueTx(raw, false, source);
    this.emit('tx', entry.tx, source);
    return entry.idHex;
  }

  #queueTx(raw, restoring, source = null) {
    let tx;
    try {
      tx = decodeTx(raw);
    } catch (e) {
      throw new TxError(`malformed transaction: ${e.message}`, 'malformed');
    }
    // What follows costs the same however many transactions are waiting, up to the
    // signature, which applyTx checks last: a transaction turned down for anything else
    // has cost this node next to nothing.
    const idHex = toHex(tx.id);
    if (this.mempoolIds.has(idHex)) throw new TxError('transaction is already waiting');
    if (this.mempool.length >= this.waitingCount()) throw new TxError('the node has too many waiting transactions');
    // One that no block has room for would wait for ever.
    const longest = this.longestTx();
    if (tx.size > longest) throw new TxError(`the transaction is ${tx.size} bytes, and a block has room for one of ${longest} at most`);
    if (this.mempoolBytes + tx.size > this.waitingRoom()) throw new TxError('the node has too many bytes of waiting transactions');
    const pending = this.pendingState();
    // The next block charges rent before it takes transactions. An account that cannot pay
    // that is gone by then, and saying "holds nothing" of an account that shows a balance
    // would only puzzle its owner.
    if (!pending.accounts.has(tx.sender) && this.state.accounts.has(tx.sender)) {
      throw new TxError("the sending address cannot pay the next block's rent, so it will be gone before this could be mined");
    }
    applyTx(pending, tx, this.txContext());
    const entry = { raw: tx.raw, tx, idHex };
    if (this.pendingFile && !restoring) {
      try {
        if (this.pendingDirty) this.rewritePending();
        if (this.pendingDirty) throw new Error('pending file is still out of sync');
        fs.appendFileSync(this.pendingFile, pendingRecord(entry), { mode: 0o600, flush: source === null });
      } catch (e) {
        // applyTx changed the scratch ledger. No acknowledgement, relay or spend
        // against that state if the transaction could not be saved.
        this.pending = null;
        if (!this.pendingDirty) this.rewritePending(); // the write may have failed partway through
        this.log(`could not store a pending transaction: ${e.message}`);
        const error = new Error('could not store a pending transaction', { cause: e });
        error.code = 'pending-storage';
        throw error;
      }
    }
    this.mempool.push(entry);
    this.mempoolIds.add(idHex);
    this.mempoolBytes += tx.raw.length;
    return entry;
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

  /** Every proof for one tip shares the same path from the state root to its header.
   * Keep only that path, not the block or its transactions. A reorg can replace the tip
   * without changing its height, so match the actual block hash. */
  tipCommitment() {
    if (this.tip.height === 0) return null;
    if (this.proofTip?.hex !== this.tip.hex) {
      const block = parseBlock(this.rawBlock(this.tip.height));
      this.proofTip = {
        hex: this.tip.hex,
        header: ownCopy(block.headerBytes),
        coinbase: ownCopy(block.coinbase),
        branch: coinbaseBranch(block.txs.map((raw) => sha256d(raw))),
      };
    }
    const { header, coinbase, branch } = this.proofTip;
    return {
      block: this.tip.height,
      header: Buffer.from(header),
      coinbase: Buffer.from(coinbase),
      coinbaseBranch: branch.map((hash) => Buffer.from(hash)),
    };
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
    return {
      asOfBlock: this.tip.height,
      exists: this.state.accounts.has(id),
      account: this.state.account(id), // hashes, stash, nonce, birth block
      record: this.state.accounts.get(id) ?? null, // as stored: level instead of hashes
      stateRoot,
      siblings: proof.siblings,
      terminal: proof.terminal,
      totals: { value: encodeTotals(this.state), siblings: smtProve(this.state.tree, totalsPath()).siblings },
      ...(this.state.curve ? { order: orderProof(this.state, id) } : {}),
      commitment: this.tipCommitment(),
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
    return this.heightOnChain(internal);
  }

  blockSummary(height) {
    if (!Number.isInteger(height) || height < 0 || height > this.tip.height) return null;
    const entry = this.index[height];
    const target = bitsToTarget(entry.bits);
    const did = this.didOf(entry);
    return {
      height,
      hash: entry.hash.reverse().toString('hex'),
      time: entry.time,
      bits: entry.bits.toString(16).padStart(8, '0'),
      difficulty: difficulty(target),
      blockTime: entry.blockTime, // seconds, as its header states
      expectedHashes: height === 0 ? 0n : work(target),
      miner: did ? did.minerId : null,
      reward: did ? did.reward : 0n,
      stash: did ? did.stash : 0n, // legacy miner stash field, always zero
      fees: did ? did.fees : 0n,
      ...(!this.params.curve && { rent: did ? did.rent : 0n, rentPerByte: this.rentPerByte(height) }),
      accountsDeleted: did ? did.deleted : 0,
      transactions: did ? did.txCount : 0,
    };
  }
}

/**
 * Root of the state tree once the pending hashes are credited to one miner on top of the state all miners share.
 */
function minerRoot(base, pending, id) {
  const { record, repaid } = rewardEffect(base, id, pending);
  let tree = smtUpdate(base.tree, keyPath(accountKey(id)), sha256(accountValue(record)));
  // A miner who owed rent pays it out of the reward, and that part is in the buyback.
  if (repaid > 0n) tree = smtUpdate(tree, totalsPath(), sha256(encodeTotals({ ...base, buyback: base.buyback + repaid })));
  return hashOf(tree);
}
