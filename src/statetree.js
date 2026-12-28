// The state commitment: one 32-byte hash that fixes the entire ledger - every account,
// the proposals competing for consideration and who backs them, the proposal under
// consideration with every order in its two auctions, and the ledger totals (supply,
// the rent charged so far, the buyback, the governed parameters). Each block's coinbase
// carries the root of the state that block produces (see
// coinbase.js), so anyone holding block headers can check a balance, or the absence of
// one, from a short proof instead of replaying the chain.
//
// The tree is a sparse Merkle tree. Every leaf has a fixed place, given by the 256 bits
// of SHA-256(leaf key): at each level, bit 0 goes left and bit 1 goes right. Because a
// leaf never moves, changing it only changes the hashes between it and the root, and
// every other branch is reused as it is. A block therefore costs about log2(leaves)
// hashes per leaf it touches, instead of one hash per leaf in existence.
//
//   empty subtree            hash = 32 zero bytes
//   subtree with one leaf    that leaf itself: hash = SHA-256(0x00 || key path || SHA-256(value))
//   subtree with more        hash = SHA-256(0x01 || left hash || right hash)
//
// "A subtree with exactly one leaf is that leaf" keeps the tree as shallow as the
// number of leaves demands, and makes its shape (and so its root) depend only on what
// is in it, never on the order things were added or removed.
//
// Nodes are never modified. An update builds new nodes along one path and points at the
// old ones everywhere else, so every earlier version of the tree stays valid for free.
import { createHash } from 'node:crypto';
import { sha256, fromHex } from './util.js';
import { STEP_PARAMS, STEP_DIRECTIONS } from './tx.js';
import { ACCOUNT_BYTES } from '../web/lib/storage.js';
import { POLICY_FIELDS, validateSetting, isPolicyAmount } from '../web/lib/curve-policy.js';
import { CLAIM_FIELDS, readCurve, readOrder, validateFractions, readCandidateIds } from '../web/lib/curve-state.js';

export const EMPTY_HASH = Buffer.alloc(32);
const LEAF_PREFIX = Buffer.from([0]);
const NODE_PREFIX = Buffer.from([1]);
const DEPTH = 256;

/** Hash of a subtree; `null` is the empty subtree. */
export function hashOf(node) {
  return node === null ? EMPTY_HASH : node.hash;
}

function makeLeaf(path, valueHash) {
  return { leaf: true, path, valueHash, hash: sha256(Buffer.concat([LEAF_PREFIX, path, valueHash])) };
}

function makeNode(left, right) {
  return { leaf: false, left, right, hash: sha256(Buffer.concat([NODE_PREFIX, hashOf(left), hashOf(right)])) };
}

const bitAt = (path, depth) => (path[depth >> 3] >> (7 - (depth & 7))) & 1;

/** Two different leaves below the same point: branch until their paths part. */
function join(a, b, depth) {
  if (depth >= DEPTH) throw new Error('two leaves share a key path');
  const bitA = bitAt(a.path, depth);
  if (bitA !== bitAt(b.path, depth)) return bitA ? makeNode(b, a) : makeNode(a, b);
  const below = join(a, b, depth + 1);
  return bitA ? makeNode(null, below) : makeNode(below, null);
}

/** Rebuilds a branch point after one side changed, keeping "one leaf = that leaf". */
function collapse(left, right) {
  if (left === null && right === null) return null;
  if (left === null && right.leaf) return right;
  if (right === null && left.leaf) return left;
  return makeNode(left, right);
}

/**
 * Returns the tree with the leaf at `path` set to `valueHash`, or removed when
 * `valueHash` is null. The input tree is not changed. Returns the same node object when
 * nothing changes.
 */
export function smtUpdate(node, path, valueHash, depth = 0) {
  if (node === null) return valueHash === null ? null : makeLeaf(path, valueHash);
  if (node.leaf) {
    if (node.path.equals(path)) {
      if (valueHash === null) return null;
      return node.valueHash.equals(valueHash) ? node : makeLeaf(path, valueHash);
    }
    return valueHash === null ? node : join(node, makeLeaf(path, valueHash), depth);
  }
  const bit = bitAt(path, depth);
  const child = bit ? node.right : node.left;
  const updated = smtUpdate(child, path, valueHash, depth + 1);
  if (updated === child) return node;
  return bit ? collapse(node.left, updated) : collapse(updated, node.right);
}

/**
 * Builds the tree for a set of leaves straight from its definition, without updates.
 * It is the reference the incremental tree is checked against.
 */
export function smtBuild(leaves, depth = 0) {
  if (leaves.length === 0) return null;
  if (leaves.length === 1) return makeLeaf(leaves[0].path, leaves[0].valueHash);
  if (depth >= DEPTH) throw new Error('two leaves share a key path');
  const left = [];
  const right = [];
  for (const leaf of leaves) (bitAt(leaf.path, depth) ? right : left).push(leaf);
  return makeNode(smtBuild(left, depth + 1), smtBuild(right, depth + 1));
}

/**
 * Proof for the leaf at `path`, present or not: the sibling hash at each level walked
 * from the root, and what the walk ended on. `terminal` is null for an empty spot,
 * otherwise the leaf found there, which is either the one asked for or a different leaf
 * occupying that part of the tree (proving the one asked for does not exist).
 */
export function smtProve(root, path) {
  const siblings = [];
  let node = root;
  let depth = 0;
  while (node !== null && !node.leaf) {
    const bit = bitAt(path, depth);
    siblings.push(hashOf(bit ? node.left : node.right));
    node = bit ? node.right : node.left;
    depth += 1;
  }
  return { siblings, terminal: node === null ? null : { path: node.path, valueHash: node.valueHash } };
}

/** Recomputes the root a proof implies for `path`. Throws if the proof is malformed. */
export function smtRootFromProof(path, proof) {
  const { siblings, terminal } = proof;
  if (siblings.length > DEPTH) throw new Error('proof is too long');
  let hash = EMPTY_HASH;
  if (terminal !== null) {
    // Whatever leaf sits at the end of the walk must belong to that part of the tree.
    for (let d = 0; d < siblings.length; d++) {
      if (bitAt(terminal.path, d) !== bitAt(path, d)) throw new Error('proof names a leaf from another branch');
    }
    hash = makeLeaf(terminal.path, terminal.valueHash).hash;
  }
  for (let d = siblings.length - 1; d >= 0; d--) {
    const sibling = siblings[d];
    hash = bitAt(path, d) ? sha256(Buffer.concat([NODE_PREFIX, sibling, hash])) : sha256(Buffer.concat([NODE_PREFIX, hash, sibling]));
  }
  return hash;
}

// ---------------------------------------------------------------------------
// What the leaves are

/** An amount as its shortest big-endian bytes behind a one-byte length. */
function big(n) {
  if (n < 0n) throw new Error('negative amount in the state');
  let hex = n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  const bytes = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex');
  if (bytes.length > 255) throw new Error('amount too large for the state tree');
  return Buffer.concat([Buffer.from([bytes.length]), bytes]);
}

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

function u64(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
}

const tag = (letter) => Buffer.from(letter);

function paymentsHash(payments) {
  // Preserve the address/amount sequence without buffering a second copy of a long list.
  const hash = createHash('sha256');
  for (const p of payments) hash.update(fromHex(p.to, 20)).update(big(p.amount));
  return hash.digest();
}

/** An instruction's parameter steps: a count, then (parameter, direction) pairs. */
function stepsBytes(steps) {
  return Buffer.from([steps.length, ...steps.flatMap((s) => [STEP_PARAMS.indexOf(s.param), STEP_DIRECTIONS.indexOf(s.direction)])]);
}

/** Position of a leaf in the tree: the hash of its key. */
export const keyPath = (key) => sha256(key);

export const accountKey = (id) => Buffer.concat([tag('a'), fromHex(id, 20)]);
export const orderKey = (id) => Buffer.concat([tag('o'), fromHex(id, 20)]);

// Before byte rent a level included the running total. With byte rent we record
// the signed balance and the rent meter when it last changed. Using that pair
// avoids making the encoded size depend on the very charge it determines.
function accountHeader(record) {
  const tail = [big(record.stash), u64(record.nonce), u64(record.born)];
  if (record.rentAt === undefined) return Buffer.concat([big(record.level), ...tail]);
  const { level, rentAt } = record;
  const sign = level < 0n ? 1 : 0;
  return Buffer.concat([Buffer.from([sign]), big(sign ? -level : level), big(rentAt), ...tail]);
}

export function accountValue(record) {
  const header = accountHeader(record);
  if (record.memo === null || (record.memo === undefined && record.rentAt === undefined)) return header;
  const { memo } = record;
  if (typeof memo !== 'string' || !memo.length || memo.length % 2 || !/^[0-9a-f]+$/.test(memo)) {
    throw new Error('invalid account memo');
  }
  // The memo occupies the remainder of the value, with no length prefix.
  return Buffer.concat([header, Buffer.from(memo, 'hex')]);
}

// Fixed-price accounts pay for the encoded key and value. The curve charges
// only the fixed account footprint and actual memo growth, regardless of balance.
const sizes = new WeakMap();
const keyBytes = accountKey('00'.repeat(20)).length;
export function accountSize(record) {
  if (record.rentAt === undefined && 'memo' in record) return ACCOUNT_BYTES + (record.memo?.length ?? 0) / 2;
  if (!sizes.has(record)) {
    // Avoid copying a large memo again each time its owner gets paid.
    const payload = record.rentAt === undefined || !record.memo ? 0 : record.memo.length / 2;
    sizes.set(record, keyBytes + accountHeader(record).length + payload);
  }
  return sizes.get(record);
}

export function accountBalance(record, rentTotal) {
  if (record.rentAt === undefined) return 'memo' in record ? record.level : record.level - rentTotal;
  return record.level - (rentTotal - record.rentAt) * BigInt(accountSize(record));
}

/** Position of the totals leaf. A balance proof needs it to turn a level into a balance. */
export const totalsPath = () => keyPath(tag('g'));

// Keep every pre-curve leaf byte-for-byte unchanged. On the curve network an
// extension starts with 'C' and its version. Each number has one representation,
// independent of object key order.
const CURVE_V7 = Buffer.from([0x43, 7]);
const flag = (present) => Buffer.from([present ? 1 : 0]);
function counter(n, width = 8) {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('invalid curve counter');
  return width === 4 ? u32(n) : u64(n);
}
function amount(n) {
  if (typeof n !== 'bigint') throw new Error('invalid curve amount');
  return big(n);
}

function bookBytes(book) {
  const { reserve, supply, destroyed, burnFraction } = book;
  return Buffer.concat([
    amount(reserve), amount(supply), amount(destroyed), amount(burnFraction),
  ]);
}

function settingBytes(name, value) {
  validateSetting(name, value);
  return isPolicyAmount(name) ? amount(value) : counter(value, 4);
}

function curveBytes(c) {
  validateFractions(c);
  const { round } = c;
  return Buffer.concat([
    CURVE_V7, ...POLICY_FIELDS.map(name => settingBytes(name, c[name])),
    counter(c.target, 4), counter(c.origin, 4), counter(c.since),
    bookBytes(c.spot), flag(round !== null),
    ...(round === null ? [] : [
      bookBytes(round.pass), bookBytes(round.fail), counter(round.opened), counter(round.duration),
      counter(round.ahead), amount(round.escrow), counter(round.premium, 4),
    ]),
    amount(c.buybackFraction),
  ]);
}

function policyBytes(policy) {
  if (!policy || Object.getPrototypeOf(policy) !== Object.prototype ||
      Object.keys(policy).some((name) => !POLICY_FIELDS.includes(name))) throw new Error('invalid curve policy');
  let mask = 0;
  const fields = [];
  for (const [i, name] of POLICY_FIELDS.entries()) {
    if (!Object.hasOwn(policy, name)) continue;
    mask |= 1 << i;
    fields.push(settingBytes(name, policy[name]));
  }
  return Buffer.concat([CURVE_V7, Buffer.from([mask >> 8, mask & 255]), ...fields]);
}

/** The totals leaf: supply, counters, who leads the competition, rent, the buyback, and the governed parameters. */
export function encodeTotals(state) {
  return Buffer.concat([
    ...(state.curve ? [tag('C')] : []),
    u64(state.height),
    u64(state.clock),
    big(state.minted),
    big(state.burned),
    big(state.stashSupply),
    ...(state.curve ? [] : [big(state.pendingStash)]),
    u32(state.nextProposalId),
    u32(state.lead ? state.lead.id : 0),
    u64(state.lead ? state.lead.since : 0),
    u64(state.lead ? state.lead.at : 0),
    ...(state.curve ? [] : [big(state.rentTotal)]),
    big(state.buyback),
    ...(state.curve ? [] : STEP_PARAMS.flatMap((name) => [u32(state.steps[name].up), u32(state.steps[name].halve)])),
    ...(state.byteRent ? [tag('B')] : []),
    ...(state.curve ? [
      curveBytes(state.curve), u32(state.candidates.size),
      ...[...state.candidates.keys()].sort((a, b) => a - b).map(id => u32(id)),
    ] : []),
  ]);
}

function leafReader(bytes, kind) {
  let pos = 0;
  const take = (n) => {
    if (pos + n > bytes.length) throw new Error('the ledger ' + kind + ' are cut short');
    pos += n;
    return bytes.subarray(pos - n, pos);
  };
  const number = (n) => {
    const v = BigInt('0x' + take(n).toString('hex'));
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('integer too large in the ledger ' + kind);
    return Number(v);
  };
  const amount = () => {
    const length = take(1)[0];
    if (length === 0) return 0n;
    const data = take(length);
    if (data[0] === 0) throw new Error('noncanonical amount in the ledger ' + kind);
    return BigInt('0x' + data.toString('hex'));
  };
  return {
    count: number, amount, byte: () => take(1)[0], peek: () => bytes[pos],
    end() { if (pos !== bytes.length) throw new Error('the ledger ' + kind + ' have trailing data'); },
  };
}

/** Reads a totals leaf back. Throws if it is not exactly one. */
export function decodeTotals(bytes) {
  const r = leafReader(bytes, 'totals');
  const { count: number, amount } = r;
  const curve = r.peek() === 0x43;
  if (curve) r.byte();
  const totals = {
    height: number(8),
    clock: number(8),
    minted: amount(),
    burned: amount(),
    stashSupply: amount(),
    ...(curve ? {} : { pendingStash: amount() }),
    nextProposalId: number(4),
  };
  const leadId = number(4);
  const leadSince = number(8);
  const leadAt = number(8);
  totals.lead = leadId === 0 ? null : { id: leadId, since: leadSince, at: leadAt };
  if (!curve) totals.rentTotal = amount();
  totals.buyback = amount();
  if (!curve) totals.steps = Object.fromEntries(STEP_PARAMS.map((name) => [name, { up: number(4), halve: number(4) }]));
  if (!curve && r.peek() === 0x42) {
    totals.byteRent = true;
    r.byte();
  }
  if (curve) {
    totals.curve = readCurve(r);
    totals.candidateIds = readCandidateIds(r, totals);
  }
  r.end();
  return totals;
}

export function decodeCurveOrder(bytes) {
  const r = leafReader(bytes, 'orders');
  const order = readOrder(r, true);
  r.end();
  return order;
}

const LEADER_CODE = { none: 0, mint: 1, nonmint: 2 };

/**
 * Leaves are referred to by short names while the ledger tracks what changed:
 *   a<account>              an account: balance checkpoint, stash, nonce, birth block, memo
 *   b<proposal>:<account>   hashes an account put behind a competing proposal
 *   c<proposal>             a competing proposal: its terms and total backing
 *   g                       the totals: supply, counters, who leads the competition, the rent
 *                           charged so far, the buyback, the governed parameters and any curve books
 *   o<account>              an account's orders, locks and any conditional outputs
 *   p                       the proposal under consideration: terms, buyback, leader, book totals
 */
export const leafName = {
  account: (id) => `a${id}`,
  backing: (proposalId, who) => `b${proposalId}:${who}`,
  candidate: (proposalId) => `c${proposalId}`,
  globals: 'g',
  order: (who) => `o${who}`,
  proposal: 'p',
};

/** The key and current value of a named leaf in `state`; value is null when the leaf does not exist. */
export function leafOf(state, name) {
  switch (name[0]) {
    case 'a': {
      const id = name.slice(1);
      const account = state.accounts.get(id);
      return { key: accountKey(id), value: account ? accountValue(account) : null };
    }
    case 'b': {
      const cut = name.indexOf(':');
      const proposalId = Number(name.slice(1, cut));
      const who = name.slice(cut + 1);
      const amount = state.candidates.get(proposalId)?.backing.get(who);
      return {
        key: Buffer.concat([tag('b'), u32(proposalId), fromHex(who, 20)]),
        value: amount === undefined ? null : big(amount),
      };
    }
    case 'c': {
      const proposalId = Number(name.slice(1));
      const c = state.candidates.get(proposalId);
      return {
        key: Buffer.concat([tag('c'), u32(proposalId)]),
        value: c
          ? Buffer.concat([
              fromHex(c.key, 32),
              fromHex(c.proposer, 20),
              ...(state.curve ? [] : [big(c.raise), big(c.mint)]),
              big(c.burn),
              u64(c.created),
              big(c.backed),
              paymentsHash(c.payments),
              state.curve ? policyBytes(c.policy) : stepsBytes(c.steps),
            ])
          : null,
      };
    }
    case 'g':
      return { key: tag('g'), value: encodeTotals(state) };
    case 'o': {
      const who = name.slice(1);
      const p = state.active;
      const lock = p ? p.locks.get(who) : undefined;
      if (state.curve) return {
        key: orderKey(who),
        value: lock ? Buffer.concat([CURVE_V7, ...CLAIM_FIELDS.map(field => amount(lock[field]))]) : null,
      };
      return {
        key: orderKey(who),
        value: lock
          ? Buffer.concat([
              big(p.bids.mint.get(who) ?? 0n),
              big(p.bids.nonmint.get(who) ?? 0n),
              big(p.offers.mint.get(who) ?? 0n),
              big(p.offers.nonmint.get(who) ?? 0n),
              big(lock.hashes),
              big(lock.stash),
            ])
          : null,
      };
    }
    case 'p': {
      const p = state.active;
      if (p && state.curve) return {
        key: tag('p'),
        value: Buffer.concat([
          u32(p.id), fromHex(p.key, 32), fromHex(p.proposer, 20), big(p.burn),
          u64(p.created), u64(p.takenUp), big(p.backed), paymentsHash(p.payments),
          policyBytes(p.policy),
        ]),
      };
      return {
        key: tag('p'),
        value: p
          ? Buffer.concat([
              u32(p.id),
              fromHex(p.key, 32),
              fromHex(p.proposer, 20),
              big(p.raise),
              big(p.mint),
              big(p.burn),
              u64(p.created),
              u64(p.takenUp),
              big(p.buyback),
              big(p.collected),
              big(p.buybackStash),
              big(p.baseMint),
              Buffer.from([LEADER_CODE[p.leader]]),
              u64(p.leaderSince),
              u64(p.leaderAt),
              big(p.totals.bidMint),
              big(p.totals.offerMint),
              big(p.totals.bidNonmint),
              big(p.totals.offerNonmint),
              paymentsHash(p.payments),
              stepsBytes(p.steps),
            ])
          : null,
      };
    }
    default:
      throw new Error(`unknown leaf name: ${name}`);
  }
}

/** A balance proof on the curve network must also prove any conditional
 * claims, or prove that there is no claim for the address at this root. */
export function orderProof(state, id) {
  const { key, value } = leafOf(state, leafName.order(id));
  return { value, ...smtProve(state.tree, keyPath(key)) };
}

/** Brings a tree up to date with `state` for the leaves named in `changed`. */
export function syncTree(tree, state, changed) {
  let node = tree;
  for (const name of changed) {
    const { key, value } = leafOf(state, name);
    node = smtUpdate(node, keyPath(key), value === null ? null : sha256(value));
  }
  return node;
}

/** The name of every leaf that exists in `state`. */
export function allLeafNames(state) {
  const names = [leafName.globals];
  for (const id of state.accounts.keys()) names.push(leafName.account(id));
  for (const c of state.candidates.values()) {
    names.push(leafName.candidate(c.id));
    for (const who of c.backing.keys()) names.push(leafName.backing(c.id, who));
  }
  if (state.active) {
    names.push(leafName.proposal);
    for (const who of state.active.locks.keys()) names.push(leafName.order(who));
  }
  return names;
}

/** The whole tree of `state`, built from scratch over everything in it. */
export function buildTree(state) {
  const leaves = allLeafNames(state).map((name) => {
    const { key, value } = leafOf(state, name);
    return { path: keyPath(key), valueHash: sha256(value) };
  });
  return smtBuild(leaves);
}

/**
 * The state root computed from scratch over everything in `state`, without using the
 * incrementally maintained tree. Used to check that tree.
 */
export function referenceRoot(state) {
  return hashOf(buildTree(state));
}

/**
 * What a balance proof must show for an account with the given record (null for an
 * address with no account): the tree position, and the value hash expected there.
 */
export function accountLeaf(id, record) {
  return { path: keyPath(accountKey(id)), valueHash: record === null ? null : sha256(accountValue(record)) };
}
