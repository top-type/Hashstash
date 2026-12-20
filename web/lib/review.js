// Amounts used in the online preview. The cold wallet independently verifies the
// transaction and proposal. Nothing here is used to sign or to change a request.
import { exa } from './hashstash.js';

// Only one market can settle. A repeated order adds to that side before the ledger
// rounds the cost and takes the larger commitment across the two markets.
export function orderLock(tx, terms, locked) {
  const existing = locked.find((l) => l.proposal === tx.proposal);
  const bid = tx.type === 'bid';
  const book = bid ? existing?.bids : existing?.offers;
  const same = BigInt(book?.[tx.auction] ?? 0) + tx.stash;
  if (same >= 1n << 128n) throw new Error('The combined order is too large');
  const other = BigInt(book?.[tx.auction === 'mint' ? 'nonmint' : 'mint'] ?? 0);
  const required = same > other ? same : other;
  const mint = BigInt(terms.mint);
  const cost = (required * BigInt(terms.raise) + mint - 1n) / mint;
  const hashes = bid ? cost - BigInt(existing?.hashes ?? 0) : 0n;
  const stash = bid ? 0n : required - BigInt(existing?.stash ?? 0);
  if (hashes < 0n || stash < 0n) throw new Error('The market changed. Refresh and review the order again');
  return { hashes, stash };
}

/** Use the same projection as the node's transaction queue, including the next rent charge. */
export function reviewCost(request, account, status, size) {
  const { tx, chain, from, terms } = request;
  const { pending } = account;
  if (!pending) throw new Error('Update the node to see the balance after pending transactions');
  if (status.chainId !== chain || account.address !== from) throw new Error('Network or address changed. Start a new request');
  if (tx.type === 'setmemo') {
    if (!status.rent?.perByte) throw new Error('Account memos are not active on this network');
    if (tx.memo === pending.memo) throw new Error('The account memo is unchanged');
  }
  if (!pending.exists) throw new Error('No funds will be available in the next block. Add hashes before sending');
  if (account.born !== tx.born || pending.born !== tx.born || account.nextNonce !== tx.nonce) throw new Error('The account or its transaction number changed. Start a new request');
  if (size > status.nextBlock.maxTxBytes) throw new Error('This transaction is too large for a block. Try a shorter memo');
  if (tx.fee < BigInt(status.minimums.feePerByte) * BigInt(size)) throw new Error('The minimum fee increased. Start a new request');
  if (tx.amount === 0n || tx.raise === 0n || tx.payments?.some((p) => !p.amount)) throw new Error('Enter an amount greater than zero');
  if (tx.type === 'propose' && tx.backing < BigInt(status.minimums.backing)) throw new Error(`The minimum backing is ${exa(status.minimums.backing)} EH`);

  const lock = terms ? orderLock(tx, terms, pending.locked) : { hashes: 0n, stash: 0n };
  const backing = tx.type === 'propose' ? tx.backing : tx.type === 'back' ? tx.amount : 0n;
  const payment = tx.type === 'transfer' || tx.type === 'buyback' ? tx.amount : 0n;
  const total = payment + backing + lock.hashes + tx.fee;
  const available = BigInt(pending.hashes);
  const availableStash = BigInt(pending.stash);
  if (available < total) throw new Error(`You need ${exa(total)} EH including the fee. You have ${exa(available)} EH available`);
  if (availableStash < lock.stash) throw new Error(`You need ${exa(lock.stash)} more stash to lock. You have ${exa(availableStash)} stash available`);
  const self = tx.type === 'transfer' && tx.to === from;
  return { lock, backing, total, self, remaining: available - total + (self ? payment : 0n), remainingStash: availableStash - lock.stash };
}
