// Shared helpers: hashing, hex, integer encoding and amount formatting.
import * as crypto from 'node:crypto';

const hasOneShot = typeof crypto.hash === 'function';

/** Single SHA-256. */
export function sha256(data) {
  return hasOneShot
    ? crypto.hash('sha256', data, 'buffer')
    : crypto.createHash('sha256').update(data).digest();
}

/** Double SHA-256: the hash Bitcoin uses for block headers and transaction ids. */
export function sha256d(data) {
  return sha256(sha256(data));
}

export const MAX_U128 = (1n << 128n) - 1n;
export const MAX_U256 = (1n << 256n) - 1n;

export function toHex(buf) {
  return Buffer.isBuffer(buf) ? buf.toString('hex') : Buffer.from(buf).toString('hex');
}

export function fromHex(text, bytes) {
  if (typeof text !== 'string' || text.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(text)) {
    throw new Error('invalid hex string');
  }
  const buf = Buffer.from(text, 'hex');
  if (bytes !== undefined && buf.length !== bytes) {
    throw new Error(`expected ${bytes} bytes of hex, got ${buf.length}`);
  }
  return buf;
}

/** Returns a reversed copy. */
export function reverseBytes(buf) {
  return Buffer.from(buf).reverse();
}

/** Interprets bytes as a little-endian unsigned integer. */
export function leToBigInt(buf) {
  return buf.length === 0 ? 0n : BigInt('0x' + reverseBytes(buf).toString('hex'));
}

/** Encodes an unsigned integer as exactly `size` little-endian bytes. */
export function bigIntToLE(value, size) {
  if (typeof value !== 'bigint' || value < 0n) throw new RangeError('expected a non-negative integer');
  const hex = value.toString(16);
  if (hex.length > size * 2) throw new RangeError(`value does not fit in ${size} bytes`);
  return Buffer.from(hex.padStart(size * 2, '0'), 'hex').reverse();
}

/** Integer division rounding toward negative infinity. */
export function floorDiv(a, b) {
  const q = a / b;
  return a % b !== 0n && (a < 0n) !== (b < 0n) ? q - 1n : q;
}

export const bigMax = (a, b) => (a > b ? a : b);
export const bigMin = (a, b) => (a < b ? a : b);

/** Append-only binary writer. */
export class Writer {
  constructor() {
    this.parts = [];
  }
  u8(v) {
    if (!Number.isInteger(v) || v < 0 || v > 0xff) throw new RangeError('u8 out of range');
    this.parts.push(Buffer.from([v]));
    return this;
  }
  u32(v) {
    if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) throw new RangeError('u32 out of range');
    const b = Buffer.alloc(4);
    b.writeUInt32LE(v);
    this.parts.push(b);
    return this;
  }
  u64(v) {
    if (!Number.isSafeInteger(v) || v < 0) throw new RangeError('u64 out of range');
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(v));
    this.parts.push(b);
    return this;
  }
  u128(v) {
    this.parts.push(bigIntToLE(v, 16));
    return this;
  }
  bytes(b) {
    this.parts.push(Buffer.from(b));
    return this;
  }
  /** Bitcoin's CompactSize integer. */
  varint(n) {
    if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('varint out of range');
    if (n < 0xfd) return this.u8(n);
    if (n <= 0xffff) {
      const b = Buffer.alloc(3);
      b[0] = 0xfd;
      b.writeUInt16LE(n, 1);
      this.parts.push(b);
    } else if (n <= 0xffffffff) {
      const b = Buffer.alloc(5);
      b[0] = 0xfe;
      b.writeUInt32LE(n, 1);
      this.parts.push(b);
    } else {
      const b = Buffer.alloc(9);
      b[0] = 0xff;
      b.writeBigUInt64LE(BigInt(n), 1);
      this.parts.push(b);
    }
    return this;
  }
  varbytes(b) {
    return this.varint(b.length).bytes(b);
  }
  done() {
    return Buffer.concat(this.parts);
  }
}

/** Bounds-checked binary reader. Every read copies, so results never alias the input. */
export class Reader {
  constructor(buf) {
    this.buf = buf;
    this.pos = 0;
  }
  need(n) {
    if (n < 0 || this.pos + n > this.buf.length) throw new Error('unexpected end of data');
  }
  u8() {
    this.need(1);
    return this.buf[this.pos++];
  }
  u16() {
    this.need(2);
    const v = this.buf.readUInt16LE(this.pos);
    this.pos += 2;
    return v;
  }
  u32() {
    this.need(4);
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }
  u64() {
    this.need(8);
    const v = this.buf.readBigUInt64LE(this.pos);
    this.pos += 8;
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('integer too large');
    return Number(v);
  }
  u128() {
    return leToBigInt(this.bytes(16));
  }
  bytes(n) {
    this.need(n);
    const out = Buffer.from(this.buf.subarray(this.pos, this.pos + n));
    this.pos += n;
    return out;
  }
  varint() {
    const first = this.u8();
    if (first < 0xfd) return first;
    let v;
    if (first === 0xfd) {
      v = this.u16();
      if (v < 0xfd) throw new Error('non-canonical varint');
    } else if (first === 0xfe) {
      v = this.u32();
      if (v <= 0xffff) throw new Error('non-canonical varint');
    } else {
      v = this.u64();
      if (v <= 0xffffffff) throw new Error('non-canonical varint');
    }
    return v;
  }
  varbytes(max) {
    const n = this.varint();
    if (max !== undefined && n > max) throw new Error('field too long');
    return this.bytes(n);
  }
  end() {
    if (this.pos !== this.buf.length) throw new Error('unexpected trailing data');
  }
}

const SUFFIX_POWER = { k: 3, M: 6, G: 9, T: 12, P: 15, E: 18, Z: 21, Y: 24 };
const SUFFIXES = ['', 'k', 'M', 'G', 'T', 'P', 'E', 'Z', 'Y'];

/**
 * Parses a whole-number amount. Accepts plain digits ("1500000") or the hashrate-style
 * suffixes miners already use ("1.5M", "20G", "3T", "1E").
 */
export function parseAmount(text) {
  // A comma or an underscore may set thousands apart ("1,500,000") and does nothing else.
  // Dropped wherever it stands, the comma of "1,5M" would turn one and a half million
  // into fifteen.
  const m = /^(\d+|\d{1,3}(?:[,_]\d{3})+)(?:\.(\d+))?([kMGTPEZY])?$/.exec(String(text).trim());
  if (!m) throw new Error(`invalid amount: ${text}`);
  const power = m[3] ? SUFFIX_POWER[m[3]] : 0;
  const fraction = m[2] ?? '';
  if (fraction.length > power) throw new Error(`amount must be a whole number: ${text}`);
  const value = BigInt(m[1].replace(/[,_]/g, '') + fraction.padEnd(power, '0'));
  if (value > MAX_U128) throw new Error(`amount too large: ${text}`);
  return value;
}

/** Short human form of an amount, e.g. 4295032833 -> "4.295G". */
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

/** JSON.stringify that writes big integers as decimal strings and buffers as hex. */
export function toJson(value, space) {
  return JSON.stringify(
    value,
    (_key, v) => {
      if (typeof v === 'bigint') return v.toString();
      if (v && v.type === 'Buffer' && Array.isArray(v.data)) return Buffer.from(v.data).toString('hex');
      if (v instanceof Map) return Object.fromEntries(v);
      return v;
    },
    space,
  );
}
