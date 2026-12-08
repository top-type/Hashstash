// Keys and addresses. Accounts are Ed448 keys; an account id is the first 20 bytes of
// SHA-256(public key), shown to people as a bech32 address such as "hash1...".
import { createPrivateKey, createPublicKey, createHash, sign, verify, randomBytes } from 'node:crypto';
import { sha256, fromHex } from './util.js';
import { bech32Encode, bech32Decode, convertBits } from './bech32.js';

/** How many bytes a key seed, a public key and a signature take. */
export const SEED_BYTES = 57;
export const PUBLIC_KEY_BYTES = 57;
export const SIGNATURE_BYTES = 114;

// Fixed DER wrappers around a raw 57-byte Ed448 seed / public key.
const PKCS8_PREFIX = Buffer.from('3047020100300506032b6571043b0439', 'hex');
const SPKI_PREFIX = Buffer.from('3043300506032b6571033a00', 'hex');

export function generateSeed() {
  return randomBytes(SEED_BYTES);
}

/** The seed a passphrase stands for: SHAKE256 of its text exactly as typed, as UTF-8, 57 bytes of it. */
export function seedFromPassphrase(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) throw new Error('type a passphrase');
  return createHash('shake256', { outputLength: SEED_BYTES }).update(passphrase, 'utf8').digest();
}

export function keyFromSeed(seed) {
  if (!Buffer.isBuffer(seed) || seed.length !== SEED_BYTES) throw new Error(`a key seed is ${SEED_BYTES} bytes`);
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  const publicKey = Buffer.from(spki.subarray(spki.length - PUBLIC_KEY_BYTES));
  return { seed, privateKey, publicKey, id: accountId(publicKey) };
}

export function signMessage(key, message) {
  return sign(null, message, key.privateKey);
}

// Whether a signature counts must not depend on which build of Node.js or OpenSSL is
// asked: nodes that disagree about one transaction end up on different chains. Libraries
// can disagree at the edges, so the edges are settled here, in plain byte comparisons,
// before the library sees the signature:
//   * the public key and the point R must be written in their one canonical form: the
//     y-coordinate below the field's prime, and nothing but the sign of x in the last byte;
//   * neither may be one of the curve's four points of small order (with such a key a
//     signature can be made without any secret);
//   * s must be below the order of the group (s plus the order would pass otherwise).
// What is left for the library is the equation itself, s*B = R + k*A up to a point of
// small order, which is how OpenSSL checks Ed448. No honestly made key or signature is
// touched by any of this.
const number57 = (n) => Buffer.from(n.toString(16).padStart(2 * PUBLIC_KEY_BYTES, '0'), 'hex').reverse(); // little-endian
const PRIME = 2n ** 448n - 2n ** 224n - 1n;
const FIELD_PRIME = number57(PRIME);
const GROUP_ORDER = number57(2n ** 446n - 13818066809895115352007386748515426880336692474882178609894547503885n);
// The y-coordinates of the four points of small order (each stands for both signs of x):
// 1 is the point that adds nothing, the prime minus 1 the point of order two, and 0 the
// two points of order four.
const SMALL_ORDER = [0n, 1n, PRIME - 1n].map(number57);

/** a < b, for two 57-byte little-endian numbers. */
function below(a, b) {
  for (let i = PUBLIC_KEY_BYTES - 1; i >= 0; i--) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

/** True for 57 bytes that can stand in a signature as a point: canonical, and not of small order. */
export function soundPoint(bytes) {
  if (bytes.length !== PUBLIC_KEY_BYTES) return false;
  const y = Buffer.from(bytes);
  y[PUBLIC_KEY_BYTES - 1] &= 0x7f; // the top bit is the sign of x
  return below(y, FIELD_PRIME) && !SMALL_ORDER.some((point) => point.equals(y));
}

export function verifyMessage(publicKey, message, signature) {
  if (publicKey.length !== PUBLIC_KEY_BYTES || signature.length !== SIGNATURE_BYTES) return false;
  if (!soundPoint(publicKey) || !soundPoint(signature.subarray(0, PUBLIC_KEY_BYTES)) || !below(signature.subarray(PUBLIC_KEY_BYTES), GROUP_ORDER)) return false;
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
