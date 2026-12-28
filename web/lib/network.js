// Defaults for the standalone verifier. Wallet builds substitute the same pin
// module as the signer, including on the two isolated test networks.
import { PUBLIC_CHAIN_ID, PUBLIC_GENESIS } from '../../src/public-genesis.js';

export const NETWORK = Object.freeze({
  chainId: PUBLIC_CHAIN_ID, genesisTime: PUBLIC_GENESIS.genesisTime, curve: true, publicCurve: true, launch: false,
  initialBits: 0x1a021344, easiestBits: 0x1d00ffff, targetSpacing: 60, asertHalflife: 21600, maxFutureTime: 7200,
  maxBlockBytes: 16384, curveStorage: 20_000_000_000_000_000n, minFee: 5_000_000_000_000n,
  curveBacking: 10000, curveMiners: 500000, curveReverseHalfLife: 0, curveHalfLife: 21600,
  curveLead: 21600, curveWindow: 86400, maxCandidates: 10,
});
