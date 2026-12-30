// Offline derivation only. Header proofs and linkage cannot prove a height,
// chain membership or that a height was committed to ahead of time.
import { genesis } from '../src/block.js';
import { getLaunchParams } from '../src/params.js';
import { bitsToTarget, DIFF1_TARGET, displayHash, hashHeader, meetsTarget, parseHeader, targetToBits } from '../src/pow.js';

function checkedHeader(hex) {
  if (!/^[0-9a-fA-F]{160}$/.test(hex)) throw new Error('Expected an 80-byte Bitcoin header in hex');
  const bytes = Buffer.from(hex, 'hex');
  const header = parseHeader(bytes);
  const hash = hashHeader(bytes);
  const target = bitsToTarget(header.bits);
  if (target > DIFF1_TARGET || targetToBits(target) !== header.bits || !meetsTarget(hash, target)) {
    throw new Error('Invalid Bitcoin proof of work');
  }
  return { ...header, hash };
}

const [height, first, second] = process.argv.slice(2);
if (process.argv.length !== 5 || !/^[1-9]\d{0,9}$/.test(height)) {
  throw new Error('Usage: node scripts/derive-curve-genesis.mjs HEIGHT HEADER_HEX SUCCESSOR_HEX');
}
const anchor = checkedHeader(first), successor = checkedHeader(second);
if (!successor.prevHash.equals(anchor.hash)) throw new Error('Expected the immediate successor of the anchor');
const bitcoinHash = displayHash(anchor.hash);
const genesisMessage = `Hashstash v0.5.0 / curve / Bitcoin block ${height} / ${bitcoinHash}`;
const params = getLaunchParams({ genesisTime: anchor.time, genesisMessage });
console.log(JSON.stringify({
  bitcoinHeight: Number(height), bitcoinHash, successor: displayHash(successor.hash),
  genesisTime: params.genesisTime, genesisMessage, initialBits: params.initialBits,
  chainId: displayHash(genesis(params).hash),
}, null, 2));
