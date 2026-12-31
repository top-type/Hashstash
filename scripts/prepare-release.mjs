// Prepare unsigned downloads from a trusted checkout. Sign SHA256SUMS separately.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chainId } from '../deploy/monitor.mjs';
import { getPublicParams } from '../src/params.js';
import { PUBLIC_FINAL } from '../src/public-genesis.js';
import { buildPublicWallets } from './build-curve-wallets.js';
import { desktopArchives } from './verify-release.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function runGit(...args) {
  return execFileSync('git', args, {
    // The source tar includes the bundled videos and already exceeds 64 MiB.
    cwd: root, maxBuffer: args[0] === 'archive' ? Infinity : 64 * 1024 * 1024, windowsHide: true,
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
  });
}

export function requireFinalIdentity() {
  if (PUBLIC_FINAL !== true) throw new Error('Public genesis is provisional. A final Bitcoin anchor is required for release.');
}

// The desktop builder and CI also use this check on the current working tree.
export function checkPublicBuild(blob = name => fs.readFileSync(path.join(root, name))) {
  const params = getPublicParams();
  const id = chainId(params);
  if (!params.curve || !params.publicCurve || params.launch || id !== chainId()) {
    throw new Error('expected the same public curve chain for wallets and monitoring');
  }
  const readme = blob('README.md').toString();
  const { light, cold } = buildPublicWallets();
  const files = new Map();
  function wallet(name, html, stated) {
    const bytes = blob('web/' + name);
    if (!bytes.equals(Buffer.from(html))) throw new Error('rebuild differs from committed web/' + name);
    if (!html.includes(id)) throw new Error(name + ' does not pin the public chain');
    if (sha256(bytes) !== stated) throw new Error('missing or incorrect SHA-256 in README.md for ' + name);
    files.set(name, bytes);
  }
  wallet('signer.html', cold, /\*\*Its SHA-256\*\* is `([0-9a-f]{64})`/.exec(readme)?.[1]);
  wallet('light.html', light, /\*\*Light wallet SHA-256\*\* is `([0-9a-f]{64})`/.exec(readme)?.[1]);
  if (!files.get('light.html').equals(blob('web/index.html'))) throw new Error('web/index.html differs from web/light.html');
  return { id, files };
}

// Inspect the exact staged files in memory, including on a provisional commit.
// Only prepareRelease can write a release directory.
export function inspectRelease(git = runGit, desktopDir = process.env.HASHSTASH_DESKTOP_DIR) {
  if (git('rev-parse', '--show-prefix').toString().trim() ||
      git('status', '--porcelain', '--untracked-files=normal').length) {
    throw new Error('prepare the release from a clean Git checkout of Hashstash');
  }
  // Pin every read, including the archive, to the same commit.
  const commit = git('rev-parse', '--verify', 'HEAD').toString().trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('expected a full 40-character commit ID');
  const blob = (name) => git('cat-file', 'blob', commit + ':' + name);
  const { version } = JSON.parse(blob('package.json'));
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('invalid package version');
  const { id, files } = checkPublicBuild(blob);
  const prefix = 'Hashstash-v' + version;
  files.set(prefix + '-' + commit + '.tar', git('archive', '--format=tar', '--prefix=' + prefix + '/', commit));
  for (const name of desktopArchives('v' + version)) {
    if (!desktopDir) throw new Error('set HASHSTASH_DESKTOP_DIR to the output directory of scripts/build-desktop.py');
    const file = path.join(desktopDir, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || !stat.size) throw new Error('expected a nonempty regular file: ' + name);
    files.set(name, fs.readFileSync(file));
  }
  const sums = Array.from(files, ([name, bytes]) => sha256(bytes) + '  ' + name + '\n').join('');
  files.set('SHA256SUMS', Buffer.from(sums, 'utf8'));
  return { version, commit, chainId: id, files };
}

export function prepareRelease(directory, git = runGit, desktopDir = process.env.HASHSTASH_DESKTOP_DIR) {
  if (desktopDir && fs.existsSync(path.join(desktopDir, 'REHEARSAL.txt'))) {
    throw new Error('unsigned rehearsal packages cannot enter a production release');
  }
  requireFinalIdentity();
  const { files, ...identity } = inspectRelease(git, desktopDir);

  // Require a new directory so an old signature can never accompany new files.
  fs.mkdirSync(directory);
  for (const [name, bytes] of files) fs.writeFileSync(path.join(directory, name), bytes, { flag: 'wx' });
  return identity;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  try {
    if (process.argv.length !== 3) throw new Error('usage: node scripts/prepare-release.mjs OUTPUT_DIR');
    const { version, commit, chainId } = prepareRelease(process.argv[2]);
    console.log('Prepared unsigned Hashstash v' + version + ' in ' + process.argv[2]);
    console.log('Commit ' + commit + '\nChain ID ' + chainId);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
