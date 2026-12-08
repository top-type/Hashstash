// Block layout: the 80-byte Bitcoin header, then the coinbase and the transactions,
// each prefixed with its length.
import { Writer, Reader, sha256d } from './util.js';
import { parseHeader, serializeHeader, hashHeader } from './pow.js';
import { MIN_TX_BYTES } from './tx.js';

/**
 * The largest block there can ever be, whatever governance does to the block size: nodes
 * refuse anything bigger before looking at it, on the wire and on disk.
 */
export const MAX_BLOCK_BYTES = 32 * 1024 * 1024;
/** Room a header and a coinbase are allowed for when a block is filled. */
export const BLOCK_OVERHEAD_BYTES = 400;
/**
 * The smallest the block size can be governed down to. A proposal has to be able to get
 * in at any size, to raise it again: the largest one there can be without a memo, with 32
 * payments and a step on every number, is 1,441 bytes.
 */
export const MIN_BLOCK_BYTES = 4499;

/** Bytes a transaction of this length takes in a block: itself, and the count of its bytes before it. */
export const listedBytes = (length) => length + (length < 0xfd ? 1 : length <= 0xffff ? 3 : 5);
/** The longest transaction that fits in this much room of a block, the count of its bytes included. 0 if none does. */
export const longestListed = (room) => (room - 5 > 0xffff ? room - 5 : room - 3 >= 0xfd ? Math.min(room - 3, 0xffff) : Math.max(Math.min(room - 1, 0xfc), 0));

export function serializeBlock(headerBytes, coinbase, txs) {
  const w = new Writer().bytes(headerBytes).varint(1 + txs.length).varbytes(coinbase);
  for (const tx of txs) w.varbytes(tx);
  return w.done();
}

export function parseBlock(raw) {
  const r = new Reader(raw);
  const headerBytes = r.bytes(80);
  const count = r.varint();
  if (count < 1) throw new Error('a block needs a coinbase');
  // No transaction is shorter than MIN_TX_BYTES, so a block cannot list more of them than
  // it has bytes for. Without this, a block-sized message of empty "transactions" would
  // be tens of millions of entries to walk through before anything could be said against it.
  if (count - 1 > (raw.length - 80) / (MIN_TX_BYTES + 1)) throw new Error('it lists more transactions than it has room for');
  const coinbase = r.varbytes(1000);
  const txs = [];
  for (let i = 1; i < count; i++) {
    const tx = r.varbytes(); // as long as it likes: the block's own size is its limit
    if (tx.length < MIN_TX_BYTES) throw new Error('a transaction in it is shorter than any transaction can be');
    txs.push(tx);
  }
  r.end();
  return { headerBytes, header: parseHeader(headerBytes), coinbase, txs, size: raw.length };
}

/**
 * How long the block is that starts at the beginning of `bytes`, going by its own layout:
 * its length in bytes, or null when the bytes run out before the block does. Throws when
 * what is there cannot be the start of a block.
 */
export function blockLength(bytes) {
  const r = new Reader(bytes);
  try {
    r.bytes(80);
    const count = r.varint();
    if (count < 1) throw new Error('a block needs a coinbase');
    r.varbytes(1000);
    for (let i = 1; i < count; i++) {
      if (r.varbytes().length < MIN_TX_BYTES) throw new Error('a transaction in it is shorter than any transaction can be');
    }
  } catch (e) {
    if (e.message === 'unexpected end of data') return null;
    throw e;
  }
  return r.pos;
}

/**
 * The genesis block is fixed by the network parameters. It carries no coins and needs
 * no proof of work; its hash identifies the chain.
 */
export function genesis(params) {
  const headerBytes = serializeHeader({
    version: 1,
    prevHash: Buffer.alloc(32),
    merkleRoot: sha256d(Buffer.from(params.genesisMessage)),
    time: params.genesisTime,
    bits: params.initialBits,
    nonce: 0,
  });
  return { headerBytes, hash: hashHeader(headerBytes) };
}
