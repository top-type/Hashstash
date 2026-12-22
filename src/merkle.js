// Bitcoin's merkle tree over transaction ids. Mining hardware only ever sees the
// coinbase transaction plus the "branch" of sibling hashes needed to rebuild the root.
import { sha256d } from './util.js';

const pair = (a, b) => sha256d(Buffer.concat([a, b]));

/** Merkle root of a list of 32-byte transaction ids (first one is the coinbase). */
export function merkleRoot(txids) {
  if (txids.length === 0) throw new Error('a block needs at least a coinbase');
  let level = txids;
  while (level.length > 1) {
    if (level.length % 2 === 1) level = [...level, level[level.length - 1]];
    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(pair(level[i], level[i + 1]));
    level = next;
  }
  return level[0];
}

/**
 * Sibling hashes on the path from the coinbase (leaf 0) to the root, computed from the
 * ids of the other transactions only. This is the merkle_branch sent in a Stratum job.
 */
export function coinbaseBranch(otherTxids) {
  let level = [null, ...otherTxids]; // null stands in for the coinbase path
  const branch = [];
  while (level.length > 1) {
    if (level.length % 2 === 1) level = [...level, level[level.length - 1]];
    branch.push(level[1]);
    const next = [null];
    for (let i = 2; i < level.length; i += 2) next.push(pair(level[i], level[i + 1]));
    level = next;
  }
  return branch;
}

/** Rebuilds the merkle root from the coinbase id and its branch, as a miner does. */
export function rootFromBranch(coinbaseId, branch) {
  let node = coinbaseId;
  for (const sibling of branch) node = pair(node, sibling);
  return node;
}

/** Index the paths to every transaction in a block for the receipts API.
 * As with merkleRoot, an odd last entry is its own sibling. */
export function transactionPaths(txids) {
  const levels = [];
  for (let level = txids; level.length > 1;) {
    levels.push(level);
    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(pair(level[i], level[i + 1] ?? level[i]));
    level = next;
  }
  return (index) => {
    const path = [];
    for (const level of levels) {
      path.push(level[index ^ 1] ?? level[index]);
      index = Math.floor(index / 2);
    }
    return path;
  };
}
