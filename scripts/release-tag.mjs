// Assemble a signed Git tag without ever handling a private release key.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareRelease, requireFinalIdentity } from './prepare-release.mjs';
import { verifyRelease, verifySignature } from './verify-release.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const git = (args, input) => execFileSync('git', args, { cwd: root, input, windowsHide: true }).toString().trim();
const write = (dir, name, bytes) => fs.writeFileSync(path.join(dir, name), bytes, { flag: 'wx' });

function build(directory) {
  // Both stages read the same prebuilt apps from HASHSTASH_DESKTOP_DIR.
  // Recompiling the Windows launcher can change the signed archive bytes.
  const { version, commit, chainId } = prepareRelease(directory);
  // Inspect the copies about to be signed, even if the input archive names look current.
  execFileSync(process.platform === 'win32' ? 'python' : 'python3',
    ['-I', '-B', 'scripts/check-desktop.py', path.resolve(directory), '--unsigned'],
    { cwd: root, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'] });
  const tag = 'v' + version;
  const date = git(['show', '-s', '--format=%ct', commit]);
  const sums = fs.readFileSync(path.join(directory, 'SHA256SUMS'));
  const digest = createHash('sha256').update(sums).digest('hex');
  const payload = Buffer.from([
    'object ' + commit, 'type commit', 'tag ' + tag,
    'tagger top-type <top-type@users.noreply.github.com> ' + date + ' +0000',
    '', 'Hashstash ' + tag, '', 'Chain ID ' + chainId, 'SHA256SUMS SHA-256 ' + digest, '',
  ].join('\n'));
  return { tag, commit, payload };
}

function assemble(directory, returned, pin) {
  requireFinalIdentity();
  // Rebuild from the reviewed commit. Only the three public files cross back.
  const names = ['SHA256SUMS.sig', 'TAG.sig', 'hashstash-release.pub'];
  if (fs.readdirSync(returned).sort().join('\n') !== names.join('\n')) {
    throw new Error('return directory must contain only ' + names.join(', '));
  }
  const [signature, tagSignature, publicKey] = names.map((name) => {
    const file = path.join(returned, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 4096) throw new Error('unexpected file: ' + name);
    return fs.readFileSync(file);
  });
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-tag-'));
  try {
    const stage = path.join(temp, 'release');
    const { tag, commit, payload } = build(stage);
    verifySignature(payload, tagSignature, publicKey, pin, 'git');
    const key = 'ssh-ed25519 ' + publicKey.toString().split(/\s+/)[1] + '\n';
    write(stage, 'hashstash-release.pub', key);
    write(stage, 'SHA256SUMS.sig', signature);
    if (verifyRelease(stage, tag, pin).commit !== commit) throw new Error('wrong source commit');

    // Git stores SSH armor with LF line endings. Verify the actual Git object too.
    const armor = Buffer.from(tagSignature.toString().replaceAll('\r\n', '\n'));
    const id = git(['mktag'], Buffer.concat([payload, armor]));
    write(temp, 'allowed_signers', 'hashstash ' + key);
    git(['-c', 'gpg.ssh.allowedSignersFile=' + path.join(temp, 'allowed_signers'), 'verify-tag', id]);

    fs.mkdirSync(directory);
    for (const name of fs.readdirSync(stage)) write(directory, name, fs.readFileSync(path.join(stage, name)));
    // Never replace an existing tag. Publishing is a separate step.
    git(['update-ref', 'refs/tags/' + tag, id, '0'.repeat(40)]);
    console.log('Created local signed tag ' + tag + ' for ' + commit + ' and verified downloads in ' + directory);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

try {
  const [action, directory, returned, pin] = process.argv.slice(2);
  if (action === 'prepare' && process.argv.length === 4) {
    const { payload } = build(directory);
    write(directory, 'TAG', payload);
    process.stdout.write(payload);
  } else if (action === 'assemble' && process.argv.length === 6) {
    assemble(directory, returned, pin);
  } else {
    throw new Error('usage: node scripts/release-tag.mjs prepare KIT_DIR | assemble OUTPUT_DIR RETURN_DIR SHA256:FINGERPRINT\n' +
      'For v0.2.5 and later, set HASHSTASH_DESKTOP_DIR to the same app directory for both commands.');
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
