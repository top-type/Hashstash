// Keys and addresses. Accounts are Ed25519 keys; an account id is the first 20 bytes of
// SHA-256(public key), shown to people as a bech32 address such as "hash1...".
import { createPrivateKey, createPublicKey, sign, verify, randomBytes } from 'node:crypto';
import { sha256, fromHex } from './util.js';
import { bech32Encode, bech32Decode, convertBits } from './bech32.js';

// Fixed DER wrappers around a raw 32-byte Ed25519 seed / public key.
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function generateSeed() {
  return randomBytes(32);
}

export function keyFromSeed(seed) {
  if (!Buffer.isBuffer(seed) || seed.length !== 32) throw new Error('a key seed is 32 bytes');
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  const publicKey = Buffer.from(spki.subarray(spki.length - 32));
  return { seed, privateKey, publicKey, id: accountId(publicKey) };
}

export function signMessage(key, message) {
  return sign(null, message, key.privateKey);
}

// Whether a signature counts must not depend on which build of Node.js or OpenSSL is
// asked: nodes that disagree about one transaction end up on different chains. Ed25519
// libraries do disagree at the edges, so the edges are settled here, in plain byte
// comparisons, before the library sees the signature:
//   * the public key and the point R must be written in their one canonical form;
//   * neither may be one of the curve's eight points of small order (with such a key a
//     signature can be made without any secret);
//   * s must be below the order of the group (s plus the order would pass otherwise).
// What is left for the library is the plain equation s*B = R + k*A, which they all check
// alike. No honestly made key or signature is touched by any of this.
const number32 = (hex) => {
  const bytes = Buffer.from(hex, 'hex');
  if (bytes.length !== 32) throw new Error('internal error: a 32-byte constant is not 32 bytes');
  return bytes;
};
const FIELD_PRIME = number32(`ed${'ff'.repeat(30)}7f`); // 2^255 - 19, little-endian
const GROUP_ORDER = number32('edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010'); // little-endian
// The y-coordinates of the eight points of small order (each stands for both signs of x):
// 0, 1, the two of the points of order eight, and the prime minus 1.
const SMALL_ORDER = [
  '00'.repeat(32),
  `01${'00'.repeat(31)}`,
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
  `ec${'ff'.repeat(30)}7f`,
].map(number32);

/** a < b, for two 32-byte little-endian numbers. */
function below(a, b) {
  for (let i = 31; i >= 0; i--) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

/** True for 32 bytes that can stand in a signature as a point: canonical, and not of small order. */
export function soundPoint(bytes) {
  if (bytes.length !== 32) return false;
  const y = Buffer.from(bytes);
  y[31] &= 0x7f; // the top bit is the sign of x
  return below(y, FIELD_PRIME) && !SMALL_ORDER.some((point) => point.equals(y));
}

export function verifyMessage(publicKey, message, signature) {
  if (publicKey.length !== 32 || signature.length !== 64) return false;
  if (!soundPoint(publicKey) || !soundPoint(signature.subarray(0, 32)) || !below(signature.subarray(32), GROUP_ORDER)) return false;
  try {
    const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, publicKey]), format: 'der', type: 'spki' });
    return verify(null, message, key, signature);
  } catch {
    return false;
  }
}

/** 20-byte account id for a public key. */
export function accountId(publicKey) {
  return Buffer.from(sha256(publicKey).subarray(0, 20));
}

export function encodeAddress(hrp, id) {
  const bytes = typeof id === 'string' ? fromHex(id, 20) : id;
  if (bytes.length !== 20) throw new Error('an account id is 20 bytes');
  return bech32Encode(hrp, convertBits(bytes, 8, 5, true));
}

/** Returns the 20-byte account id, or throws if the address is malformed or belongs to some other chain. */
export function decodeAddress(hrp, text) {
  const { hrp: found, words } = bech32Decode(text);
  if (found !== hrp) throw new Error(`not an address of this chain (expected the "${hrp}1" prefix)`);
  const bytes = Buffer.from(convertBits(words, 5, 8, false));
  if (bytes.length !== 20) throw new Error('address has the wrong length');
  return bytes;
}
