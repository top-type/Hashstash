import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { chainId } from '../deploy/monitor.mjs';
import { prepareRelease } from '../scripts/prepare-release.mjs';

const file = (name) => fs.readFileSync(new URL('../' + name, import.meta.url));
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const { version } = JSON.parse(file('package.json'));
const commit = '0123456789abcdef'.repeat(2) + '01234567';
const archive = `Hashstash-v${version}-${commit}.tar`;
const cold = file('web/cold.html');
const light = file('web/light.html');
const tar = Buffer.from([0, 13, 10, 255]);
const readme = file('README.md').toString();

// Use the real builders and source files even in an extracted tar without .git.
function checkout(overrides = {}) {
  const replies = {
    'rev-parse --show-prefix': '\n',
    'status --porcelain --untracked-files=normal': '',
    'rev-parse --verify HEAD': commit + '\n',
    [`cat-file blob ${commit}:package.json`]: file('package.json'),
    [`cat-file blob ${commit}:README.md`]: readme,
    [`cat-file blob ${commit}:web/cold.html`]: cold,
    [`cat-file blob ${commit}:web/light.html`]: light,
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

test('unsigned downloads preserve exact bytes and a three-line LF manifest', (t) => {
  const dir = destination(t);
  assert.deepEqual(prepareRelease(dir, checkout()), { version, commit, chainId: chainId() });
  const output = (name) => fs.readFileSync(path.join(dir, name));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['cold.html', 'light.html', archive, 'SHA256SUMS'].sort());
  assert.deepEqual(output('cold.html'), cold);
  assert.deepEqual(output('light.html'), light);
  assert.deepEqual(output(archive), tar);
  assert.equal(output('SHA256SUMS').toString(),
    `${hash(cold)}  cold.html\n${hash(light)}  light.html\n${hash(tar)}  ${archive}\n`);
});

test('reject uncommitted changes, a short commit, stale wallets and wrong or missing checksums before writing', (t) => {
  const dir = destination(t);
  const reject = (overrides, reason) => {
    assert.throws(() => prepareRelease(dir, checkout(overrides)), reason);
    assert.equal(fs.existsSync(dir), false);
  };
  reject({ 'status --porcelain --untracked-files=normal': '?? local.txt\n' }, /clean Git checkout/);
  reject({ 'rev-parse --verify HEAD': 'abcdef' }, /commit ID/);
  for (const [name, bytes] of [['cold.html', cold], ['light.html', light]]) {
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
  assert.throws(() => prepareRelease(dir, checkout()), { code: 'EEXIST' });
  assert.deepEqual(fs.readdirSync(dir), ['SHA256SUMS.sig']);
});
