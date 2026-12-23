import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Chain } from '../src/chain.js';
import { displayHash, hashHeader, parseHeader } from '../src/pow.js';
import { getParams, NETWORK_DIR } from '../src/params.js';
import { MAINNET } from '../web/lib/headers.js';

const derive = fileURLToPath(new URL('../scripts/derive-genesis.mjs', import.meta.url));
const bitcoin = '00600120407ac89b93e24a94fbd520749eadbd623d6d4d10f93f01000000000000000000db7628c9a4fba2b343ab3a03fcfcc12b63e2ab06467f0ca08348e6bf2f09cbcef45a2c6b091702171f0e695e';
const successor = '00800220eaec360ebdd0ecfbea67788e2699d03d120b4247fa130000000000000000000023a72cfd318b5f3cbdcf566b56ac2fef81a366d5d2dbdad30d15fff372d9de61565e2c6b09170217e3b9c317';

test('the preannounced Bitcoin header derives the full node and light wallet genesis', () => {
  const header = Buffer.from(bitcoin, 'hex');
  const params = getParams();
  const anchor = hashHeader(header);
  assert.equal(displayHash(anchor), '0000000000000000000013fa47420b123dd099268e7867eafbecd0bd0e36ecea');
  assert.deepEqual(parseHeader(Buffer.from(successor, 'hex')).prevHash, anchor);
  assert.equal(params.genesisTime, parseHeader(header).time);
  assert.equal(NETWORK_DIR, 'launch-981360');
  const result = JSON.parse(execFileSync(process.execPath, [derive, bitcoin]));
  const chain = new Chain({ params });
  assert.deepEqual(result, {
    bitcoinHeight: 981360, bitcoinHash: displayHash(anchor),
    genesisTime: params.genesisTime, genesisMessage: params.genesisMessage,
    chainId: displayHash(chain.chainId),
  });
  assert.equal(result.chainId, MAINNET.chainId);
  assert.equal(chain.tip.height, 0);
  assert.equal(chain.state.minted, 0n);
  assert.equal(chain.state.pendingStash, 0n);
});

test('the genesis derivation requires exactly one complete header in hex', () => {
  for (const args of [[], [bitcoin.slice(2)], [bitcoin, bitcoin], ['g'.repeat(160)]]) {
    assert.throws(() => execFileSync(process.execPath, [derive, ...args], { stdio: 'pipe' }));
  }
});
