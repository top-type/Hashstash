// A node answers wallet queries from its own mempool and a bounded part of its
// active branch. Absence here is not evidence that a transaction has failed.
import { parseBlock } from './block.js';
import { displayHash } from './pow.js';
import { decodeTx } from './tx.js';

const RECENT_BLOCKS = 1440;
const RECENT_BYTES = 4 * 1024 * 1024;

/** Transactions from one block or from the mempool, in their original order. */
class Transactions {
  constructor(entry) {
    this.height = entry?.height ?? null;
    this.blockHash = entry ? displayHash(entry.hash) : null;
    this.time = entry?.time ?? null;
    this.byId = new Map();
    this.byAddress = new Map();
  }

  add(tx) {
    this.byId.set(tx.id, tx);
    this.forAddress(tx.from, tx);
    // Only direct transfers name a recipient here. Scheduled stash and
    // proposal payments settle later, outside the signed transactions.
    if (tx.type === 'transfer' && tx.from !== tx.to) this.forAddress(tx.to, tx);
  }

  forAddress(address, tx) {
    if (!this.byAddress.has(address)) this.byAddress.set(address, []);
    this.byAddress.get(address).push(tx);
  }

  item(tx, tipHeight) {
    const { height, blockHash, time } = this;
    return {
      id: tx.id, status: height === null ? 'pending' : 'confirmed', tx,
      height, blockHash, time, confirmations: height === null ? 0 : tipHeight - height + 1,
    };
  }
}

/** Build the index only for a node serving these queries. Keep transaction previews
 * instead of signed bytes, keys, signatures and potentially block-sized memos. */
export class RecentTransactions {
  constructor(chain, preview) {
    this.chain = chain;
    this.preview = preview;
    this.blocks = new Map();
    this.waiting = new WeakMap();
    this.tip = null;
  }

  refresh() {
    const { tip, mempool } = this.chain;
    if (tip !== this.tip) {
      // Reuse a block by identity, never by height. Walking back from the new tip
      // drops orphaned results immediately, including after a deep reorganisation.
      const blocks = new Map();
      let bytes = 0;
      for (let e = tip; e.height > 0 && blocks.size < RECENT_BLOCKS; e = e.prev) {
        // Include the latest block whole even if governance allows a larger one.
        if (blocks.size && bytes + e.length > RECENT_BYTES) break;
        bytes += e.length;
        let index = this.blocks.get(e);
        if (!index) {
          index = new Transactions(e);
          for (const raw of parseBlock(this.chain.rawBlock(e.height)).txs) index.add(this.preview(decodeTx(raw)));
        }
        blocks.set(e, index);
      }
      this.blocks = blocks;
      this.tip = tip;
      this.coverage = { tip: displayHash(tip.hash), tipHeight: tip.height, fromHeight: blocks.size ? tip.height - blocks.size + 1 : null };
    }

    // Chain.addTx only appends. Refreshing after a block replaces the array,
    // including when transactions from the old branch return to waiting.
    let pending = this.waiting.get(mempool);
    if (!pending) {
      pending = new Transactions(null);
      this.waiting.set(mempool, pending);
    }
    for (let i = pending.byId.size; i < mempool.length; i++) pending.add(this.preview(mempool[i].tx));
    return pending;
  }

  *sources() {
    yield this.refresh();
    yield* this.blocks.values();
  }

  status(id) {
    for (const source of this.sources()) {
      const tx = source.byId.get(id);
      if (tx) return { ...this.coverage, ...source.item(tx, this.tip.height) };
    }
    return { ...this.coverage, id, status: 'unknown', tx: null, height: null, blockHash: null, time: null, confirmations: 0 };
  }

  activity(address, limit) {
    const items = [];
    for (const source of this.sources()) {
      const related = source.byAddress.get(address);
      if (!related) continue;
      for (let i = related.length - 1; i >= 0; i--) {
        if (items.length === limit) return { ...this.coverage, address, items, more: true };
        items.push(source.item(related[i], this.tip.height));
      }
    }
    return { ...this.coverage, address, items, more: false };
  }
}
