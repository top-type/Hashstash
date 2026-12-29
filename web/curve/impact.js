import { afterSwap } from './wallet.js';

const amounts = ({ reserve, supply }) => ({ reserve, supply });

// Use the exact quote even when a small order rounds by a whole atom. Both
// conditional books remain visible when only one of them has a trade.
export function priceImpact(curve, estimate = null) {
  if (!curve) return [];
  const next = afterSwap(curve, estimate);
  const names = curve.round ? ['pass', 'fail'] : ['spot'];
  return names.map(name => {
    const before = amounts((curve.round ?? curve)[name]);
    const after = amounts((next.round ?? next)[name]);
    const leg = estimate?.legs.find(item => item.name === name) ?? null;
    return { name, before, after, leg };
  });
}

// At a fixed reserve ratio the ratio cancels in the price comparison.
export function priceChange(before, after) {
  if (!before?.supply || !before.reserve || !after?.supply || !after.reserve) return null;
  const base = before.reserve * after.supply;
  const diff = after.reserve * before.supply - base;
  if (!diff) return '0%';
  const sign = diff < 0n ? '−' : '+';
  const scaled = (diff < 0n ? -diff : diff) * 10000n;
  if (scaled < base) return sign + '<0.01%';
  const bp = (scaled + base / 2n) / base;
  return sign + (bp / 100n) + '.' + String(bp % 100n).padStart(2, '0') + '%';
}

// Floating point is confined to drawing the smooth curve. The axes use
// whole stash and EH per stash, both of which have 18 fractional digits.
export function marginalPrice(book, ratio) {
  if (!book?.supply || !book.reserve || !Number.isInteger(ratio) || ratio <= 0 || ratio >= 1e6) return null;
  const price = Number(book.reserve) * 1e6 / (Number(book.supply) * ratio);
  return Number.isFinite(price) && price > 0 ? price : null;
}

export function priceAt(book, ratio, supply) {
  const start = marginalPrice(book, ratio);
  if (start === null || !Number.isFinite(supply) || supply < 0) return null;
  if (supply === 0) return 0;
  const anchor = Number(book.supply) / 1e18;
  if (supply === anchor) return start;
  // P(s) = P(S) × (s / S)^((1 − r) / r). Work in logs so the power
  // cannot overflow before multiplication by a small starting price.
  const relative = (supply - anchor) / anchor;
  const logRatio = Math.abs(relative) < 0.5 ? Math.log1p(relative) : Math.log(supply) - Math.log(anchor);
  const price = Math.exp(Math.log(start) + logRatio * (1e6 - ratio) / ratio);
  return Number.isFinite(price) && price > 0 ? price : null;
}
