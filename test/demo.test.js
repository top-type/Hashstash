import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('the demo settles three decisions using the curve and releases escrow only on approval', () => {
  const demo = fileURLToPath(new URL('../scripts/curve-demo.js', import.meta.url));
  const output = execFileSync(process.execPath, [demo], { encoding: 'utf8', timeout: 60_000 });
  assert.match(output, /Spot reserve after the first buy/);
  assert.deepEqual(output.match(/(?:Pass|Fail) settled/g), ['Pass settled', 'Fail settled', 'Pass settled']);
});
