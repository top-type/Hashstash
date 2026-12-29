import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { chainId } from '../deploy/monitor.mjs';
import { PUBLIC_FINAL } from '../src/public-genesis.js';
import { getPublicParams } from '../src/params.js';
import { checkPublicBuild, inspectRelease, prepareRelease } from '../scripts/prepare-release.mjs';

const file = (name) => fs.readFileSync(new URL('../' + name, import.meta.url));
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const { version } = JSON.parse(file('package.json'));
const commit = '0123456789abcdef'.repeat(2) + '01234567';
const archive = `Hashstash-v${version}-${commit}.tar`;
const windows = `Hashstash-v${version}-windows-x64.zip`;
const linux = `Hashstash-v${version}-linux-x64.tar.gz`;
const zip = Buffer.from([80, 75, 13, 10, 255]);
const gzip = Buffer.from([31, 139, 0, 255]);
const signer = file('web/signer.html');
const light = file('web/light.html');
const tar = Buffer.from([0, 13, 10, 255]);
const readme = file('README.md').toString();

test('the site links to both desktop downloads and the matching independent verification guide', () => {
  const root = 'https://hashstash.org/releases/v' + version + '/';
  const page = file('web/node.html').toString();
  const guide = 'https://github.com/top-type/Hashstash/blob/v' + version + '/RELEASING.md#verify-a-download';
  assert.equal(hash(file('web/index.html')), hash(light));
  assert.ok(light.toString().includes('href="node.html" id="node-link"'));
  for (const html of [page, light.toString(), file('web/verify.html').toString()]) {
    assert.ok(html.includes('href="' + guide + '"'));
  }
  for (const name of [windows, linux]) assert.ok(page.includes('href="' + root + name + '" download'));
});

test('verification uses the pinned release key and keeps the signer independent of the website', () => {
  const docs = file('RELEASING.md').toString().split('## Check the source')[0];
  assert.doesNotMatch(docs + readme + signer, /hashstash\.org\/verify\.html|fingerprint\.txt/);
  assert.ok(docs.includes('/releases/tag/v' + version + ')'));
  assert.ok(docs.includes('Hashstash-v' + version + '-'));
  const [, key] = docs.match(/^hashstash ssh-ed25519 ([A-Za-z0-9+/]{68})$/m);
  const fingerprint = createHash('sha256').update(Buffer.from(key, 'base64')).digest('base64').replace(/=$/, '');
  assert.ok(file('scripts/check-desktop.py').toString().includes('RELEASE_KEY = "SHA256:' + fingerprint + '"'));
  const verify = 'ssh-keygen -Y verify -f allowed_signers -I hashstash -n hashstash-release -s SHA256SUMS.sig < SHA256SUMS';
  assert.equal(docs.replace('ssh-keygen.exe', 'ssh-keygen').split(verify).length - 1, 2);
});

// Use the real builders and source files even in an extracted tar without .git.
function checkout(overrides = {}) {
  const replies = {
    'rev-parse --show-prefix': '\n',
    'status --porcelain --untracked-files=normal': '',
    'rev-parse --verify HEAD': commit + '\n',
    [`cat-file blob ${commit}:package.json`]: file('package.json'),
    [`cat-file blob ${commit}:README.md`]: readme,
    [`cat-file blob ${commit}:web/signer.html`]: signer,
    [`cat-file blob ${commit}:web/light.html`]: light,
    [`cat-file blob ${commit}:web/index.html`]: light,
    [`archive --format=tar --prefix=Hashstash-v${version}/ ${commit}`]: tar,
    ...overrides,
  };
  return (...args) => Buffer.from(replies[args.join(' ')]);
}

function destination(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'unsigned');
}

function apps(dir) {
  const input = path.dirname(dir);
  fs.writeFileSync(path.join(input, windows), zip);
  fs.writeFileSync(path.join(input, linux), gzip);
  fs.writeFileSync(path.join(input, 'not-for-release.txt'), 'ignore');
  return input;
}

test('unsigned downloads preserve exact bytes and a five-line LF manifest', (t) => {
  const dir = destination(t);
  assert.equal(checkPublicBuild().id, chainId(getPublicParams()));
  const { files, ...identity } = inspectRelease(checkout(), apps(dir));
  assert.deepEqual(identity, { version, commit, chainId: chainId() });
  if (PUBLIC_FINAL) {
    assert.deepEqual(prepareRelease(dir, checkout(), apps(dir)), identity);
    assert.deepEqual(fs.readdirSync(dir).sort(), [...files.keys()].sort());
    for (const [name, contents] of files) assert.deepEqual(fs.readFileSync(path.join(dir, name)), contents);
  } else {
    assert.throws(() => prepareRelease(dir, checkout(), apps(dir)), /provisional/);
    assert.equal(fs.existsSync(dir), false);
  }
  const output = (name) => files.get(name);
  assert.deepEqual([...files.keys()].sort(), ['signer.html', 'light.html', archive, windows, linux, 'SHA256SUMS'].sort());
  assert.deepEqual(output('signer.html'), signer);
  assert.deepEqual(output('light.html'), light);
  assert.deepEqual(output(archive), tar);
  assert.deepEqual(output(windows), zip);
  assert.deepEqual(output(linux), gzip);
  assert.equal(output('SHA256SUMS').toString(),
    `${hash(signer)}  signer.html\n${hash(light)}  light.html\n${hash(tar)}  ${archive}\n` +
    `${hash(zip)}  ${windows}\n${hash(gzip)}  ${linux}\n`);
});

test('require both desktop inputs before writing any unsigned files', (t) => {
  const dir = destination(t);
  const input = apps(dir);
  assert.throws(() => inspectRelease(checkout(), ''), /HASHSTASH_DESKTOP_DIR/);
  for (const name of [windows, linux]) {
    const file = path.join(input, name);
    fs.unlinkSync(file);
    assert.throws(() => inspectRelease(checkout(), input), { code: 'ENOENT' });
    fs.mkdirSync(file);
    assert.throws(() => inspectRelease(checkout(), input), /nonempty regular file/);
    fs.rmdirSync(file);
    fs.writeFileSync(file, '');
    assert.throws(() => inspectRelease(checkout(), input), /nonempty regular file/);
    apps(dir);
  }
  assert.equal(fs.existsSync(dir), false);
});

test('reject uncommitted changes, a short commit, stale wallets and wrong or missing checksums before writing', (t) => {
  const dir = destination(t);
  const reject = (overrides, reason) => {
    assert.throws(() => inspectRelease(checkout(overrides)), reason);
    assert.equal(fs.existsSync(dir), false);
  };
  reject({ 'status --porcelain --untracked-files=normal': '?? local.txt\n' }, /clean Git checkout/);
  reject({ 'rev-parse --verify HEAD': 'abcdef' }, /commit ID/);
  reject({ [`cat-file blob ${commit}:web/index.html`]: Buffer.from('old homepage') }, /index.html differs/);
  for (const [name, bytes] of [['signer.html', signer], ['light.html', light]]) {
    reject({ [`cat-file blob ${commit}:web/${name}`]: bytes.subarray(1) }, /rebuild differs/);
    for (const replacement of ['0'.repeat(64), '']) {
      reject({ [`cat-file blob ${commit}:README.md`]: readme.replace(hash(bytes), replacement) }, /SHA-256/);
    }
  }
});

test('refuse to mix new downloads with an existing signature', (t) => {
  const dir = destination(t);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'SHA256SUMS.sig'), 'existing');
  assert.throws(() => prepareRelease(dir, checkout(), apps(dir)), PUBLIC_FINAL ? { code: 'EEXIST' } : /provisional/);
  assert.deepEqual(fs.readdirSync(dir), ['SHA256SUMS.sig']);
});
