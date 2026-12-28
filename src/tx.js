// Transactions. Every transaction is signed by one account and carries that account's
// next nonce, the block the account was created in, and a fee in hashes.
//
//   transfer  send hashes to an address
//   propose   enter a proposal into the competition: raise amount, stash to mint, an
//             instruction, and the hashes the proposer backs it with
//   back      put more hashes behind a competing proposal
//   bid       commit to buy stash in the mint or non-mint auction of the proposal
//             under consideration
//   offer     offer stash for sale in one of those two auctions
//   buyback   pay hashes straight into the buyback
//   swap      local curve only: exchange hashes and stash on a spot or conditional book
//   setmemo   replace the sender's public account memo, or clear it with zero bytes
//
// Every transaction ends in a memo, as many bytes as fit in a block. All pay fees
// for their length. Only setmemo also keeps those bytes on the account.
// Curve codes 10 and 11 add a positive signed storage fee to transfer and setmemo.
// Codes 12 and 13 add the inclusive last block after the transfer amount,
// respectively without and with a storage fee. No deadline keeps code 1 or 10.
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
import { POLICY_FIELDS, validateSetting, isPolicyAmount, proposalTotal } from '../web/lib/curve-policy.js';
import { Writer, Reader, sha256d, toHex, fromHex, ownCopy } from './util.js';
import { accountId, signMessage, verifyMessage, PUBLIC_KEY_BYTES, SIGNATURE_BYTES } from './keys.js';

export const AUCTIONS = ['mint', 'nonmint'];
/** Parameters a proposal may halve or raise by half. */
export const STEP_PARAMS = ['rent', 'fee', 'backing', 'lead', 'window', 'miners', 'stash', 'blocktime', 'blocksize', 'candidates'];
export const STEP_DIRECTIONS = ['halve', 'up']; // halve it, or raise it by half
/**
 * The shortest transaction clears an account memo. One byte of type, 57 of public key,
 * 8 of nonce, 8 for the account's birth block, 16 of fee, one byte for an empty memo
 * and 114 of signature.
 */
export const MIN_TX_BYTES = 205;

const TYPE_CODES = { transfer: 1, propose: 2, bid: 3, offer: 4, back: 5, buyback: 6, setmemo: 7, swap: 8 };
// A curve proposal always carries its own type byte, even with no policy changes.
const CURVE_PROPOSE = 9;
const SWAP_SIDES = ['buy', 'sell'];
const SWAP_MARKETS = ['spot', 'both', 'pass', 'fail'];
const TYPE_NAMES = Object.fromEntries(Object.entries(TYPE_CODES).map(([name, code]) => [code, name]));
const SIGNING_DOMAIN = Buffer.from('hashstash-tx:');

/** A memo as the bytes a transaction carries: none for no memo, otherwise what its hex says. */
function memoBytes(memo) {
  if (memo === undefined || memo === null) return Buffer.alloc(0);
  if (typeof memo !== 'string' || memo.length % 2 !== 0 || !/^[0-9a-f]*$/.test(memo)) throw new Error('a memo is written in hex: two characters, 0-9 or a-f, for every byte');
  return Buffer.from(memo, 'hex');
}

// The mask distinguishes an omitted field from an explicit zero. Write values
// in protocol order regardless of the order supplied by the caller.
function writePolicy(w, policy) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(policy)) ||
      Reflect.ownKeys(policy).some((k) => !POLICY_FIELDS.includes(k))) throw new Error('invalid curve policy');
  const mask = POLICY_FIELDS.reduce((n, key, i) => n | (Object.hasOwn(policy, key) ? 1 << i : 0), 0);
  w.u8(mask & 255).u8(mask >> 8);
  for (const key of POLICY_FIELDS) {
    if (!Object.hasOwn(policy, key)) continue;
    const value = validateSetting(key, policy[key]);
    if (isPolicyAmount(key)) w.u128(value);
    else w.u32(value);
  }
}

function encodeUnsigned(tx) {
  const curve = Object.hasOwn(tx, 'policy');
  if (curve && tx.type !== 'propose') throw new Error('only a proposal can set curve policy');
  let code = curve ? CURVE_PROPOSE : TYPE_CODES[tx.type];
  if (Object.hasOwn(tx, 'storageFee')) {
    if (typeof tx.storageFee !== 'bigint' || tx.storageFee <= 0n) throw new Error('omit a zero storage fee');
    if (tx.type === 'transfer') code = 10;
    else if (tx.type === 'setmemo') code = 11;
    else throw new Error('unexpected storage fee');
  }
  if (tx.type !== 'swap' && Object.hasOwn(tx, 'expiry')) {
    if (tx.type !== 'transfer' || !Number.isSafeInteger(tx.expiry) || tx.expiry < 1) throw new Error('invalid transfer expiry');
    code = code === 10 ? 13 : 12;
  }
  if (typeof tx.type !== 'string' || !Number.isInteger(code)) throw new Error(`unknown transaction type: ${tx.type}`);
  if (!Buffer.isBuffer(tx.publicKey) || tx.publicKey.length !== PUBLIC_KEY_BYTES) throw new Error(`public key must be ${PUBLIC_KEY_BYTES} bytes`);
  const w = new Writer().u8(code).bytes(tx.publicKey).u64(tx.nonce).u64(tx.born).u128(tx.fee);
  if (code === 10 || code === 11 || code === 13) w.u128(tx.storageFee);
  if (tx.type === 'transfer') {
    if (tx.asset !== undefined && tx.asset !== 'hashes') throw new Error('only hashes can be transferred');
    w.bytes(fromHex(tx.to, 20)).u128(tx.amount);
    if (code === 12 || code === 13) w.u64(tx.expiry);
  } else if (tx.type === 'propose') {
    if (curve && Object.hasOwn(tx, 'mint')) throw new Error('curve proposals have no mint field');
    const steps = tx.steps ?? [];
    if (steps.length > 255) throw new Error('instruction too long');
    if (curve) proposalTotal(tx);
    else w.u128(tx.raise).u128(tx.mint);
    w.u128(tx.burn).u128(tx.backing).varint(tx.payments.length);
    for (const p of tx.payments) w.bytes(fromHex(p.to, 20)).u128(p.amount);
    if (curve) {
      if (!Array.isArray(steps) || steps.length) throw new Error('use exact settings for curve proposals');
      writePolicy(w, tx.policy);
    } else {
      w.u8(steps.length);
      for (const s of steps) {
        const param = STEP_PARAMS.indexOf(s.param);
        const direction = STEP_DIRECTIONS.indexOf(s.direction);
        if (param < 0) throw new Error(`unknown parameter: ${s.param}`);
        if (direction < 0) throw new Error(`a step is "halve" or "up", not ${s.direction}`);
        w.u8(param).u8(direction);
      }
    }
  } else if (tx.type === 'swap') {
    const side = SWAP_SIDES.indexOf(tx.side);
    const market = SWAP_MARKETS.indexOf(tx.market);
    if (side < 0 || market < 0) throw new Error('unknown swap side or market');
    w.u8(side).u8(market).u128(tx.amount).u128(tx.minOut).u64(tx.expiry);
    if (tx.market === 'spot') {
      if ('proposal' in tx || 'key' in tx) throw new Error('spot swaps do not name a proposal');
    } else {
      if (!tx.proposal) throw new Error('a conditional swap must specify its proposal');
      w.u32(tx.proposal).bytes(fromHex(tx.key, 32));
    }
  } else if (tx.type === 'back') {
    w.u32(tx.proposal).bytes(fromHex(tx.key, 32)).u128(tx.amount);
  } else if (tx.type === 'buyback') {
    w.u128(tx.amount);
  } else if (tx.type === 'bid' || tx.type === 'offer') {
    const auction = AUCTIONS.indexOf(tx.auction);
    if (auction < 0) throw new Error(`unknown auction: ${tx.auction}`);
    w.u32(tx.proposal).bytes(fromHex(tx.key, 32)).u8(auction).u128(tx.stash);
  }
  // For setmemo this is the entire payload. A length of zero clears the account memo.
  return w.varbytes(memoBytes(tx.memo)).done();
}

/**
 * How many bytes the signed transaction with these fields takes. The fee is counted on
 * this. It does not depend on the fee itself, nor on the nonce or the account's birth
 * block: each of those takes the same room whatever it is, so they can be left out here.
 */
export function txSize(fields) {
  return encodeUnsigned({ fee: 0n, nonce: 0, born: 0, ...fields, publicKey: Buffer.alloc(PUBLIC_KEY_BYTES) }).length + SIGNATURE_BYTES;
}

/**
 * Parses raw transaction bytes. Throws on anything malformed. Does not check the
 * signature, and sets no limit of its own on the length: whoever hands the bytes over
 * (a block, another node, the API) has one.
 */
export function decodeTx(raw) {
  const r = new Reader(raw);
  const code = r.u8();
  const expiring = code === 12 || code === 13;
  const type = code === 10 || expiring ? 'transfer' : code === 11 ? 'setmemo' : code === CURVE_PROPOSE ? 'propose' : TYPE_NAMES[code];
  if (!type) throw new Error('unknown transaction type');
  const tx = { type, publicKey: r.bytes(PUBLIC_KEY_BYTES), nonce: r.u64(), born: r.u64(), fee: r.u128() };
  if (code === 10 || code === 11 || code === 13) {
    tx.storageFee = r.u128();
    if (tx.storageFee === 0n) throw new Error('noncanonical zero storage fee');
  }
  if (type === 'transfer') {
    tx.to = toHex(r.bytes(20));
    tx.amount = r.u128();
    if (expiring) {
      tx.expiry = r.u64();
      if (!tx.expiry) throw new Error('invalid transfer expiry');
    }
  } else if (type === 'propose') {
    if (code !== CURVE_PROPOSE) {
      tx.raise = r.u128();
      tx.mint = r.u128();
    }
    tx.burn = r.u128();
    tx.backing = r.u128();
    const payments = r.varint();
    // Each payment is 20 address bytes and 16 amount bytes. Leave room for
    // the mask or step count, memo length and signature.
    const room = raw.length - r.pos - (code === CURVE_PROPOSE ? 3 : 2) - SIGNATURE_BYTES;
    if (payments > Math.floor(room / 36)) throw new Error('payment count exceeds remaining transaction bytes');
    tx.payments = [];
    for (let i = 0; i < payments; i++) tx.payments.push({ to: toHex(r.bytes(20)), amount: r.u128() });
    if (code === CURVE_PROPOSE) {
      tx.raise = proposalTotal(tx);
      const mask = r.u16();
      if (mask >> POLICY_FIELDS.length) throw new Error('unknown curve policy field');
      tx.policy = {};
      for (const [i, key] of POLICY_FIELDS.entries()) {
        if (mask & (1 << i)) tx.policy[key] = validateSetting(key, isPolicyAmount(key) ? r.u128() : r.u32());
      }
    } else {
      const steps = r.u8();
      tx.steps = [];
      for (let i = 0; i < steps; i++) {
        const param = r.u8();
        const direction = r.u8();
        if (param >= STEP_PARAMS.length || direction >= STEP_DIRECTIONS.length) throw new Error('unknown parameter step');
        tx.steps.push({ param: STEP_PARAMS[param], direction: STEP_DIRECTIONS[direction] });
      }
    }
  } else if (type === 'swap') {
    tx.side = SWAP_SIDES[r.u8()];
    tx.market = SWAP_MARKETS[r.u8()];
    if (!tx.side || !tx.market) throw new Error('unknown swap side or market');
    tx.amount = r.u128();
    tx.minOut = r.u128();
    tx.expiry = r.u64();
    if (tx.market !== 'spot') {
      tx.proposal = r.u32();
      if (!tx.proposal) throw new Error('a conditional swap must specify its proposal');
      tx.key = toHex(r.bytes(32));
    }
  } else if (type === 'back') {
    tx.proposal = r.u32();
    tx.key = toHex(r.bytes(32));
    tx.amount = r.u128();
  } else if (type === 'buyback') {
    tx.amount = r.u128();
  } else if (type === 'bid' || type === 'offer') {
    tx.proposal = r.u32();
    tx.key = toHex(r.bytes(32));
    const auction = r.u8();
    if (auction >= AUCTIONS.length) throw new Error('unknown auction');
    tx.auction = AUCTIONS[auction];
    tx.stash = r.u128();
  }
  const memo = r.varbytes();
  tx.memo = memo.length > 0 ? toHex(memo) : null;
  tx.signature = r.bytes(SIGNATURE_BYTES);
  r.end();
  tx.sender = toHex(accountId(tx.publicKey));
  // A transaction can wait a long time for a block: the bytes kept of it are in memory of their own.
  tx.publicKey = ownCopy(tx.publicKey);
  tx.signature = ownCopy(tx.signature);
  tx.raw = ownCopy(raw);
  tx.size = raw.length; // what its fee is counted on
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
  const unsigned = tx.raw.subarray(0, tx.raw.length - SIGNATURE_BYTES);
  if (!verifyMessage(tx.publicKey, signingMessage(chainId, unsigned), tx.signature)) return false;
  tx.verifiedFor = tag;
  return true;
}
