// The network's parameters. There is one network, and these are its numbers.
//
// Nine of them are only starting values, because a proposal can halve them or raise them by
// half once the chain runs (see "Governed parameters" in consensus.js): stashDivisor,
// rentDivisor, minFee, minBackingDivisor, leadPeriod, stabilityWindow, feeSplit,
// targetSpacing and maxBlockBytes.
import { bitsToTarget, BLOCK_TIME_MASK, MAX_BLOCK_TIME } from './pow.js';
import { MIN_BLOCK_BYTES, MAX_BLOCK_BYTES } from './block.js';

export const PARAMS = Object.freeze({
  hrp: 'hash', // address prefix
  // The first block of all is fixed by these two. The message names a Bitcoin block mined
  // minutes before it was written, which shows the chain cannot have been started before
  // then; the time is that Bitcoin block's own. Block timing is anchored at block 1, not here.
  // Each time the chain was started again from its first block, last on 2026-12-08, these
  // changed with it, so that nothing signed for a chain before is good on this one.
  genesisTime: 1796732436, // 2026-12-08 12:20:36 UTC
  genesisMessage: 'hashstash: hashes to spend, stash to hold. Not before Bitcoin block 979276, 000000000000000000016788784b69e7966ca5b37bc3bebb25fe73e04520e437',

  // Mining
  easiestBits: 0x1d00ffff, // Bitcoin difficulty 1: the easiest a block can ever be
  // Block 1. The chain starts on rented hashrate, so it starts as hard as a miner of
  // 100 TH/s needs for one block every minute: 6 x 10^15 expected hashes, difficulty
  // about 1.4 million. From there the difficulty follows the hashrate block by block, and
  // falls as far as the easiest block if the hashrate leaves.
  initialBits: 0x1a0c0275,
  targetSpacing: 60, // seconds between blocks to begin with: one a minute
  asertHalflife: 6 * 3600, // difficulty doubles/halves per this much schedule drift
  maxFutureTime: 7200, // a block's timestamp may be at most this far ahead of the node's clock
  // The most bytes a block may have, to begin with: room for about 400 transfers. It is
  // the room Bitcoin began with, a megabyte per ten minutes, at this chain's block a minute.
  maxBlockBytes: 100_000,
  extranonce1Size: 4, // chosen by the node per mining connection
  extranonce2Size: 8, // rolled by the miner
  coinbaseTag: '/hashstash/',
  versionRollingMask: 0x1fffe000, // header version bits miners may roll (BIP 320)
  startDifficulty: 8192, // first share difficulty offered to a miner; vardiff takes over

  // Money
  // Three amounts are a fraction of the current block reward, so they keep their meaning
  // as difficulty grows: amount = reward / divisor, and never less than 1. A divisor of 0
  // switches that amount off, and no proposal can switch it on.
  // A block credits its miner the reward in hashes and, on top, this much stash. At 1 the
  // two amounts are equal. Proposals can halve the stash or raise it by half, from there
  // in either direction.
  stashDivisor: 1, // stash credited to a block's miner

  // The starting rent is a guess: no way to derive it. A year of an account costs about
  // 1/2,000 of a block reward at this rate. Proposals correct it a factor of two at a time.
  rentDivisor: 2 ** 30, // rent every account pays per block
  // A transaction pays for its length: at least this many hashes for every byte of it.
  // It is an amount of hashes, not a part of the block reward: 0.000125 EH a byte, which
  // makes a plain transfer (241 bytes) about 0.03 EH, about one US cent of hashing at what
  // rented hashrate cost when the chain began. It stays that many hashes whatever the
  // hashrate does, until a proposal moves it.
  minFee: 125_000_000_000_000n,
  minBackingDivisor: 100, // a new proposal needs backing of at least 1% of a block reward
  // Every transaction fee is divided between the miner of its block and the buyback
  // in this ratio: half each. A side set to 0 gets nothing, and no proposal can change that.
  feeSplit: Object.freeze({ miners: 1, buyback: 1 }),

  // Governance
  leadPeriod: 360, // block times the best-backed proposal must hold the lead to be taken up (~6 hours)
  stabilityWindow: 360, // block times a leading outcome must hold before it locks in (~6 hours)
  maxPayments: 32, // most payment lines a proposal's instruction may carry
  // Proposals that can compete for consideration at the same time. When it is full, a new
  // one gets in with more backing than the least-backed one there, which leaves. A few
  // places are enough for that: only the best-backed one is ever taken up.
  maxCandidates: 10,

  // Where a node listens
  apiPort: 8442,
  stratumPort: 3333,
  p2pPort: 8443, // where other nodes connect
});

/**
 * The network's parameters. `overrides` replaces some of them: the tests use that to run
 * the same rules on numbers small enough to check by hand, and a chain with different
 * numbers is a different chain.
 */
export function getParams(overrides = {}) {
  const params = { ...PARAMS, ...overrides };
  if (bitsToTarget(params.initialBits) > bitsToTarget(params.easiestBits)) throw new Error('initialBits must not be easier than easiestBits, the easiest a block can be');
  if (!Number.isInteger(params.targetSpacing) || params.targetSpacing < 1 || params.targetSpacing > MAX_BLOCK_TIME) {
    throw new Error(`targetSpacing must be a whole number of seconds from 1 to ${MAX_BLOCK_TIME}, which is what a header can state`);
  }
  if ((params.versionRollingMask & BLOCK_TIME_MASK) !== 0) throw new Error('versionRollingMask must leave the bits that state the block time alone');
  if (!Number.isInteger(params.maxBlockBytes) || params.maxBlockBytes < MIN_BLOCK_BYTES || params.maxBlockBytes > MAX_BLOCK_BYTES) {
    throw new Error(`maxBlockBytes must be a whole number from ${MIN_BLOCK_BYTES} to ${MAX_BLOCK_BYTES}`);
  }
  if (!Number.isInteger(params.stabilityWindow) || params.stabilityWindow < 1) throw new Error('stabilityWindow must be a whole number of at least 1');
  if (!Number.isInteger(params.maxCandidates) || params.maxCandidates < 1) throw new Error('maxCandidates must be a whole number of at least 1');
  if (!Number.isInteger(params.leadPeriod) || params.leadPeriod < 0) throw new Error('leadPeriod must be a whole number and cannot be negative');
  for (const divisor of ['stashDivisor', 'rentDivisor', 'minBackingDivisor']) {
    if (!Number.isSafeInteger(params[divisor]) || params[divisor] < 0) throw new Error(`${divisor} must be a whole number, 0 for off`);
  }
  if (typeof params.minFee !== 'bigint' || params.minFee < 0n) throw new Error('minFee must be a whole number of hashes for a byte, written as a BigInt, 0n for off');
  const { miners, buyback } = params.feeSplit ?? {};
  if (![miners, buyback].every((weight) => Number.isSafeInteger(weight) && weight >= 0) || miners + buyback === 0) {
    throw new Error('feeSplit needs two whole numbers, miners and buyback, that are not both 0');
  }
  return Object.freeze(params);
}
