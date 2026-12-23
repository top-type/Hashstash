// The network's own numbers are far too big for a unit test. A proposal takes at least
// 30 hours. The tests run the same rules on small numbers, so a
// block takes a moment and every amount can be checked by hand. This is not another
// network: it is the one set of rules with different inputs.
import { getParams, SECONDS_PER_DAY } from '../src/params.js';

// The old ledger replay and fixed-nonce browser vectors depend on these exact bytes.
export const V025_GENESIS = {
  genesisTime: 1797742532,
  genesisMessage: 'hashstash: hashes to spend, stash to hold. Not before Bitcoin block 980877, 00000000000000000001c522baaac4a592dbf562441f1f8e296c85ad956b6fd0. Governed capacity v5',
};

const SMALL = {
  byteRentHeight: null, // older scenarios assert the original flat rate; use 1 for the new network
  initialBits: 0x1f00ffff, // about 65 thousand expected hashes per block
  targetSpacing: 5,
  stashPerDay: SECONDS_PER_DAY, // one atomic unit per second of the governance clock
  maxBlockBytes: 100_000, // exercise multi-byte lengths on both sides of 65,535 bytes
  asertHalflife: 60,

  leadPeriod: 6,
  stabilityWindow: 6,
  rentDivisor: 65_536, // one block reward keeps an account for about 65 thousand blocks
  minFee: 1n, // a transaction pays at least one hash, which is what an account pays in rent for one block
  minBackingDivisor: 0, // off: any backing of at least 1 hash will do
  startDifficulty: 0.0001,
};

/**
 * The network's parameters on small numbers, with `overrides` on top. On small numbers
 * the first block is also the easiest a block can be, unless a test sets easiestBits itself.
 */
export const scaled = ({ stashPerSecond, ...overrides } = {}) => {
  const small = { ...SMALL, ...overrides };
  // Many fixtures use small integer amounts per second to make balances easy to check.
  if (stashPerSecond !== undefined) small.stashPerDay = stashPerSecond * SECONDS_PER_DAY;
  return getParams({ easiestBits: small.initialBits, ...small });
};
