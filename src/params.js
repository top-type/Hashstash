// The public curve network and the two isolated test profiles share the
// same rule constructor.
import { isIPv4, isIPv6 } from 'node:net';
import { PUBLIC_GENESIS, PUBLIC_FINAL } from './public-genesis.js';
import { MAX_TX_BYTE_FEE, validateTiming } from '../web/lib/curve-policy.js';
import { INITIAL_STORAGE_FEE } from '../web/lib/storage.js';
import { MAX_U128 } from './util.js';
import { bitsToTarget, BLOCK_TIME_MASK, MAX_BLOCK_TIME } from './pow.js';
import { MIN_CURVE_BLOCK_BYTES, MAX_BLOCK_BYTES } from './block.js';

// Isolate chain data and desktop mining settings from previous launches.
export const NETWORK_DIR = 'curve-main-v050';
// The CLI key is independent of the chain. Keep existing addresses accessible.
export const PUBLIC_WALLET = 'wallet-v040.json';
export const PUBLIC_PEERS = Object.freeze(['hashstash.org:8443', '45.76.33.157:8443']);
// Staging builds and both test networks only connect to explicit peers.
export function defaultPeers(params) {
  return params.publicCurve && PUBLIC_FINAL ? PUBLIC_PEERS : [];
}
export const CURVE_DIR = 'curve-local-v11';
export const LAUNCH_DIR = 'curve-rehearsal-v040-r2';

export function privateIPv4(ip) {
  return isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
}

// Never resolve a rehearsal address through DNS. Only the staged profile
// may opt into LAN operation. Both profiles bind to loopback by default.
export function curveHost(params, host) {
  return host === '127.0.0.1' || host === '::1' ||
    (params.launch && (privateIPv4(host) || (isIPv6(host) && /^f[cd][a-f\d]{2}:/i.test(host))));
}

export function curvePeer(params, endpoint) {
  const match = typeof endpoint === 'string' && /^(?:([\d.]+)|\[([\da-f:]+)\]):([1-9]\d{0,4})$/i.exec(endpoint);
  return !!match && Number(match[3]) <= 65535 && curveHost(params, match[1] ?? match[2]);
}

export const PARAMS = Object.freeze({
  hrp: 'hash', // address prefix
  // Default timestamp of the isolated profiles. Public genesis replaces it.
  genesisTime: 1798156326, // 2026-12-24 23:52:06 UTC

  // Mining
  easiestBits: 0x1d00ffff, // Bitcoin difficulty 1: the easiest a block can ever be
  // 50 EH of work per day (~578.7 TH/s) at one block a minute. From block 1's
  // target the difficulty follows observed hashrate, down to the easiest block.
  initialBits: 0x1a021344,
  targetSpacing: 60, // seconds between blocks to begin with: one a minute
  asertHalflife: 6 * 3600, // difficulty doubles/halves per this much schedule drift
  maxFutureTime: 7200, // a block's timestamp may be at most this far ahead of the node's clock
  maxBlockBytes: 16 * 1024, // 16 KiB, room for 66 plain transfers
  extranonce1Size: 4, // chosen by the node per mining connection
  extranonce2Size: 8, // rolled by the miner
  coinbaseTag: '/hashstash/',
  versionRollingMask: 0x1fffe000, // header version bits miners may roll (BIP 320)
  startDifficulty: 8192, // first share difficulty offered to a miner; vardiff takes over

  // Money
  // Fixed at 5 TH per byte until governance changes it. A transfer costs 0.001205 EH.
  minFee: 5_000_000_000_000n,
  curveBacking: 10_000, // 1% of the block reward in parts per million
  curveMiners: 500_000, // half of each transaction fee goes to the miner

  // Governance
  // Initial places in the competition. A proposal with more backing can displace
  // the weakest candidate when all places are taken.
  maxCandidates: 10,

  // Where a node listens
  apiPort: 8442,
  stratumPort: 3333,
  p2pPort: 8443, // where other nodes connect
});

// Validate the shared block and fee rules after applying profile defaults.
function validateBase(params) {
  if (bitsToTarget(params.initialBits) > bitsToTarget(params.easiestBits)) throw new Error('initialBits must not be easier than easiestBits, the easiest a block can be');
  if (!Number.isInteger(params.targetSpacing) || params.targetSpacing < 1 || params.targetSpacing > MAX_BLOCK_TIME) {
    throw new Error(`targetSpacing must be a whole number of seconds from 1 to ${MAX_BLOCK_TIME}, which is what a header can state`);
  }
  if ((params.versionRollingMask & BLOCK_TIME_MASK) !== 0) throw new Error('versionRollingMask must leave the bits that state the block time alone');
  if (!Number.isInteger(params.maxBlockBytes) || params.maxBlockBytes < MIN_CURVE_BLOCK_BYTES || params.maxBlockBytes > MAX_BLOCK_BYTES) {
    throw new Error(`maxBlockBytes must be a whole number from ${MIN_CURVE_BLOCK_BYTES} to ${MAX_BLOCK_BYTES}`);
  }
  if (!Number.isInteger(params.maxCandidates) || params.maxCandidates < 1 || params.maxCandidates > 0xffffffff) {
    throw new Error('maxCandidates must be a whole number from 1 through 4294967295');
  }
  if (typeof params.minFee !== 'bigint' || params.minFee < 0n) throw new Error('minFee must be a whole number of hashes for a byte, written as a BigInt, 0n for off');
}

// Separate identity, ports and data for local consensus testing. Low difficulty
// and atom-sized fees are for disposable local balances only.
export function getCurveParams(overrides = {}) {
  return curveParams('local', overrides);
}

// Production rates and ports, but a separate rehearsal identity. The real
// genesis must name a future Bitcoin block and use a fresh data directory.
export function getLaunchParams(overrides = {}) {
  return curveParams('rehearsal', overrides);
}

export function getPublicParams(overrides = {}) {
  return curveParams('public', overrides);
}

function curveParams(profile, overrides) {
  const launch = profile === 'rehearsal';
  const publicCurve = profile === 'public';
  if ('leadPeriod' in overrides || 'stabilityWindow' in overrides) throw new Error('use curveLead and curveWindow in seconds');
  if ('curveRelease' in overrides) throw new Error('use curveHalfLife for buyback decay');
  if ('stashPerDay' in overrides || 'curveReverse' in overrides) throw new Error('use curveReverseHalfLife for reserve decay');
  if ('rentDivisor' in overrides || 'byteRentHeight' in overrides) throw new Error('invalid local curve parameters');
  if ('minBackingDivisor' in overrides || 'feeSplit' in overrides) throw new Error('use curveBacking and curveMiners in parts per million');
  const p = {
    ...PARAMS,
    ...(launch || publicCurve ? {
      ...(publicCurve ? PUBLIC_GENESIS : {
        genesisMessage: 'hashstash / v0.4.0 / curve launch rehearsal 2 / optional transfer expiry / future Bitcoin anchor pending / test funds only',
      }),
      curveStorage: INITIAL_STORAGE_FEE,
    } : {
      genesisMessage: 'hashstash / curve-local-v11 / optional transfer expiry / test funds only',
      initialBits: 0x1f00ffff, easiestBits: 0x1f00ffff,
      // Keep the same relative price on the CPU test chain (1 hash per tx byte).
      minFee: 1n, curveStorage: INITIAL_STORAGE_FEE / PARAMS.minFee,
      apiPort: 18442, p2pPort: 18443, stratumPort: 13333, startDifficulty: 1 / 65536,
    }),
    curveReverseHalfLife: 0, curveLead: 21600, curveWindow: 86400,
    curveRatio: 900000, curveAdjustment: 72 * 3600, curvePremium: 2500, curveHalfLife: 21600,
    ...overrides, curve: true, launch, publicCurve,
  };
  validateBase(p);
  for (const key of ['curveRatio', 'curveAdjustment', 'curvePremium', 'curveHalfLife', 'curveReverseHalfLife', 'curveLead', 'curveWindow']) {
    const n = p[key];
    if (!Number.isInteger(n) || n < (key === 'curvePremium' || key === 'curveReverseHalfLife' || key === 'curveLead' ? 0 : 1) || n > (key === 'curveRatio' ? 999999 : 0xffffffff)) {
      throw new Error(`invalid ${key}`);
    }
  }
  if (typeof p.curveStorage !== 'bigint' || p.curveStorage < 0n || p.curveStorage > MAX_U128) {
    throw new Error('invalid local curve parameters');
  }
  const { curveBacking, curveMiners } = p;
  if (!Number.isInteger(curveBacking) || curveBacking < 0 || curveBacking > 0xffffffff ||
      !Number.isInteger(curveMiners) || curveMiners < 0 || curveMiners > 1_000_000 ||
      p.minFee > MAX_TX_BYTE_FEE) throw new Error('invalid local curve parameters');
  validateTiming({ window: p.curveWindow, blocktime: p.targetSpacing });
  return Object.freeze(p);
}
