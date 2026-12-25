import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Chain } from '../src/chain.js';
import { displayHash, hashHeader, parseHeader } from '../src/pow.js';
import { getParams, NETWORK_DIR } from '../src/params.js';
import { MAINNET } from '../web/lib/headers.js';

const derive = fileURLToPath(new URL('../scripts/derive-genesis.mjs', import.meta.url));
const bitcoin = '0020fa26842725ee3be73fcd2680f099bce51c17231260940da801000000000000000000355a274fa21091cc320444effed98e8b8bb1dc1354d0c30bd13d8b563b1baf6326b02d6b0917021773582b4d';
const successor = '0040c43f20090bb35516a03cd73ecda1dc588aa853bf007e10310000000000000000000014415c261d8ea4faeb949f27a2658827a96ad4429e275b41a648f31082b3e7eecbb12d6b09170217354e11c3';

test('the preannounced Bitcoin header derives the full node and light wallet genesis', () => {
  const header = Buffer.from(bitcoin, 'hex');
  const params = getParams();
  const anchor = hashHeader(header);
  assert.equal(displayHash(anchor), '0000000000000000000031107e00bf53a88a58dca1cd3ed73ca01655b30b0920');
  assert.deepEqual(parseHeader(Buffer.from(successor, 'hex')).prevHash, anchor);
  assert.equal(params.genesisTime, parseHeader(header).time);
  assert.equal(NETWORK_DIR, 'launch-981486');
  const result = JSON.parse(execFileSync(process.execPath, [derive, bitcoin]));
  const chain = new Chain({ params });
  assert.deepEqual(result, {
    bitcoinHeight: 981486, bitcoinHash: displayHash(anchor),
    genesisTime: params.genesisTime, genesisMessage: params.genesisMessage,
    chainId: displayHash(chain.chainId),
  });
  assert.equal(result.chainId, MAINNET.chainId);
  assert.equal(chain.tip.height, 0);
  assert.equal(chain.state.minted, 0n);
  assert.equal(chain.state.pendingStash, 0n);
  assert.equal(chain.state.buyback, 0n);
  assert.equal(chain.state.stashSupply, 0n);
  assert.equal(chain.state.burned, 0n);
  assert.equal(chain.state.accounts.size, 0);
  assert.equal(chain.state.candidates.size, 0);
  assert.equal(chain.state.active, null);
  assert.equal(chain.state.nextProposalId, 1);
  chain.close();
});

test('the genesis derivation requires exactly one complete header in hex', () => {
  for (const args of [[], [bitcoin.slice(2)], [bitcoin, bitcoin], ['g'.repeat(160)]]) {
    assert.throws(() => execFileSync(process.execPath, [derive, ...args], { stdio: 'pipe' }));
  }
});
