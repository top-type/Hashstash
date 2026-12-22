// A throwaway chain on small numbers, kept in memory, with the site in front of it: for
// looking at the site and clicking through it without waiting for real blocks.
//
//   node test-support/preview.js        then open http://127.0.0.1:18442/
//
// The preview mines to a fixed test address. Watch the printed address under Wallet
// and sign requests in the cold wallet with the test passphrase "preview".
//
// Proposals open after leading for 3 block times. Try bidding in the fail market
// to buy scheduled stash without passing a proposal.
import { startNode } from '../src/node.js';
import { StratumMiner } from '../src/miner.js';
import { keyFromSeed, seedFromPassphrase, encodeAddress } from '../src/keys.js';
import { scaled } from './scaled.js';
import { previewSite } from './preview-site.js';

const params = scaled({ byteRentHeight: 1, targetSpacing: 4, asertHalflife: 40, leadPeriod: 3, stabilityWindow: 5, stashPerSecond: 100n });
const apiPort = Number(process.env.PORT ?? 18442);
const node = await startNode({ params, dataDir: null, apiPort, stratumPort: apiPort + 1, p2pPort: apiPort + 2, log: (line) => console.log(line) });
const preview = previewSite(params, node.api.port);
node.api.webDir = preview.webDir;
process.once('exit', preview.close);
const key = keyFromSeed(seedFromPassphrase('preview'));
const miner = new StratumMiner({ port: node.stratum.port, address: encodeAddress(params.hrp, key.id), worker: 'preview', batch: 2000 });
const stop = async () => {
  miner.stop();
  await node.close();
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
await miner.connect();

console.log(`\nsite:       http://127.0.0.1:${node.api.port}/`);
console.log(`address:    ${encodeAddress(params.hrp, key.id)}   (the mining address: watch it under Wallet; the cold wallet opens it with the passphrase preview)\n`);
