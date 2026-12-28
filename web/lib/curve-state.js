// Curve additions to the state leaves. The node and the light wallet use the
// same field order and widths. See src/statetree.js for the corresponding writer.
import { POLICY_FIELDS, validateSetting, isPolicyAmount } from './curve-policy.js';
export const CLAIM_FIELDS = Object.freeze(['passHashes', 'passStash', 'failHashes', 'failStash']);

function extension(r) {
  if (r.byte() !== 0x43 || r.byte() !== 7) throw new Error('Unknown curve state format');
}

function flag(r) {
  const bit = r.byte();
  if (bit > 1) throw new Error('Invalid curve state flag');
  return bit === 1;
}

function readBook(r) {
  const reserve = r.amount(), supply = r.amount();
  return { reserve, supply, destroyed: r.amount(), burnFraction: r.amount() };
}

// Every flow carries less than one hash of rounding between blocks.
export function validateFractions({ buybackFraction, spot, round }) {
  const valid = n => typeof n === 'bigint' && n >= 0n && n < 1n << 128n;
  if (!valid(buybackFraction) || !valid(spot.burnFraction) ||
      (round && (!valid(round.pass.burnFraction) || !valid(round.fail.burnFraction)))) {
    throw new Error('Invalid curve fraction');
  }
}

export function readCurve(r) {
  extension(r);
  const policy = {};
  for (const key of POLICY_FIELDS) policy[key] = validateSetting(key, isPolicyAmount(key) ? r.amount() : r.count(4));
  const target = validateSetting('ratio', r.count(4)), origin = validateSetting('ratio', r.count(4));
  const since = r.count(8), spot = readBook(r);
  const round = flag(r) ? {
    pass: readBook(r), fail: readBook(r), opened: r.count(8), duration: r.count(8),
    ahead: r.count(8), escrow: r.amount(), premium: r.count(4),
  } : null;
  const curve = { ...policy, target, origin, since, spot, round, buybackFraction: r.amount() };
  validateFractions(curve);
  return curve;
}

// The list is part of the proven totals. Each entry names a separate
// candidate leaf and its refundable backing leaves.
export function readCandidateIds(r, totals) {
  const count = r.count(4), ids = [];
  if (count > totals.curve.candidates || (count > 0) !== !!totals.lead ||
      (count && totals.curve.round)) throw new Error('Invalid proposal index');
  for (let i = 0; i < count; i++) {
    const id = r.count(4);
    if (id <= (ids[i - 1] ?? 0) || id >= totals.nextProposalId) throw new Error('Invalid proposal index');
    ids.push(id);
  }
  if (totals.lead && !ids.includes(totals.lead.id)) throw new Error('Missing proposal leader');
  return ids;
}

export function readPolicy(r) {
  extension(r);
  const mask = r.count(2), policy = {};
  if (mask >= 1 << POLICY_FIELDS.length) throw new Error('Unknown proposal policy field');
  for (const [i, name] of POLICY_FIELDS.entries()) {
    if (mask & (1 << i)) policy[name] = validateSetting(name, isPolicyAmount(name) ? r.amount() : r.count(4));
  }
  return policy;
}

export function readOrder(r, curve) {
  if (curve) {
    extension(r);
    return Object.fromEntries(CLAIM_FIELDS.map(name => [name, r.amount()]));
  }
  return {
    bids: { mint: r.amount(), nonmint: r.amount() }, offers: { mint: r.amount(), nonmint: r.amount() },
    hashes: r.amount(), stash: r.amount(),
  };
}
