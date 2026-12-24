// Verify the header's height with a synced Bitcoin mainnet node before using it.
import { genesis } from '../src/block.js';
import { displayHash, hashHeader, parseHeader } from '../src/pow.js';

const input = process.argv[2];
if (process.argv.length !== 3 || !/^[0-9a-fA-F]{160}$/.test(input)) {
  throw new Error('Supply the 80-byte Bitcoin mainnet header at height 981486 in hex');
}
const header = Buffer.from(input, 'hex');
const bitcoinHash = displayHash(hashHeader(header));
const genesisTime = parseHeader(header).time;
const genesisMessage = `hashstash: hashes to spend, stash to hold. Not before Bitcoin block 981486, ${bitcoinHash}. Buyback carry-forward v7`;
const result = genesis({ genesisTime, genesisMessage, initialBits: 0x1a021344 });
console.log(JSON.stringify({
  bitcoinHeight: 981486, bitcoinHash, genesisTime, genesisMessage,
  chainId: displayHash(result.hash),
}, null, 2));
