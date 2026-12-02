// Transactions. Every transaction is signed by one account and carries that account's
// next nonce, the block the account was created in, and a fee in hashes.
//
//   transfer  send hashes to an address (stash cannot be transferred)
//   propose   enter a proposal into the competition: raise amount, stash to mint, an
//             instruction, and the hashes the proposer backs it with. It can carry a memo
//   back      put more hashes behind a competing proposal
//   bid       commit to buy stash in the mint or non-mint auction of the proposal
//             under consideration
//   offer     offer stash for sale in one of those two auctions
//   buyback       pay hashes straight into the buyback. It can carry a memo too
//
// A memo is 32 bytes of the sender's choosing, which the chain records and never reads: a
// few words, or the hash of a text kept somewhere else.
//
// An instruction pays the raised hashes to addresses and/or burns them, and may also
// carry steps that halve a governed parameter or raise it by half (see STEP_PARAMS).
//
// `born` ties a transaction to one life of its account. An account that runs out of
// rent is deleted, nonce and all; if the address is funded again later it is a new
// account with a new birth block, and nothing signed for the old one is valid for it.
//
// back, bid and offer name their proposal twice: by number, and by `key`, the id of
// the transaction that created the proposal. The key makes them worthless for any
// other proposal that might end up with the same number.
//
// All amounts are whole numbers below 2^128.
import { Writer, Reader, sha256d, toHex, fromHex } from './util.js';
import { accountId, signMessage, verifyMessage } from './keys.js';

export const AUCTIONS = ['mint', 'nonmint'];
/** Parameters a proposal may halve or raise by half. */
export const STEP_PARAMS = ['rent', 'fee', 'backing', 'lead', 'window', 'miners', 'stash', 'blocktime', 'blocksize'];
export const STEP_DIRECTIONS = ['halve', 'up']; // halve it, or raise it by half
export const MAX_TX_BYTES = 4096;
/**
 * The shortest a transaction can be: a payment into the buyback without a memo. One byte of
 * type, 32 of public key, 8 of nonce, 8 for the account's birth block, 16 of fee, 16 of
 * amount, one byte saying there is no memo, and 64 of signature.
 */
export const MIN_TX_BYTES = 146;

const TYPE_CODES = { transfer: 1, propose: 2, bid: 3, offer: 4, back: 5, buyback: 6 };
const TYPE_NAMES = Object.fromEntries(Object.entries(TYPE_CODES).map(([name, code]) => [code, name]));
const SIGNING_DOMAIN = Buffer.from('hashstash-tx:');

function encodeUnsigned(tx) {
  const code = TYPE_CODES[tx.type];
  if (!code) throw new Error(`unknown transaction type: ${tx.type}`);
  if (!Buffer.isBuffer(tx.publicKey) || tx.publicKey.length !== 32) throw new Error('public key must be 32 bytes');
  const w = new Writer().u8(code).bytes(tx.publicKey).u64(tx.nonce).u64(tx.born).u128(tx.fee);
  if (tx.type === 'transfer') {
    if (tx.asset !== undefined && tx.asset !== 'hashes') throw new Error('only hashes can be transferred');
    w.bytes(fromHex(tx.to, 20)).u128(tx.amount);
  } else if (tx.type === 'propose') {
    const steps = tx.steps ?? [];
    if (tx.payments.length > 255 || steps.length > 255) throw new Error('instruction too long');
    w.u128(tx.raise).u128(tx.mint).u128(tx.burn).u128(tx.backing).u8(tx.payments.length);
    for (const p of tx.payments) w.bytes(fromHex(p.to, 20)).u128(p.amount);
    w.u8(steps.length);
    for (const s of steps) {
      const param = STEP_PARAMS.indexOf(s.param);
      const direction = STEP_DIRECTIONS.indexOf(s.direction);
      if (param < 0) throw new Error(`unknown parameter: ${s.param}`);
      if (direction < 0) throw new Error(`a step is "halve" or "up", not ${s.direction}`);
      w.u8(param).u8(direction);
    }
    // A memo, as on a payment into the buyback: one byte says whether it is there, then its 32 bytes.
    if (tx.memo === undefined || tx.memo === null) w.u8(0);
    else w.u8(1).bytes(fromHex(tx.memo, 32));
  } else if (tx.type === 'back') {
    w.u32(tx.proposal).bytes(fromHex(tx.key, 32)).u128(tx.amount);
  } else if (tx.type === 'buyback') {
    // The memo is optional: one byte says whether it is there, then its 32 bytes.
    w.u128(tx.amount);
    if (tx.memo === undefined || tx.memo === null) w.u8(0);
    else w.u8(1).bytes(fromHex(tx.memo, 32));
  } else {
    const auction = AUCTIONS.indexOf(tx.auction);
    if (auction < 0) throw new Error(`unknown auction: ${tx.auction}`);
    w.u32(tx.proposal).bytes(fromHex(tx.key, 32)).u8(auction).u128(tx.stash);
  }
  return w.done();
}

/** Parses raw transaction bytes. Throws on anything malformed. Does not check the signature. */
export function decodeTx(raw) {
  if (raw.length > MAX_TX_BYTES) throw new Error('transaction too large');
  const r = new Reader(raw);
  const type = TYPE_NAMES[r.u8()];
  if (!type) throw new Error('unknown transaction type');
  const tx = { type, publicKey: r.bytes(32), nonce: r.u64(), born: r.u64(), fee: r.u128() };
  if (type === 'transfer') {
    tx.to = toHex(r.bytes(20));
    tx.amount = r.u128();
  } else if (type === 'propose') {
    tx.raise = r.u128();
    tx.mint = r.u128();
    tx.burn = r.u128();
    tx.backing = r.u128();
    const payments = r.u8();
    tx.payments = [];
    for (let i = 0; i < payments; i++) tx.payments.push({ to: toHex(r.bytes(20)), amount: r.u128() });
    const steps = r.u8();
    tx.steps = [];
    for (let i = 0; i < steps; i++) {
      const param = r.u8();
      const direction = r.u8();
      if (param >= STEP_PARAMS.length || direction >= STEP_DIRECTIONS.length) throw new Error('unknown parameter step');
      tx.steps.push({ param: STEP_PARAMS[param], direction: STEP_DIRECTIONS[direction] });
    }
    const hasMemo = r.u8();
    if (hasMemo > 1) throw new Error('a memo is either there or not');
    tx.memo = hasMemo === 1 ? toHex(r.bytes(32)) : null;
  } else if (type === 'back') {
    tx.proposal = r.u32();
    tx.key = toHex(r.bytes(32));
    tx.amount = r.u128();
  } else if (type === 'buyback') {
    tx.amount = r.u128();
    const hasMemo = r.u8();
    if (hasMemo > 1) throw new Error('a memo is either there or not');
    tx.memo = hasMemo === 1 ? toHex(r.bytes(32)) : null;
  } else {
    tx.proposal = r.u32();
    tx.key = toHex(r.bytes(32));
    const auction = r.u8();
    if (auction >= AUCTIONS.length) throw new Error('unknown auction');
    tx.auction = AUCTIONS[auction];
    tx.stash = r.u128();
  }
  tx.signature = r.bytes(64);
  r.end();
  tx.sender = toHex(accountId(tx.publicKey));
  tx.raw = Buffer.from(raw);
  tx.id = sha256d(raw);
  return tx;
}

function signingMessage(chainId, unsigned) {
  // The chain id is a block hash. A signature made with anything shorter or longer is
  // tied to no chain that exists.
  if (!Buffer.isBuffer(chainId) || chainId.length !== 32) throw new Error('a chain id is 32 bytes');
  return Buffer.concat([SIGNING_DOMAIN, chainId, unsigned]);
}

/**
 * Builds and signs a transaction. `chainId` is the network's genesis hash, so a
 * signature made for one network is worthless on another.
 */
export function signTx(fields, key, chainId) {
  const unsigned = encodeUnsigned({ ...fields, publicKey: key.publicKey });
  const signature = signMessage(key, signingMessage(chainId, unsigned));
  return Buffer.concat([unsigned, signature]);
}

/** Checks the signature of a decoded transaction (result is cached on the object). */
export function verifyTx(tx, chainId) {
  const tag = toHex(chainId);
  if (tx.verifiedFor === tag) return true;
  const unsigned = tx.raw.subarray(0, tx.raw.length - 64);
  if (!verifyMessage(tx.publicKey, signingMessage(chainId, unsigned), tx.signature)) return false;
  tx.verifiedFor = tag;
  return true;
}
