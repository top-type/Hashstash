import { decodeAddress, exa, parseAmount, txSize, toHex } from '../lib/hashstash.js';
import { quote, tradePosition, effectivePremium, changeReserve } from '../lib/curve.js';
import { storageBytes, storageCost } from '../lib/storage.js';
import { isPolicyAmount, validateSetting, validateTiming } from '../lib/curve-policy.js';
import { makeRequest, readRequest, policyText, POLICY_UNIT, displayAmount, quantity, transferValidity } from './handoff.js';
import { CURVE_ID } from './network.js';

// The header is a glance at both assets. Keep the original amounts for
// transaction inputs, the Wallet view and the link's exact-value tooltip.
const shortNumber = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 4 });
export function headerAmount(value) {
  if (value > 0n && value < 10n ** 14n) return '<0.0001';
  const amount = exa(value);
  const short = shortNumber.format(amount);
  if (short.length > 9) return '≈' + Number(amount).toExponential(2).replace('e+', 'e');
  return short === amount ? amount : '≈' + short;
}

// A nonempty queue can change without changing its size. Only reuse an
// activity lookup while the same sources report an empty queue.
export function activityCacheKey(view, address) {
  const full = !!view.indexPeers?.length;
  const peers = full ? view.indexPeers : view.peers;
  if (peers.some(peer => peer.info.mempool !== 0)) return null;
  return [view.tip.hash, address, full, ...peers.map(peer => peer.origin)].join('|');
}

// The pool balance and pause state refer to the same confirmed block.
export function buybackPause(status) {
  return status.curve?.spot.supply === 0n ? 'Paused until stash is issued' : '';
}

export function hashes(input, optional = false) {
  const text = input.trim();
  if (!text && optional) return 0n;
  if (!/^\d{1,39}$/.test(text) || BigInt(text) >= 1n << 128n) throw new Error('Enter whole hashes within the transaction range');
  const value = BigInt(text);
  if (!optional && !value) throw new Error('Enter a positive amount');
  return value;
}

// Public fields always take EH. Test chains also offer raw inputs for very small rewards.
export function hashUnits(input, selector, allowZero = false) {
  let unit = selector?.value ?? 'eh';
  const read = () => unit === 'eh' ? parseAmount(input.value) : hashes(input.value, true);
  if (selector) selector.oninput = () => {
    try {
      if (input.value.trim()) {
        const amount = read();
        input.value = selector.value === 'eh' ? exa(amount) : String(amount);
      }
      unit = selector.value;
    } catch {
      selector.value = unit;
      input.focus();
    }
  };
  return () => {
    const value = read();
    if (!allowZero && !value) throw new Error('Enter a positive amount');
    return value;
  };
}

export function policyValue(key, text) {
  if (POLICY_UNIT[key] === '%') {
    const scaled = parseAmount(text);
    if (scaled % (10n ** 14n)) throw new Error('A percentage can have up to four decimal places');
    try { return validateSetting(key, Number(scaled / 10n ** 14n)); }
    catch {
      if (key === 'ratio') throw new Error('Enter a reserve target above 0% and below 100%');
      if (key === 'miners') throw new Error('Enter a miner share from 0% to 100%');
      throw new Error('Enter a percentage from 0% to 429496.7295%');
    }
  }
  if (isPolicyAmount(key)) return validateSetting(key, hashes(text, true));
  if (!/^\d{1,10}$/.test(text)) throw new Error('Enter a whole number');
  return validateSetting(key, Number(text));
}

export function memoBytes(value) {
  return value.length ? toHex(new TextEncoder().encode(value)) : null;
}

export function effectivePremiumText(reference, ratio) {
  if (ratio === 900000 || !reference) return policyText('premium', reference);
  const pct = effectivePremium(reference, ratio) / 10000;
  return '≈ ' + pct.toLocaleString('en-US', { maximumSignificantDigits: 6, useGrouping: false }) + '%';
}

export function draftPayment(route, recipient, value, memo, lastBlock = '') {
  if (route !== 'transfer' && route !== 'buyback') throw new Error('Choose the payment destination');
  const payment = { type: route, amount: hashes(value), memo: memoBytes(memo) };
  if (route === 'transfer') payment.to = decodeAddress(recipient.trim());
  const text = lastBlock.trim();
  if (text) {
    if (route !== 'transfer') throw new Error('Only a transfer can have a payment expiry');
    const expiry = Number(text);
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(expiry) || expiry < 1) throw new Error('Enter a positive whole block height');
    payment.expiry = expiry;
  }
  return payment;
}

export function transferLabel(tx, address) {
  const value = displayAmount(tx.amount);
  const direction = tx.to === tx.from ? 'to self' : tx.from === address ? 'to ' + tx.to : 'from ' + tx.from;
  return value + ' ' + direction + ' · ' + transferValidity(tx);
}

// Earlier trades can still move the next-block quote.
// Round the 0.5% allowance toward the user, keeping the minimum positive.
export function relaxedMinimum(quote) {
  return quote - quote / 200n;
}

// An explicit edit may reprice a shortcut, a new block never may. A manually
// typed floor belongs to the user until they change the market or direction.
export function updateSwapLimit(field, edit, estimate, unit = 'hashes') {
  if (edit === 'market' || edit === 'side') field.value = '';
  if (edit === 'minimum' || edit === 'market' || edit === 'side') delete field.dataset.auto;
  if (edit === 'allow') field.dataset.auto = '1';
  if (!field.dataset.auto || (edit !== 'allow' && edit !== 'amount')) return;
  if (!estimate) { field.value = ''; return; }
  const floor = relaxedMinimum(estimate.minimum);
  field.value = estimate.output === 'stash' || unit === 'eh' ? exa(floor) : String(floor);
}

export function canSellStash(curve, market) {
  if (!curve) return false;
  const { round, spot } = curve;
  if (!round) return market === 'spot' && spot.supply > 0n;
  if (market === 'both') return round.pass.supply > 0n && round.fail.supply > 0n;
  return (market === 'pass' || market === 'fail') && round[market].supply > 0n;
}

// At execution both legs must independently meet the signed minimum.
export function quoteSwap(curve, locked, { market, side, amount }) {
  if (!curve) throw new Error('Trading starts after the first block');
  const { round, ratio, spot } = curve;
  const buy = side === 'buy';
  const input = buy ? 'hashes' : 'stash';
  const output = buy ? 'stash' : 'hashes';
  const conditional = market === 'pass' || market === 'fail';
  if (round ? !(conditional || market === 'both') : market !== 'spot') throw new Error('The market changed. Get a fresh quote');
  const legs = (market === 'both' ? ['pass', 'fail'] : [market]).map((name) => {
    const result = quote(round ? round[name] : spot, ratio, side, amount);
    return { name, result, hashes: buy ? amount : result, stash: buy ? result : amount };
  });
  const minimum = legs.reduce((min, leg) => min < leg.result ? min : leg.result, legs[0].result);
  const position = round
    ? tradePosition(locked, market, side, amount, market === 'fail' ? 0n : legs[0].result,
      market === 'pass' ? 0n : legs.at(-1).result)
    : { debit: amount, immediate: minimum, lock: null };
  return { legs, input, output, minimum, ...position };
}

export function settlement(lock, name) {
  return { hashes: lock?.[name + 'Hashes'] ?? 0n, stash: lock?.[name + 'Stash'] ?? 0n };
}

// Net balance after this swap, excluding all other activity and payouts.
export function swapBalances(pending, curve, tx, estimate) {
  const spendable = {
    hashes: pending.hashes - tx.fee,
    stash: pending.stash,
  };
  spendable[estimate.input] -= estimate.debit;
  spendable[estimate.output] += estimate.immediate;
  const result = { spendable };
  if (tx.market === 'spot') {
    result.net = { hashes: spendable.hashes - pending.hashes, stash: spendable.stash - pending.stash };
    return result;
  }
  let empty = false;
  for (const name of ['pass', 'fail']) {
    const credit = settlement(estimate.lock, name);
    const stash = spendable.stash + credit.stash;
    result[name] = { hashes: spendable.hashes + credit.hashes, stash };
    // The only supply change here is the trader's net change in this outcome.
    const before = pending.stash + settlement(pending.locked[0], name).stash;
    if (curve.round[name].supply + stash === before) empty = true;
  }
  if (empty) result.pass = null;
  return result;
}

// Only explicit swaps change the books in a trade preview.
export function afterSwap(curve, estimate) {
  if (!estimate) return curve;
  const next = { ...curve, round: curve.round && { ...curve.round } };
  const books = next.round ?? next;
  const sign = estimate.input === 'hashes' ? 1n : -1n;
  for (const leg of estimate.legs) {
    const b = { ...books[leg.name] };
    changeReserve(b, sign * leg.hashes);
    b.supply += sign * leg.stash;
    books[leg.name] = b;
  }
  return next;
}

// Only proceeds available under either outcome can pay a fee.
export function checkFunds(pending, tx, estimate) {
  let available = pending.hashes;
  if (tx.type === 'swap' && tx.side === 'sell') {
    if (pending.stash < estimate.debit) throw new Error('Insufficient available stash');
    available += estimate.immediate;
  } else if (tx.type === 'swap') available -= estimate.debit;
  else if (tx.type === 'propose') available -= tx.backing;
  else if (tx.type !== 'setmemo') available -= tx.amount;
  if (available < 0n) throw new Error('Insufficient hashes for this amount');
  const cost = tx.fee + (tx.storageFee ?? 0n);
  if (available < cost) {
    const fees = tx.storageFee ? 'network and storage fees' : 'network fee';
    throw new Error('Need ' + quantity(cost - available) + ' more to cover the ' + fees);
  }
}

function storageQuote(tx, { account, status }) {
  const recipient = account.recipient;
  if (tx.type === 'transfer' && recipient?.id !== tx.to) throw new Error('Missing verified recipient');
  const rate = status.curve.storage;
  const bytes = storageBytes(tx, recipient?.exists, account.pending.memo);
  const fee = storageCost(tx, recipient?.exists, account.pending.memo, rate);
  if (fee >= 1n << 128n) throw new Error('Storage fee exceeds the transaction range');
  return { bytes, rate, fee };
}

// Read in proof batches from the same tip as the candidate index. A full
// competition requires a strictly higher bid than the least-backed entry.
export async function verifiedCandidates(view) {
  const names = view.ids.map((id) => 'c' + id);
  const proven = await view.leaves(names);
  return names.map((name, i) => {
    const proposal = proven.get(name);
    if (proposal?.id !== view.ids[i]) throw new Error('Missing verified proposal');
    return proposal;
  });
}

export function minimumBacking(status, candidates) {
  const { competing, maxCandidates } = status.governance;
  const floor = status.minimums.backing;
  if (competing < maxCandidates) return floor;
  if (candidates?.length !== competing) throw new Error('Missing verified competition');
  const least = candidates.reduce((a, b) => a.backed <= b.backed ? a : b);
  return least.backed >= floor ? least.backed + 1n : floor;
}

export async function signingContext(wallet, address, tx) {
  const context = await wallet.signing(address, tx);
  const { competing, maxCandidates } = context.status.governance;
  if (tx.type === 'propose' && competing >= maxCandidates) {
    context.candidates = await verifiedCandidates(context.snapshot);
    context.snapshot.requireCurrent();
  }
  return context;
}

export function validate({ from, tx, chain }, context) {
  const { account, status } = context;
  if (chain !== CURVE_ID || status.chainId !== chain || account.address !== from) throw new Error('Network or watched address changed');
  if (tx.type === 'transfer' && tx.expiry !== undefined) {
    if (!Number.isSafeInteger(tx.expiry) || tx.expiry < 1) throw new Error('Enter a positive whole block height');
    if (tx.expiry <= status.height) throw new Error(`Transfer expired at block ${tx.expiry}. Choose block ${status.height + 1} or later and sign again.`);
  }
  const { pending, nextNonce } = account;
  if (!pending.exists || pending.born !== tx.born || tx.nonce !== nextNonce || account.waiting) throw new Error('Review the updated account before signing');
  const storage = storageQuote(tx, context);
  if (storage.fee !== (tx.storageFee ?? 0n)) throw new Error('The storage fee changed. Review a new request');
  const size = txSize(tx);
  if (size > status.nextBlock.maxTxBytes) throw new Error('Transaction exceeds the current block size');
  if (tx.fee < status.minimums.feePerByte * BigInt(size)) throw new Error('The network fee increased. Review a new request');
  const curve = pending.curve ?? status.nextBlock.curve;
  let estimate;
  if (tx.type === 'swap') {
    if (tx.expiry <= status.height) throw new Error('Choose an expiry after the current block');
    estimate = quoteSwap(curve, pending.locked[0], tx);
    if (estimate.minimum < tx.minOut) throw new Error('The quote is below your minimum output');
  } else if (tx.type === 'propose') {
    if (!curve?.spot.supply) throw new Error('Buy some stash to open the reserve before proposing');
    validateTiming(tx.policy, curve);
    const minimum = minimumBacking(status, context.candidates);
    if (minimum >= 1n << 128n) throw new Error('The current competition cannot be outbid');
    if (tx.backing < minimum) throw new Error(`Back this proposal with at least ${quantity(minimum)}`);
  } else if (tx.type === 'setmemo') {
    if (tx.memo === pending.memo) throw new Error('The account memo is unchanged');
  }
  checkFunds(pending, tx, estimate);
  const memoAtRisk = tx.type === 'setmemo' && !!tx.memo &&
    pending.hashes === tx.fee + storage.fee && !pending.stash &&
    !account.backing.length && !pending.locked.length;
  const balances = estimate && swapBalances(pending, curve, tx, estimate);
  return { estimate, balances, storage, memoAtRisk };
}

// Amounts and charge fields have fixed widths. Include the storage field
// when needed before sizing the transaction, even for a Max calculation.
function withFees(draft, context) {
  const { account, status } = context;
  if (!account.pending.exists) throw new Error('Send hashes to this address first');
  const tx = { ...draft, nonce: account.nextNonce, born: account.pending.born };
  const storage = storageQuote(tx, context);
  if (storage.fee) tx.storageFee = storage.fee;
  tx.fee = status.minimums.feePerByte * BigInt(txSize(tx));
  return tx;
}

export function maximumAmount(draft, context) {
  const tx = withFees(draft, context);
  const { pending } = context.account;
  if (txSize(tx) > context.status.nextBlock.maxTxBytes) throw new Error('Transaction exceeds the current block size');
  const sell = tx.side === 'sell';
  const asset = sell ? 'stash' : 'hashes';
  let amount = sell ? pending.stash : pending.hashes - tx.fee - (tx.storageFee ?? 0n);
  if (amount < 0n) throw new Error('Insufficient hashes for fees');
  if (tx.type === 'swap' && tx.market !== 'spot') {
    // A one-sided order can use its own credit. Both needs the same
    // input in each outcome, so only the smaller credit counts.
    const credit = name => settlement(pending.locked[0], name)[asset];
    const pass = credit('pass'), fail = credit('fail');
    amount += tx.market === 'both' ? (pass < fail ? pass : fail) : credit(tx.market);
  }
  if (!amount) throw new Error(sell ? 'No stash available' : 'No hashes available after fees');
  tx.amount = amount;
  if (tx.type === 'swap') {
    const curve = pending.curve ?? context.status.nextBlock.curve;
    checkFunds(pending, tx, quoteSwap(curve, pending.locked[0], tx));
  }
  return amount;
}

function reviewed(address, draft, context) {
  const { proposalHex, status } = context;
  const tx = withFees(draft, context);
  const text = makeRequest(tx, decodeAddress(address), proposalHex);
  const request = readRequest(text);
  return { text, request, ...validate(request, context), height: status.height, tip: status.tip };
}

export async function prepare(wallet, address, draft) {
  if (!address) throw new Error('Watch a public address first');
  return reviewed(address, draft, await signingContext(wallet, address, draft));
}

// Refresh only a swap in the same market for the same account and nonce.
// A manual floor or deadline stays binding until the user edits the form.
export async function requoteSwap(wallet, previous, { keepMinimum, keepExpiry }) {
  const { tx, from } = previous;
  if (tx.type !== 'swap') throw new Error('Expected a swap');
  const draft = { ...tx };
  // The old default deadline may have elapsed. Compute its replacement
  // from the verified height, never from the untrusted server clock.
  if (!keepExpiry) delete draft.expiry;
  const context = await signingContext(wallet, from, draft);
  const { account, status } = context;
  if (tx.born !== account.pending.born || tx.nonce !== account.nextNonce) {
    throw new Error('Account changed. Review a new swap.');
  }
  const curve = account.pending.curve ?? status.nextBlock.curve;
  const quote = quoteSwap(curve, account.pending.locked[0], tx);
  if (!keepMinimum) draft.minOut = quote.minimum;
  if (!keepExpiry) draft.expiry = status.height + 10;
  return reviewed(from, draft, context);
}
