// Read signed bytes, never the amounts attributed to them by a server. Re-encoding
// through senderOf also checks canonical lengths, field values and the signature.
import { PUBLIC_KEY_BYTES, SIGNATURE_BYTES, fromHex, toHex, sha256d, senderOf, encodeAddress } from './hashstash.js';
import { POLICY_FIELDS, isPolicyAmount, validateSetting, proposalTotal } from './curve-policy.js';

const types = [null, 'transfer', null, null, null, 'back', 'buyback', 'setmemo', 'swap', 'propose', 'transfer', 'setmemo', 'transfer', 'transfer'];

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
  const code = number(1);
  const type = types[code];
  if (!type) throw new Error('Unknown transaction type');
  take(PUBLIC_KEY_BYTES);
  const tx = { type, nonce: number(8), born: number(8), fee: amount() };
  if (code === 10 || code === 11 || code === 13) {
    tx.storageFee = amount();
    if (!tx.storageFee) throw new Error('Invalid zero storage fee');
  }
  if (type === 'transfer') tx.to = toHex(take(20));
  if (type === 'transfer' || type === 'buyback') tx.amount = amount();
  if (code === 12 || code === 13) {
    tx.expiry = number(8);
    if (!Number.isSafeInteger(tx.expiry) || tx.expiry < 1) throw new Error('Invalid transfer expiry');
  }
  if (type === 'propose') {
    Object.assign(tx, { burn: amount(), backing: amount(), payments: [] });
    const n = count();
    if (n * 36 + 2 > end - pos) throw new Error('Incomplete proposal payments');
    for (let i = 0; i < n; i++) tx.payments.push({ to: toHex(take(20)), amount: amount() });
    tx.raise = proposalTotal(tx);
    const mask = number(2);
    if (mask >> POLICY_FIELDS.length) throw new Error('Unknown curve policy field');
    tx.policy = {};
    for (const [i, key] of POLICY_FIELDS.entries()) {
      if (mask & (1 << i)) tx.policy[key] = validateSetting(key, isPolicyAmount(key) ? amount() : number(4));
    }
  }
  if (type === 'swap') {
    tx.side = ['buy', 'sell'][number(1)];
    tx.market = ['spot', 'both', 'pass', 'fail'][number(1)];
    tx.amount = amount();
    tx.minOut = amount();
    tx.expiry = number(8);
    if (tx.market !== 'spot') {
      tx.proposal = number(4);
      tx.key = toHex(take(32));
    }
  }
  if (type === 'back') {
    tx.proposal = number(4);
    tx.key = toHex(take(32));
    tx.amount = amount();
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
  if (tx.type === 'transfer' && tx.expiry !== undefined && height > tx.expiry) throw new Error('Transfer confirmed after expiry');
  return { id, tx, height, blockHash: hash, status: 'confirmed', confirmations: tip.height - height + 1,
    time: new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(68, true) };
}

// Estimate funds for the next block from the proven account.
// Unconfirmed incoming transfers and refunds are never counted as spendable.
export function project(account, status) {
  // The curve can settle back to Spot at block start. Credits arrive after
  // trading and no storage charges accrue while the account is idle.
  const curve = status.nextBlock?.curve;
  if (status.curve && !curve) throw new Error('Missing verified next-block market');
  const { exists, born, hashes, stash, memo, locked } = account;
  return { ...account, nextNonce: account.nonce, pending: { exists, born, hashes, stash, memo, locked, curve } };
}
