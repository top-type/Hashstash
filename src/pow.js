// Proof of work, identical to Bitcoin's: an 80-byte header hashed with double SHA-256
// and compared against a target stored in the header in compact ("bits") form.
import { sha256d, leToBigInt, reverseBytes, floorDiv, fromHex, MAX_U256 } from './util.js';

/** Target for Bitcoin difficulty 1. Pool "share difficulty" is measured against this. */
export const DIFF1_TARGET = 0xffffn << 208n;
const DIFF1_DOUBLE = Number(DIFF1_TARGET);

/** Decodes Bitcoin's compact target encoding. */
export function bitsToTarget(bits) {
  bits >>>= 0;
  const size = bits >>> 24;
  const word = bits & 0x007fffff;
  if (bits & 0x00800000) throw new Error('compact target has the sign bit set');
  const target = size <= 3 ? BigInt(word >>> (8 * (3 - size))) : BigInt(word) << BigInt(8 * (size - 3));
  if (target === 0n) throw new Error('compact target is zero');
  if (target > MAX_U256) throw new Error('compact target overflows 256 bits');
  return target;
}

/** Encodes a target in Bitcoin's compact form (precision is lost beyond 3 bytes). */
export function targetToBits(target) {
  if (target <= 0n || target > MAX_U256) throw new RangeError('target out of range');
  let size = Math.ceil(target.toString(16).length / 2);
  let compact = size <= 3 ? Number(target << BigInt(8 * (3 - size))) : Number(target >> BigInt(8 * (size - 3)));
  if (compact & 0x00800000) {
    compact >>>= 8;
    size += 1;
  }
  return ((size << 24) | compact) >>> 0;
}

/**
 * Expected number of hashes needed to find a block at this target.
 * This is Bitcoin's "block proof", and on this chain it is also the block reward:
 * one coin per expected hash.
 */
export function work(target) {
  return (1n << 256n) / (target + 1n);
}

/** Bitcoin-style difficulty of a target as a floating point number. */
export function difficulty(target) {
  return Number((DIFF1_TARGET * 1_000_000_000_000n) / target) / 1e12;
}

/**
 * Converts a pool difficulty into a share target with the same double-precision
 * arithmetic mining software uses, so both sides agree on what counts as a share.
 */
export function shareTarget(diff) {
  if (!(diff > 0) || !Number.isFinite(diff)) throw new RangeError('difficulty must be positive');
  const d = Math.floor(DIFF1_DOUBLE / diff);
  if (d >= 2 ** 256) return MAX_U256;
  if (d < 1) return 1n;
  return BigInt(d);
}

export function serializeHeader(h) {
  const b = Buffer.alloc(80);
  b.writeInt32LE(h.version | 0, 0);
  h.prevHash.copy(b, 4);
  h.merkleRoot.copy(b, 36);
  b.writeUInt32LE(h.time >>> 0, 68);
  b.writeUInt32LE(h.bits >>> 0, 72);
  b.writeUInt32LE(h.nonce >>> 0, 76);
  return b;
}

export function parseHeader(b) {
  if (b.length !== 80) throw new Error('a block header is exactly 80 bytes');
  return {
    version: b.readInt32LE(0),
    prevHash: Buffer.from(b.subarray(4, 36)),
    merkleRoot: Buffer.from(b.subarray(36, 68)),
    time: b.readUInt32LE(68),
    bits: b.readUInt32LE(72),
    nonce: b.readUInt32LE(76),
  };
}

export function hashHeader(headerBytes) {
  return sha256d(headerBytes);
}

/**
 * The low 13 bits of a header's version state the block time it was mined for, in
 * seconds: the gap to the block before it that the difficulty aimed for. The block time
 * is set by governance, which only the ledger knows; stating it here lets the difficulty
 * of a chain of headers be checked from the headers alone, and the ledger then confirms
 * each header stated the right one. Miners roll other bits of the version.
 */
export const BLOCK_TIME_MASK = 0x1fff;
/** The longest block time a header can state: 8191 seconds. */
export const MAX_BLOCK_TIME = BLOCK_TIME_MASK;
export const headerBlockTime = (version) => version & BLOCK_TIME_MASK;

/** Bytes at the top of a block's hash that the next block's header leaves at zero. */
export const LINK_ZERO_BYTES = 8;

/**
 * How a header names the block before it: that block's hash with its top 64 bits set
 * to zero. The 192 bits that are left still pin the block down.
 *
 * Mining hardware looks at this field before it works on a job. Whatsminer firmware
 * (btminer 4.9.2, measured on a rented rig) silently drops every job whose previous
 * hash has fewer than 64 zero bits at the top and goes on hashing its last job. A whole
 * hash has that many only when its block was mined at 2^32 times the easiest difficulty
 * or more, and the genesis block's hash, which nobody mined, has none.
 */
export function parentLink(hash) {
  const link = Buffer.from(hash);
  link.fill(0, link.length - LINK_ZERO_BYTES);
  return link;
}

/** True when the header hash, read as a little-endian number, is at or below the target. */
export function meetsTarget(hash, target) {
  return leToBigInt(hash) <= target;
}

/** Target as 32 big-endian bytes, for the fast comparison below. */
export function targetToBE(target) {
  return Buffer.from(target.toString(16).padStart(64, '0'), 'hex');
}

/** Same test as meetsTarget, without building a big integer for every hash tried. */
export function hashMeetsBE(hash, targetBE) {
  for (let i = 0; i < 32; i++) {
    const h = hash[31 - i];
    const t = targetBE[i];
    if (h < t) return true;
    if (h > t) return false;
  }
  return true;
}

/** Block hashes are shown byte-reversed, as in Bitcoin. */
export function displayHash(hash) {
  return reverseBytes(hash).toString('hex');
}

export function fromDisplayHash(hex) {
  return reverseBytes(fromHex(hex, 32));
}

/**
 * ASERT difficulty adjustment (the aserti3-2d integer algorithm), anchored at block 1.
 * The target doubles for every `halflife` seconds the chain falls behind its schedule
 * of one block per `spacing` seconds, and halves for every `halflife` it gets ahead.
 *
 * parentTime/parentHeight describe the parent of the block being targeted.
 */
export function asertTarget({ anchorTarget, anchorTime, anchorHeight, parentTime, parentHeight, spacing, scheduled, halflife, limit }) {
  const timeDelta = BigInt(parentTime - anchorTime);
  // How long the blocks from the anchor to the parent were meant to take: given outright
  // when their block times differ, or so many blocks at one spacing.
  const ideal = scheduled !== undefined ? BigInt(scheduled) : BigInt(spacing) * BigInt(parentHeight - anchorHeight);
  const exponent = floorDiv((timeDelta - ideal) * 65536n, BigInt(halflife));
  const shifts = floorDiv(exponent, 65536n);
  if (shifts > 256n) return limit;
  const frac = exponent - shifts * 65536n; // 0..65535
  // Cubic approximation of 2^(frac/65536), scaled by 65536.
  const factor =
    65536n + ((195766423245049n * frac + 971821376n * frac * frac + 5127n * frac * frac * frac + (1n << 47n)) >> 48n);
  let target = anchorTarget * factor;
  target = shifts < 0n ? target >> -shifts : target << shifts;
  target >>= 16n;
  if (target < 1n) target = 1n;
  if (target > limit) target = limit;
  return target;
}
