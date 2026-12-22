// Read signed bytes, never the amounts attributed to them by a server. Re-encoding
// through senderOf also checks canonical lengths, field values and the signature.
import { PUBLIC_KEY_BYTES, SIGNATURE_BYTES, fromHex, toHex, sha256d, senderOf, encodeAddress } from './hashstash.js';
import { orderLock } from './review.js';

const types = [null, 'transfer', 'propose', 'bid', 'offer', 'back', 'buyback', 'setmemo'];
export const PARAMETERS = ['rent', 'fee', 'backing', 'lead', 'window', 'miners', 'stash', 'blocktime', 'blocksize', 'candidates'];
export const DIRECTIONS = ['halve', 'up'];
const auctions = ['mint', 'nonmint'];

export function signedTransaction(hex, chainId, expectedId) {
  if (typeof chainId !== 'string') throw new Error('Missing chain ID');
  const raw = fromHex(hex);
  const id = toHex(sha256d(raw));
  if (expectedId !== undefined && id !== expectedId) throw new Error('Unexpected transaction ID');
  const end = raw.length - SIGNATURE_BYTES;
  let pos = 0;
  const take = (n) => {
    if (pos + n > end) throw new Error('Incomplete transaction');
    pos += n;
    return raw.subarray(pos - n, pos);
  };
  const integer = (n) => BigInt('0x' + toHex(take(n).slice().reverse()));
  const number = (n) => Number(integer(n));
  const count = () => {
    const tag = number(1);
    if (tag === 255) throw new Error('Invalid transaction length');
    return tag < 253 ? tag : number(tag === 253 ? 2 : 4);
  };
  const amount = () => integer(16);
  const type = types[number(1)];
  take(PUBLIC_KEY_BYTES);
  const tx = { type, nonce: number(8), born: number(8), fee: amount() };
  if (type === 'transfer') tx.to = toHex(take(20));
  if (type === 'transfer' || type === 'buyback') tx.amount = amount();
  if (type === 'propose') {
    Object.assign(tx, { raise: amount(), mint: amount(), burn: amount(), backing: amount(), payments: [], steps: [] });
    const n = count();
    if (n * 36 + 2 > end - pos) throw new Error('Incomplete proposal payments');
    for (let i = 0; i < n; i++) tx.payments.push({ to: toHex(take(20)), amount: amount() });
    for (let i = number(1); i > 0; i--) tx.steps.push({ param: PARAMETERS[number(1)], direction: DIRECTIONS[number(1)] });
  }
  if (type === 'back' || type === 'bid' || type === 'offer') {
    tx.proposal = number(4);
    tx.key = toHex(take(32));
    if (type === 'back') tx.amount = amount();
    else {
      tx.auction = auctions[number(1)];
      tx.stash = amount();
    }
  }
  tx.memo = toHex(take(count())) || null;
  const sender = pos === end && senderOf(tx, hex, chainId);
  if (!sender) throw new Error('Invalid transaction signature or encoding');
  return { ...tx, id, from: encodeAddress(sender), to: tx.to && encodeAddress(tx.to), size: raw.length, memoBytes: (tx.memo?.length ?? 0) / 2 };
}

/** Anchor a receipt in our own header chain. Only the transaction identifier
 * from the activity index is used to look up its contents. */
export function receipt(proof, id, chain, tip) {
  if (chain.hashAt(tip.height) !== tip.hash) throw new Error('The verified chain changed. Refresh to check the receipt again');
  const { index, height, branch } = proof;
  const header = fromHex(proof.header, 80);
  const hash = toHex(sha256d(header).reverse());
  if (!Number.isSafeInteger(height) || height < 1 || height > tip.height || hash !== chain.hashAt(height) || hash !== proof.blockHash ||
      !Number.isSafeInteger(index) || index < 1 || !Array.isArray(branch) || branch.length > 32) {
    throw new Error('The receipt is outside the verified chain');
  }
  let at = index;
  let node = fromHex(id, 32);
  for (const sibling of branch) {
    const other = fromHex(sibling, 32);
    node = sha256d(at % 2 ? Uint8Array.of(...other, ...node) : Uint8Array.of(...node, ...other));
    at = Math.floor(at / 2);
  }
  if (at || toHex(node) !== toHex(header.subarray(36, 68))) throw new Error('Invalid transaction proof');
  const tx = signedTransaction(proof.txHex, tip.chainId, id);
  return { id, tx, height, blockHash: hash, status: 'confirmed', confirmations: tip.height - height + 1,
    time: new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(68, true) };
}

// Estimate funds for the next block from the proven account. Charge its rent
// first. Only signed outgoing transactions may reserve money or advance a nonce.
// Unconfirmed incoming transfers and refunds are never counted as spendable.
export function project(account, status, active, outgoing) {
  const rate = status.rent.perBlock;
  const rent = rate * BigInt(status.rent.perByte ? account.size : 1);
  let due = rent;
  let memo = account.memo;
  if (memo && account.hashes < rent) {
    memo = null;
    due -= rate * BigInt(account.memoBytes);
  }
  const locked = account.locked.map((l) => ({ ...l, bids: { ...l.bids }, offers: { ...l.offers } }));
  const exists = account.exists && (account.hashes >= due || account.stash > 0n || locked.some((l) => l.stash > 0n));
  const pending = { exists, born: exists ? account.born : null, locked, memo, hashes: account.hashes > due ? account.hashes - due : 0n, stash: account.stash };
  let nextNonce = account.nonce;
  for (const hex of outgoing) {
    const tx = signedTransaction(hex, status.chainId);
    if (!exists || tx.from !== account.address || tx.born !== account.born || tx.nonce !== nextNonce ||
        tx.fee < status.minimums.feePerByte * BigInt(tx.size)) throw new Error('Waiting transactions disagree with the verified account');
    pending.hashes -= tx.fee;
    if (tx.type === 'transfer' && tx.to === account.address) {
      if (pending.hashes < tx.amount) throw new Error('Waiting transfer requires unconfirmed funds. Wait for a block');
    } else if (tx.type === 'transfer' || tx.type === 'back' || tx.type === 'buyback') pending.hashes -= tx.amount;
    if (tx.type === 'propose') pending.hashes -= tx.backing;
    if (tx.type === 'setmemo') pending.memo = tx.memo;
    if (tx.type === 'bid' || tx.type === 'offer') {
      if (!active || tx.proposal !== active.id || tx.key !== active.key) throw new Error('Waiting order is for a different market');
      const delta = orderLock(tx, active, locked);
      const lock = locked[0] ??= { proposal: tx.proposal, bids: { mint: 0n, nonmint: 0n }, offers: { mint: 0n, nonmint: 0n }, hashes: 0n, stash: 0n };
      lock[tx.type === 'bid' ? 'bids' : 'offers'][tx.auction] += tx.stash;
      lock.hashes += delta.hashes;
      lock.stash += delta.stash;
      pending.hashes -= delta.hashes;
      pending.stash -= delta.stash;
    }
    if (pending.hashes < 0n || pending.stash < 0n) throw new Error('Waiting transactions require unconfirmed funds. Wait for a block');
    nextNonce++;
  }
  return { ...account, pending, nextNonce, rentPerBlock: rent, rentCoversBlocks: rent ? account.hashes / rent : null };
}
