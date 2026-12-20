import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { eh, said } from '../test-support/amounts.js';

const demo = fileURLToPath(new URL('../scripts/demo.js', import.meta.url));

test('demo confirms every order and settles both auctions on the controlled ledger clock', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [demo], { timeout: 60_000 });
  // The losing backer recovers every hash even though her spendable balance falls.
  assert.match(stdout, said(`Carol got all ${eh(326)} EH back and paid ${eh(372)} EH in rent`));
  assert.match(stdout, /Block 27: proposal 1 has passed/);
  assert.match(stdout, /Block 37: proposal 3 has failed/);
  assert.match(stdout, /12 submitted transactions confirmed on the active chain/);
  assert.match(stdout, /All hashes and all stash are accounted for/);
});
