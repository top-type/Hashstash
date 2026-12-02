// The coinbase is the first transaction of every block. It is laid out exactly like a
// Bitcoin coinbase transaction so that mining pools, proxies and ASIC firmware that
// inspect it see what they expect:
//
//   version | 1 input (null prevout) | scriptSig | sequence | 2 outputs | locktime
//
//   scriptSig = <block height> <extranonce> <tag>
//   output 1  = value 0, script "OP_DUP OP_HASH160 <20-byte account> OP_EQUALVERIFY OP_CHECKSIG"
//   output 2  = value 0, script "OP_RETURN <'BHSR' + 32-byte state root>"
//
// Output 1 names the miner. Its value is zero and has to be: the reward is set by
// consensus (one coin per expected hash, which does not fit in Bitcoin's 64-bit value
// field) and credited to the account. A field that could hold anything would be sixteen
// bytes per block for a miner to fill as it pleased.
//
// Output 2 is the state commitment, placed the way Bitcoin places its witness
// commitment. It holds the root of the ledger state this block produces, the miner's
// own reward included (see statetree.js). Keeping it here leaves the 80-byte header
// exactly Bitcoin's.
import { Reader } from './util.js';

const VERSION = Buffer.from('01000000', 'hex');
const NULL_PREVOUT = Buffer.concat([Buffer.alloc(32), Buffer.from('ffffffff', 'hex')]);
const SEQUENCE = Buffer.from('ffffffff', 'hex');
const LOCKTIME = Buffer.alloc(4);
const NO_VALUE = Buffer.alloc(8);
const SCRIPT_HEAD = Buffer.from([25, 0x76, 0xa9, 0x14]);
const SCRIPT_TAIL = Buffer.from([0x88, 0xac]);
// script length 38: OP_RETURN, push 36 bytes, "BHSR"
const COMMIT_HEAD = Buffer.from([38, 0x6a, 0x24, 0x42, 0x48, 0x53, 0x52]);

export const MAX_TAG_BYTES = 40;
export const MAX_EXTRANONCE_BYTES = 32;

/** Block height as a minimal little-endian script number inside a data push. */
export function encodeHeight(height) {
  if (!Number.isSafeInteger(height) || height < 0) throw new RangeError('invalid height');
  const bytes = [];
  let n = height;
  do {
    bytes.push(n % 256);
    n = Math.floor(n / 256);
  } while (n > 0);
  if (bytes[bytes.length - 1] & 0x80) bytes.push(0);
  return Buffer.from([bytes.length, ...bytes]);
}

/**
 * The two halves of the coinbase around the extranonce. A miner builds the full
 * coinbase as coinb1 + extranonce + coinb2.
 */
export function coinbaseParts({ height, minerId, extranonceSize, tag = Buffer.alloc(0), stateRoot }) {
  if (minerId.length !== 20) throw new Error('miner account must be 20 bytes');
  if (!Buffer.isBuffer(stateRoot) || stateRoot.length !== 32) throw new Error('state root must be 32 bytes');
  if (tag.length > MAX_TAG_BYTES) throw new Error('coinbase tag too long');
  if (extranonceSize < 1 || extranonceSize > MAX_EXTRANONCE_BYTES) throw new Error('bad extranonce size');
  const heightPush = encodeHeight(height);
  const scriptLength = heightPush.length + 1 + extranonceSize + 1 + tag.length;
  const coinb1 = Buffer.concat([
    VERSION,
    Buffer.from([1]),
    NULL_PREVOUT,
    Buffer.from([scriptLength]),
    heightPush,
    Buffer.from([extranonceSize]),
  ]);
  const coinb2 = Buffer.concat([
    Buffer.from([tag.length]),
    tag,
    SEQUENCE,
    Buffer.from([2]),
    Buffer.alloc(8),
    SCRIPT_HEAD,
    minerId,
    SCRIPT_TAIL,
    Buffer.alloc(8),
    COMMIT_HEAD,
    stateRoot,
    LOCKTIME,
  ]);
  return { coinb1, coinb2 };
}

export function buildCoinbase({ height, minerId, extranonce, tag, stateRoot }) {
  const { coinb1, coinb2 } = coinbaseParts({ height, minerId, extranonceSize: extranonce.length, tag, stateRoot });
  return Buffer.concat([coinb1, extranonce, coinb2]);
}

/** Strict parse; throws unless the bytes are exactly the layout described above. */
export function parseCoinbase(raw) {
  const fail = (why) => {
    throw new Error(`invalid coinbase: ${why}`);
  };
  const r = new Reader(raw);
  if (!r.bytes(4).equals(VERSION)) fail('version');
  if (r.u8() !== 1) fail('must have one input');
  if (!r.bytes(36).equals(NULL_PREVOUT)) fail('input must be the null prevout');
  const scriptLength = r.u8();
  if (scriptLength < 4 || scriptLength > 100) fail('scriptSig length');
  const s = new Reader(r.bytes(scriptLength));

  const heightLength = s.u8();
  if (heightLength < 1 || heightLength > 8) fail('height push');
  const heightBytes = s.bytes(heightLength);
  let height = 0;
  for (let i = heightLength - 1; i >= 0; i--) height = height * 256 + heightBytes[i];
  if (!Number.isSafeInteger(height) || !encodeHeight(height).equals(Buffer.concat([Buffer.from([heightLength]), heightBytes]))) {
    fail('height is not minimally encoded');
  }
  const extranonceLength = s.u8();
  if (extranonceLength < 1 || extranonceLength > MAX_EXTRANONCE_BYTES) fail('extranonce length');
  const extranonce = s.bytes(extranonceLength);
  const tagLength = s.u8();
  if (tagLength > MAX_TAG_BYTES) fail('tag length');
  const tag = s.bytes(tagLength);
  s.end();

  if (!r.bytes(4).equals(SEQUENCE)) fail('sequence');
  if (r.u8() !== 2) fail('must have two outputs');
  if (!r.bytes(8).equals(NO_VALUE)) fail('miner output value'); // the reward is defined by consensus, not written here
  if (!r.bytes(4).equals(SCRIPT_HEAD)) fail('miner output script');
  const minerId = r.bytes(20);
  if (!r.bytes(2).equals(SCRIPT_TAIL)) fail('miner output script');
  if (!r.bytes(8).equals(NO_VALUE)) fail('state commitment output value');
  if (!r.bytes(COMMIT_HEAD.length).equals(COMMIT_HEAD)) fail('state commitment output');
  const stateRoot = r.bytes(32);
  if (!r.bytes(4).equals(LOCKTIME)) fail('locktime');
  r.end();
  return { height, minerId, extranonce, tag, stateRoot };
}
