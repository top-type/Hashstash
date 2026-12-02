// Signing somewhere else. A wallet that only watches an address cannot sign, so it writes
// a request; a signer that holds the key, the cold signer, answers with the signed
// transaction, which any node will take.
//
//   request   hashstash:tx:<base64url of JSON>   { chain, from, tx }
//   answer    hashstash:signed:<the signed transaction as hex>
//
// A request names addresses and whole-number amounts, never ready-made bytes. The signer
// builds the bytes itself from the same fields it shows the person, so what gets signed
// is what was read. It also puts in its own public key, which is why an address is all a
// watching wallet needs to know.
import { sha256, keyFromSeed, encodeAddress, decodeAddress, signTx } from './hashstash.js';

const REQUEST = 'hashstash:tx:';
const SIGNED = 'hashstash:signed:';
const AUCTIONS = ['mint', 'nonmint'];
const STEP_PARAMS = ['rent', 'fee', 'backing', 'lead', 'window', 'miners', 'stash', 'blocktime', 'blocksize'];
const STEP_DIRECTIONS = ['halve', 'up']; // halve it, or raise it by half
const PARAMETER = { rent: 'rent', fee: 'minimum fee', backing: 'minimum backing', lead: 'lead period', window: 'stability window', miners: "miners' part of fees", stash: "miners' stash per block", blocktime: 'block time', blocksize: 'block size' };

/** The key a passphrase stands for: SHA-256 of its text exactly as typed, as UTF-8. */
export function keyFromPassphrase(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) throw new Error('type a passphrase');
  return keyFromSeed(sha256(new TextEncoder().encode(passphrase)));
}

function toBase64Url(text) {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text) {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
}

/**
 * Writes the request for a transaction. `tx` is what signTx takes (account ids for
 * recipients, amounts as BigInt or decimal strings), `from` the address that is to sign,
 * `chain` the chain id as GET /status gives it.
 */
export function makeRequest(tx, from, chain) {
  const out = { type: tx.type, nonce: tx.nonce, born: tx.born, fee: String(tx.fee) };
  if (tx.type === 'transfer') Object.assign(out, { to: encodeAddress(tx.to), amount: String(tx.amount) });
  else if (tx.type === 'pot') Object.assign(out, { amount: String(tx.amount), memo: tx.memo ?? null });
  else if (tx.type === 'propose') {
    Object.assign(out, {
      raise: String(tx.raise),
      mint: String(tx.mint),
      burn: String(tx.burn),
      backing: String(tx.backing),
      payments: tx.payments.map((p) => ({ to: encodeAddress(p.to), amount: String(p.amount) })),
      steps: (tx.steps ?? []).map((s) => ({ param: s.param, direction: s.direction })),
      memo: tx.memo ?? null,
    });
  } else if (tx.type === 'back') Object.assign(out, { proposal: tx.proposal, key: tx.key, amount: String(tx.amount) });
  else if (tx.type === 'bid' || tx.type === 'offer') Object.assign(out, { proposal: tx.proposal, key: tx.key, auction: tx.auction, stash: String(tx.stash) });
  else throw new Error(`unknown transaction type: ${tx.type}`);
  const request = REQUEST + toBase64Url(JSON.stringify({ chain, from, tx: out }));
  readRequest(request); // refuse to hand out a request the signer would not accept
  return request;
}

// What a transaction can hold. A request for more could be shown and signed, and then no node would take it.
const MAX_AMOUNT = (1n << 128n) - 1n;
const MAX_PROPOSAL = 2 ** 32 - 1; // a transaction names a proposal in four bytes
const MAX_PAYMENTS = 32; // payment lines the chain takes in one instruction (maxPayments in src/params.js)

function amountOf(value, name) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,38})$/.test(value)) throw new Error(`the request's ${name} is not a whole number`);
  const amount = BigInt(value);
  if (amount > MAX_AMOUNT) throw new Error(`the request's ${name} is more than a transaction can state`);
  return amount;
}

function countOf(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`the request's ${name} is not a whole number`);
  return value;
}

function proposalOf(value) {
  if (countOf(value, 'proposal number') > MAX_PROPOSAL) throw new Error("the request's proposal number is more than a transaction can state");
  return value;
}

function hexOf(value, name) {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) throw new Error(`the request's ${name} is not 64 hex characters`);
  return value;
}

function addressOf(value, name) {
  try {
    return encodeAddress(decodeAddress(value)); // in its one spelling, however the request wrote it
  } catch (e) {
    throw new Error(`the request's ${name} is not an address: ${e.message}`);
  }
}

/** Reads a request and checks every field. Amounts come back as BigInt, addresses in their one spelling. */
export function readRequest(text) {
  const clean = String(text).trim();
  if (!clean.startsWith(REQUEST)) throw new Error(`that is not a signing request: one starts with ${REQUEST}`);
  let body;
  try {
    body = JSON.parse(fromBase64Url(clean.slice(REQUEST.length)));
  } catch {
    throw new Error('the request is damaged: copy all of it again');
  }
  if (!body || typeof body !== 'object' || !body.tx || typeof body.tx !== 'object') throw new Error('the request is damaged: copy all of it again');
  const t = body.tx;
  const tx = { type: t.type, nonce: countOf(t.nonce, 'transaction number'), born: countOf(t.born, 'account block'), fee: amountOf(t.fee, 'fee') };
  if (t.type === 'transfer') Object.assign(tx, { to: addressOf(t.to, 'recipient'), amount: amountOf(t.amount, 'amount') });
  else if (t.type === 'pot') Object.assign(tx, { amount: amountOf(t.amount, 'amount'), memo: t.memo === null || t.memo === undefined ? null : hexOf(t.memo, 'memo') });
  else if (t.type === 'propose') {
    if (!Array.isArray(t.payments) || !Array.isArray(t.steps) || t.payments.length > MAX_PAYMENTS || t.steps.length > 255) throw new Error("the request's instruction is damaged, or longer than the chain takes");
    Object.assign(tx, {
      raise: amountOf(t.raise, 'raise'),
      mint: amountOf(t.mint, 'stash to mint'),
      burn: amountOf(t.burn, 'burn'),
      backing: amountOf(t.backing, 'backing'),
      memo: t.memo === null || t.memo === undefined ? null : hexOf(t.memo, 'memo'),
      payments: t.payments.map((p) => ({ to: addressOf(p?.to, 'payment address'), amount: amountOf(p?.amount, 'payment') })),
      steps: t.steps.map((s) => {
        if (!STEP_PARAMS.includes(s?.param) || !STEP_DIRECTIONS.includes(s?.direction)) throw new Error("the request's parameter step is unknown");
        return { param: s.param, direction: s.direction };
      }),
    });
  } else if (t.type === 'back') Object.assign(tx, { proposal: proposalOf(t.proposal), key: hexOf(t.key, 'proposal key'), amount: amountOf(t.amount, 'amount') });
  else if (t.type === 'bid' || t.type === 'offer') {
    if (!AUCTIONS.includes(t.auction)) throw new Error("the request's market is unknown");
    Object.assign(tx, { proposal: proposalOf(t.proposal), key: hexOf(t.key, 'proposal key'), auction: t.auction, stash: amountOf(t.stash, 'stash') });
  } else throw new Error('the request is for a kind of transaction this signer does not know');
  return { chain: hexOf(body.chain, 'chain'), from: addressOf(body.from, 'sender'), tx };
}

const full = (value) => BigInt(value).toLocaleString('en-US');

/** raise / mint as a decimal, to at most six places. */
function price(raise, mint) {
  if (mint === 0n) return '?';
  const scaled = (raise * 1000000n) / mint;
  const whole = scaled / 1000000n;
  const fraction = (scaled % 1000000n).toString().padStart(6, '0').replace(/0+$/, '');
  return fraction ? `${full(whole)}.${fraction}` : full(whole);
}

/**
 * What a request does, in words: `does` is one line per thing the transaction does,
 * `facts` the rest as [label, value]. Everything here comes from the fields that get signed.
 */
export function describeRequest(request) {
  const { tx } = request;
  const does = [];
  const market = (auction) => (auction === 'mint' ? 'mint' : 'non-mint');
  if (tx.type === 'transfer') does.push(`Send ${full(tx.amount)} hashes to ${tx.to}`);
  else if (tx.type === 'pot') does.push(`Pay ${full(tx.amount)} hashes into the pot${tx.memo ? `, with the memo ${tx.memo}` : ''}`);
  else if (tx.type === 'propose') {
    does.push(`Enter a proposal: raise ${full(tx.raise)} hashes by minting ${full(tx.mint)} stash, ${price(tx.raise, tx.mint)} hashes per stash`);
    for (const p of tx.payments) does.push(`If the mint wins, pay ${full(p.amount)} hashes to ${p.to}`);
    if (tx.burn > 0n) does.push(`If the mint wins, burn ${full(tx.burn)} hashes`);
    for (const s of tx.steps) does.push(s.direction === 'up' ? `If the mint wins, raise the ${PARAMETER[s.param]} by half` : `If the mint wins, halve the ${PARAMETER[s.param]}`);
    if (tx.memo) does.push(`Attach the memo ${tx.memo}`);
    does.push(`Back it with ${full(tx.backing)} hashes`);
  } else if (tx.type === 'back') does.push(`Back proposal ${tx.proposal} with ${full(tx.amount)} hashes`);
  else if (tx.type === 'bid') does.push(`Bid for ${full(tx.stash)} stash in the ${market(tx.auction)} market of proposal ${tx.proposal}`);
  else does.push(`Offer ${full(tx.stash)} stash for sale in the ${market(tx.auction)} market of proposal ${tx.proposal}`);
  return {
    does,
    facts: [
      ['Fee', `${full(tx.fee)} hashes`],
      ['From', request.from],
      ['Transaction number', String(tx.nonce)],
      ['Chain', request.chain],
    ],
  };
}

/** Signs a request with `key` and returns the answer. Refuses a request written for another address. */
export function signRequest(text, key) {
  const request = readRequest(text);
  const mine = encodeAddress(key.id);
  if (request.from !== mine) throw new Error(`this request is for ${request.from}, and this key belongs to ${mine}`);
  const fields = { ...request.tx };
  if (fields.type === 'transfer') fields.to = decodeAddress(fields.to);
  if (fields.type === 'propose') fields.payments = fields.payments.map((p) => ({ to: decodeAddress(p.to), amount: p.amount }));
  return SIGNED + signTx(fields, key, request.chain);
}

/** The signed transaction as hex, from an answer or from bare hex. */
export function readSigned(text) {
  const clean = String(text).trim().toLowerCase();
  const hex = clean.startsWith(SIGNED) ? clean.slice(SIGNED.length) : clean;
  if (!/^([0-9a-f]{2})+$/.test(hex)) throw new Error(`that is not a signed transaction: one starts with ${SIGNED}`);
  return hex;
}
