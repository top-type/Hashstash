// The network's parameters. There is one network, and these are its numbers.
//
// Ten of them are only starting values, because a proposal can halve them or raise them by
// half once the chain runs (see "Governed parameters" in consensus.js): stashPerDay,
// rentDivisor, minFee, minBackingDivisor, leadPeriod, stabilityWindow, feeSplit,
// targetSpacing, maxBlockBytes and maxCandidates.
import { MAX_U128 } from './util.js';
import { bitsToTarget, BLOCK_TIME_MASK, MAX_BLOCK_TIME } from './pow.js';
import { MIN_BLOCK_BYTES, MAX_BLOCK_BYTES } from './block.js';

// Isolate chain data and desktop mining settings from previous launches.
export const NETWORK_DIR = 'launch-981486';
export const SECONDS_PER_DAY = 86_400n;

export const PARAMS = Object.freeze({
  hrp: 'hash', // address prefix
  // Bitcoin block 981486 supplies the launch timestamp and the public anchor.
  // No network request or operator clock is used to derive the chain ID.
  genesisTime: 1798156326, // 2026-12-24 23:52:06 UTC
  genesisMessage: 'hashstash: hashes to spend, stash to hold. Not before Bitcoin block 981486, 0000000000000000000031107e00bf53a88a58dca1cd3ed73ca01655b30b0920. Buyback carry-forward v7',

  // Mining
  easiestBits: 0x1d00ffff, // Bitcoin difficulty 1: the easiest a block can ever be
  // 50 EH of work per day (~578.7 TH/s) at one block a minute. From block 1's
  // target the difficulty follows observed hashrate, down to the easiest block.
  initialBits: 0x1a021344,
  targetSpacing: 60, // seconds between blocks to begin with: one a minute
  asertHalflife: 6 * 3600, // difficulty doubles/halves per this much schedule drift
  maxFutureTime: 7200, // a block's timestamp may be at most this far ahead of the node's clock
  maxBlockBytes: 16 * 1024, // 16 KiB, room for 66 plain transfers
  extranonce1Size: 4, // chosen by the node per mining connection
  extranonce2Size: 8, // rolled by the miner
  coinbaseTag: '/hashstash/',
  versionRollingMask: 0x1fffe000, // header version bits miners may roll (BIP 320)
  startDifficulty: 8192, // first share difficulty offered to a miner; vardiff takes over

  // Money
  // Atomic units per 86,400 seconds of governance time. Accrual is continuous.
  // The stash step changes the rate. Only a settling auction makes new stash.
  stashPerDay: 1_000n * 10n ** 18n,

  // Rent and minimum backing scale with the block reward. Zero disables a rate.
  // The per-byte rate gives a 64-byte account the former flat rent, within rounding.
  // The launch starts with byte rent. Historical replay fixtures can specify a later switch.
  byteRentHeight: 1,
  rentDivisor: 2 ** 36,
  // Fixed at 5 TH per byte until governance changes it. A transfer costs 0.001205 EH.
  minFee: 5_000_000_000_000n,
  minBackingDivisor: 1, // a new proposal needs at least one block reward of backing
  // Every transaction fee is divided between the miner of its block and the buyback
  // in this ratio: half each. A side set to 0 gets nothing, and no proposal can change that.
  feeSplit: Object.freeze({ miners: 1, buyback: 1 }),

  // Governance
  leadPeriod: 360, // block times the best-backed proposal must hold the lead to be taken up (~6 hours)
  stabilityWindow: 1440, // block times a leading outcome must hold before it locks in (~24 hours)
  // Initial places in the competition. A proposal with more backing can displace
  // the weakest candidate when all places are taken.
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
  if (!Number.isInteger(params.maxCandidates) || params.maxCandidates < 1 || params.maxCandidates > 0xffffffff) {
    throw new Error('maxCandidates must be a whole number from 1 through 4294967295');
  }
  if (!Number.isInteger(params.leadPeriod) || params.leadPeriod < 0) throw new Error('leadPeriod must be a whole number and cannot be negative');
  if ('stashDivisor' in overrides || 'stashPerSecond' in overrides) throw new Error('use stashPerDay to set scheduled issuance');
  const daily = params.stashPerDay;
  if (typeof daily !== 'bigint' || daily < 0n || daily > MAX_U128 * SECONDS_PER_DAY) {
    throw new Error('stashPerDay must be a BigInt from 0 through 86400 × (2^128 - 1) atomic units per day');
  }
  if (params.byteRentHeight !== null && (!Number.isSafeInteger(params.byteRentHeight) || params.byteRentHeight < 1)) {
    throw new Error('byteRentHeight must be a positive block height or null');
  }
  for (const divisor of ['rentDivisor', 'minBackingDivisor']) {
    if (!Number.isSafeInteger(params[divisor]) || params[divisor] < 0) throw new Error(`${divisor} must be a whole number, 0 for off`);
  }
  if (typeof params.minFee !== 'bigint' || params.minFee < 0n) throw new Error('minFee must be a whole number of hashes for a byte, written as a BigInt, 0n for off');
  const { miners, buyback } = params.feeSplit ?? {};
  if (![miners, buyback].every((weight) => Number.isSafeInteger(weight) && weight >= 0) || miners + buyback === 0) {
    throw new Error('feeSplit needs two whole numbers, miners and buyback, that are not both 0');
  }
  return Object.freeze(params);
}
