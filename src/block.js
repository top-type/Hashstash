// Block layout: the 80-byte Bitcoin header, then the coinbase and the transactions,
// each prefixed with its length.
import { Writer, Reader, sha256d } from './util.js';
import { parseHeader, serializeHeader, hashHeader } from './pow.js';
import { parseCoinbase } from './coinbase.js';
import { MIN_TX_BYTES, txSize } from './tx.js';

/**
 * Both a peer frame and a blocks.dat record use an unsigned four-byte length.
 * This is a format boundary. Use the governed size when admitting a block.
 */
export const MAX_BLOCK_BYTES = 0xffffffff;
/** Room a header and a coinbase are allowed for when a block is filled. */
export const BLOCK_OVERHEAD_BYTES = 400;
/** Bytes a transaction of this length takes in a block: itself, and the count of its bytes before it. */
export const listedBytes = (length) => length + (length < 0xfd ? 1 : length <= 0xffff ? 3 : 5);
// Even at the floor the standard block builder must be able to include a
// proposal to raise the size again. Amounts have fixed-width encodings.
export const MIN_BLOCK_BYTES = BLOCK_OVERHEAD_BYTES + listedBytes(txSize({
  type: 'propose', raise: 1n, mint: 1n, burn: 1n, backing: 1n,
  payments: [], steps: [{ param: 'blocksize', direction: 'up' }],
}));
// A curve network must still be able to include a vote on a size increase.
export const MIN_CURVE_BLOCK_BYTES = BLOCK_OVERHEAD_BYTES + listedBytes(txSize({
  type: 'swap', market: 'pass', side: 'buy', proposal: 1, key: '00'.repeat(32),
  amount: 1n, minOut: 1n, expiry: 1,
}));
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
 * what is there cannot be the start of a block. During file recovery, the length in
 * the record must also agree with every length the partial block already states.
 */
export function blockLength(bytes, recordLength) {
  const r = new Reader(bytes);
  // A coinbase with one-byte height, one-byte extranonce and no tag is 137 bytes.
  const minimumCoinbase = 137;
  if (recordLength !== undefined && recordLength < 80 + 2 + minimumCoinbase) throw new Error('block record is too short');
  try {
    r.bytes(80);
    const count = r.varint();
    if (count < 1) throw new Error('a block needs a coinbase');
    if (recordLength !== undefined && r.pos + 1 + minimumCoinbase + (count - 1) * (MIN_TX_BYTES + 1) > recordLength) {
      throw new Error('more transactions than fit in the block record');
    }
    for (let i = 0; i < count; i++) {
      const length = r.varint();
      if (i === 0 && length > 1000) throw new Error('coinbase too long');
      if (i > 0 && length < MIN_TX_BYTES) throw new Error('a transaction in it is shorter than any transaction can be');
      if (recordLength !== undefined) {
        const left = count - i - 1;
        const available = recordLength - r.pos - length;
        if (available < left * (MIN_TX_BYTES + 1) || (left === 0 && available !== 0)) throw new Error('inconsistent block lengths');
        if (i === 0 && length < minimumCoinbase) throw new Error('coinbase too short');
      }
      const field = r.bytes(length);
      if (i === 0 && recordLength !== undefined) {
        try {
          parseCoinbase(field);
        } catch {
          // The entire declared field was present. A short field inside it is damage.
          throw new Error('invalid coinbase in block record');
        }
      }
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
