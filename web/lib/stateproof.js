// Browser reader for the commitments in src/coinbase.js and src/statetree.js.
// The tip comes from our own header chain. Only data decoded from authenticated
// bytes is returned to the caller, even if the server supplies additional fields.
import { fromHex, toHex, sha256, sha256d, decodeAddress, encodeAddress } from './hashstash.js';
import { PARAMETERS, DIRECTIONS, signedTransaction } from './transactions.js';
import { ACCOUNT_BYTES } from './storage.js';
import { POLICY_FIELDS } from './curve-policy.js';
import { readCurve, readOrder, readPolicy, readCandidateIds } from './curve-state.js';

function check(ok, reason) {
  if (!ok) throw new Error('Invalid state proof. ' + reason);
}

// A different block is a reason to sync headers again, never to accept
// a response under a different root or change the tip supplied by the caller.
export class TipChanged extends Error {}

class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.at = 0;
  }
  take(n) {
    const start = this.at;
    this.at += n;
    check(this.at <= this.bytes.length, 'Truncated record.');
    return this.bytes.subarray(start, this.at);
  }
  byte() { return this.take(1)[0]; }
  hex(n) { return toHex(this.take(n)); }
  expect(hex) { check(this.hex(hex.length / 2) === hex, 'Unexpected field.'); }
  count(n) {
    const value = Number('0x' + this.hex(n));
    check(Number.isSafeInteger(value), 'Invalid counter.');
    return value;
  }
  amount() {
    const n = this.byte();
    if (n === 0) return 0n;
    const bytes = this.take(n);
    check(bytes[0] !== 0, 'Invalid amount.');
    return BigInt('0x' + toHex(bytes));
  }
  end() { check(this.at === this.bytes.length, 'Unexpected trailing bytes.'); }
}

function heightPush(height) {
  // Minimal positive little-endian script number, including the height push.
  const bytes = [];
  while (height) {
    bytes.push(height % 256);
    height = Math.floor(height / 256);
  }
  if (bytes.at(-1) & 0x80) bytes.push(0);
  return toHex(Uint8Array.of(bytes.length, ...bytes));
}

function verifyCommitment(proof, tip) {
  if (Number.isSafeInteger(proof?.asOfBlock) && proof.asOfBlock > 0 &&
      typeof proof.blockHash === 'string' && /^[0-9a-f]{64}$/.test(proof.blockHash) &&
      proof.blockHash !== tip.hash && proof.commitment?.block === proof.asOfBlock &&
      typeof proof.commitment.header === 'string' && /^[0-9a-f]{160}$/.test(proof.commitment.header) &&
      toHex(sha256d(fromHex(proof.commitment.header, 80)).reverse()) === proof.blockHash) {
    throw new TipChanged('The node answered for a different block. Refresh to check the latest state');
  }
  check(Number.isSafeInteger(tip.height) && tip.height > 0 && proof?.asOfBlock === tip.height &&
    proof.blockHash === tip.hash, 'The node answered for a different block.');
  const c = proof.commitment;
  check(c?.block === tip.height && c.header === tip.header, 'The commitment is for a different header.');
  const header = fromHex(tip.header, 80);
  check(toHex(sha256d(header).reverse()) === tip.hash, 'Block hash mismatch.');
  check(typeof c.coinbase === 'string' && c.coinbase.length <= 512, 'Invalid coinbase length.');
  const bytes = fromHex(c.coinbase);
  const r = new Reader(bytes);
  r.expect('0100000001' + '00'.repeat(32) + 'ffffffff');
  const script = new Reader(r.take(r.byte()));
  script.expect(heightPush(tip.height));
  const nonce = script.byte();
  check(nonce >= 1 && nonce <= 32, 'Invalid extranonce length.');
  script.take(nonce);
  const tag = script.byte();
  check(tag <= 40, 'Invalid tag length.');
  script.take(tag);
  script.end();
  r.expect('ffffffff02' + '00'.repeat(8) + '1976a914');
  r.take(20); // miner
  r.expect('88ac' + '00'.repeat(8) + '266a2442485352');
  const root = r.hex(32);
  r.expect('00000000');
  r.end();
  check(root === proof.stateRoot, 'The coinbase commits to a different state.');
  check(Array.isArray(c.coinbaseBranch) && c.coinbaseBranch.length <= 32, 'Invalid coinbase branch.');
  let hash = sha256d(bytes);
  for (const sibling of c.coinbaseBranch) {
    hash = sha256d(Uint8Array.of(...hash, ...fromHex(sibling, 32)));
  }
  check(toHex(hash) === toHex(header.subarray(36, 68)), 'The coinbase is not in the selected block.');
  return root;
}

// Derive every tree path from the requested key, including for non-membership.
function pathOf(name) {
  let suffix = '';
  if (/^[ao][0-9a-f]{40}$/.test(name)) suffix = name.slice(1);
  else if (name !== 'g' && name !== 'p') {
    const match = /^c([1-9]\d{0,9})$/.exec(name) || /^b([1-9]\d{0,9}):([0-9a-f]{40})$/.exec(name);
    check(match && Number(match[1]) <= 0xffffffff, 'Invalid proof key.');
    suffix = Number(match[1]).toString(16).padStart(8, '0') + (match[2] ?? '');
  }
  return sha256(Uint8Array.of(name.charCodeAt(0), ...fromHex(suffix)));
}

const bit = (path, depth) => (path[depth >> 3] >> (7 - (depth & 7))) & 1;

function verifyLeaf(name, leaf, root) {
  check(Array.isArray(leaf?.siblings) && leaf.siblings.length <= 256, 'Missing or invalid leaf proof.');
  const { siblings, terminal } = leaf;
  const path = pathOf(name);
  const value = leaf.value === null ? null : fromHex(leaf.value);
  let hash = new Uint8Array(32);
  if (terminal === null) {
    check(value === null, 'An empty branch cannot hold a value.');
  } else {
    const end = fromHex(terminal?.path, 32);
    const digest = fromHex(terminal.valueHash, 32);
    for (let depth = 0; depth < siblings.length; depth++) {
      check(bit(end, depth) === bit(path, depth), 'The terminal leaf belongs to a different branch.');
    }
    // A different leaf at the end of this walk proves absence. In particular,
    // dropping the value from a proof of membership cannot prove absence.
    check((toHex(path) === toHex(end)) === (value !== null), 'Unexpected terminal leaf.');
    if (value !== null) check(toHex(sha256(value)) === toHex(digest), 'The leaf value has changed.');
    hash = sha256(Uint8Array.of(0, ...end, ...digest));
  }
  for (let d = siblings.length - 1; d >= 0; d--) {
    const sibling = fromHex(siblings[d], 32);
    hash = sha256(bit(path, d) ? Uint8Array.of(1, ...sibling, ...hash) : Uint8Array.of(1, ...hash, ...sibling));
  }
  check(toHex(hash) === root, 'The branch does not lead to the committed state.');
  return value;
}

function readTotals(r, tip) {
  if (tip.curve) r.expect('43');
  const height = r.count(8);
  check(height === tip.height, 'The ledger height differs from the header chain.');
  const totals = {
    height, clock: r.count(8), minted: r.amount(), burned: r.amount(), stashSupply: r.amount(),
    ...(tip.curve ? {} : { pendingStash: r.amount() }), nextProposalId: r.count(4),
  };
  const lead = { id: r.count(4), since: r.count(8), at: r.count(8) };
  totals.lead = lead.id === 0 ? null : lead;
  if (!tip.curve) totals.rentTotal = r.amount();
  totals.buyback = r.amount();
  if (!tip.curve) totals.steps = {};
  if (!tip.curve) for (const name of PARAMETERS) {
    const up = r.count(4), halve = r.count(4);
    check(up + halve <= height, 'The ledger counts too many parameter steps.');
    totals.steps[name] = { up, halve };
  }
  const { byteRentHeight = 1 } = tip;
  if (!tip.curve && byteRentHeight !== null && height >= byteRentHeight) {
    r.expect('42');
    totals.byteRent = true;
  }
  if (tip.curve) {
    totals.curve = readCurve(r);
    totals.candidateIds = readCandidateIds(r, totals);
  }
  r.end();
  return totals;
}

function readAccount(id, bytes, totals, hrp) {
  check(totals, 'Account balances need a proof of the ledger totals.');
  const address = encodeAddress(id, hrp);
  if (bytes === null) {
    return { address, exists: false, hashes: 0n, stash: 0n, nonce: 0, born: null, size: 0, ...(!totals.curve && { rentOwed: 0n }), memo: null, memoBytes: 0 };
  }
  const r = new Reader(bytes);
  const size = 21 + bytes.length; // key tag, 20-byte account ID and the actual committed value
  const sign = totals.byteRent ? r.byte() : 0;
  const level = (sign ? -1n : 1n) * r.amount();
  const rentAt = totals.byteRent ? r.amount() : 0n;
  check(sign <= 1 && (totals.curve || rentAt <= totals.rentTotal), 'Invalid rent checkpoint.');
  const balance = totals.curve ? level : level - (totals.rentTotal - rentAt) * (totals.byteRent ? BigInt(size) : 1n);
  const stash = r.amount(), nonce = r.count(8), born = r.count(8);
  const memoBytes = totals.byteRent || totals.curve ? bytes.length - r.at : 0;
  const memo = memoBytes ? r.hex(memoBytes) : null;
  r.end();
  return {
    address, exists: true, size: totals.curve ? ACCOUNT_BYTES + memoBytes : size, nonce, born, stash, memo, memoBytes,
    hashes: balance > 0n ? balance : 0n, ...(!totals.curve && { rentOwed: balance < 0n ? -balance : 0n }),
  };
}

// The transaction ID in the leaf also binds the memo, which doesn't itself
// enter the ledger. Check the payment sequence against its own commitment
// in the variable-width amount encoding used by src/statetree.js.
function readInstruction(p, proposalHex, chainId, paymentsHash) {
  const tx = signedTransaction(proposalHex, chainId, p.key);
  if (p.policy) p.raise = tx.raise;
  check(tx.type === 'propose' && decodeAddress(tx.from) === p.proposer &&
    tx.raise === p.raise && tx.mint === p.mint && tx.burn === p.burn, 'The signed proposal differs from the ledger.');
  check(Boolean(p.policy) === Boolean(tx.policy) && POLICY_FIELDS.every((name) => p.policy?.[name] === tx.policy?.[name]),
    'The signed policy differs from the ledger.');
  const encoded = new Uint8Array(tx.payments.length * (20 + 1 + 16));
  let pos = 0;
  let total = tx.burn;
  for (const { to, amount } of tx.payments) {
    check(amount > 0n, 'Invalid payment amount.');
    total += amount;
    const hex = amount.toString(16);
    const bytes = fromHex(hex.length % 2 ? '0' + hex : hex);
    encoded.set(fromHex(to, 20), pos);
    pos += 20;
    encoded[pos++] = bytes.length;
    encoded.set(bytes, pos);
    pos += bytes.length;
  }
  check(total === p.raise && toHex(sha256(encoded.subarray(0, pos))) === paymentsHash, 'The payment list differs from the ledger.');
  if (!p.policy) check(p.steps.length === tx.steps.length && p.steps.every((s, i) =>
    tx.steps[i].param === s.param && tx.steps[i].direction === s.direction), 'The parameter changes differ from the ledger.');
  p.payments = tx.payments;
  p.memo = tx.memo;
  p.proposalHex = proposalHex;
}

function readProposal(r, name, proposalHex, tip) {
  const active = name === 'p';
  const p = {
    id: active ? r.count(4) : Number(name.slice(1)), key: r.hex(32), proposer: r.hex(20),
    ...(tip.curve ? {} : { raise: r.amount(), mint: r.amount() }), burn: r.amount(), created: r.count(8),
  };
  if (active && tip.curve) {
    p.takenUp = r.count(8);
    p.backed = r.amount();
  } else if (active) {
    p.takenUp = r.count(8);
    p.buyback = r.amount();
    p.collected = r.amount();
    p.buybackStash = r.amount();
    p.baseMint = r.amount();
    p.leader = ['none', 'mint', 'nonmint'][r.byte()];
    check(p.leader, 'Unknown market leader.');
    p.leaderSince = r.count(8);
    p.leaderAt = r.count(8);
    p.totals = { bidMint: r.amount(), offerMint: r.amount(), bidNonmint: r.amount(), offerNonmint: r.amount() };
  } else {
    p.backed = r.amount();
  }
  const paymentsHash = r.hex(32);
  if (tip.curve) p.policy = readPolicy(r);
  else p.steps = Array.from({ length: r.byte() }, () => ({ param: PARAMETERS[r.byte()], direction: DIRECTIONS[r.byte()] }));
  r.end();
  readInstruction(p, proposalHex, tip.chainId, paymentsHash);
  return p;
}

/** Verify only the requested keys. A missing proof is an error. A proved
 * absence is null, except for accounts, which have the usual exists flag. */
export function verifyLeaves(proof, tip, keys) {
  const root = verifyCommitment(proof, tip);
  const found = new Map();
  for (const name of new Set(keys)) {
    const leaf = proof.leaves?.[name];
    const value = verifyLeaf(name, leaf, root);
    if (name === 'g') {
      check(value !== null, 'Missing ledger totals.');
      found.set(name, readTotals(new Reader(value), tip));
    } else if (name[0] === 'a' || value === null) {
      found.set(name, value);
    } else {
      const r = new Reader(value);
      if (name[0] === 'b') found.set(name, r.amount());
      else if (name[0] === 'o') found.set(name, readOrder(r, tip.curve));
      else found.set(name, readProposal(r, name, leaf.proposalHex, tip));
      r.end();
    }
  }
  for (const [name, value] of found) {
    if (name[0] === 'a') found.set(name, readAccount(name.slice(1), value, found.get('g'), tip.hrp));
  }
  return found;
}
