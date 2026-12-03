// Bech32 (BIP 173) text encoding, used for addresses so that typos are caught by a checksum.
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
export function convertBits(data, from, to, pad) {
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

export function bech32Encode(hrp, words) {
  const mod = polymod([...hrpExpand(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = [];
  for (let i = 0; i < 6; i++) checksum.push((mod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...checksum].map((w) => CHARSET[w]).join('')}`;
}

export function bech32Decode(input) {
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
