// Fixed footprint for an account. Counter encodings and balances can change
// on a credit, so only the public memo can grow the bill after creation.
export const ACCOUNT_BYTES = 43;
export const INITIAL_STORAGE_FEE = 20_000_000_000_000_000n; // 0.02 EH per byte

export function storageBytes(tx, recipientExists, currentMemo) {
  if (tx.type === 'transfer') {
    if (typeof recipientExists !== 'boolean') throw new Error('Missing recipient account state');
    return recipientExists ? 0 : ACCOUNT_BYTES;
  }
  if (tx.type !== 'setmemo') return 0;
  return Math.max(0, ((tx.memo?.length ?? 0) - (currentMemo?.length ?? 0)) / 2);
}

export function storageCost(tx, recipientExists, currentMemo, rate) {
  return BigInt(storageBytes(tx, recipientExists, currentMemo)) * rate;
}
