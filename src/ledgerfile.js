// The ledger on disk, and what each block did.
//
// A node can always work the ledger out by running every block from the first, and that
// is all it needs to be right. It is also slow: a start would run the whole chain, and so
// would a switch to a branch that parted from the chain long ago. So a node with a data
// folder writes two things down as it goes, and reads them back instead of running blocks:
//
//   ledger-<height>-<hash>.json   the ledger as it stood after one block. One is written
//                                 every 64 blocks; which of them are kept is said below.
//   outcomes.log                  one line per checked block: what it credited its miner,
//                                 the rent it charged, the proposals it decided. The
//                                 explorer shows these, and a ledger does not hold them.
//
// Neither is believed the way a block is. A ledger read from disk is used only if it has
// the state root its block commits to (see Chain.ledgerOnDisk), so one that is damaged, or
// that somebody else wrote, is found out, and the blocks are run instead. What a block did
// is shown to people and nothing is worked out from it. Both carry a checksum against
// damage, and a format number: a file in another format is left unread.
import fs from 'node:fs';
import path from 'node:path';
import { sha256, toHex } from './util.js';
import { State } from './consensus.js';
import { proposalTotal } from '../web/lib/curve-policy.js';

/**
 * Curve checkpoints include the spot book, optional round and policy flows.
 * Earlier ledgers and the outcomes log keep their original format.
 */
export const FORMAT = 9;
const BYTE_RENT_FORMAT = 3;
const LEGACY_FORMAT = 2;
const OUTCOMES_FORMAT = 2;
const ledgerFormat = (state) => state.curve ? FORMAT : state.byteRent ? BYTE_RENT_FORMAT : LEGACY_FORMAT;
/** How many blocks apart the ledger is written to disk. */
export const LEDGER_EVERY = 64;

/**
 * The heights whose ledgers are kept on disk when the chain is `tip` blocks long: of the
 * multiples of 64 the two newest, and likewise of the multiples of 128, of 256, and of
 * every further doubling. They are close together near the tip and thin out further back,
 * so there are few of them (two for every doubling of the chain's length), and the one
 * nearest before a block is never much further from it than the block is from the tip:
 * less than three times as far, or less than 128 blocks where that is more.
 */
export function ledgerHeights(tip, every = LEDGER_EVERY) {
  const heights = new Set();
  for (let step = every; step <= tip; step *= 2) {
    const newest = tip - (tip % step);
    heights.add(newest);
    if (newest > step) heights.add(newest - step);
  }
  return heights;
}

// ---------------------------------------------------------------------------
// Values as text
//
// Both files are JSON. JSON has no amounts as large as the ledger's and no maps, so an
// amount is written { "#": "digits" }, a negative value { "-#": "digits" }
// and a map { "M": [[key, value], ...] }, entries in
// the map's own order. Reading gives back exactly what was written, order included: the
// ledger's rules go through some maps in order.

const only = (object, key) => {
  const keys = Object.keys(object);
  return keys.length === 1 && keys[0] === key;
};

export function toPlain(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value < 0n ? { '-#': (-value).toString() } : { '#': value.toString() };
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error('a number that is not a whole number cannot be written');
    return value;
  }
  if (Array.isArray(value)) return value.map(toPlain);
  if (value instanceof Map) return { M: [...value].map(([k, v]) => [toPlain(k), toPlain(v)]) };
  if (Object.getPrototypeOf(value) !== Object.prototype) throw new Error('only plain records, lists, maps and amounts can be written');
  const out = {};
  for (const [name, inner] of Object.entries(value)) if (inner !== undefined) out[name] = toPlain(inner);
  if (only(out, '#') || only(out, '-#') || only(out, 'M')) throw new Error('a record with this one field would be read back as an amount or a map');
  return out;
}

export function fromPlain(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(fromPlain);
  if (only(value, '#')) {
    if (typeof value['#'] !== 'string' || !/^(0|[1-9]\d*)$/.test(value['#'])) throw new Error('an amount is not written in digits');
    return BigInt(value['#']);
  }
  if (only(value, '-#')) {
    if (typeof value['-#'] !== 'string' || !/^[1-9]\d*$/.test(value['-#'])) throw new Error('a negative amount is not written in digits');
    return -BigInt(value['-#']);
  }
  if (only(value, 'M')) {
    if (!Array.isArray(value.M)) throw new Error('a map is not written as a list of entries');
    return new Map(value.M.map((entry) => [fromPlain(entry[0]), fromPlain(entry[1])]));
  }
  return Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, fromPlain(inner)]));
}

// ---------------------------------------------------------------------------
// A ledger as text

const digits = (text, signed = false) => {
  const form = signed ? /^(0|-?[1-9]\d*)$/ : /^(0|[1-9]\d*)$/;
  if (typeof text !== 'string' || !form.test(text)) throw new Error('an amount is not written in digits');
  return BigInt(text);
};
const count = (n) => {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('a count is not a whole number');
  return n;
};

/** Everything a state is, without the indexes a State keeps beside it (those are worked out again on reading). */
export function ledgerText(state) {
  // Curve totals are derived from the instructions on restore.
  const saved = p => state.curve && p ? { ...p, raise: undefined } : p;
  return JSON.stringify({
    height: state.height,
    clock: state.clock,
    rentTotal: state.curve ? undefined : state.rentTotal.toString(),
    byteRent: state.byteRent || undefined, // preserve the old ledger format before activation
    buyback: state.buyback.toString(),
    minted: state.minted.toString(),
    burned: state.burned.toString(),
    stashSupply: state.stashSupply.toString(),
    pendingStash: state.curve ? undefined : state.pendingStash.toString(),
    nextProposalId: state.nextProposalId,
    steps: state.curve ? undefined : state.steps,
    lead: state.lead,
    // Accounts are most of a ledger, so each is one short list: id, level, stash, nonce, birth block.
    accounts: [...state.accounts].map(([id, a]) => {
      const row = [id, a.level.toString(), a.stash.toString(), a.nonce, a.born];
      if (state.curve) row.push(a.memo);
      else if (state.byteRent) row.push(a.rentAt.toString(), a.memo);
      return row;
    }),
    candidates: toPlain(state.curve ? new Map([...state.candidates].map(([id, p]) => [id, saved(p)])) : state.candidates),
    active: toPlain(saved(state.active)),
    curve: state.curve ? toPlain(state.curve) : undefined,
  });
}

/** The state that `ledgerText` wrote. Throws when the text is not one. */
export function ledgerFromText(text) {
  const plain = JSON.parse(text);
  if (plain === null || typeof plain !== 'object' || !Array.isArray(plain.accounts)) throw new Error('it is not a ledger');
  if (plain.byteRent !== undefined && plain.byteRent !== true) throw new Error('invalid rent format');
  const byteRent = plain.byteRent === true;
  const hasCurve = plain.curve !== undefined;
  if (hasCurve && (byteRent || plain.rentTotal !== undefined)) throw new Error('unexpected curve rent data');
  const rentTotal = hasCurve ? 0n : digits(plain.rentTotal);
  const accounts = new Map();
  for (const row of plain.accounts) {
    if (!Array.isArray(row) || row.length !== (hasCurve ? 6 : byteRent ? 7 : 5)) throw new Error('invalid account record');
    const [id, level, stash, nonce, born, rentAt, memo] = row;
    if (typeof id !== 'string' || !/^[0-9a-f]{40}$/.test(id) || accounts.has(id)) throw new Error('an account is not named by its 20 bytes, or is there twice');
    const record = { level: digits(level, byteRent), stash: digits(stash), nonce: count(nonce), born: count(born) };
    if (hasCurve) {
      record.memo = row[5];
      if (record.memo !== null && typeof record.memo !== 'string') throw new Error('invalid account memo');
    } else if (byteRent) {
      record.rentAt = digits(rentAt);
      if (record.rentAt > rentTotal) throw new Error('account rent checkpoint exceeds the ledger total');
      record.memo = memo; // accountValue validates the bytes while State.restore rebuilds the tree
    }
    accounts.set(id, record);
  }
  const steps = {};
  for (const [name, step] of Object.entries(plain.steps ?? {})) steps[name] = { up: count(step.up), halve: count(step.halve) };
  const lead = plain.lead === null ? null : { id: count(plain.lead.id), since: count(plain.lead.since), at: count(plain.lead.at) };
  const candidates = fromPlain(plain.candidates);
  const active = fromPlain(plain.active);
  const curve = plain.curve === undefined ? null : fromPlain(plain.curve);
  if (!(candidates instanceof Map)) throw new Error('the competing proposals are not a map');
  if (plain.curve !== undefined && (!curve || Boolean(active) !== Boolean(curve.round))) throw new Error('inconsistent curve round');
  if (curve && (typeof curve.storage !== 'bigint' || curve.storage < 0n || curve.storage >= 1n << 128n)) throw new Error('invalid storage fee');
  if (plain.releases !== undefined || (curve && plain.steps !== undefined)) throw new Error('obsolete curve ledger fields');
  if (curve) {
    const books = curve.round ? [curve.spot, curve.round.pass, curve.round.fail] : [curve.spot];
    if (['release', 'period', 'periodEnd', 'stream', 'settling', 'reverse', 'reverseFraction'].some(k => Object.hasOwn(curve, k)) ||
        books.some(b => ['net', 'unspent', 'capacity', 'anchorH', 'anchorS'].some(k => Object.hasOwn(b, k)))) {
      throw new Error('obsolete curve ledger fields');
    }
  }
  // A policy signals a curve proposal. Do not let a spurious policy field
  // change a restored legacy proposal without affecting its old-format root.
  for (const p of [...candidates.values(), ...(active ? [active] : [])]) {
    if (curve) {
      if (['leader', 'leaderSince', 'leaderAt', 'raise'].some(name => Object.hasOwn(p, name))) throw new Error('obsolete curve proposal fields');
      p.raise = proposalTotal(p);
    }
    if (curve && Object.hasOwn(p, 'steps')) throw new Error('unexpected curve proposal steps');
    if (Object.hasOwn(p, 'policy') !== Boolean(curve)) throw new Error('proposal policy does not match the ledger format');
  }
  if (curve && active) {
    if (!(active.locks instanceof Map) || ['bids','offers','totals','mint','baseMint','buybackStash']
        .some(name => Object.hasOwn(active, name))) throw new Error('invalid curve positions');
    for (const [id, position] of active.locks) {
      if (typeof id !== 'string' || !/^[0-9a-f]{40}$/.test(id)) throw new Error('invalid curve trader');
      if (!position || Object.keys(position).length !== 4 ||
          ['passHashes','failHashes','passStash','failStash'].some(key =>
            typeof position[key] !== 'bigint' || position[key] < 0n) ||
          !Object.values(position).some(n => n > 0n)) throw new Error('invalid curve position');
    }
  }
  return State.restore({
    height: count(plain.height),
    clock: count(plain.clock),
    rentTotal,
    byteRent,
    buyback: digits(plain.buyback),
    minted: digits(plain.minted),
    burned: digits(plain.burned),
    stashSupply: digits(plain.stashSupply),
    ...(curve ? {} : { pendingStash: digits(plain.pendingStash) }),
    nextProposalId: count(plain.nextProposalId),
    steps,
    lead,
    accounts,
    candidates,
    active,
    curve,
  });
}

// ---------------------------------------------------------------------------
// Ledger files

const LEDGER_NAME = /^ledger-(\d{1,15})-([0-9a-f]{16})\.json$/;
const ledgerName = (height, hex) => `ledger-${height}-${hex.slice(0, 16)}.json`;

/** The ledger files in a data folder: [{ height, start, file }], where `start` is how the block's hash begins. Unfinished ones are removed. */
export function listLedgers(dir, remove = (file) => fs.rmSync(file, { force: true })) {
  const found = [];
  for (const name of fs.readdirSync(dir)) {
    if (name.endsWith('.tmp') && LEDGER_NAME.test(name.slice(0, -4))) remove(path.join(dir, name)); // a write that was cut off
    const match = LEDGER_NAME.exec(name);
    if (match) found.push({ height: Number(match[1]), start: match[2], file: path.join(dir, name) });
  }
  return found;
}

/**
 * Writes the ledger after the block `hex` at `height` and returns the file's path. The
 * file appears under its name only when all of it is on disk.
 */
export function writeLedger(dir, { chainId, height, hex }, state) {
  const body = Buffer.from(ledgerText(state));
  const head = Buffer.from(`hashstash ledger ${ledgerFormat(state)} ${chainId} ${height} ${hex} ${toHex(sha256(body))}\n`);
  const file = path.join(dir, ledgerName(height, hex));
  const fd = fs.openSync(`${file}.tmp`, 'w');
  try {
    fs.writeSync(fd, Buffer.concat([head, body]));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(`${file}.tmp`, file);
  return file;
}

/**
 * Reads a ledger file back as a State. Throws when the file is not the ledger of this
 * chain's block `hex` at `height`, is in another format, or is damaged. Whether it is the
 * right ledger for that block is for the caller to check, against the block's state root.
 */
export function readLedger(file, { chainId, height, hex }) {
  const bytes = fs.readFileSync(file);
  const end = bytes.indexOf(10);
  if (end < 0) throw new Error('it has no first line');
  const [name, kind, format, chain, at, block, sum] = bytes.subarray(0, end).toString('latin1').split(' ');
  if (name !== 'hashstash' || kind !== 'ledger') throw new Error('it is not a ledger file');
  if (![LEGACY_FORMAT, BYTE_RENT_FORMAT, FORMAT].map(String).includes(format)) {
    throw new Error(`it is in format ${format}, and this node writes format ${LEGACY_FORMAT}, ${BYTE_RENT_FORMAT} or ${FORMAT}`);
  }
  if (chain !== chainId || at !== String(height) || block !== hex) throw new Error('it is the ledger of another block');
  const body = bytes.subarray(end + 1);
  if (toHex(sha256(body)) !== sum) throw new Error('it is damaged: the checksum does not fit');
  const state = ledgerFromText(body.toString('utf8'));
  if (format !== String(ledgerFormat(state))) throw new Error('the ledger does not match its format');
  if (state.height !== height) throw new Error('it holds the ledger of another height');
  return state;
}

// ---------------------------------------------------------------------------
// What each block did
//
// A text file. Its first line names the format and the chain. After that one line per
// block: eight characters of checksum, a space, and the block's outcome as JSON. A line is
// only ever added at the end, so a line that does not check out can only be the last one
// of a write that was cut off; it and anything after it is cut away on the next start.

const OUTCOMES = 'outcomes.log';
const lineSum = (text) => toHex(sha256(Buffer.from(text))).slice(0, 8);
// A line says first what the block credited and charged, and last the proposals it closed.
// The first part is a few hundred bytes at most. The last can be as long as a block, and
// it is not read when only the first is asked for (see `summary` below).
const BEFORE_PROPOSALS = ',"resolved":';
const SUMMARY_BYTES = 1024;

/** What goes on a block's line: its hash as text, what it credited and charged (see Chain.record), and the proposals it closed. */
const outcomeLine = (hex, did, resolved) => {
  const text = JSON.stringify({
    hash: hex,
    miner: did.minerId,
    reward: did.reward.toString(),
    stash: did.stash.toString(),
    fees: did.fees.toString(),
    rent: did.rent.toString(),
    deleted: did.deleted,
    txs: did.txCount,
    resolved: toPlain(resolved),
  });
  return `${lineSum(text)} ${text}\n`;
};

/** The first part of a line, once it is read as JSON: whose line it is, and what the block credited and charged. */
const summaryFrom = (o) => {
  if (typeof o.hash !== 'string' || typeof o.miner !== 'string') throw new Error('not an outcome');
  return { hash: o.hash, minerId: o.miner, reward: digits(o.reward), stash: digits(o.stash), fees: digits(o.fees), rent: digits(o.rent), deleted: count(o.deleted), txCount: count(o.txs) };
};

const outcomeFrom = (text) => {
  const o = JSON.parse(text);
  const summary = summaryFrom(o);
  const resolved = fromPlain(o.resolved);
  if (!Array.isArray(resolved) || resolved.some((record) => !Number.isSafeInteger(record?.id))) throw new Error('not an outcome');
  return { ...summary, resolved };
};

/**
 * Opens the outcomes of a data folder, going through what is there.
 * Returns { lines, read, summary, add, sync, close }: `lines` maps a block's hash (hex) to
 * where its line is in the file, for every line that could be read; `read(where)` gives
 * what the block of that line did; `summary(where)` gives that without the proposals it
 * closed, reading only the start of the line; `add(hex, did, resolved)` writes a block's
 * line and returns where it is; `sync` makes sure what was added is on disk; `close` lets
 * the file go. A file of another format or chain, or `fresh` (the chain has no block
 * yet), starts empty.
 *
 * Only where a line is stays in memory, never what it says. A line holds whole proposals,
 * memos and all, and there is one for every block there ever was: held together they
 * would grow with the chain's whole past.
 */
export function openOutcomes(dir, { chainId, fresh = false }) {
  const file = path.join(dir, OUTCOMES);
  const head = `hashstash outcomes ${OUTCOMES_FORMAT} ${chainId}\n`;
  const lines = new Map(); // block hash (hex) -> [where the line's JSON starts in the file, how many bytes it is]
  const SUM = 9; // a line begins with eight characters of checksum and a space
  let fd = fs.openSync(file, fs.existsSync(file) ? 'r+' : 'w+');
  let end = 0;
  try {
    const { size } = fs.fstatSync(fd);
    // Read a chunk at a time and taken apart line by line: the file has a line for every block there ever was.
    const chunk = Buffer.alloc(1 << 20);
    let rest = Buffer.alloc(0);
    let first = true;
    let good = !fresh;
    for (let pos = 0; good && pos < size; ) {
      const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, size - pos), pos);
      if (n === 0) break;
      pos += n;
      let data = Buffer.concat([rest, chunk.subarray(0, n)]);
      for (let at = data.indexOf(10); at >= 0; at = data.indexOf(10)) {
        const line = data.subarray(0, at).toString('utf8');
        if (first) {
          if (`${line}\n` !== head) good = false;
          first = false;
        } else {
          try {
            if (line.slice(0, 8) !== lineSum(line.slice(SUM)) || line[8] !== ' ') throw new Error('checksum');
            // Read once here to know that it can be read, and whose line it is. `end` is where this line starts, `at` its length in bytes.
            lines.set(outcomeFrom(line.slice(SUM)).hash, [end + SUM, at - SUM]);
          } catch {
            good = false;
          }
        }
        if (!good) break;
        end += at + 1;
        data = data.subarray(at + 1);
      }
      rest = data;
    }
    // Whatever could not be read is cut away: a first line that is not this chain's, or the end of a write that was cut off.
    if (end === 0) {
      lines.clear();
      fs.ftruncateSync(fd, 0);
      fs.writeSync(fd, head, 0);
      end = Buffer.byteLength(head);
    } else if (end < size) fs.ftruncateSync(fd, end);
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
  const textAt = (start, length) => {
    const text = Buffer.alloc(length);
    for (let got = 0; got < length; ) {
      const n = fs.readSync(fd, text, got, length - got, start + got);
      if (n === 0) throw new Error(`${file} ends before the line at byte ${start} does`);
      got += n;
    }
    return text.toString('utf8');
  };
  return {
    lines,
    read([start, length]) {
      return outcomeFrom(textAt(start, length));
    },
    summary([start, length]) {
      // Everything before the proposals is letters and digits that the node wrote itself,
      // so the first place these characters stand is where the proposals begin.
      const first = textAt(start, Math.min(length, SUMMARY_BYTES));
      const cut = first.indexOf(BEFORE_PROPOSALS);
      if (cut >= 0) return summaryFrom(JSON.parse(`${first.slice(0, cut)}}`));
      return summaryFrom(JSON.parse(textAt(start, length)));
    },
    add(hex, did, resolved) {
      const line = Buffer.from(outcomeLine(hex, did, resolved));
      fs.writeSync(fd, line, 0, line.length, end);
      const where = [end + SUM, line.length - SUM - 1]; // without the checksum in front and the line end behind
      end += line.length;
      return where;
    },
    sync() {
      fs.fsyncSync(fd);
    },
    close() {
      if (fd !== null) fs.closeSync(fd);
      fd = null;
    },
  };
}
