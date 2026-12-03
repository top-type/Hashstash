// A throwaway chain on small numbers, kept in memory, with the site in front of it: for
// looking at the site and clicking through it without waiting for real blocks.
//
//   node test-support/preview.js        then open http://127.0.0.1:18442/
//
// It mines with one CPU core to a fixed key, printed below, which the site's wallet can
// open. Blocks come every few seconds, each crediting that key hashes and as much stash,
// and a proposal is taken up after leading for 3 block times.
//
// The key is SHA-256 of the word "preview", so the cold signer opens the same address with
// the passphrase preview: watch the address on the site and sign its requests there to
// try the watch-only flow.
import { startNode } from '../src/node.js';
import { StratumMiner } from '../src/miner.js';
import { keyFromSeed, encodeAddress } from '../src/keys.js';
import { sha256, toHex } from '../src/util.js';
import { scaled } from './scaled.js';

const params = scaled({ targetSpacing: 4, asertHalflife: 40, leadPeriod: 3, stabilityWindow: 5 });
const apiPort = Number(process.env.PORT ?? 18442);
const node = await startNode({ params, dataDir: null, apiPort, stratumPort: apiPort + 1, p2pPort: apiPort + 2, log: (line) => console.log(line) });
const key = keyFromSeed(sha256(Buffer.from('preview')));
const miner = new StratumMiner({ port: node.stratum.port, address: encodeAddress(params.hrp, key.id), worker: 'preview', batch: 2000 });
await miner.connect();

console.log(`\nsite:       http://127.0.0.1:${apiPort}/`);
console.log(`wallet key: ${toHex(key.seed)}   (the mining address; open it under Wallet)\n`);
