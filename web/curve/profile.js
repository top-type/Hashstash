// Only the local test and rehearsal builds use this module.
import { CURVE_NETWORK } from './network.js';

export function setup() {
  const launch = CURVE_NETWORK.launch;
  const hosted = launch && ['http:', 'https:'].includes(location.protocol);
  return {
    origins: [hosted ? location.origin : document.body.dataset.origin],
    watchKey: 'hashstash-local-' + CURVE_NETWORK.chainId,
    genesis: launch ? 'Rehearsal genesis' : 'Local genesis',
    emptyAddress: launch ? 'This address has no rehearsal funds.'
      : 'To get started, send test hashes here or use this address for local mining.',
  };
}
