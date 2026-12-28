// Signing somewhere else. A wallet that only watches an address cannot sign, so it writes
// a request; a signer that holds the key, the cold wallet, answers with the signed
// transaction, which any node will take.
//
//   request   hashstash:tx:<base64url of JSON>      { chain, from, tx }
//   order     hashstash:order:<base64url of JSON>   { chain, from, tx, proposalHex }
//   answer    hashstash:signed:<the signed transaction as hex>
//
// A request names addresses and whole-number amounts, never the transaction's bytes ready
// made. The signer builds those itself from the same fields it shows the person, so what
// gets signed is what was read. It also puts in its own public key, which is why an
// address is all a watching wallet needs to know. A bid or offer also carries the signed
// proposal so that the signer can verify the order's price.
import { shake256, keyFromSeed, encodeAddress, decodeAddress, signTx, senderOf, proposalTerms, fromHex, exa, SEED_BYTES } from './hashstash.js';

const REQUEST = 'hashstash:tx:';
// An older signer must reject an order, since it would silently omit the price.
const ORDER = 'hashstash:order:';
const isOrder = (type) => type === 'bid' || type === 'offer';
const SIGNED = 'hashstash:signed:';
const AUCTIONS = ['mint', 'nonmint'];
const STEP_PARAMS = ['rent', 'fee', 'backing', 'lead', 'window', 'miners', 'stash', 'blocktime', 'blocksize', 'candidates'];
const STEP_DIRECTIONS = ['halve', 'up']; // halve it, or raise it by half
const PARAMETER = { rent: 'rent', fee: 'minimum fee', backing: 'minimum backing', lead: 'lead period', window: 'stability window', miners: "miners' part of fees", stash: 'scheduled stash per governance day', blocktime: 'block time', blocksize: 'block size', candidates: 'competing proposal limit' };

/** The key a passphrase stands for: SHAKE256 of its text exactly as typed, as UTF-8, the 57 bytes a key seed takes. */
export function keyFromPassphrase(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) throw new Error('type a passphrase');
  return keyFromSeed(shake256(new TextEncoder().encode(passphrase), SEED_BYTES));
}

// A handoff is one ASCII string in the browser. 64-bit V8's maximum string
// length is a client constraint, independent of the governed block size.
const MAX_TEXT = 2 ** 29 - 24;
const TOO_LARGE = 'This transaction is too large for the browser wallet. Try a smaller transaction or use a wallet that can handle larger files.';
export function toBase64Url(text) {
  if (4 * Math.ceil(text.length / 3) + ORDER.length > MAX_TEXT) throw new Error(TOO_LARGE);
  const bytes = new TextEncoder().encode(text);
  if (4 * Math.ceil(bytes.length / 3) + ORDER.length > MAX_TEXT) throw new Error(TOO_LARGE);
  // Encode complete triples in bounded groups, with padding only in the last group.
  const chunks = [];
  const chunkSize = 3 * 4096;
  for (let at = 0; at < bytes.length; at += chunkSize) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(at, at + chunkSize))).replace(/\+/g, '-').replace(/\//g, '_'));
  }
  return chunks.join('').replace(/=+$/, '');
}

export function fromBase64Url(text) {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/**
 * Writes the request for a transaction. `tx` is what signTx takes (account ids for
 * recipients, amounts as BigInt or decimal strings), `from` the address that is to sign,
 * `chain` the chain id as GET /status gives it. For a bid or offer, `proposalHex` is
 * the signed transaction that entered the proposal, in hex.
 */
export function makeRequest(tx, from, chain, proposalHex) {
  if (Object.hasOwn(tx, 'expiry')) throw new Error('Expiry requires the curve wallet');
  // Any kind of transaction can carry a memo: bytes of the sender's choosing, as hex.
  const out = { type: tx.type, nonce: tx.nonce, born: tx.born, fee: String(tx.fee), memo: tx.memo ?? null };
  if (tx.type === 'transfer') Object.assign(out, { to: encodeAddress(tx.to), amount: String(tx.amount) });
  else if (tx.type === 'buyback') Object.assign(out, { amount: String(tx.amount) });
  else if (tx.type === 'propose') {
    Object.assign(out, {
      raise: String(tx.raise),
      mint: String(tx.mint),
      burn: String(tx.burn),
      backing: String(tx.backing),
      payments: tx.payments.map((p) => ({ to: encodeAddress(p.to), amount: String(p.amount) })),
      steps: (tx.steps ?? []).map((s) => ({ param: s.param, direction: s.direction })),
    });
  } else if (tx.type === 'back') Object.assign(out, { proposal: tx.proposal, key: tx.key, amount: String(tx.amount) });
  else if (isOrder(tx.type)) Object.assign(out, { proposal: tx.proposal, key: tx.key, auction: tx.auction, stash: String(tx.stash) });
  else if (tx.type !== 'setmemo') throw new Error(`unknown transaction type: ${tx.type}`);
  const body = { chain, from, tx: out };
  if (isOrder(tx.type)) body.proposalHex = proposalHex;
  const request = (isOrder(tx.type) ? ORDER : REQUEST) + toBase64Url(JSON.stringify(body));
  readRequest(request); // refuse to hand out a request the signer would not accept
  return request;
}

// What a transaction can hold. A request for more could be shown and signed, and then no node would take it.
const MAX_AMOUNT = (1n << 128n) - 1n;
const MAX_PROPOSAL = 2 ** 32 - 1; // a transaction names a proposal in four bytes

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

/** A memo: null for none, otherwise hex of any length, two characters for every byte. */
function memoOf(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.length === 0 || value.length % 2 !== 0 || !/^[0-9a-f]+$/.test(value)) throw new Error("the request's memo is not hex");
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
  const prefix = clean.startsWith(ORDER) ? ORDER : REQUEST;
  if (!clean.startsWith(prefix)) throw new Error(`that is not a signing request: one starts with ${REQUEST} or ${ORDER}`);
  let body;
  try {
    body = JSON.parse(fromBase64Url(clean.slice(prefix.length)));
  } catch {
    throw new Error('the request is damaged: copy all of it again');
  }
  if (!body || typeof body !== 'object' || !body.tx || typeof body.tx !== 'object') throw new Error('the request is damaged: copy all of it again');
  const t = body.tx;
  if (Object.hasOwn(t, 'expiry')) throw new Error('Expiry requires the curve wallet');
  if (prefix === REQUEST && isOrder(t.type)) throw new Error(`bids and offers need a new ${ORDER} request from the updated site to verify the price`);
  if (prefix === ORDER && !isOrder(t.type)) throw new Error(`only bids and offers can use ${ORDER}`);
  const tx = { type: t.type, nonce: countOf(t.nonce, 'transaction number'), born: countOf(t.born, 'account block'), fee: amountOf(t.fee, 'fee'), memo: memoOf(t.memo) };
  if (t.type === 'transfer') Object.assign(tx, { to: addressOf(t.to, 'recipient'), amount: amountOf(t.amount, 'amount') });
  else if (t.type === 'buyback') Object.assign(tx, { amount: amountOf(t.amount, 'amount') });
  else if (t.type === 'propose') {
    if (!Array.isArray(t.payments) || !Array.isArray(t.steps) || t.steps.length > 255) throw new Error("the request's instruction is damaged, or longer than the chain takes");
    Object.assign(tx, {
      raise: amountOf(t.raise, 'raise'),
      mint: amountOf(t.mint, 'stash to mint'),
      burn: amountOf(t.burn, 'burn'),
      backing: amountOf(t.backing, 'backing'),
      payments: t.payments.map((p) => ({ to: addressOf(p?.to, 'payment address'), amount: amountOf(p?.amount, 'payment') })),
      steps: t.steps.map((s) => {
        if (!STEP_PARAMS.includes(s?.param) || !STEP_DIRECTIONS.includes(s?.direction)) throw new Error("the request's parameter step is unknown");
        return { param: s.param, direction: s.direction };
      }),
    });
  } else if (t.type === 'back') Object.assign(tx, { proposal: proposalOf(t.proposal), key: hexOf(t.key, 'proposal key'), amount: amountOf(t.amount, 'amount') });
  else if (isOrder(t.type)) {
    if (!AUCTIONS.includes(t.auction)) throw new Error("the request's market is unknown");
    Object.assign(tx, { proposal: proposalOf(t.proposal), key: hexOf(t.key, 'proposal key'), auction: t.auction, stash: amountOf(t.stash, 'stash') });
  } else if (t.type === 'setmemo') {
    if (t.memo === undefined) throw new Error('an account memo request must include the memo or explicitly clear it');
  } else throw new Error('the request is for a kind of transaction this signer does not know');
  const request = { chain: hexOf(body.chain, 'chain'), from: addressOf(body.from, 'sender'), tx };
  if (isOrder(tx.type)) {
    if (!tx.stash || !tx.proposal) throw new Error('an order needs a positive stash amount and proposal number');
    request.terms = proposalTerms(body.proposalHex, tx.key, request.chain);
  }
  return request;
}

const full = (value) => BigInt(value).toLocaleString('en-US');

// What a reader does not see, or cannot tell apart: control and format characters, line and
// paragraph separators, code points nobody has given a meaning, private ones, and those a
// screen leaves out by rule (variation selectors, fillers).
const UNSEEN = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

/**
 * The words a memo's bytes spell, or null where the memo is to be shown as hex: where the
 * bytes are not text, and where the text holds anything a reader would not see. Shown as
 * words, a memo shows all there is of it. A line feed is a new line and nothing more: it
 * is the one such character that may be there. The site reads a memo by this too, so the
 * two never tell it differently.
 */
export function memoWords(bytes) {
  let words;
  try {
    // ignoreBOM keeps a byte-order mark at the start in the words, where the test below finds it: left to itself the decoder drops it unseen.
    words = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null; // not text
  }
  return UNSEEN.test(words.replaceAll('\n', '')) ? null : words;
}

/**
 * How many bytes at the end of `bytes` are the start of a character that is not all
 * there: 0 to 3. A list gives the start of a long memo, and the cut can fall inside a
 * character. Bytes that could never start one are not counted: they are not text.
 */
export function cutCharacter(bytes) {
  for (let back = 1; back <= Math.min(3, bytes.length); back++) {
    const byte = bytes[bytes.length - back];
    if ((byte & 0xc0) === 0x80) continue; // a byte from inside a character: look for the one that starts it
    const needs = byte >= 0xf0 && byte <= 0xf4 ? 4 : byte >= 0xe0 && byte <= 0xef ? 3 : byte >= 0xc2 && byte <= 0xdf ? 2 : 1;
    return needs > back ? back : 0;
  }
  return 0;
}

/**
 * A memo for a person to read before signing: its words in quotes if its bytes read as
 * words (see memoWords), otherwise its hex, and its length. All of it, however long it is:
 * a memo is signed like everything else, so none of it goes unshown.
 */
export function memoShown(memo) {
  const bytes = fromHex(memo);
  const words = memoWords(bytes);
  return { text: words === null ? memo : `"${words}"`, length: `${full(bytes.length)} ${bytes.length === 1 ? 'byte' : 'bytes'}` };
}

/** EH per stash. Keep small prices visible, and mark a price whose digits were cut. */
function price(raise, mint) {
  if (mint === 0n) return '?';
  const places = 12 + Math.max(0, mint.toString().length - raise.toString().length);
  const scale = 10n ** BigInt(places);
  const scaled = (raise * scale) / mint;
  const fraction = (scaled % scale).toString().padStart(places, '0').replace(/0+$/, '');
  const approx = (raise * scale) % mint === 0n ? '' : '≈';
  return `${approx}${scaled / scale}${fraction ? `.${fraction}` : ''}`;
}

/**
 * What a request does, in words: `does` is one line per thing the transaction does,
 * `facts` the rest as [label, value], and `memo` the memo, whole, or null for none.
 * Everything here comes from the fields that get signed, and every field that gets signed
 * is here.
 *
 * The lines are the signer's own words around numbers and addresses it has checked. A
 * memo is the one part its sender words freely, so it never stands in a line: put there,
 * it could close its own quote and go on as a line the signer never wrote. It is shown
 * apart, in a box of its own, where whatever it says is plainly the memo.
 */
export function describeRequest(request) {
  const { tx } = request;
  const does = [];
  // The two markets by the names people read (the transaction itself names its market by a number).
  const market = (auction) => (auction === 'mint' ? 'pass' : 'fail');
  if (tx.type === 'transfer') does.push(`Send ${exa(tx.amount)} EH to ${tx.to}`);
  else if (tx.type === 'buyback') does.push(`Pay ${exa(tx.amount)} EH into the buyback`);
  else if (tx.type === 'setmemo') {
    if (tx.memo) does.push('Set your public account memo. Each stored byte costs rent every block.');
    else does.push('Clear your public account memo. Earlier versions remain in transaction history.');
  } else if (tx.type === 'propose') {
    does.push(`If the proposal passes, raise ${exa(tx.raise)} EH by minting ${exa(tx.mint)} extra stash at ${price(tx.raise, tx.mint)} EH per stash`);
    for (const p of tx.payments) does.push(`If it passes, pay ${exa(p.amount)} EH to ${p.to}`);
    if (tx.burn > 0n) does.push(`If it passes, burn ${exa(tx.burn)} EH`);
    for (const s of tx.steps) does.push(s.direction === 'up' ? `If it passes, raise the ${PARAMETER[s.param]} by half` : `If it passes, halve the ${PARAMETER[s.param]}`);
    does.push(`Back it with ${exa(tx.backing)} EH`);
  } else if (tx.type === 'back') does.push(`Back proposal ${tx.proposal} with ${exa(tx.amount)} EH`);
  else {
    const { raise, mint } = request.terms;
    const value = tx.stash * raise;
    const bid = tx.type === 'bid';
    if (bid) does.push(`Bid for ${exa(tx.stash)} stash in the ${market(tx.auction)} market of proposal ${tx.proposal}`);
    else does.push(`Offer ${exa(tx.stash)} stash for sale in the ${market(tx.auction)} market of proposal ${tx.proposal}`);
    does.push(`Price ${price(raise, mint)} EH per stash (${exa(raise)} EH for ${exa(mint)} stash)`);
    // The ledger combines orders per address in each market before rounding.
    if (bid) does.push(`If filled in full, pay up to ${exa((value + mint - 1n) / mint)} EH before fees`);
    else does.push(`If filled in full, receive at least ${exa(value / mint)} EH before fees`);
    does.push('The two markets share collateral. Existing orders can reduce the extra amount locked.');
  }
  let memo = null;
  if (tx.memo) {
    const { text, length } = memoShown(tx.memo);
    memo = text;
    does.push(tx.type === 'setmemo' ? `New account memo (${length})` : `Attach the memo below (${length})`);
  }
  const facts = [
    ['Fee', `${exa(tx.fee)} EH`],
    ['From', request.from],
    ['Transaction number', String(tx.nonce)],
    // Two things a transaction states so that it counts once and for one thing only: which
    // life of its account it is from, and for a proposal, the transaction that entered it.
    ['Account created in block', String(tx.born)],
  ];
  if (tx.key) facts.push(['Proposal entered by', tx.key]);
  facts.push(['Chain', request.chain]);
  return { does, memo, facts };
}

/**
 * The signed transaction as hex, if it is the one `request` asks for: the same fields,
 * from the same address. An answer to some other request is refused, so that what a page
 * goes on to say about the transaction it sent is true of it.
 */
export function readAnswer(text, request) {
  const hex = readSigned(text);
  const { from, tx, chain } = readRequest(request);
  const fields = { ...tx };
  if (fields.type === 'transfer') fields.to = decodeAddress(fields.to);
  if (fields.type === 'propose') fields.payments = fields.payments.map((p) => ({ to: decodeAddress(p.to), amount: p.amount }));
  const sender = senderOf(fields, hex, chain);
  if (sender === null || encodeAddress(sender) !== from) throw new Error('that signed transaction is not the one this request asks for');
  return hex;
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
  if (hex.length % 2 || !/^[0-9a-f]+$/.test(hex)) throw new Error(`that is not a signed transaction: one starts with ${SIGNED}`);
  return hex;
}

function checkFileSize(size) {
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error('The selected file is empty.');
  if (size > MAX_TEXT) throw new Error(TOO_LARGE);
}

function checkFileKind(text, kind) {
  if (kind === 'curve-request' && text.startsWith('hashstash:curve:')) return;
  if (kind === 'curve-signed' && text.startsWith('hashstash:curve-signed:')) return;
  if (kind === 'request' && (text.startsWith(REQUEST) || text.startsWith(ORDER))) return;
  if (kind === 'signed' && text.startsWith(SIGNED)) return;
  throw new Error(kind === 'request' || kind === 'curve-request' ? 'Choose the request file saved by the site.' : 'Choose the signed reply saved by the wallet.');
}

/** Check the envelope here. Both pages then use the same checks as for pasted text. */
export async function readHandoffFile(file, kind) {
  checkFileSize(file.size);
  async function read(part) {
    try {
      return (await part.text()).trim();
    } catch {
      throw new Error('Could not read the file. Choose it again or paste the text.');
    }
  }
  // Reject unrelated files before reading their entire contents into memory.
  if (file.size > 1024) checkFileKind(await read(file.slice(0, 1024)), kind);
  const text = await read(file);
  checkFileKind(text, kind);
  return text;
}

/** Only the request or the signed reply belongs in a download. */
export function saveHandoffFile(text, kind) {
  checkFileSize(text.length);
  checkFileKind(text, kind);
  try {
    const link = document.createElement('a');
    link.download = `hashstash-${kind}.txt`;
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    try {
      link.href = url;
      link.click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
  } catch {
    throw new Error('Could not save the file. Use Copy to transfer the text.');
  }
}
