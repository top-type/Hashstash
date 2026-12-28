// Pinned independently of /status. A local wallet never trusts the network
// advertised by the service on its port or reads saved mainnet addresses.
export const CURVE_ID = '2bbf22331a894e1424182c86f41ecf6252b9e8c6daf34d8ffb33bc9840164a5a';
export const CURVE_NETWORK = Object.freeze({
  chainId: CURVE_ID, curve: true, genesisTime: 1798156326, initialBits: 0x1f00ffff,
  easiestBits: 0x1f00ffff, targetSpacing: 60, asertHalflife: 21600, maxFutureTime: 7200,
  maxBlockBytes: 16384, byteRentHeight: null, curveStorage: 4000n, minFee: 1n,
  curveBacking: 10000, curveMiners: 500000, curveReverseHalfLife: 0, curveHalfLife: 21600,
  curveLead: 21600, curveWindow: 86400, maxCandidates: 10,
});
