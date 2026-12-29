// Run this trusted copy with a release key fingerprint obtained independently.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sha256 = (bytes) => createHash('sha256').update(bytes);

// Keep this verifier standalone so it can check older releases as well.
function signerFilename(tag) {
  const [major, minor, patch] = tag.slice(1).split('.').map(Number);
  return major === 0 && (minor < 4 || (minor === 4 && patch < 20)) ? 'cold.html' : 'signer.html';
}

export function desktopArchives(tag) {
  const [major, minor, patch] = tag.slice(1).split('.').map(Number);
  if (major === 0 && (minor < 2 || (minor === 2 && patch < 5))) return [];
  return ['Hashstash-' + tag + '-windows-x64.zip', 'Hashstash-' + tag + '-linux-x64.tar.gz'];
}

export function verifySignature(bytes, signature, publicKey, fingerprint, namespace) {
  if (namespace !== 'hashstash-release' && namespace !== 'git') throw new Error('unexpected signature namespace');
  const key = /^ssh-ed25519[ \t]+([A-Za-z0-9+/]{68})(?:[ \t][^\r\n\0]*)?(?:\r?\n)?$/.exec(publicKey.toString());
  if (!key) throw new Error('expected one plain ssh-ed25519 public key');
  const digest = sha256(Buffer.from(key[1], 'base64')).digest('base64').replace(/=$/, '');
  if (fingerprint !== 'SHA256:' + digest) throw new Error('release key fingerprint mismatch');

  // OpenSSH can ignore trailing text. Require exactly one armored signature.
  const armor = /^-----BEGIN SSH SIGNATURE-----\r?\n(?:[A-Za-z0-9+/=]+\r?\n)+-----END SSH SIGNATURE-----\r?\n$/;
  if (!armor.test(signature.toString())) {
    throw new Error('expected one OpenSSH signature');
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-verify-'));
  try {
    // Never copy a supplied comment or options into the allowed signers file.
    fs.writeFileSync(path.join(dir, 'allowed_signers'), 'hashstash ssh-ed25519 ' + key[1] + '\n');
    fs.writeFileSync(path.join(dir, 'signature'), signature);
    const result = spawnSync('ssh-keygen', [
      '-Y', 'verify', '-f', 'allowed_signers', '-I', 'hashstash', '-n', namespace, '-s', 'signature',
    ], { cwd: dir, input: bytes, windowsHide: true });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('invalid ' + namespace + ' signature');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function verifyRelease(directory, version, fingerprint) {
  function read(name) {
    const file = path.join(directory, name);
    if (!fs.lstatSync(file).isFile()) throw new Error('expected a regular file: ' + name);
    return fs.readFileSync(file);
  }
  const sums = read('SHA256SUMS');
  verifySignature(sums, read('SHA256SUMS.sig'), read('hashstash-release.pub'), fingerprint, 'hashstash-release');
  const lines = sums.toString().split('\n');
  const invalid = new Error('unexpected SHA256SUMS format or filenames');
  if (lines.pop() !== '') throw invalid;
  const entries = lines.map((line) => {
    const match = /^([0-9a-f]{64})  (\S+)$/.exec(line);
    if (!match) throw invalid;
    return { digest: match[1], name: match[2] };
  });
  const source = /^Hashstash-(v\d+\.\d+\.\d+)-([0-9a-f]{40})\.tar$/.exec(entries[2]?.name);
  if (!source) throw invalid;
  const [archive, tag, commit] = source;
  if (version !== tag) throw new Error('unexpected release version ' + tag);
  const names = [signerFilename(tag), 'light.html', archive, ...desktopArchives(tag)];
  if (entries.length !== names.length || names.some((name, i) => entries[i].name !== name)) throw invalid;
  for (const { digest, name } of entries) {
    if (sha256(read(name)).digest('hex') !== digest) throw new Error('SHA-256 mismatch for ' + name);
  }
  return { version, commit };
}

// Earlier Node 22 versions do not expose import.meta.main.
const entry = process.argv[1];
if (import.meta.main ?? (entry && fs.existsSync(entry) && fileURLToPath(import.meta.url) === fs.realpathSync(entry))) {
  try {
    if (process.argv.length !== 5) throw new Error('usage: node scripts/verify-release.mjs DIR vX.Y.Z SHA256:FINGERPRINT');
    const { version, commit } = verifyRelease(...process.argv.slice(2));
    console.log('Verified Hashstash ' + version + ' (' + commit + '): ' + signerFilename(version) + ', light.html, source archive' +
      (desktopArchives(version).length ? ', Windows and Linux apps' : ''));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
