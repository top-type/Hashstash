// Fast, isolated curve fixtures. Block timings are in seconds and amounts
// are integer atoms. The easiest target follows the starting target.
import { getCurveParams } from '../src/params.js';

export function scaled(overrides = {}) {
  const initialBits = overrides.initialBits ?? 0x1f00ffff;
  const targetSpacing = overrides.targetSpacing ?? 5;
  return getCurveParams({
    initialBits, easiestBits: initialBits, targetSpacing, maxBlockBytes: 100_000,
    asertHalflife: 60, curveLead: 30, curveWindow: Math.max(30, 3 * targetSpacing),
    minFee: 1n, curveStorage: 0n, curveBacking: 0, startDifficulty: 0.0001,
    ...overrides,
  });
}
