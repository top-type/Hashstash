// hashstash for a web page: make keys, show addresses and sign transactions with nothing
// but this file. It gives byte for byte what the node's own code gives (src/keys.js,
// src/bech32.js, src/tx.js, src/util.js); test/web.test.js holds the two side by side.
//
// A page served over plain http is not given the browser's crypto.subtle, so SHA-256,
// SHA-512 and Ed25519 are written out here. The one thing asked of the platform is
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
//   const hex = signTx({ type: 'transfer', to: decodeAddress(address), amount: parseAmount('1.5'), // 1.5 EH
//     fee: BigInt(status.minimums.fee) * 2n, nonce: account.nextNonce, born: account.born }, key, status.chainId);
//   await fetch('/tx', { method: 'POST', body: JSON.stringify({ hex }) }); // answers { id }, which is txId(hex)

const MAX_U128 = (1n << 128n) - 1n;

// --- Bytes and hex.

function needBytes(value) {
  if (!(value instanceof Uint8Array)) throw new TypeError('expected bytes (a Uint8Array)');
  return value;
}

function concat(...parts) {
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
  let text = '';
  for (let i = 0; i < bytes.length; i++) text += HEX[bytes[i]];
  return text;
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

// --- SHA-256 and SHA-512.
//
// Their constants are the first bits after the point of the square roots (the starting
// state) and the cube roots (one per round) of the first primes: 64 bits each for
// SHA-512, and the top 32 of the same for SHA-256. They are worked out here, exactly,
// which keeps 88 long numbers that nobody can check by eye out of this file.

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
for (let n = 2; PRIMES.length < 80; n++) if (PRIMES.every((p) => n % p !== 0)) PRIMES.push(n);

const rootBits = (n, k) => wholeRoot(BigInt(n) << (64n * k), k) & 0xffffffffffffffffn;
const highHalves = (words) => Int32Array.from(words, (word) => Number(word >> 32n));
const lowHalves = (words) => Int32Array.from(words, (word) => Number(word & 0xffffffffn));
const START = PRIMES.slice(0, 8).map((p) => rootBits(p, 2n));
const ROUND = PRIMES.map((p) => rootBits(p, 3n));
const START_HIGH = highHalves(START);
const START_LOW = lowHalves(START);
const ROUND_HIGH = highHalves(ROUND);
const ROUND_LOW = lowHalves(ROUND);

/** A copy of the message with the padding both hashes add: a 1 bit, zeros, then the length in bits. */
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

// SHA-512 works on 64-bit words. JavaScript's fast integers are 32 bits wide, so every
// word is kept as two halves, high and low.

/** High half of the word (high, low) turned right by n bits. With the halves swapped it gives the low half. */
const rotate64 = (high, low, n) => (n < 32 ? (high >>> n) | (low << (32 - n)) : (low >>> (n - 32)) | (high << (64 - n)));
/** What a sum of low halves carries into the high halves. */
const carry = (sum) => Math.floor(sum / 0x100000000);

export function sha512(bytes) {
  const data = padded(bytes, 128);
  const high = Int32Array.from(START_HIGH);
  const low = Int32Array.from(START_LOW);
  const wh = new Int32Array(80);
  const wl = new Int32Array(80);
  for (let offset = 0; offset < data.byteLength; offset += 128) {
    for (let i = 0; i < 16; i++) {
      wh[i] = data.getInt32(offset + 8 * i);
      wl[i] = data.getInt32(offset + 8 * i + 4);
    }
    for (let i = 16; i < 80; i++) {
      const xh = wh[i - 15];
      const xl = wl[i - 15];
      const yh = wh[i - 2];
      const yl = wl[i - 2];
      const s0h = rotate64(xh, xl, 1) ^ rotate64(xh, xl, 8) ^ (xh >>> 7);
      const s0l = rotate64(xl, xh, 1) ^ rotate64(xl, xh, 8) ^ ((xl >>> 7) | (xh << 25));
      const s1h = rotate64(yh, yl, 19) ^ rotate64(yh, yl, 61) ^ (yh >>> 6);
      const s1l = rotate64(yl, yh, 19) ^ rotate64(yl, yh, 61) ^ ((yl >>> 6) | (yh << 26));
      const sum = (wl[i - 16] >>> 0) + (s0l >>> 0) + (wl[i - 7] >>> 0) + (s1l >>> 0);
      wl[i] = sum;
      wh[i] = wh[i - 16] + s0h + wh[i - 7] + s1h + carry(sum);
    }
    let [ah, bh, ch, dh, eh, fh, gh, hh] = high;
    let [al, bl, cl, dl, el, fl, gl, hl] = low;
    for (let i = 0; i < 80; i++) {
      // t1 = h + S1(e) + choose(e, f, g) + the round's constant + its word
      const s1h = rotate64(eh, el, 14) ^ rotate64(eh, el, 18) ^ rotate64(eh, el, 41);
      const s1l = rotate64(el, eh, 14) ^ rotate64(el, eh, 18) ^ rotate64(el, eh, 41);
      const t1 = (hl >>> 0) + (s1l >>> 0) + (((el & fl) ^ (~el & gl)) >>> 0) + (ROUND_LOW[i] >>> 0) + (wl[i] >>> 0);
      const t1h = (hh + s1h + ((eh & fh) ^ (~eh & gh)) + ROUND_HIGH[i] + wh[i] + carry(t1)) | 0;
      // t2 = S0(a) + majority(a, b, c)
      const s0h = rotate64(ah, al, 28) ^ rotate64(ah, al, 34) ^ rotate64(ah, al, 39);
      const s0l = rotate64(al, ah, 28) ^ rotate64(al, ah, 34) ^ rotate64(al, ah, 39);
      const t2 = (s0l >>> 0) + (((al & bl) ^ (al & cl) ^ (bl & cl)) >>> 0);
      const t2h = (s0h + ((ah & bh) ^ (ah & ch) ^ (bh & ch)) + carry(t2)) | 0;
      const e = (dl >>> 0) + (t1 >>> 0);
      const a = (t1 >>> 0) + (t2 >>> 0);
      hh = gh;
      hl = gl;
      gh = fh;
      gl = fl;
      fh = eh;
      fl = el;
      eh = (dh + t1h + carry(e)) | 0;
      el = e | 0;
      dh = ch;
      dl = cl;
      ch = bh;
      cl = bl;
      bh = ah;
      bl = al;
      ah = (t1h + t2h + carry(a)) | 0;
      al = a | 0;
    }
    const highs = [ah, bh, ch, dh, eh, fh, gh, hh];
    [al, bl, cl, dl, el, fl, gl, hl].forEach((word, i) => {
      const sum = (low[i] >>> 0) + (word >>> 0);
      low[i] = sum;
      high[i] += highs[i] + carry(sum);
    });
  }
  const out = new DataView(new ArrayBuffer(64));
  high.forEach((word, i) => out.setInt32(8 * i, word));
  low.forEach((word, i) => out.setInt32(8 * i + 4, word));
  return new Uint8Array(out.buffer);
}

// --- Ed25519 (RFC 8032), on whole numbers.

const P = 2n ** 255n - 19n; // the field the curve's coordinates live in
const L = 2n ** 252n + 27742317777372353535851937790883648493n; // how many points the base point generates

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
const D = mod(-121665n * invert(121666n)); // the curve is -x^2 + y^2 = 1 + D x^2 y^2
const SQRT_MINUS_1 = pow(2n, (P - 1n) / 4n);

// A point is [X, Y, Z, T] with x = X/Z, y = Y/Z and x*y = T/Z, so that adding needs no
// division. This one formula (RFC 8032, section 5.1.4) adds any two points of the curve,
// a point to itself included.
function add(p, q) {
  const a = (p[1] - p[0]) * (q[1] - q[0]);
  const b = (p[1] + p[0]) * (q[1] + q[0]);
  const c = mod(2n * p[3] * q[3] * D);
  const d = mod(2n * p[2] * q[2]);
  const e = mod(b - a);
  const f = d - c;
  const g = d + c;
  const h = mod(b + a);
  return [mod(e * f), mod(g * h), mod(f * g), mod(e * h)];
}

function multiply(scalar, point) {
  let sum = [0n, 1n, 1n, 0n]; // the point that adds nothing
  let doubled = point;
  for (let s = scalar; s > 0n; s >>= 1n) {
    if (s & 1n) sum = add(sum, doubled);
    doubled = add(doubled, doubled);
  }
  return sum;
}

/** The x for a y, or null if the curve has no point there. `odd` (0n or 1n) picks one of the two. */
function recoverX(y, odd) {
  const xx = mod((y * y - 1n) * invert(D * y * y + 1n));
  let x = pow(xx, (P + 3n) / 8n);
  if (mod(x * x - xx) !== 0n) x = mod(x * SQRT_MINUS_1);
  if (mod(x * x - xx) !== 0n) return null;
  return (x & 1n) === odd ? x : mod(-x);
}

const BASE_Y = mod(4n * invert(5n));
const BASE_X = recoverX(BASE_Y, 0n);
const BASE = [BASE_X, BASE_Y, 1n, mod(BASE_X * BASE_Y)];

/** A point as 32 bytes: y, with the top bit saying whether x is odd. */
function compress(point) {
  const zInverse = invert(point[2]);
  const x = mod(point[0] * zInverse);
  const y = mod(point[1] * zInverse);
  return bigIntToLE(y | ((x & 1n) << 255n), 32);
}

// The point 32 bytes stand for, or null. OpenSSL, which the node checks signatures with,
// reads a public key more loosely than RFC 8032 asks: a y of P or more is taken as its
// remainder, and x = 0 may be marked odd. It is read the same way here.
function decompress(bytes) {
  const n = leToBigInt(bytes);
  const y = mod(n & ((1n << 255n) - 1n));
  const x = recoverX(y, n >> 255n);
  return x === null ? null : [x, y, 1n, mod(x * y)];
}

/** True for the eight points that come to nothing when taken 8 times. A signature that leans on one proves nothing. */
function smallOrder(point) {
  const eightfold = multiply(8n, point);
  return eightfold[0] === 0n && eightfold[1] === eightfold[2];
}

/** The secret number and the nonce prefix a seed stands for. */
function expandSeed(seed) {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new Error('a key seed is 32 bytes');
  const hash = sha512(seed);
  const secret = (leToBigInt(hash.subarray(0, 32)) & ((1n << 254n) - 8n)) | (1n << 254n);
  return { secret, prefix: hash.subarray(32) };
}

const hashToScalar = (...parts) => mod(leToBigInt(sha512(concat(...parts))), L);

export function generateSeed() {
  const source = globalThis.crypto;
  if (!source || typeof source.getRandomValues !== 'function') {
    throw new Error('no crypto.getRandomValues here, so no safe way to make a new seed');
  }
  return source.getRandomValues(new Uint8Array(32));
}

/** `seed` is 32 bytes, or the same as 64 hex characters. `id` is the account id in hex. */
export function keyFromSeed(seed) {
  const bytes = typeof seed === 'string' ? fromHex(seed, 32) : seed;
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
  return concat(R, bigIntToLE(mod(r + k * secret, L), 32));
}

/**
 * True only for a signature the node takes too. Like the node, this asks for the plain
 * equation s*B = R + k*A, with R matching byte for byte, and turns down a public key or
 * an R of small order. Anything malformed is simply not valid.
 */
export function verify(publicKey, message, signature) {
  if (![publicKey, message, signature].every((value) => value instanceof Uint8Array)) return false;
  if (publicKey.length !== 32 || signature.length !== 64) return false;
  const A = decompress(publicKey);
  const s = leToBigInt(signature.subarray(32));
  if (A === null || smallOrder(A) || s >= L) return false;
  const k = hashToScalar(signature.subarray(0, 32), publicKey, message);
  const R = add(multiply(s, BASE), multiply(k, [mod(-A[0]), A[1], A[2], mod(-A[3])]));
  return !smallOrder(R) && toHex(compress(R)) === toHex(signature.subarray(0, 32));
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
const STEP_PARAMS = ['rent', 'fee', 'backing', 'lead', 'window', 'miners', 'stash', 'blocktime', 'blocksize'];
const STEP_DIRECTIONS = ['halve', 'up']; // halve it, or raise it by half
const TYPE_CODES = { transfer: 1, propose: 2, bid: 3, offer: 4, back: 5, buyback: 6 };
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
  done() {
    return concat(...this.parts);
  }
}

function encodeUnsigned(tx) {
  const code = TYPE_CODES[tx.type];
  if (!code) throw new Error(`unknown transaction type: ${tx.type}`);
  if (!(tx.publicKey instanceof Uint8Array) || tx.publicKey.length !== 32) throw new Error('public key must be 32 bytes');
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

/**
 * Builds and signs a transaction, and returns it as hex, ready for POST /tx. `fields` are
 * those of src/tx.js: addresses go in as account ids (see decodeAddress), amounts as
 * BigInt or strings of digits. `chainId` is the 64 hex characters GET /status gives.
 */
export function signTx(fields, key, chainId) {
  const unsigned = encodeUnsigned({ ...fields, publicKey: key.publicKey });
  // The API shows the chain id byte-reversed, as it shows block hashes. What is signed is the hash itself.
  const message = concat(SIGNING_DOMAIN, fromHex(chainId, 32).reverse(), unsigned);
  return toHex(concat(unsigned, sign(key, message)));
}

/** The id the node knows a signed transaction by. Unlike a block hash it is not shown reversed. */
export function txId(signedHex) {
  return toHex(sha256d(fromHex(signedHex)));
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
