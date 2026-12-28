// Only an explicit --public build writes to the public wallet downloads.
import fs from 'node:fs';
import path from 'node:path';
import { isIPv4 } from 'node:net';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { bundle, walletStyle } from './build-light.js';
import { getLaunchParams, getPublicParams } from '../src/params.js';
import { genesis } from '../src/block.js';
import { displayHash } from '../src/pow.js';
import { CURVE_NETWORK } from '../web/curve/network.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const file = (name) => path.join(root, name);
const read = (name) => fs.readFileSync(name, 'utf8').replaceAll('\r\n', '\n');

function render(template, script, style, connect = '') {
  const hash = createHash('sha256').update(script).digest('base64');
  const policy = `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'${connect}`;
  const logo = 'data:image/png;base64,' + fs.readFileSync(file('web/logo-64.png')).toString('base64');
  const contents = { POLICY: policy, LOGO: logo, STYLE: style, SCRIPT: script };
  return template.replace(/^[ \t]+$/gm, '').replace(/\{\{([A-Z]+)\}\}/g, (_, k) => contents[k]);
}

export function buildCurveWallets(port = 18442, host = '127.0.0.1') {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('Invalid local node port');
  const ip = host.replace(/^::ffff:/, '');
  if (host !== '::1' && !(isIPv4(ip) && ip.startsWith('127.'))) throw new Error('Expected a loopback node');
  // Browsers discard a literal IPv6 host in connect-src. localhost works
  // both on the served page and when opening the saved wallet from disk.
  const origin = 'http://' + (host === '::1' ? 'localhost' : ip) + ':' + port;
  return buildPair(origin);
}

export function buildLaunchWallets() {
  const params = getLaunchParams();
  return buildPair('http://127.0.0.1:' + params.apiPort, pinnedNetwork(params));
}

export function buildPublicWallets() {
  const params = getPublicParams();
  if (!params.publicCurve || params.launch || displayHash(genesis(params).hash) === displayHash(genesis(getLaunchParams()).hash)) {
    throw new Error('Expected a public chain separate from the launch rehearsal');
  }
  return buildPair('', pinnedNetwork(params), true);
}

function pinnedNetwork(params) {
  const chainId = displayHash(genesis(params).hash);
  if (!params.curve || chainId === CURVE_NETWORK.chainId) throw new Error('Expected a separate curve network');
  // Generate the same pin module for both pages. No runtime configuration
  // or node response can change the identity used to sign and verify.
  const settings = ['chainId: CURVE_ID', 'launch: ' + !!params.launch, 'publicCurve: ' + !!params.publicCurve];
  for (const name of Object.keys(CURVE_NETWORK)) {
    if (name === 'chainId') continue;
    const value = params[name];
    if (value === undefined) throw new Error('Missing wallet parameter ' + name);
    settings.push(name + ': ' + (typeof value === 'bigint' ? value + 'n' : JSON.stringify(value)));
  }
  return `export const CURVE_ID = '${chainId}';
export const CURVE_NETWORK = Object.freeze({ ${settings.join(', ')} });
`;
}

function buildPair(origin, network = '', isPublic = false) {
  const title = isPublic ? 'Hashstash' : network ? 'Launch rehearsal' : 'Local curve';
  const prefix = network ? '' : 'curve-';
  const source = name => {
    if (network && name === file('web/curve/network.js')) return network;
    if (isPublic) {
      if (name === file('web/curve/profile.js')) return read(file('web/curve/public.js'));
      // The shared library also supports older ledgers. Pin its fallback
      // defaults to the same network as the wallet entry point.
      if (name === file('web/lib/headers.js')) return read(name).replace(/^export const MAINNET = Object.freeze\(\{[\s\S]*?^}\);/m,
        "import { CURVE_NETWORK } from '../curve/network.js';\nexport const MAINNET = CURVE_NETWORK;");
      if (name === file('web/lib/wallet-state.js')) return read(name).replace(/^export const NETWORK = Object.freeze\(\{[\s\S]*?^}\);/m, 'export const NETWORK = MAINNET;');
    } else if (name === file('web/lib/light.js')) {
      // Never include public endpoint defaults in a test wallet.
      return read(name).replace(/^export const PUBLIC_NODES = [\s\S]*?^}\n/m, '');
    }
    return read(name);
  };
  const signer = file('cold/cold.js');
  const prelude = `import { encodeAddress } from '../web/lib/hashstash.js';
import { keyFromPassphrase } from '../web/lib/offline.js';
import { readRequest, describeRequest, signRequest, openFile, saveFile } from '../web/curve/handoff.js';
const readHandoffFile = openFile, saveHandoffFile = saveFile;
`;
  const script = bundle(signer, (name) => name === signer
    ? prelude + (isPublic ? read(name) : read(name).replace('Online mode — Use only small amounts.', 'Online test mode.'))
    : source(name));
  const signerTemplate = read(file('cold/cold.html'));
  const template = (isPublic ? signerTemplate
    .replace('<title>Wallet', '<title>Cold wallet')
    .replace('<h1>Wallet</h1>', '<h1>Cold wallet</h1>')
    .replace('Every character counts, including spaces.', 'Use a long, unique passphrase that nobody else can guess. Every character counts, including spaces.')
    : signerTemplate
    .replace('<title>Wallet', '<title>' + title + ' signer')
    .replace('<h1>Wallet</h1>', '<h1>' + title + ' signer</h1>')
    .replace(/<p id="air-gap">[\s\S]*?<\/details>/, `<p id="air-gap"><strong>${title} · test funds only.</strong> Use a separate test passphrase. For cold storage, keep the signer on a computer that never connects to a network.</p>`)
    .replace('Every character counts, including spaces.', 'Choose a long, unique test passphrase. To reopen your wallet, enter it exactly, including spaces. A different passphrase creates a different address.'))
    .replace('id="phrase-label">Passphrase', 'id="phrase-label">Create wallet or reopen with your passphrase')
    .replace('>Your address</span>', '>Your public address</span>')
    .replace(/(<button id="copy-address".*\n *<\/div>)/, `$1
      <p class="note">In the light wallet, choose <strong>Watch existing address</strong> and paste your public address. Never paste your passphrase there.</p>`)
    .replace('Take the signed reply back to the site.', 'Return the signed reply to the light wallet.');
  const cold = render(template, script, read(file('cold/cold.css')));
  const page = read(file('web/curve/index.html'))
    .replace(/<!-- (public|test) -->([\s\S]*?)<!-- end -->/g, (_, mode, content) => (mode === 'public') === isPublic ? content : '')
    .replaceAll('{{VERSION}}', JSON.parse(read(file('package.json'))).version)
    .replaceAll('{{NETWORK}}', title)
    .replaceAll('{{PREFIX}}', prefix)
    .replaceAll('{{SIGNERURL}}', (network ? '' : origin) + '/cold.html')
    .replaceAll('{{ORIGIN}}', origin)
    .replace('{{SIGNER}}', Buffer.from(cold).toString('base64'));
  const connect = isPublic ? "; connect-src 'self' https: http://localhost:* http://127.0.0.1:*"
    : '; connect-src ' + (network ? "'self' " : '') + origin;
  const light = render(page, bundle(file('web/curve/app.js'), source), walletStyle(file('web')), connect);
  if (/\{\{[A-Z]+\}\}|<!-- (?:public|test|end) -->/.test(light)) throw new Error('Incomplete light wallet template');
  return { light, cold };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const launch = process.argv[2] === '--launch';
  const isPublic = process.argv[2] === '--public';
  const dir = launch || isPublic ? process.argv[3] ?? file(launch ? 'web/launch' : 'web') : process.argv[2];
  if (!dir || dir.startsWith('--') || process.argv.length > 4) {
    throw new Error('Usage: node scripts/build-curve-wallets.js DIRECTORY [PORT] | --launch [DIRECTORY] | --public [DIRECTORY]');
  }
  const wallets = isPublic ? buildPublicWallets() : launch ? buildLaunchWallets() : buildCurveWallets(Number(process.argv[3] ?? 18442));
  if (isPublic) wallets.index = wallets.light;
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, html] of Object.entries(wallets)) {
    const target = path.join(dir, (launch || isPublic ? '' : 'curve-') + name + '.html');
    fs.writeFileSync(target, html);
    console.log(createHash('sha256').update(html).digest('hex'), target);
  }
}
