// In-process block solving. Real mining goes through the Stratum server; this is for
// tests, the demo and other tools that need a block right now at an easy target.
import { serializeHeader, hashHeader, bitsToTarget, targetToBE, hashMeetsBE } from './pow.js';
import { buildCoinbase } from './coinbase.js';
import { merkleRoot } from './merkle.js';
import { serializeBlock } from './block.js';
import { sha256d } from './util.js';
import { BLOCK_VERSION } from './chain.js';

/**
 * Tries nonces (and then extranonces) until the header meets the target.
 * Returns { header, coinbase, hash, hashes }.
 */
export function solve({ version = BLOCK_VERSION, prevHash, bits, time, height, minerId, stateRoot, tag = Buffer.alloc(0), txids = [], extranonce = 0n }) {
  const targetBE = targetToBE(bitsToTarget(bits));
  let hashes = 0;
  for (let en = BigInt(extranonce); ; en += 1n) {
    const extra = Buffer.alloc(12);
    extra.writeBigUInt64LE(BigInt.asUintN(64, en), 0);
    const coinbase = buildCoinbase({ height, minerId, extranonce: extra, tag, stateRoot });
    const root = merkleRoot([sha256d(coinbase), ...txids]);
    const header = serializeHeader({ version, prevHash, merkleRoot: root, time, bits, nonce: 0 });
    for (let nonce = 0; nonce <= 0xffffffff; nonce++) {
      header.writeUInt32LE(nonce, 76);
      const hash = hashHeader(header);
      hashes += 1;
      if (hashMeetsBE(hash, targetBE)) return { header, coinbase, hash, hashes };
    }
  }
}

/** Builds and solves the next block for `chain`, paying `minerId` (20 bytes). Returns the raw block. */
export function mineBlock(chain, { minerId, time, tag, extranonce } = {}) {
  const t = chain.template();
  const solved = solve({
    version: t.version,
    prevHash: t.prevHash,
    bits: t.bits,
    time: time ?? t.time,
    height: t.height,
    minerId,
    stateRoot: t.stateRootFor(minerId),
    tag,
    txids: t.txids,
    extranonce,
  });
  return serializeBlock(solved.header, solved.coinbase, t.txs);
}
