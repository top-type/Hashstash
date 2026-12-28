// This envelope binds a request to the signer’s pinned chain. All amounts, policy
// changes and constraints shown below come from the fields that get signed.
import { encodeAddress, signTx, senderOf, txSize, exa } from '../lib/hashstash.js';
import { toBase64Url, fromBase64Url, memoShown, readHandoffFile, saveHandoffFile } from '../lib/offline.js';
import { signedTransaction } from '../lib/transactions.js';
import { POLICY_FIELDS, isPolicyAmount, validateSetting, validateTiming, proposalTotal } from '../lib/curve-policy.js';
import { CURVE_ID } from './network.js';

const REQUEST = 'hashstash:curve:';
const SIGNED = 'hashstash:curve-signed:';
export const POLICY_LABEL = {
  ratio: 'Reserve target', adjustment: 'Ratio adjustment time', premium: 'Pass premium at a 90% reserve ratio',
  halfLife: 'Buyback half-life', reverseHalfLife: 'Reverse buyback half-life',
  storage: 'Storage fee per new byte', fee: 'Minimum fee per transaction byte',
  backing: 'Minimum backing as a share of the block reward', lead: 'Lead period', window: 'Decision duration',
  miners: 'Miner share of transaction fees', blocktime: 'Target block time', blocksize: 'Maximum block size',
  candidates: 'Competing proposal limit',
};

export const POLICY_UNIT = {
  ratio: '%', premium: '%', miners: '%', backing: '%', adjustment: 'seconds', halfLife: 'seconds',
  reverseHalfLife: 'seconds', storage: 'hashes', fee: 'hashes', lead: 'seconds', window: 'seconds',
  blocktime: 'seconds', blocksize: 'bytes', candidates: '',
};

export function policyNumber(key, value) {
  return String(POLICY_UNIT[key] === '%' ? value / 10000 : value);
}

export function policyText(key, value) {
  if (key === 'reverseHalfLife' && value === 0) return 'Off (0 seconds)';
  if (isPolicyAmount(key)) return quantity(value);
  const unit = POLICY_UNIT[key];
  const number = policyNumber(key, value);
  if (!unit || unit === '%') return number + unit;
  const singular = { seconds: 'second', bytes: 'byte' };
  return number + ' ' + (number === '1' ? singular[unit] ?? unit : unit);
}

function check(ok, message = 'Invalid signing request') {
  if (!ok) throw new Error(message);
}
function fields(obj, names) {
  check(obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every((k) => names.includes(k)));
}
function integer(n, min = 0, max = 0xffffffff) {
  check(Number.isSafeInteger(n) && n >= min && n <= max);
  return n;
}
function amount(text, min = 0n) {
  check(typeof text === 'string' && /^(0|[1-9]\d{0,38})$/.test(text));
  const n = BigInt(text);
  check(n < 1n << 128n && n >= min);
  return n;
}
function recipient(to) {
  check(typeof to === 'string' && /^[0-9a-f]{40}$/.test(to));
  return to;
}
function proposal(t) {
  check(Array.isArray(t.payments));
  const payments = t.payments.map((p) => {
    fields(p, ['to', 'amount']);
    return { to: recipient(p.to), amount: amount(p.amount, 1n) };
  });
  const burn = amount(t.burn);
  const raise = proposalTotal({ payments, burn });
  fields(t.policy, POLICY_FIELDS);
  const policy = {};
  for (const [k, v] of Object.entries(t.policy)) {
    policy[k] = validateSetting(k, isPolicyAmount(k) ? amount(v) : integer(v));
  }
  // The signer knows both values only when the request sets them together.
  if (policy.window !== undefined && policy.blocktime !== undefined) validateTiming(policy);
  check(raise || Object.keys(policy).length, 'Add a payment, a burn or a rule change');
  return { raise, backing: amount(t.backing, 1n), payments, policy, burn };
}

export function readRequest(text) {
  const s = String(text).trim();
  check(s.startsWith(REQUEST), 'Use a curve wallet request');
  const body = JSON.parse(fromBase64Url(s.slice(REQUEST.length)));
  fields(body, ['from', 'chain', 'tx', 'proposalHex']);
  check(body.chain === CURVE_ID, 'Wrong chain for this signer');
  const t = body.tx;
  const common = ['type', 'nonce', 'born', 'fee', 'memo'];
  check(t && Object.hasOwn(t, 'memo') && (t.memo === null || (typeof t.memo === 'string' && /^(?:[a-f0-9]{2})+$/.test(t.memo))));
  const tx = { type: t.type, nonce: integer(t.nonce, 0, Number.MAX_SAFE_INTEGER),
    born: integer(t.born, 0, Number.MAX_SAFE_INTEGER), fee: amount(t.fee), memo: t.memo };
  if (Object.hasOwn(t, 'storageFee')) {
    check(tx.type === 'transfer' || (tx.type === 'setmemo' && tx.memo));
    tx.storageFee = amount(t.storageFee, 1n);
    common.push('storageFee');
  }
  const context = tx.type === 'back' || (tx.type === 'swap' && t.market !== 'spot');
  let terms;
  if (context) {
    check(typeof t.key === 'string' && /^[0-9a-f]{64}$/.test(t.key));
    tx.key = t.key;
    tx.proposal = integer(t.proposal, 1);
    terms = signedTransaction(body.proposalHex, CURVE_ID, tx.key);
    check(terms.type === 'propose' && terms.policy, 'Not a signed curve proposal');
    common.push('key', 'proposal');
  } else check(body.proposalHex === undefined);
  if (tx.type === 'propose') {
    fields(t, [...common, 'burn', 'payments', 'policy', 'backing']);
    Object.assign(tx, proposal(t));
  } else if (tx.type === 'swap') {
    fields(t, [...common, 'market', 'side', 'amount', 'minOut', 'expiry']);
    check(['spot', 'both', 'pass', 'fail'].includes(t.market) && ['buy', 'sell'].includes(t.side));
    Object.assign(tx, { market: t.market, side: t.side, amount: amount(t.amount, 1n),
      minOut: amount(t.minOut, 1n), expiry: integer(t.expiry, 1, Number.MAX_SAFE_INTEGER) });
  } else if (['transfer', 'buyback', 'back'].includes(tx.type)) {
    if (tx.type === 'transfer') {
      tx.to = recipient(t.to);
      common.push('to');
      if (Object.hasOwn(t, 'expiry')) {
        tx.expiry = integer(t.expiry, 1, Number.MAX_SAFE_INTEGER);
        common.push('expiry');
      }
    }
    fields(t, [...common, 'amount']);
    tx.amount = amount(t.amount, 1n);
  } else {
    check(tx.type === 'setmemo');
    fields(t, common);
  }
  txSize(tx); // Check every field against the actual wire encoding before review.
  return { chain: CURVE_ID, from: encodeAddress(recipient(body.from)), tx, terms };
}

export function makeRequest(tx, fromId, proposalHex) {
  const body = { chain: CURVE_ID, from: fromId, tx: { ...tx, memo: tx.memo ?? null }, proposalHex };
  if (tx.type === 'propose') delete body.tx.raise;
  const encoded = REQUEST + toBase64Url(JSON.stringify(body, (_, v) => typeof v === 'bigint' ? String(v) : v));
  const parsed = readRequest(encoded);
  if (tx.raise !== undefined) check(tx.raise === parsed.tx.raise, 'Payments and burn do not match the request');
  return encoded;
}

export function instructions(p) {
  return [
    ...p.payments.map((v) => `Pay ${quantity(v.amount)} to ${encodeAddress(v.to)}`),
    ...(p.burn ? [`Burn ${quantity(p.burn)}`] : []),
    ...Object.entries(p.policy).map(([k, v]) => `${POLICY_LABEL[k]} → ${policyText(k, v)}`),
  ];
}

function grouped(value) {
  return String(value).replace(/^-?\d+/, whole => whole.replace(/\B(?=(\d{3})+$)/g, ','));
}

// Only labels use six significant digits. Keep the decimal point separate
// from the digits so even a one-atom amount survives without a float.
export function compactNumber(decimalString) {
  const parts = /^(-?)(\d+)(?:\.(\d+))?$/.exec(decimalString);
  if (!parts) throw new Error('Expected a decimal number');
  const [, sign, whole, fraction = ''] = parts;
  const digits = (whole + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  let point = digits.length - fraction.length;
  let kept = digits.slice(0, 6);
  if (digits[6] >= '5') kept = String(BigInt(kept) + 1n);
  if (kept.length > 6) point++;
  kept = kept.replace(/0+$/, '');
  const prefix = (/[1-9]/.test(digits.slice(6)) ? '≈ ' : '') + sign;
  if (point < -5) {
    const exponent = String(1 - point).replace(/\d/g, d => '⁰¹²³⁴⁵⁶⁷⁸⁹'[d]);
    return prefix + kept[0] + (kept.length > 1 ? '.' + kept.slice(1) : '') + ' × 10⁻' + exponent;
  }
  if (point <= 0) return prefix + '0.' + '0'.repeat(-point) + kept;
  const integer = grouped(kept.slice(0, point).padEnd(point, '0'));
  return prefix + integer + (point < kept.length ? '.' + kept.slice(point) : '');
}

function formatAmount(n, asset, compact) {
  if (typeof n === 'number' && !Number.isSafeInteger(n)) throw new Error('Expected an exact integer amount');
  n = BigInt(n);
  const format = compact ? compactNumber : grouped;
  if (asset === 'stash') return format(exa(n)) + ' stash';
  if (asset !== 'hashes') throw new Error('Unknown asset');
  const raw = grouped(n) + (n === 1n || n === -1n ? ' hash' : ' hashes');
  // Only small integer counts are easier to scan in raw hashes. Reviews
  // retain the raw count as well as the exact decimal amount above this.
  if ((n < 0n ? -n : n) < 1_000_000n) return raw;
  return format(exa(n)) + ' EH' + (compact ? '' : ' (' + raw + ')');
}

// Signing always shows every digit of the amount, including the raw hashes.
export function quantity(n, asset = 'hashes') {
  return formatAmount(n, asset, false);
}

export function displayAmount(n, asset = 'hashes') {
  return formatAmount(n, asset, true);
}

export function transferValidity(tx) {
  return tx.expiry === undefined ? 'No expiry' : 'Valid through block ' + tx.expiry;
}

export function describeRequest({ tx, from, chain, terms }) {
  const does = [];
  if (tx.type === 'swap') {
    const buy = tx.side === 'buy';
    const input = quantity(tx.amount, buy ? 'hashes' : 'stash');
    const minimum = quantity(tx.minOut, buy ? 'stash' : 'hashes');
    const market = { spot: 'Spot', pass: 'If approved', fail: 'If rejected', both: 'Both markets' }[tx.market];
    does.push(`${market} · ${buy ? 'Buy' : 'Sell'} stash${terms ? ' · proposal ' + tx.proposal : ''}`,
      `Input ${input}. Minimum output ${minimum}. Valid through block ${tx.expiry}.`);
    if (tx.market === 'both') does.push('Both markets must meet the same minimum before fees. Either can fall to that amount. Each uses its own credits first. The rest comes from your spendable balance once.');
    if (tx.market === 'pass' || tx.market === 'fail') does.push('This trade applies only in the selected outcome. You can trade its proceeds again in that market.');
    if (tx.market !== 'spot') does.push('Output shared by both outcomes becomes spendable immediately. The winning market’s remaining credits settle at the end.');
  } else if (tx.type === 'propose') {
    does.push(`Back this proposal with ${quantity(tx.backing)}.`, tx.raise
      ? `If approved, release ${quantity(tx.raise)} from escrow.`
      : 'This proposal only changes rules.', ...instructions(tx));
  } else if (tx.type === 'back') does.push(`Back proposal ${tx.proposal} with ${quantity(tx.amount)}`);
  else if (tx.type === 'transfer') does.push(`Send ${quantity(tx.amount)} to ${encodeAddress(tx.to)}`, transferValidity(tx));
  else if (tx.type === 'buyback') does.push(`Contribute ${quantity(tx.amount)} to the buyback pool. The pool feeds the reserve while stash is outstanding. Any excess stays in the pool for later.`);
  else does.push(tx.memo ? 'Replace the public account memo' : 'Clear the public account memo');
  if (tx.type === 'propose' || tx.type === 'back') {
    does.push('If selected for trading, this backing goes to the buyback even if the proposal fails. Otherwise it is refunded.');
  }
  if (terms) does.push(terms.raise ? `If approved, release ${quantity(terms.raise)} from escrow.` : 'Signed proposal instructions if approved', ...instructions(terms));
  const policy = (terms ?? tx).policy;
  if (policy?.premium !== undefined) does.push('The effective premium scales with the reserve ratio.');
  if (policy?.halfLife !== undefined) does.push('Each buyback half-life moves up to half the remaining pool into the reserve while stash is outstanding. Any excess stays in the pool for later.');
  if (policy?.reverseHalfLife) does.push('Reverse buybacks burn reserve hashes gradually without selling stash. With no other flows, half the reserve burns in one reverse half-life.');
  const facts = [['Network fee', quantity(tx.fee)]];
  if (tx.storageFee) {
    const reason = tx.type === 'transfer' ? 'new account' : 'memo growth';
    facts.push(['One-time storage fee · ' + reason, quantity(tx.storageFee)], ['Total fees', quantity(tx.fee + tx.storageFee)]);
  }
  facts.push(['Automatic sale', 'Fees are fixed in hashes. If hashes run short for fees, the chain sells stash at the execution price. This can use all your remaining spendable stash.'],
    ['From', from], ['Nonce', String(tx.nonce)], ['Account born at', String(tx.born)]);
  if (terms) facts.push(['Proposed by', terms.from], ['Proposal key', tx.key]);
  if (terms?.memo) facts.push(['Proposal memo', memoShown(terms.memo).text]);
  facts.push(['Chain', chain]);
  return { does, facts, memo: tx.memo ? memoShown(tx.memo).text : null };
}

export function signRequest(text, key) {
  const { from, tx, chain } = readRequest(text);
  check(from === encodeAddress(key.id), 'The request is for a different address');
  return SIGNED + signTx(tx, key, chain);
}

export function readAnswer(text, request) {
  const s = String(text).trim();
  check(s.startsWith(SIGNED), 'Use the signed reply from the matching curve signer');
  const hex = s.slice(SIGNED.length);
  const { tx, chain, from } = readRequest(request);
  const sender = senderOf(tx, hex, chain);
  check(sender && encodeAddress(sender) === from, 'The reply does not match the reviewed request');
  return hex;
}

export function openFile(file, kind) {
  return readHandoffFile(file, 'curve-' + kind);
}
export function saveFile(text, kind) {
  return saveHandoffFile(text, 'curve-' + kind);
}
