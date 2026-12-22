// Pin the fixture's parameters in a temporary build, just as the production
// client pins the launch network. No runtime override and no node-supplied rules.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { genesis } from '../src/block.js';
import { displayHash } from '../src/pow.js';
import { buildLight } from '../scripts/build-light.js';
import { NETWORK } from '../web/lib/wallet-state.js';

const source = fileURLToPath(new URL('../web/', import.meta.url));

/** Use as an ApiServer's webDir, including in checks with no running miner.
 * Call close() after the server stops to remove just this temporary build. */
export function previewSite(params, apiPort) {
  if (!Number.isInteger(apiPort) || apiPort < 1 || apiPort > 65535) throw new Error('Missing preview port');
  const network = Object.fromEntries(Object.keys(NETWORK).map((name) => [name, params[name]]));
  network.chainId = displayHash(genesis(params).hash);
  const literal = JSON.stringify(network, (_, v) => typeof v === 'bigint' ? v + 'n' : v).replace(/"(\d+)n"/g, '$1n');
  const webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-preview-'));
  const close = () => fs.rmSync(webDir, { recursive: true, force: true });
  const replace = (name, pattern, replacement) => {
    const file = path.join(webDir, name);
    const input = fs.readFileSync(file, 'utf8');
    if (!pattern.test(input)) throw new Error('Missing preview setting in ' + name);
    fs.writeFileSync(file, input.replace(pattern, () => replacement));
  };
  try {
    fs.cpSync(source, webDir, { recursive: true, filter: (file) => path.basename(file) !== 'light.html' });
    replace('app.js', /^const network = NETWORK;$/m, `const network = Object.freeze(${literal});`);
    replace('lib/light.js', /^export const PUBLIC_NODES = .*;$/m,
      `export const PUBLIC_NODES = ['http://127.0.0.1:${apiPort}'];`);
    fs.writeFileSync(path.join(webDir, 'light.html'), buildLight({ webDir }));
    return { webDir, close };
  } catch (error) {
    close();
    throw error;
  }
}
