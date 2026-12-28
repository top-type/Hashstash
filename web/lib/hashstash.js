// hashstash for a web page: make keys, show addresses and sign transactions with nothing
// but this file. It gives byte for byte what the node's own code gives (src/keys.js,
// src/bech32.js, src/tx.js, src/util.js); test/web.test.js holds the two side by side.
//
// A page served over plain http is not given the browser's crypto.subtle, so SHA-256,
// SHAKE256 and Ed448 are written out here. The one thing asked of the platform is
// random numbers for a new seed. The same file runs in Node.
//
// Bytes are Uint8Array. Account ids, proposal keys, transaction ids and signed
// transactions are hex strings, as the node's API reads and writes them.
//
// Sending, the way src/cli.js does it:
//   const key = keyFromSeed(seedHex);
//   const status = await (await fetch('/status')).json();
//   const account = await (await fetch(`/account/${encodeAddress(key.id)}`)).json();
//   // account.exists is false, and account.born is null, for an address that holds nothing
//   const fields = { type: 'transfer', to: decodeAddress(address), amount: parseAmount('1.5'), // 1.5 EH
//     nonce: account.nextNonce, born: account.born };
//   // a transaction pays for its length: at least so much for each of its bytes
//   const hex = signTx({ ...fields, fee: BigInt(status.minimums.feePerByte) * BigInt(txSize(fields)) }, key, status.chainId);
//   await fetch('/tx', { method: 'POST', body: JSON.stringify({ hex }) }); // answers { id }, which is txId(hex)

const MAX_U128 = (1n << 128n) - 1n;

// --- Bytes and hex.

function needBytes(value) {
  if (!(value instanceof Uint8Array)) throw new TypeError('expected bytes (a Uint8Array)');
  return value;
}

function concat(...parts) {
  return joinBytes(parts);
}

// A proposal can contain more payment fields than a JS call can take arguments.
function joinBytes(parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + needBytes(part).length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'));

export function toHex(bytes) {
  needBytes(bytes);
  // Avoid retaining one string fragment per byte of a large transaction.
  if (bytes.length < 1024) {
    let text = '';
    for (let i = 0; i < bytes.length; i++) text += HEX[bytes[i]];
    return text;
  }
  const chunks = [];
  for (let at = 0; at < bytes.length; at += 8192) {
    chunks.push(Array.from(bytes.subarray(at, at + 8192), (byte) => HEX[byte]).join(''));
  }
  return chunks.join('');
}

export function fromHex(text, bytes) {
  if (typeof text !== 'string' || text.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(text)) {
    throw new Error('invalid hex string');
  }
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(text.slice(2 * i, 2 * i + 2), 16);
  if (bytes !== undefined && out.length !== bytes) {
    throw new Error(`expected ${bytes} bytes of hex, got ${out.length}`);
  }
  return out;
}

/** Interprets bytes as a little-endian unsigned integer. */
function leToBigInt(bytes) {
  return bytes.length === 0 ? 0n : BigInt(`0x${toHex(new Uint8Array(bytes).reverse())}`);
}

/** Encodes an unsigned integer as exactly `size` little-endian bytes. */
function bigIntToLE(value, size) {
  if (typeof value !== 'bigint' || value < 0n) throw new RangeError('expected a non-negative integer');
  const hex = value.toString(16);
  if (hex.length > size * 2) throw new RangeError(`value does not fit in ${size} bytes`);
  return fromHex(hex.padStart(size * 2, '0')).reverse();
}

// --- SHA-256.
//
// Its constants are the first 32 bits after the point of the square roots (the starting
// state) and the cube roots (one per round) of the first primes. They are worked out
// here, exactly, which keeps 72 long numbers that nobody can check by eye out of this file.

/** Largest whole number whose k-th power is at most n: Newton's method, coming down from above. */
function wholeRoot(n, k) {
  let x = 1n << BigInt(Math.ceil(n.toString(2).length / Number(k)));
  for (;;) {
    const next = ((k - 1n) * x + n / x ** (k - 1n)) / k;
    if (next >= x) return x;
    x = next;
  }
}

const PRIMES = [];
for (let n = 2; PRIMES.length < 64; n++) if (PRIMES.every((p) => n % p !== 0)) PRIMES.push(n);

const rootBits = (n, k) => wholeRoot(BigInt(n) << (64n * k), k) & 0xffffffffffffffffn;
const highHalves = (words) => Int32Array.from(words, (word) => Number(word >> 32n));
const START = PRIMES.slice(0, 8).map((p) => rootBits(p, 2n));
const ROUND = PRIMES.map((p) => rootBits(p, 3n));
const START_HIGH = highHalves(START);
const ROUND_HIGH = highHalves(ROUND);

/** A copy of the message with the padding the hash adds: a 1 bit, zeros, then the length in bits. */
function padded(bytes, blockSize) {
  needBytes(bytes);
  const out = new Uint8Array(Math.ceil((bytes.length + 1 + blockSize / 8) / blockSize) * blockSize);
  out.set(bytes);
  out[bytes.length] = 0x80;
  const view = new DataView(out.buffer);
  // The length in bits takes 64 bits: its high half is bytes / 2^29, and setUint32 keeps the low half of bytes * 8.
  view.setUint32(out.length - 8, Math.floor(bytes.length / 0x20000000));
  view.setUint32(out.length - 4, bytes.length * 8);
  return view;
}

const rotate = (x, n) => (x >>> n) | (x << (32 - n));

/** Single SHA-256. */
export function sha256(bytes) {
  const data = padded(bytes, 64);
  const state = Int32Array.from(START_HIGH);
  const w = new Int32Array(64);
  for (let offset = 0; offset < data.byteLength; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = data.getInt32(offset + 4 * i);
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15];
      const y = w[i - 2];
      w[i] = w[i - 16] + (rotate(x, 7) ^ rotate(x, 18) ^ (x >>> 3)) + w[i - 7] + (rotate(y, 17) ^ rotate(y, 19) ^ (y >>> 10));
    }
    let [a, b, c, d, e, f, g, h] = state;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + ((e & f) ^ (~e & g)) + ROUND_HIGH[i] + w[i]) | 0;
      const t2 = ((rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    [a, b, c, d, e, f, g, h].forEach((word, i) => {
      state[i] += word;
    });
  }
  const out = new DataView(new ArrayBuffer(32));
  state.forEach((word, i) => out.setInt32(4 * i, word));
  return new Uint8Array(out.buffer);
}

/** Double SHA-256: the hash Bitcoin uses for block headers and transaction ids. */
export function sha256d(bytes) {
  return sha256(sha256(bytes));
}

// --- SHAKE256 (FIPS 202).
//
// The state is 25 words of 64 bits. How far each word is turned, and the constant each of
// the 24 rounds adds, are worked out here the way the standard defines them, which keeps
// two more tables nobody can check by eye out of this file.

const WORD = (1n << 64n) - 1n;
const TURNS = new Array(25).fill(0n);
const ROUNDS = [];
{
  let x = 1;
  let y = 0;
  for (let t = 0; t < 24; t++) {
    TURNS[x + 5 * y] = BigInt((((t + 1) * (t + 2)) / 2) % 64);
    [x, y] = [y, (2 * x + 3 * y) % 5];
  }
  let register = 1;
  for (let round = 0; round < 24; round++) {
    let constant = 0n;
    for (let j = 0; j < 7; j++) {
      register = ((register << 1) ^ ((register >> 7) * 0x71)) % 256;
      if (register & 2) constant ^= 1n << ((1n << BigInt(j)) - 1n);
    }
    ROUNDS.push(constant);
  }
}
const turn = (word, by) => (by === 0n ? word : ((word << by) | (word >> (64n - by))) & WORD);

/** Keccak-f[1600]: stirs the 25 words in place. A word's place is x + 5y. */
function stir(a) {
  const column = new Array(5);
  const moved = new Array(25);
  for (let round = 0; round < 24; round++) {
    for (let x = 0; x < 5; x++) column[x] = a[x] ^ a[x + 5] ^ a[x + 10] ^ a[x + 15] ^ a[x + 20];
    for (let x = 0; x < 5; x++) {
      const mix = column[(x + 4) % 5] ^ turn(column[(x + 1) % 5], 1n);
      for (let y = 0; y < 25; y += 5) a[x + y] ^= mix;
    }
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) moved[y + 5 * ((2 * x + 3 * y) % 5)] = turn(a[x + 5 * y], TURNS[x + 5 * y]);
    for (let y = 0; y < 25; y += 5) for (let x = 0; x < 5; x++) a[x + y] = moved[x + y] ^ (~moved[((x + 1) % 5) + y] & WORD & moved[((x + 2) % 5) + y]);
    a[0] ^= ROUNDS[round];
  }
}

/** SHAKE256 of `bytes`: `length` bytes of it. */
export function shake256(bytes, length) {
  needBytes(bytes);
  const rate = 136; // bytes taken in, and given out, between two stirrings
  const state = new Array(25).fill(0n);
  const block = new Uint8Array(rate);
  const takeIn = () => {
    for (let i = 0; i < rate / 8; i++) state[i] ^= leToBigInt(block.subarray(8 * i, 8 * i + 8));
    stir(state);
  };
  let at = 0;
  for (; at + rate <= bytes.length; at += rate) {
    block.set(bytes.subarray(at, at + rate));
    takeIn();
  }
  block.fill(0);
  block.set(bytes.subarray(at));
  block[bytes.length - at] ^= 0x1f; // where the message ends, and that this is SHAKE
  block[rate - 1] ^= 0x80;
  takeIn();
  const out = new Uint8Array(length);
  for (let done = 0; done < length; ) {
    const part = concat(...state.slice(0, rate / 8).map((word) => bigIntToLE(word, 8)));
    const take = Math.min(rate, length - done);
    out.set(part.subarray(0, take), done);
    done += take;
    if (done < length) stir(state);
  }
  return out;
}

// --- Ed448 (RFC 8032, section 5.2), on whole numbers.

/** How many bytes a key seed, a public key and a signature take. */
export const SEED_BYTES = 57;
export const PUBLIC_KEY_BYTES = 57;
export const SIGNATURE_BYTES = 114;

const P = 2n ** 448n - 2n ** 224n - 1n; // the field the curve's coordinates live in
const L = 2n ** 446n - 13818066809895115352007386748515426880336692474882178609894547503885n; // how many points the base point generates
const D = P - 39081n; // the curve is x^2 + y^2 = 1 + D x^2 y^2, with D = -39081

function mod(x, m = P) {
  const r = x % m;
  return r < 0n ? r + m : r;
}

/** base^exponent in the field. */
function pow(base, exponent) {
  let result = 1n;
  let square = mod(base);
  for (let e = exponent; e > 0n; e >>= 1n) {
    if (e & 1n) result = (result * square) % P;
    square = (square * square) % P;
  }
  return result;
}

const invert = (x) => pow(x, P - 2n);

// A point is [X, Y, Z] with x = X/Z and y = Y/Z, so that adding needs no division. This
// one formula (RFC 8032, section 5.2.4) adds any two points of the curve, a point to
// itself included.
function add(p, q) {
  const a = mod(p[2] * q[2]);
  const b = mod(a * a);
  const c = mod(p[0] * q[0]);
  const d = mod(p[1] * q[1]);
  const e = mod(D * c * d);
  const f = b - e;
  const g = b + e;
  const h = (p[0] + p[1]) * (q[0] + q[1]);
  return [mod(a * f * (h - c - d)), mod(a * g * (d - c)), mod(f * g)];
}

const NOTHING = [0n, 1n, 1n]; // the point that adds nothing

function multiply(scalar, point) {
  let sum = NOTHING;
  let doubled = point;
  for (let s = scalar; s > 0n; s >>= 1n) {
    if (s & 1n) sum = add(sum, doubled);
    doubled = add(doubled, doubled);
  }
  return sum;
}

const negate = (point) => [mod(-point[0]), point[1], point[2]];
/** True for a point that comes to nothing when taken 4 times: one of the curve's four points of small order. */
const smallOrder = (point) => {
  const fourfold = multiply(4n, point);
  return fourfold[0] === 0n && fourfold[1] === fourfold[2];
};

/** The x for a y, or null if the curve has no point there. `odd` (0n or 1n) picks one of the two. */
function recoverX(y, odd) {
  const xx = mod((y * y - 1n) * invert(D * y * y - 1n));
  let x = pow(xx, (P + 1n) / 4n);
  if (mod(x * x - xx) !== 0n) return null;
  if (x === 0n && odd === 1n) return null;
  if ((x & 1n) !== odd) x = mod(-x);
  return x;
}

const BASE = [
  224580040295924300187604334099896036246789641632564134246125461686950415467406032909029192869357953282578032075146446173674602635247710n,
  298819210078481492676017930443930673437544040154080242095928241372331506189835876003536878655418784733982303233503462500531545062832660n,
  1n,
];

/** A point as 57 bytes: y in the first 56, and in the top bit of the last whether x is odd. */
function compress(point) {
  const zInverse = invert(point[2]);
  const x = mod(point[0] * zInverse);
  const y = mod(point[1] * zInverse);
  const out = bigIntToLE(y, 57);
  out[56] |= Number(x & 1n) << 7;
  return out;
}

// The point 57 bytes stand for, or null. Only the one way of writing a point is read: y
// below P, and nothing but the sign of x in the last byte. The node asks the same before
// it hands a signature to OpenSSL (src/keys.js).
function decompress(bytes) {
  if (bytes.length !== 57 || (bytes[56] & 0x7f) !== 0) return null;
  const y = leToBigInt(bytes.subarray(0, 56));
  if (y >= P) return null;
  const x = recoverX(y, BigInt(bytes[56] >> 7));
  return x === null ? null : [x, y, 1n];
}

/** The secret number and the nonce prefix a seed stands for. */
function expandSeed(seed) {
  if (!(seed instanceof Uint8Array) || seed.length !== SEED_BYTES) throw new Error(`a key seed is ${SEED_BYTES} bytes`);
  const hash = shake256(seed, 114);
  const half = hash.slice(0, 57);
  half[0] &= 0xfc;
  half[55] |= 0x80;
  half[56] = 0;
  return { secret: leToBigInt(half), prefix: hash.subarray(57) };
}

const DOMAIN = Uint8Array.from([...'SigEd448'].map((c) => c.charCodeAt(0)).concat(0, 0)); // plain Ed448, with no context
const hashToScalar = (...parts) => mod(leToBigInt(shake256(concat(DOMAIN, ...parts), 114)), L);

export function generateSeed() {
  const source = globalThis.crypto;
  if (!source || typeof source.getRandomValues !== 'function') {
    throw new Error('no crypto.getRandomValues here, so no safe way to make a new seed');
  }
  return source.getRandomValues(new Uint8Array(SEED_BYTES));
}

/** `seed` is 57 bytes, or the same as 114 hex characters. `id` is the account id in hex. */
export function keyFromSeed(seed) {
  const bytes = typeof seed === 'string' ? fromHex(seed, SEED_BYTES) : seed;
  const publicKey = compress(multiply(expandSeed(bytes).secret, BASE));
  return { seed: new Uint8Array(bytes), publicKey, id: toHex(sha256(publicKey).subarray(0, 20)) };
}

/**
 * Signs with the seed alone. The public key that goes into the signature is worked out
 * from the seed again and `key.publicKey` is not read: signing one message under two
 * different public keys gives the secret away.
 */
export function sign(key, message) {
  needBytes(message);
  const { secret, prefix } = expandSeed(key.seed);
  const publicKey = compress(multiply(secret, BASE));
  const r = hashToScalar(prefix, message);
  const R = compress(multiply(r, BASE));
  const k = hashToScalar(R, publicKey, message);
  return concat(R, bigIntToLE(mod(r + k * secret, L), 57));
}

/**
 * True only for a signature the node takes too. Like the node, this reads a public key
 * and an R in their one spelling only, turns down either if it is of small order, asks
 * for an s below the order of the group, and then that s*B - k*A - R comes to nothing
 * once it is taken 4 times, which is how OpenSSL checks Ed448. Anything malformed is
 * simply not valid.
 */
export function verify(publicKey, message, signature) {
  if (![publicKey, message, signature].every((value) => value instanceof Uint8Array)) return false;
  if (publicKey.length !== PUBLIC_KEY_BYTES || signature.length !== SIGNATURE_BYTES) return false;
  const A = decompress(publicKey);
  const R = decompress(signature.subarray(0, 57));
  const s = leToBigInt(signature.subarray(57));
  if (A === null || R === null || smallOrder(A) || smallOrder(R) || s >= L) return false;
  const k = hashToScalar(signature.subarray(0, 57), publicKey, message);
  return smallOrder(add(add(multiply(s, BASE), multiply(k, negate(A))), negate(R)));
}

// --- Addresses: bech32 (BIP 173), so that typos are caught by a checksum.

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values) {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GENERATOR[i];
  }
  return chk >>> 0;
}

function hrpExpand(hrp) {
  const out = [];
  for (const c of hrp) out.push(c.charCodeAt(0) >>> 5);
  out.push(0);
  for (const c of hrp) out.push(c.charCodeAt(0) & 31);
  return out;
}

/** Regroups bits, e.g. bytes (8) to bech32 words (5) and back. */
function convertBits(data, from, to, pad) {
  let acc = 0;
  let bits = 0;
  const out = [];
  const maxv = (1 << to) - 1;
  for (const value of data) {
    if (value < 0 || value >> from) throw new Error('invalid data for bit conversion');
    acc = (acc << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & maxv);
    }
    acc &= (1 << bits) - 1;
  }
  if (pad) {
    if (bits > 0) out.push((acc << (to - bits)) & maxv);
  } else if (bits >= from || (acc << (to - bits)) & maxv) {
    throw new Error('invalid padding');
  }
  return out;
}

function bech32Encode(hrp, words) {
  const check = polymod([...hrpExpand(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = [];
  for (let i = 0; i < 6; i++) checksum.push((check >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...checksum].map((w) => CHARSET[w]).join('')}`;
}

function bech32Decode(input) {
  let text = String(input);
  // Plain characters only. Some others turn into letters when lower-cased (the Kelvin sign into k).
  if (!/^[\x21-\x7e]*$/.test(text)) throw new Error('address has a character that is not a plain letter or digit');
  if (text !== text.toLowerCase() && text !== text.toUpperCase()) throw new Error('address mixes upper and lower case');
  text = text.toLowerCase();
  const pos = text.lastIndexOf('1');
  if (pos < 1 || pos + 7 > text.length || text.length > 90) throw new Error('malformed address');
  const hrp = text.slice(0, pos);
  const words = [];
  for (const c of text.slice(pos + 1)) {
    const v = CHARSET.indexOf(c);
    if (v === -1) throw new Error('address contains an invalid character');
    words.push(v);
  }
  if (polymod([...hrpExpand(hrp), ...words]) !== 1) throw new Error('address checksum does not match');
  return { hrp, words: words.slice(0, -6) };
}

/** `id` is an account id: 40 hex characters, or the 20 bytes themselves. */
export function encodeAddress(id, hrp = 'hash') {
  const bytes = typeof id === 'string' ? fromHex(id, 20) : id;
  if (!(bytes instanceof Uint8Array) || bytes.length !== 20) throw new Error('an account id is 20 bytes');
  return bech32Encode(hrp, convertBits(bytes, 8, 5, true));
}

/** Returns the account id in hex, or throws if the address is malformed or belongs to some other chain. */
export function decodeAddress(text, hrp = 'hash') {
  const { hrp: found, words } = bech32Decode(text);
  if (found !== hrp) throw new Error(`not an address of this chain (expected the "${hrp}1" prefix)`);
  const bytes = convertBits(words, 5, 8, false);
  if (bytes.length !== 20) throw new Error('address has the wrong length');
  return toHex(Uint8Array.from(bytes));
}

// --- Transactions: the byte layout of src/tx.js.

const AUCTIONS = ['mint', 'nonmint'];
const STEP_PARAMS = ['rent', 'fee', 'backing', 'lead', 'window', 'miners', 'stash', 'blocktime', 'blocksize', 'candidates'];
const STEP_DIRECTIONS = ['halve', 'up']; // halve it, or raise it by half
const TYPE_CODES = { transfer: 1, propose: 2, bid: 3, offer: 4, back: 5, buyback: 6, setmemo: 7, swap: 8 };
// A curve proposal always carries its own type byte, even with no policy changes.
const CURVE_PROPOSE = 9;
const SWAP_SIDES = ['buy', 'sell'];
const SWAP_MARKETS = ['spot', 'both', 'pass', 'fail'];
// This library must remain standalone. Keep wire positions in sync with
// curve-policy.js. The wire tests cross-check every field with the node.
const POLICY_FIELDS = ['ratio', 'adjustment', 'premium', 'halfLife', 'reverseHalfLife', 'storage', 'fee',
  'backing', 'lead', 'window', 'miners', 'blocktime', 'blocksize', 'candidates'];
const SIGNING_DOMAIN = Uint8Array.from('hashstash-tx:', (c) => c.charCodeAt(0));

/** Append-only binary writer. */
class Writer {
  constructor() {
    this.parts = [];
  }
  u8(v) {
    if (!Number.isInteger(v) || v < 0 || v > 0xff) throw new RangeError('u8 out of range');
    this.parts.push(Uint8Array.of(v));
    return this;
  }
  u32(v) {
    if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) throw new RangeError('u32 out of range');
    this.parts.push(bigIntToLE(BigInt(v), 4));
    return this;
  }
  u64(v) {
    if (!Number.isSafeInteger(v) || v < 0) throw new RangeError('u64 out of range');
    this.parts.push(bigIntToLE(BigInt(v), 8));
    return this;
  }
  /** An amount. The node's API writes amounts as strings of digits, so those are taken as they come. */
  u128(v) {
    this.parts.push(bigIntToLE(typeof v === 'string' && /^\d+$/.test(v) ? BigInt(v) : v, 16));
    return this;
  }
  bytes(b) {
    this.parts.push(b);
    return this;
  }
  /** Bitcoin's CompactSize integer. */
  varint(n) {
    if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('varint out of range');
    if (n < 0xfd) return this.u8(n);
    if (n <= 0xffff) return this.u8(0xfd).bytes(bigIntToLE(BigInt(n), 2));
    if (n <= 0xffffffff) return this.u8(0xfe).bytes(bigIntToLE(BigInt(n), 4));
    return this.u8(0xff).bytes(bigIntToLE(BigInt(n), 8));
  }
  varbytes(b) {
    return this.varint(b.length).bytes(b);
  }
  done() {
    return joinBytes(this.parts);
  }
}

/** A memo as the bytes a transaction carries: none for no memo, otherwise what its hex says. */
function memoBytes(memo) {
  if (memo === undefined || memo === null) return new Uint8Array(0);
  if (typeof memo !== 'string' || memo.length % 2 !== 0 || !/^[0-9a-f]*$/.test(memo)) throw new Error('a memo is written in hex: two characters, 0-9 or a-f, for every byte');
  return fromHex(memo);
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
    const value = policy[key];
    if (key === 'storage' || key === 'fee') {
      if (typeof value !== 'bigint') throw new Error('invalid curve amount');
      if (key === 'fee' && value * 283n > MAX_U128) throw new Error('fee exceeds the governance trade range');
      w.u128(value);
    } else {
      const min = { premium: 0, reverseHalfLife: 0, backing: 0, lead: 0, miners: 0, blocksize: 686 }[key] ?? 1;
      const max = { ratio: 999999, miners: 1000000, blocktime: 8191 }[key] ?? 0xffffffff;
      if (!Number.isInteger(value) || value < min || value > max) throw new Error('invalid curve policy value');
      w.u32(value);
    }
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
  if (!(tx.publicKey instanceof Uint8Array) || tx.publicKey.length !== PUBLIC_KEY_BYTES) throw new Error(`public key must be ${PUBLIC_KEY_BYTES} bytes`);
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
    if (curve) {
      const total = tx.payments.reduce((sum, p) => sum + BigInt(p.amount), BigInt(tx.burn));
      if (total > MAX_U128) throw new Error('proposal total exceeds the amount range');
      if (tx.raise !== undefined && BigInt(tx.raise) !== total) throw new Error('payments plus burn must add up to exactly the raise');
    } else w.u128(tx.raise).u128(tx.mint);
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
  // For setmemo this is the entire payload. Zero bytes clears the sender's account memo.
  return w.varbytes(memoBytes(tx.memo)).done();
}

/**
 * How many bytes the signed transaction with these fields takes. The fee is counted on
 * this. It does not depend on the fee itself, nor on the nonce or the account's birth
 * block: each of those takes the same room whatever it is, so they can be left out here.
 */
export function txSize(fields) {
  return encodeUnsigned({ fee: 0n, nonce: 0, born: 0, ...fields, publicKey: new Uint8Array(PUBLIC_KEY_BYTES) }).length + SIGNATURE_BYTES;
}

function signingMessage(chainId, unsigned) {
  // The API shows the chain id byte-reversed, as it shows block hashes. What is signed is the hash itself.
  return concat(SIGNING_DOMAIN, fromHex(chainId, 32).reverse(), unsigned);
}

/**
 * Builds and signs a transaction, and returns it as hex, ready for POST /tx. `fields` are
 * those of src/tx.js: addresses go in as account ids (see decodeAddress), amounts as
 * BigInt or strings of digits. `chainId` is the 64 hex characters GET /status gives.
 */
export function signTx(fields, key, chainId) {
  const unsigned = encodeUnsigned({ ...fields, publicKey: key.publicKey });
  return toHex(concat(unsigned, sign(key, signingMessage(chainId, unsigned))));
}

/** The id the node knows a signed transaction by. Unlike a block hash it is not shown reversed. */
export function txId(signedHex) {
  return toHex(sha256d(fromHex(signedHex)));
}

/**
 * The account id a signed transaction is from, if it states exactly these fields, and
 * null if it states anything else. With a chain id, also require a valid signature for it.
 */
export function senderOf(fields, signedHex, chainId) {
  const signed = fromHex(signedHex);
  if (signed.length < 1 + PUBLIC_KEY_BYTES + SIGNATURE_BYTES) return null;
  const publicKey = signed.slice(1, 1 + PUBLIC_KEY_BYTES);
  const unsigned = encodeUnsigned({ ...fields, publicKey });
  if (unsigned.length + SIGNATURE_BYTES !== signed.length) return null;
  for (let i = 0; i < unsigned.length; i++) if (unsigned[i] !== signed[i]) return null;
  if (chainId !== undefined && !verify(publicKey, signingMessage(chainId, unsigned), signed.subarray(unsigned.length))) return null;
  return toHex(sha256(publicKey).subarray(0, 20));
}

/**
 * Read the price from the signed proposal an order names. The order commits to its
 * transaction id, so the page cannot supply a different price for the same order.
 * This checks the transaction itself. Only the node knows if its markets are open.
 */
export function proposalTerms(signedHex, key, chainId) {
  if (typeof signedHex !== 'string' || !signedHex) throw new Error('this order needs the signed proposal. Get a new request from the site');
  if (signedHex.length % 2 || !/^[0-9a-f]+$/.test(signedHex)) throw new Error('invalid signed proposal hex');
  const signed = fromHex(signedHex);
  if (toHex(sha256d(signed)) !== key) throw new Error('the signed proposal does not match the proposal key in this order');
  if (signed[0] !== TYPE_CODES.propose) throw new Error('the transaction named by this order is not a proposal');
  const unsigned = signed.subarray(0, -SIGNATURE_BYTES);
  let at = 1;
  const take = (n) => {
    if (at + n > unsigned.length) throw new Error('the signed proposal is cut short');
    const part = unsigned.subarray(at, at + n);
    at += n;
    return part;
  };
  const amount = () => leToBigInt(take(16));
  const byte = () => take(1)[0];
  // Canonical CompactSize. The entire block has a four-byte length on the wire,
  // so an eight-byte count either is noncanonical or cannot fit.
  const compactSize = (field) => {
    const code = byte();
    if (code < 0xfd) return code;
    if (code === 0xff) throw new Error(`invalid proposal ${field}`);
    const n = Number(leToBigInt(take(code === 0xfd ? 2 : 4)));
    if (n < (code === 0xfd ? 0xfd : 0x10000)) throw new Error(`invalid proposal ${field}`);
    return n;
  };
  const publicKey = take(PUBLIC_KEY_BYTES);
  const nonce = leToBigInt(take(8));
  const born = leToBigInt(take(8));
  if (nonce > Number.MAX_SAFE_INTEGER || born > Number.MAX_SAFE_INTEGER) throw new Error('invalid proposal account counters');
  take(16); // fee
  const raise = amount();
  const mint = amount();
  let total = amount(); // burn
  const backing = amount();
  if (!raise || !mint || !backing) throw new Error('the proposal needs a positive raise, mint and backing');

  // Check the whole layout from src/tx.js, including the instruction and memo boundary.
  const payments = compactSize('payment count');
  // Each payment takes 36 bytes. The step count and memo length still have to fit.
  if (payments * 36 + 2 > unsigned.length - at) throw new Error('the signed proposal is cut short at its payment list');
  for (let i = 0; i < payments; i++) {
    take(20); // recipient
    const payment = amount();
    if (!payment) throw new Error('a proposal payment must be positive');
    total += payment;
  }
  if (total !== raise) throw new Error('proposal payments and burn do not match the raise');
  const steps = byte();
  const seen = new Set();
  for (let i = 0; i < steps; i++) {
    const param = byte();
    const direction = byte();
    if (param >= STEP_PARAMS.length || direction >= STEP_DIRECTIONS.length || seen.has(param)) throw new Error('invalid proposal step');
    seen.add(param);
  }
  const n = compactSize('memo length');
  if (n !== unsigned.length - at) throw new Error('invalid proposal memo length');
  if (!verify(publicKey, signingMessage(chainId, unsigned), signed.subarray(unsigned.length))) throw new Error('the proposal signature is invalid for this chain');
  return { raise, mint };
}

// --- Amounts.

// The chain counts in single hashes, and so does everything a program reads: a
// transaction, the API, a proof. People read and type amounts in exahashes. One exahash
// (EH) is 10^18 hashes, the unit hashrate is counted in: a rig doing 100 TH/s for a day
// has done 8.64 EH, and earns as much. Stash is written at the same scale and has no
// prefix: one stash is 10^18 of what the chain counts.

/** Decimal places of an amount in exahashes. The last one is a single hash. */
const EXA_PLACES = 18;

/**
 * Reads an amount written in exahashes ("1.5", "0.006", ".5") and returns it in single
 * hashes. Eighteen decimal places reach a single hash, and no amount is finer than that.
 */
export function parseAmount(text) {
  // Digits and one point, nothing else. A comma is refused and not guessed at: read as
  // setting thousands apart, the comma of "0,006" would turn six thousandths into six.
  const m = /^(?:(\d+)(?:\.(\d*))?|\.(\d+))$/.exec(String(text).trim());
  if (!m) throw new Error(`invalid amount: ${text}`);
  const fraction = m[2] ?? m[3] ?? '';
  if (fraction.length > EXA_PLACES) throw new Error(`an amount has at most ${EXA_PLACES} decimal places: ${text}`);
  const value = BigInt((m[1] ?? '0') + fraction.padEnd(EXA_PLACES, '0'));
  if (value > MAX_U128) throw new Error(`amount too large: ${text}`);
  return value;
}

/** An amount of single hashes written in exahashes, to the last hash: 1500000000000000000 -> "1.5". */
export function exa(value) {
  const n = BigInt(value);
  const digits = (n < 0n ? -n : n).toString().padStart(EXA_PLACES + 1, '0');
  const fraction = digits.slice(-EXA_PLACES).replace(/0+$/, '');
  return `${n < 0n ? '-' : ''}${digits.slice(0, -EXA_PLACES)}${fraction ? `.${fraction}` : ''}`;
}

/**
 * The same, cut to four significant digits, which is what a page shows at a glance:
 * "1.386", "0.006046", "0.000000001229". The whole part is never cut, and nothing is
 * rounded up: an amount never reads as more than it is. With `up` the cut goes the other
 * way, for the least amount to type somewhere: cut short, it would fall below that.
 */
export function exaShort(value, up = false) {
  const n = BigInt(value);
  const size = n < 0n ? -n : n;
  const digits = size.toString().padStart(EXA_PLACES + 1, '0');
  const units = digits.slice(0, -EXA_PLACES);
  const zeros = /^0*/.exec(digits.slice(-EXA_PLACES))[0].length;
  const keep = Math.min(EXA_PLACES, units === '0' ? zeros + 4 : Math.max(0, 4 - units.length));
  const step = 10n ** BigInt(EXA_PLACES - keep);
  const [whole, fraction] = exa(((size + (up ? step - 1n : 0n)) / step) * step).split('.');
  return `${n < 0n ? '-' : ''}${whole.replace(/\B(?=(\d{3})+$)/g, ',')}${fraction ? `.${fraction}` : ''}`;
}

const SUFFIXES = ['', 'k', 'M', 'G', 'T', 'P', 'E', 'Z', 'Y'];

/** Short form of a number that is not an amount (a hashrate, a size in bytes), e.g. 4295032833 -> "4.295G". */
export function human(value) {
  const n = BigInt(value);
  const digits = n.toString();
  if (digits.length <= 4) return digits;
  let unit = Math.min(Math.floor((digits.length - 1) / 3), SUFFIXES.length - 1);
  let shown = Number((Number(n / 10n ** BigInt(unit * 3 - 3)) / 1000).toPrecision(4));
  // Rounded up to a thousand of its unit, it is one of the next: 999,950 is "1M", not "1000k".
  if (shown >= 1000 && unit < SUFFIXES.length - 1) {
    shown /= 1000;
    unit += 1;
  }
  return `${shown}${SUFFIXES[unit]}`;
}
