import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PUBLIC_CHAIN_ID, PUBLIC_FINAL, PUBLIC_GENESIS } from '../src/public-genesis.js';
import { chainId } from '../deploy/monitor.mjs';

test('the public chain follows the published height and the two Bitcoin mainnet headers', () => {
  const anchor = '00000120835c2be4371d60ea075e12a7a9cdb6c2a6c9a6f98e1101000000000000000000d0ea5098a8989d052ebdb362c1a3d1d9ea834ad8fefeb9b7fab44af1cd5d41b9d549346bda380217dbc24fde';
  const successor = '00005425a81f2f76d7b2415d49a9dbc0d37bb33cc64d3fd14c98010000000000000000006e58e13ab7045a3ed2a71b8f286489d3e0c275daa9c3b2ed2621936fc68880dc924a346bda38021750e7e82e';
  const script = fileURLToPath(new URL('../scripts/derive-curve-genesis.mjs', import.meta.url));
  const record = JSON.parse(execFileSync(process.execPath, [script, '982223', anchor, successor]));
  assert.equal(PUBLIC_FINAL, true);
  assert.equal(record.bitcoinHash, '00000000000000000001984cd13f4dc63cb37bd3c0dba9495d41b2d7762f1fa8');
  assert.equal(record.successor, '000000000000000000011d74d5abdb194d13adf15d5959022644a589d275791c');
  assert.deepEqual(PUBLIC_GENESIS, { genesisTime: record.genesisTime, genesisMessage: record.genesisMessage });
  assert.equal(PUBLIC_CHAIN_ID, record.chainId);
  assert.equal(chainId(), '14b0494accd70ed8d73b1d6e9ccad8d25af489bdc63902f1990455c19fa9f880');
  assert.equal(chainId(), PUBLIC_CHAIN_ID);
});
