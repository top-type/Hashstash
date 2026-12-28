// Mask bits are permanent wire positions. A zero value is distinct from
// leaving a field out. The standalone signer has an independent encoder.
export const POLICY_FIELDS = Object.freeze([
  'ratio', 'adjustment', 'premium', 'halfLife', 'reverseHalfLife', 'storage', 'fee',
  'backing', 'lead', 'window', 'miners', 'blocktime', 'blocksize', 'candidates',
]);

export function isPolicyAmount(name) {
  return name === 'storage' || name === 'fee';
}

// Pass starts tied. Preserve at least three target intervals, even when
// the same proposal changes both the block target and the window.
export function validateTiming(policy, current) {
  const blocktime = policy.blocktime ?? current.blocktime;
  const window = policy.window ?? current.window;
  if (window < 3 * blocktime) throw new Error('Decision window must be at least ' + 3 * blocktime + ' seconds (three target block intervals)');
}

// The total is implied by the signed instructions. An optional assertion
// from a caller must agree with them, and the total must still fit u128.
export function proposalTotal({ payments, burn, raise }) {
  const total = payments.reduce((sum, p) => sum + p.amount, burn);
  if (total >= 1n << 128n) throw new Error('proposal total exceeds the amount range');
  if (raise !== undefined && raise !== total) throw new Error('payments plus burn must add up to exactly the raise');
  return total;
}

const minimum = { premium: 0, reverseHalfLife: 0, backing: 0, lead: 0, miners: 0, blocksize: 686 };
const maximum = { ratio: 999999, miners: 1000000, blocktime: 8191 };

// A minimal conditional trade is 283 bytes. Its fee must still fit the
// signed u128 field or governance could never trade to lower the rate.
export const MAX_TX_BYTE_FEE = ((1n << 128n) - 1n) / 283n;

export function validateSetting(name, value) {
  if (!POLICY_FIELDS.includes(name)) throw new Error('unknown curve policy field ' + name);
  if (isPolicyAmount(name)) {
    if (typeof value !== 'bigint' || value < 0n || value >= 1n << 128n) throw new Error('invalid curve policy ' + name);
    if (name === 'fee' && value > MAX_TX_BYTE_FEE) throw new Error('The fee for a governance trade would exceed the transaction range');
  } else {
    const low = minimum[name] ?? 1, high = maximum[name] ?? 0xffffffff;
    if (!Number.isInteger(value) || value < low || value > high) {
      throw new Error(name + ' must be a whole number from ' + low + ' to ' + high);
    }
  }
  return value;
}
