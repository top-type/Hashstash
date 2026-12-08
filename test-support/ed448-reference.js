// Ed448 worked out from its definition (RFC 8032, section 5.2), slowly and plainly, on
// whole numbers: the curve x^2 + y^2 = 1 + d*x^2*y^2 over the prime 2^448 - 2^224 - 1,
// with d = -39081. Nothing signs with this. The tests use it as a third reckoning beside
// the node's (OpenSSL) and the site's library, and to build what an honest signer never
// makes: keys and signatures with a point of small order in them, and numbers written
// above the prime.
import { createHash } from 'node:crypto';

export const P = 2n ** 448n - 2n ** 224n - 1n;
/** The order of the base point: how many points the group that signatures live in has. */
export const L = 2n ** 446n - 13818066809895115352007386748515426880336692474882178609894547503885n;
export const D = P - 39081n;

export const mod = (x, m = P) => ((x % m) + m) % m;

/** 1/x modulo the prime, by Euclid's algorithm. */
export function invert(x) {
  let [a, b] = [mod(x), P];
  let [s, t] = [1n, 0n];
  if (a === 0n) throw new RangeError('nothing divides by zero');
  while (b !== 0n) {
    const q = a / b;
    [a, b] = [b, a - q * b];
    [s, t] = [t, s - q * t];
  }
  return mod(s);
}

/** x to the power e, modulo the prime. */
export function power(x, e) {
  let result = 1n;
  for (let base = mod(x); e > 0n; e >>= 1n, base = (base * base) % P) if (e & 1n) result = (result * base) % P;
  return result;
}

/** The point that adds nothing. */
export const NOTHING = [0n, 1n];
/** The base point, as the RFC gives it. */
export const BASE = [
  224580040295924300187604334099896036246789641632564134246125461686950415467406032909029192869357953282578032075146446173674602635247710n,
  298819210078481492676017930443930673437544040154080242095928241372331506189835876003536878655418784733982303233503462500531545062832660n,
];
/** The points of small order besides NOTHING: one of order two, two of order four. */
export const ORDER_TWO = [0n, P - 1n];
export const ORDER_FOUR = [1n, 0n];
export const ORDER_FOUR_TOO = [P - 1n, 0n];

export const onCurve = ([x, y]) => mod(x * x + y * y - 1n - D * x * x * y * y) === 0n;
export const same = (a, b) => a[0] === b[0] && a[1] === b[1];

/** The sum of two points: the curve's one addition law, good for every pair of points on it. */
export function add([x1, y1], [x2, y2]) {
  const k = mod(D * x1 * x2 * y1 * y2);
  return [mod((x1 * y2 + y1 * x2) * invert(1n + k)), mod((y1 * y2 - x1 * x2) * invert(1n - k))];
}

/** n times a point. */
export function times(n, point) {
  let result = NOTHING;
  for (let addend = point; n > 0n; n >>= 1n, addend = add(addend, addend)) if (n & 1n) result = add(result, addend);
  return result;
}

const toLE = (value, size) => {
  const hex = value.toString(16);
  if (hex.length > 2 * size) throw new RangeError(`the number does not fit in ${size} bytes`);
  return Buffer.from(hex.padStart(2 * size, '0'), 'hex').reverse();
};
const fromLE = (bytes) => (bytes.length === 0 ? 0n : BigInt(`0x${Buffer.from(bytes).reverse().toString('hex')}`));
export { toLE, fromLE };

/** The 57 bytes a point is written as: y, and in the top bit of the last byte whether x is odd. */
export function encode([x, y]) {
  const bytes = toLE(y, 57);
  if (x & 1n) bytes[56] |= 0x80;
  return bytes;
}

/**
 * The point 57 bytes stand for, or null when they stand for none. `lenient` also reads a
 * y written at or above the prime, and an x of zero marked odd, as the point they would
 * be: the spellings a signature check has to refuse.
 */
export function decode(bytes, { lenient = false } = {}) {
  if (bytes.length !== 57) return null;
  const copy = Buffer.from(bytes);
  const odd = BigInt(copy[56] >> 7);
  copy[56] &= 0x7f;
  let y = fromLE(copy);
  if (y >= P) {
    if (!lenient) return null;
    y = mod(y);
  }
  const u = mod(y * y - 1n);
  const v = mod(D * y * y - 1n);
  // The square root of u/v, the way the RFC takes it.
  let x = mod(power(u, 3n) * v * power(power(u, 5n) * power(v, 3n), (P - 3n) / 4n));
  if (mod(v * x * x) !== u) return null;
  if (x === 0n && odd === 1n && !lenient) return null;
  if ((x & 1n) !== odd) x = mod(-x);
  return [x, y];
}

const shake = (length, ...parts) => {
  const hash = createHash('shake256', { outputLength: length });
  for (const part of parts) hash.update(part);
  return hash.digest();
};
/** What every Ed448 hash begins with when there is no context and the message is signed as it is. */
const DOM4 = Buffer.concat([Buffer.from('SigEd448'), Buffer.from([0, 0])]);

/** The secret number and the prefix a 57-byte seed stands for. */
export function expand(seed) {
  if (seed.length !== 57) throw new RangeError('a seed is 57 bytes');
  const h = shake(114, seed);
  const half = Buffer.from(h.subarray(0, 57));
  half[0] &= 0xfc;
  half[55] |= 0x80;
  half[56] = 0;
  return { secret: fromLE(half), prefix: h.subarray(57) };
}

export const publicPoint = (seed) => times(expand(seed).secret, BASE);
export const publicKeyOf = (seed) => encode(publicPoint(seed));
/** The number a signature's hash comes to: SHAKE256 of R, the public key and the message, below the group's order. */
export const challenge = (r, publicKey, message) => mod(fromLE(shake(114, DOM4, r, publicKey, message)), L);

export function sign(seed, message) {
  const { secret, prefix } = expand(seed);
  const publicKey = encode(times(secret, BASE));
  const r = mod(fromLE(shake(114, DOM4, prefix, message)), L);
  const R = encode(times(r, BASE));
  return Buffer.concat([R, toLE(mod(r + challenge(R, publicKey, message) * secret, L), 57)]);
}

/**
 * The equation of a signature, s*B = R + k*A, held up to a point of small order: both
 * sides are multiplied by four first. `exact` asks for the equation as it stands.
 * No rule about how the points or s are written is applied here.
 */
export function holds(publicKey, message, signature, { exact = false } = {}) {
  const both = sides(publicKey, message, signature);
  if (!both) return false;
  return exact ? same(both.left, both.right) : same(times(4n, both.left), times(4n, both.right));
}

/** The two sides of that equation as points, s*B and R + k*A, or null if the key or R stands for no point. */
export function sides(publicKey, message, signature) {
  const A = decode(publicKey, { lenient: true });
  const R = decode(signature.subarray(0, 57), { lenient: true });
  if (!A || !R) return null;
  const s = fromLE(signature.subarray(57));
  const k = challenge(signature.subarray(0, 57), publicKey, message);
  return { left: times(s, BASE), right: add(R, times(k, A)) };
}

/**
 * A signature an honest signer never makes, for the key of `seed` with points of small
 * order added: `keyPart` to the public key, `rPart` to R. Returns the public key and the
 * signature that goes with it. With both parts NOTHING it is the honest signature.
 */
export function signWithParts(seed, message, { keyPart = NOTHING, rPart = NOTHING } = {}) {
  const { secret, prefix } = expand(seed);
  const publicKey = encode(add(times(secret, BASE), keyPart));
  const r = mod(fromLE(shake(114, DOM4, prefix, message)), L);
  const R = encode(add(times(r, BASE), rPart));
  return { publicKey, signature: Buffer.concat([R, toLE(mod(r + challenge(R, publicKey, message) * secret, L), 57)]) };
}
