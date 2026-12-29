// Optional, disposable search data. The block log and the active branch
// remain authoritative. No index failure can reject or roll back a block.
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseBlock } from './block.js';
import { decodeTx } from './tx.js';
import { fromHex, toHex } from './util.js';

const schema = `
  CREATE TABLE blocks(height INTEGER PRIMARY KEY, hash BLOB NOT NULL);
  CREATE TABLE txs(
    height INTEGER NOT NULL, pos INTEGER NOT NULL,
    id BLOB NOT NULL, sender BLOB NOT NULL, recipient BLOB,
    PRIMARY KEY(height, pos)
  ) WITHOUT ROWID;
  CREATE INDEX ids ON txs(id);
  CREATE INDEX sent ON txs(sender, height, pos);
  CREATE INDEX received ON txs(recipient, height, pos) WHERE recipient IS NOT NULL;
  PRAGMA user_version = 1;
`;

// The two address scans are ordered index seeks. Store a self-transfer once.
const history = `
  SELECT height, pos, id FROM txs WHERE sender = ? AND (height, pos) < (?, ?)
  UNION ALL
  SELECT height, pos, id FROM txs WHERE recipient = ? AND (height, pos) < (?, ?)
  ORDER BY height DESC, pos DESC LIMIT ?
`;

export class FullIndex {
  constructor(chain, log = () => {}) {
    this.chain = chain;
    this.log = log;
    this.height = 0;
    this.wake = () => {
      if (!this.task && this.db && !this.ready) this.task = setImmediate(() => this.advance());
    };
    try {
      // Load SQLite only on nodes which ask for it. Older Node 22 releases
      // can still run an ordinary node without the experimental flag.
      const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
      const file = chain.dataDir ? path.join(chain.dataDir, 'full-index.sqlite') : ':memory:';
      const db = this.db = new DatabaseSync(file);
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -4096;');
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (version === 0) {
        db.exec('BEGIN IMMEDIATE');
        db.exec(schema);
        db.prepare('INSERT INTO blocks VALUES (0, ?)').run(chain.genesis.hash);
        db.exec('COMMIT');
      } else if (version !== 1) throw new Error('Unrecognized index format');
      this.at = db.prepare('SELECT hash FROM blocks WHERE height = ?');
      if (!chain.genesis.hash.equals(this.at.get(0)?.hash)) throw new Error('Index belongs to another chain');
      this.insertBlock = db.prepare('INSERT INTO blocks VALUES (?, ?)');
      this.insertTx = db.prepare('INSERT INTO txs VALUES (?, ?, ?, ?, ?)');
      this.deleteTx = db.prepare('DELETE FROM txs WHERE height = ?');
      this.deleteBlock = db.prepare('DELETE FROM blocks WHERE height = ?');
      this.byId = db.prepare('SELECT height, pos, id FROM txs WHERE id = ? ORDER BY height DESC, pos DESC LIMIT 1');
      this.byAddress = db.prepare(history);
      this.height = db.prepare('SELECT max(height) AS height FROM blocks').get().height;
      this.hash = toHex(this.at.get(this.height).hash);
      chain.on('tip', this.wake);
      this.wake();
    } catch (e) { this.fail(e); }
  }

  get ready() {
    return !!this.db && this.height === this.chain.tip.height && this.hash === this.chain.tip.hex;
  }

  status() {
    const state = { enabled: true, ready: this.ready, height: this.height };
    if (this.failed) state.failed = true;
    return state;
  }

  // Commit a small contiguous batch and yield to P2P, mining and API work.
  // On startup and on every fork, rewind by hash to the common ancestor.
  // A partial build, including a rewind interrupted by a shutdown, is never
  // queried. SQLite commits the block marker and all of its rows together.
  advance() {
    this.task = null;
    if (!this.db || this.ready) return;
    const { chain, db } = this;
    try {
      let height = this.height, hash = this.hash;
      db.exec('BEGIN IMMEDIATE');
      for (let n = 0, bytes = 0; n < 128 && bytes < 256 * 1024; n++) {
        const entry = chain.index[height];
        if (entry?.hex !== hash) {
          if (!height) throw new Error('Index genesis mismatch');
          this.deleteTx.run(height);
          this.deleteBlock.run(height);
          hash = toHex(this.at.get(--height).hash);
          continue;
        }
        if (height === chain.tip.height) break;
        const next = chain.index[++height];
        const raw = chain.rawBlock(height);
        bytes += raw.length;
        const { txs } = parseBlock(raw);
        this.insertBlock.run(height, next.hash);
        for (let pos = 0; pos < txs.length; pos++) {
          const tx = decodeTx(txs[pos]);
          const recipient = tx.type === 'transfer' && tx.to !== tx.sender ? fromHex(tx.to, 20) : null;
          this.insertTx.run(height, pos, tx.id, fromHex(tx.sender, 20), recipient);
        }
        hash = next.hex;
      }
      db.exec('COMMIT');
      this.height = height;
      this.hash = hash;
      this.wake();
    } catch (e) { this.fail(e); }
  }

  // Positions are hints. Read the active block and check the identity before
  // returning a preview, even if the local index has been damaged.
  read(rows) {
    let at, txs;
    return rows.map(({ height, pos, id }) => {
      if (at !== height) {
        txs = parseBlock(this.chain.rawBlock(height)).txs;
        at = height;
      }
      const tx = decodeTx(txs[pos]);
      if (!tx.id.equals(id)) throw new Error('Index points to a different transaction');
      return { height, pos, tx };
    });
  }

  locate(id) {
    if (!this.ready) throw new Error('Index is not current');
    try {
      return this.byId.get(fromHex(id, 32));
    } catch (e) { this.fail(e); throw e; }
  }

  find(id) {
    const row = this.locate(id);
    try {
      return row && this.read([row])[0];
    } catch (e) { this.fail(e); throw e; }
  }

  page(owner, height, pos, limit) {
    if (!this.ready) throw new Error('Index is not current');
    try {
      const key = fromHex(owner, 20);
      const rows = this.byAddress.all(key, height, pos, key, height, pos, limit);
      const items = this.read(rows);
      for (const { tx } of items) {
        if (tx.sender !== owner && !(tx.type === 'transfer' && tx.to === owner)) throw new Error('Index address mismatch');
      }
      return items;
    } catch (e) { this.fail(e); throw e; }
  }

  close() {
    this.chain.off('tip', this.wake);
    if (this.task) clearImmediate(this.task);
    this.task = null;
    const db = this.db;
    this.db = null;
    db?.close();
  }

  fail(e) {
    this.failed = true;
    // Closing the connection also rolls back an incomplete batch.
    try { this.close(); } catch { /* Preserve the original error. */ }
    this.log('Full index unavailable, serving recent history only: ' + e.message);
  }
}
