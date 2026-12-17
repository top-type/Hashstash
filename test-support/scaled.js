// The network's own numbers are far too big for a unit test: its first block takes six
// million billion hashes and a proposal needs half a day. The tests run the same rules on small numbers, so a
// block takes a moment and every amount can be checked by hand. This is not another
// network: it is the one set of rules with different inputs.
import { getParams } from '../src/params.js';

const SMALL = {
  initialBits: 0x1f00ffff, // about 65 thousand expected hashes per block
  targetSpacing: 5,
  stashPerSecond: 1n, // one atomic unit per second of the governance clock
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
export const scaled = (overrides = {}) => {
  const small = { ...SMALL, ...overrides };
  return getParams({ easiestBits: small.initialBits, ...small });
};
