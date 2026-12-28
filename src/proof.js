// Checking a balance against a block, without the chain's history.
//
// A balance proof ties five things together:
//   1. the account's record (or its absence) and a Merkle proof lead to a state root;
//   2. the ledger totals and their own Merkle proof lead to the same root. The rent
//      total, the account record and, after activation, its size determine the balance.
//      A negative balance means the account owes rent;
//   3. that state root sits in the coinbase of a block;
//   4. that coinbase hashes, through Bitcoin's merkle branch, to the block header's merkle root;
//   5. the header carries proof of work, and no less of it than a block of this chain can.
//
// What that shows is that somebody did the header's work for a block that says so. It
// does not show that the block is on the chain with the most work: whoever serves the
// proof picks the block. A light client that follows headers adds that check itself, by
// looking the block's hash up among its headers; anyone else compares the hash with a
// second source. The result says how much work the header carries, because that is what
// a made-up proof costs.
import { sha256, sha256d, fromHex, toHex } from './util.js';
import { parseHeader, hashHeader, bitsToTarget, meetsTarget, displayHash, work, difficulty } from './pow.js';
import { parseCoinbase } from './coinbase.js';
import { rootFromBranch } from './merkle.js';
import { smtRootFromProof, accountLeaf, accountBalance, accountSize, totalsPath, decodeTotals, keyPath, orderKey, decodeCurveOrder } from './statetree.js';
import { decodeAddress } from './keys.js';

const MAX_AMOUNT_DIGITS = 615; // the state tree states an amount in up to 255 bytes, and 2^2040 has 615 digits

/** An amount as the API writes it: a string of digits. Nothing else is read as one. */
function amountOf(value, what, signed = false) {
  const form = signed ? /^(0|-?[1-9]\d*)$/ : /^(0|[1-9]\d*)$/;
  if (typeof value !== 'string' || value.length > MAX_AMOUNT_DIGITS + (value.startsWith('-') ? 1 : 0) || !form.test(value)) {
    throw new Error(`the proof's ${what} is not an amount written in digits`);
  }
  return BigInt(value);
}

/** A count (a block number, a nonce) as the API writes it: a whole number. */
function countOf(value, what) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`the proof's ${what} is not a whole number`);
  return value;
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Amounts in an order are conditional, never part of the spendable balance.
// Require a proof even for an empty position so a node cannot hide a claim.
function verifyOrder(order, id, stateRoot) {
  if (!isObject(order) || !Array.isArray(order.siblings) || order.siblings.length > 256 ||
      (order.terminal !== null && !isObject(order.terminal))) throw new Error('incomplete curve order proof');
  const path = keyPath(orderKey(id));
  const terminal = order.terminal === null ? null : {
    path: fromHex(order.terminal.path, 32), valueHash: fromHex(order.terminal.valueHash, 32),
  };
  const siblings = order.siblings.map((h) => fromHex(h, 32));
  if (!smtRootFromProof(path, { siblings, terminal }).equals(stateRoot)) throw new Error('curve order proof has a different root');
  if (!terminal?.path.equals(path)) {
    if (order.value !== null) throw new Error('curve order proof must show absence');
    return null;
  }
  const value = fromHex(order.value);
  if (!terminal.valueHash.equals(sha256(value))) throw new Error('curve order does not match the proof');
  return decodeCurveOrder(value);
}

/**
 * Verifies a proof as served by GET /proof/<address>. Returns what it proves, or throws
 * an Error naming the step that failed.
 *
 * `address` is the address the caller asked about. A proof is a proof about the address
 * it names itself, so without this a proof for somebody else's account would pass.
 */
export function verifyBalanceProof(proof, params, address) {
  if (!isObject(proof) || !isObject(proof.account) || !isObject(proof.totals) || !isObject(proof.commitment)) throw new Error('the proof is incomplete');
  if (![proof.siblings, proof.totals.siblings, proof.commitment.coinbaseBranch].every(Array.isArray)) throw new Error('the proof is incomplete');
  if (typeof proof.exists !== 'boolean') throw new Error('the proof does not say whether the account exists');
  if (proof.terminal !== null && !isObject(proof.terminal)) throw new Error('the proof is incomplete');

  const id = toHex(decodeAddress(params.hrp, proof.address));
  if (address !== undefined && toHex(decodeAddress(params.hrp, address)) !== id) throw new Error('the proof is for another address than the one asked about');
  const asOfBlock = countOf(proof.asOfBlock, 'block number');
  const stateRoot = fromHex(proof.stateRoot, 32);
  const hashes32 = (list) => list.map((h) => fromHex(h, 32));

  // The ledger totals, proven against the same root.
  const totalsBytes = fromHex(proof.totals.value);
  const where = totalsPath();
  const totalsProof = { siblings: hashes32(proof.totals.siblings), terminal: { path: where, valueHash: sha256(totalsBytes) } };
  if (!smtRootFromProof(where, totalsProof).equals(stateRoot)) throw new Error('the ledger totals do not lead to the state root');
  const totals = decodeTotals(totalsBytes);
  if (totals.height !== asOfBlock) throw new Error('the ledger totals are not from the block the proof is for');
  const byteRent = params.byteRentHeight != null && asOfBlock >= params.byteRentHeight;
  if (Boolean(totals.byteRent) !== byteRent) throw new Error('the ledger totals use the wrong rent rules for this block');
  if (Boolean(totals.curve) !== Boolean(params.curve)) throw new Error('the ledger totals use the wrong market rules');
  const order = totals.curve ? verifyOrder(proof.order, id, stateRoot) : null;
  if (order && !totals.curve.round) throw new Error('the ledger has a curve order outside a round');
  // A proposal moves a number one step, and no chain has decided more proposals than it
  // has blocks. Counts beyond that are not this chain's ledger, and they are not worked
  // with: the fee is computed from them, and a made-up count of billions would be too.
  for (const [name, { up, halve }] of Object.entries(totals.steps ?? {})) {
    if (up > asOfBlock || halve > asOfBlock) throw new Error(`the ledger totals count more steps of "${name}" than the chain has blocks`);
  }

  // The account, or its absence.
  const { exists } = proof;
  const stated = { hashes: amountOf(proof.account.hashes, 'hashes'), stash: amountOf(proof.account.stash, 'stash'), nonce: countOf(proof.account.nonce, 'nonce') };
  if ((!exists || !byteRent) && proof.account.rentAt !== undefined ||
      (!exists || (!byteRent && !totals.curve)) && proof.account.memo !== undefined) {
    throw new Error('this proof cannot include an account memo or rent checkpoint');
  }
  let record = null;
  if (exists) {
    record = { level: amountOf(proof.account.level, 'level', byteRent), stash: stated.stash, nonce: stated.nonce, born: countOf(proof.account.born, 'first block') };
    if (byteRent) {
      record.rentAt = amountOf(proof.account.rentAt, 'rent checkpoint');
      if (record.rentAt > totals.rentTotal) throw new Error('account rent checkpoint exceeds the ledger total');
    }
    if (byteRent || totals.curve) {
      if (proof.account.memo === undefined) throw new Error('missing account memo');
      record.memo = proof.account.memo;
    }
  } else if (stated.hashes !== 0n || stated.stash !== 0n || stated.nonce !== 0) {
    throw new Error('an account that does not exist cannot have balances');
  }
  const expected = accountLeaf(id, record);
  const balance = exists ? accountBalance(record, totals.rentTotal) : 0n;
  if (stated.hashes !== (balance > 0n ? balance : 0n)) throw new Error('the balances do not match the state root');
  const terminal = proof.terminal ? { path: fromHex(proof.terminal.path, 32), valueHash: fromHex(proof.terminal.valueHash, 32) } : null;
  const implied = smtRootFromProof(expected.path, { siblings: hashes32(proof.siblings), terminal });
  if (!implied.equals(stateRoot)) throw new Error('the proof does not lead to the state root');
  if (exists) {
    // The walk must end on this account's own leaf, holding exactly this record.
    if (!terminal || !terminal.path.equals(expected.path)) throw new Error('the proof is for a different account');
    if (!terminal.valueHash.equals(expected.valueHash)) throw new Error('the balances do not match the state root');
  } else if (terminal && terminal.path.equals(expected.path)) {
    // Absence: the walk must end on an empty spot or on some other account's leaf.
    throw new Error('the account exists; the proof does not show it holds nothing');
  }

  const coinbaseBytes = fromHex(proof.commitment.coinbase);
  const coinbase = parseCoinbase(coinbaseBytes);
  if (!coinbase.stateRoot.equals(stateRoot)) throw new Error('the block does not commit to that state root');
  if (coinbase.height !== proof.commitment.block || coinbase.height !== asOfBlock) {
    throw new Error('the commitment is not in the block the proof is for');
  }

  const headerBytes = fromHex(proof.commitment.header, 80);
  const header = parseHeader(headerBytes);
  const branch = hashes32(proof.commitment.coinbaseBranch);
  if (!rootFromBranch(sha256d(coinbaseBytes), branch).equals(header.merkleRoot)) {
    throw new Error('the coinbase is not part of that block');
  }
  const hash = hashHeader(headerBytes);
  const target = bitsToTarget(header.bits);
  // The header sets its own target, so the target has to be one a block of this chain
  // can have. A header easier than the easiest block proves nothing.
  if (target > bitsToTarget(params.easiestBits)) throw new Error('the block header asks for less proof of work than any block of this chain');
  if (!meetsTarget(hash, target)) throw new Error('the block header has no valid proof of work');
  return {
    address: proof.address,
    exists,
    asOfBlock,
    hashes: stated.hashes,
    stash: stated.stash,
    ...(!totals.curve && { rentOwed: balance < 0n ? -balance : 0n }),
    memo: record?.memo ?? null,
    size: exists ? accountSize(record) : 0,
    nonce: stated.nonce,
    born: exists ? record.born : null,
    committedInBlock: coinbase.height,
    blockHash: displayHash(hash),
    time: header.time, // the date the block states: the node picks the block, so this says how old its answer is
    // What stands behind all of the above: the work of this one header. It is also the
    // block's reward, since a block mints as many hashes as it is expected to take.
    work: work(target),
    difficulty: difficulty(target),
    // How many times proposals had moved each governed number by then (see consensus.js).
    ...(totals.curve ? { curve: totals.curve, order } : { steps: totals.steps }),
  };
}
