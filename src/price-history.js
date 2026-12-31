// Recent, independently verifiable curve snapshots. Only the totals proof
// survives each step, never its block, transactions or full ledger.
import { parseBlock } from './block.js';
import { coinbaseBranch } from './merkle.js';
import { sha256d } from './util.js';

export const PRICE_WINDOW = 1440;
// At most 22.5 MiB of compact proof data, under 2 MiB per 120-point page.
const MAX_PROOF = 16 * 1024;

export class PriceHistory {
  constructor(chain, prove) {
    this.chain = chain;
    this.prove = prove;
    this.rows = new Array(PRICE_WINDOW);
  }

  cached(entry) {
    const row = this.rows[entry.height % PRICE_WINDOW];
    return row?.hex === entry.hex ? row : null;
  }

  remember(entry, state, block) {
    // Candidate IDs alone consume eight hex characters each. Avoid even
    // encoding an oversized list, and remember unavailable points too.
    let proof = null;
    if (state.candidates.size * 8 < MAX_PROOF) {
      block ??= parseBlock(this.chain.rawOf(entry));
      proof = this.prove(entry, state, {
        block: entry.height, header: block.headerBytes, coinbase: block.coinbase,
        coinbaseBranch: coinbaseBranch(block.txs.map(sha256d)),
      });
      if (JSON.stringify(proof).length > MAX_PROOF) proof = null;
    }
    const row = { hex: entry.hex, proof };
    this.rows[entry.height % PRICE_WINDOW] = row;
    return row;
  }

  read(heights) {
    if (this.closed) return null;
    const proofs = [];
    let bytes = 0;
    for (const height of heights) {
      const entry = this.chain.index[height];
      let row = this.cached(entry);
      if (!row) {
        const state = this.chain.stateOf(entry);
        bytes += entry.length;
        // Most page refreshes only need the new tip. Never replay a block
        // on the request path. All clients share one background pass.
        if (!state || bytes > 256 * 1024) {
          this.warm();
          return null;
        }
        row = this.remember(entry, state);
      }
      if (!row.proof) return null;
      proofs.push(row.proof);
    }
    return proofs;
  }

  warm() {
    if (this.task || this.failed === this.chain.tip.hex) return;
    const steps = this.backfill();
    const advance = () => {
      this.task = null;
      try {
        const until = performance.now() + 5;
        for (let n = 0; n < 32 && performance.now() < until; n++) {
          if (steps.next().done) return;
        }
        this.task = setImmediate(advance);
      } catch (e) {
        this.failed = this.chain.tip.hex;
        this.chain.log('price history unavailable: ' + e.message);
      }
    };
    this.task = setImmediate(advance);
  }

  *backfill() {
    const { chain } = this;
    let first = Math.max(1, chain.tip.height - PRICE_WINDOW + 1);
    while (first <= chain.tip.height && this.cached(chain.index[first])) first++;
    if (first > chain.tip.height) return;

    // Start at the nearest available ledger, leaving the node's own recent
    // state cache alone. An in-flight reorg invalidates the cursor.
    let entry = chain.index[first], state, block;
    while (!(state = chain.stateOf(entry) ?? chain.ledgerOnDisk(entry))) {
      entry = entry.prev;
      yield;
      if (chain.index[entry.height] !== entry) return;
    }
    for (;;) {
      if (entry.height >= first && entry.height > chain.tip.height - PRICE_WINDOW && !this.cached(entry)) {
        this.remember(entry, state, block);
      }
      if (entry === chain.tip) return;
      yield;
      if (chain.index[entry.height] !== entry) return;
      entry = chain.index[entry.height + 1];
      block = parseBlock(chain.rawOf(entry));
      state = chain.stateOf(entry) ?? chain.run(state, entry, block).state;
    }
  }

  close() {
    this.closed = true;
    clearImmediate(this.task);
    this.task = null;
    this.rows.length = 0;
  }
}
