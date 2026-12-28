// node scripts/verify-recovery.js BACKUP_DIR STATUS.json
// Save the node's /status alongside a consistent copy of chain-id, blocks.dat
// and pending.dat (if present). Keep the backup unchanged during the check.
// The JSON report can also serve as the reference for a later restore, in
// which case the transaction IDs and their order must match as well.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { chainId, checkDirectory } from '../deploy/monitor.mjs';
import { Chain } from '../src/chain.js';
import { getPublicParams } from '../src/params.js';
import { displayHash } from '../src/pow.js';

export function verifyRecovery(backup, expected, params = getPublicParams()) {
  const id = chainId(params);
  checkDirectory(backup, id);
  if (expected.chainId !== id) throw new Error('the status snapshot is for a different chain');

  // Startup may trim incomplete records and rebuild caches. Give it a private
  // working copy without any cached ledgers so it replays the full active chain.
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-restore-'));
  try {
    const copy = (name, optional = false) => {
      const source = path.join(backup, name);
      const stat = fs.lstatSync(source, { throwIfNoEntry: !optional });
      if (!stat) return 0;
      if (!stat.isFile()) throw new Error(`expected a regular file at ${source}`);
      const dest = path.join(dataDir, name);
      fs.copyFileSync(source, dest);
      return fs.statSync(dest).size;
    };
    const blocks = copy('blocks.dat');
    const pending = copy('pending.dat', true);
    const chain = new Chain({ params, dataDir });
    try {
      if (chain.fileEnd !== blocks) throw new Error('recovery trimmed blocks.dat');
      if (chain.mempoolBytes + 4 * chain.mempool.length !== pending) {
        throw new Error('recovery discarded bytes from pending.dat');
      }
      const restored = {
        chainId: displayHash(chain.chainId),
        height: chain.tip.height,
        tip: displayHash(chain.tip.hash),
        stateRoot: chain.stateRoot.toString('hex'),
        mempool: chain.mempool.length,
      };
      for (const [name, value] of Object.entries(restored)) {
        if (value !== expected[name]) throw new Error(`restored ${name} is ${value}, expected ${expected[name]}`);
      }
      const pendingIds = chain.mempool.map((tx) => tx.idHex);
      if (expected.pendingIds !== undefined && !isDeepStrictEqual(pendingIds, expected.pendingIds)) {
        throw new Error('restored pending transactions differ from the reference queue');
      }
      return { ...restored, pendingIds };
    } finally {
      chain.close();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    if (process.argv.length !== 4) throw new Error('usage: node scripts/verify-recovery.js BACKUP_DIR STATUS.json');
    const status = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
    const result = verifyRecovery(process.argv[2], status);
    console.log(JSON.stringify(result));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
