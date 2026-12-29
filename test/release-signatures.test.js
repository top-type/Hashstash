import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyRelease, verifySignature } from '../scripts/verify-release.mjs';

const cli = fileURLToPath(new URL('../scripts/verify-release.mjs', import.meta.url));
const probe = spawnSync('ssh-keygen', ['-?'], { windowsHide: true, encoding: 'utf8' });
const skip = probe.error?.code === 'ENOENT' || !probe.stderr?.includes('-Y verify')
  ? 'requires OpenSSH with ssh-keygen -Y' : false;

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash signing test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, bytes) => fs.writeFileSync(path.join(dir, name), bytes);
  const ssh = (args, input) => execFileSync('ssh-keygen', args, {
    cwd: dir, input, windowsHide: true, stdio: 'pipe',
  });
  ssh(['-q', '-t', 'ed25519', '-N', '', '-C', 'test only', '-f', 'hashstash-release']);
  const pub = fs.readFileSync(path.join(dir, 'hashstash-release.pub'));
  const pin = ssh(['-lf', 'hashstash-release.pub', '-E', 'sha256']).toString().split(/\s+/)[1];
  const sign = (bytes, namespace) => ssh(['-Y', 'sign', '-f', 'hashstash-release', '-n', namespace], bytes);
  return { dir, write, pub, pin, sign };
}

test('check the pinned key, namespace and exact signed bytes with OpenSSH', { skip }, (t) => {
  const { pub, pin, sign } = fixture(t);
  const bytes = Buffer.from([0, 13, 10, 255, 26, 13]);
  const sig = sign(bytes, 'git');
  const key = pub.toString().trim().split(' ').slice(0, 2).join(' ');
  for (const text of [key, key + '\n', key + ' test comment\r\n']) {
    verifySignature(bytes, sig, Buffer.from(text), pin, 'git');
  }
  for (const text of [key + '\n' + key, 'restrict ' + key, key + '\n\n', key + '\0extra']) {
    assert.throws(() => verifySignature(bytes, sig, Buffer.from(text), pin, 'git'), /plain ssh-ed25519/);
  }
  assert.throws(() => verifySignature(bytes, sig, pub, 'SHA256:' + 'A'.repeat(43), 'git'), /fingerprint/);
  const other = fixture(t).sign(bytes, 'git');
  assert.throws(() => verifySignature(bytes, other, pub, pin, 'git'), /invalid git signature/);
  assert.throws(() => verifySignature(bytes.slice(1), sig, pub, pin, 'git'), /invalid git signature/);
  assert.throws(() => verifySignature(bytes, sig, pub, pin, 'hashstash-release'), /invalid hashstash-release signature/);
  assert.throws(() => verifySignature(bytes, Buffer.concat([sig, sig]), pub, pin, 'git'), /one OpenSSH signature/);
});

test('verify all three downloads and reject malformed manifests even when signed', { skip }, (t) => {
  const { dir, write, pin, sign } = fixture(t);
  const version = 'v0.2.3';
  const commit = 'abcd1234'.repeat(5);
  const archive = `Hashstash-${version}-${commit}.tar`;
  const files = [['cold.html', 'cold\n'], ['light.html', 'light\r\n'], [archive, Buffer.from([0, 255])]];
  const sums = files.map(([name, bytes]) => {
    write(name, bytes);
    return createHash('sha256').update(bytes).digest('hex') + '  ' + name + '\n';
  }).join('');
  function publish(text) {
    write('SHA256SUMS', text);
    write('SHA256SUMS.sig', sign(Buffer.from(text), 'hashstash-release'));
  }
  const verify = () => verifyRelease(dir, version, pin);
  const run = (...args) => spawnSync(process.execPath, [cli, dir, version, ...args], { encoding: 'utf8', windowsHide: true });
  publish(sums);
  assert.deepEqual(verify(), { version, commit });
  const success = run(pin);
  assert.equal(success.status, 0, success.stderr);
  assert.ok(success.stdout.includes(commit));
  assert.equal(run().status, 1);
  assert.throws(() => verifyRelease(dir, 'v0.2.4', pin), /version/);
  for (const [name, bytes] of files) {
    write(name, 'changed');
    assert.throws(verify, /SHA-256 mismatch/);
    write(name, bytes);
  }
  write('SHA256SUMS', sums.replace('cold', 'evil'));
  const failure = run(pin);
  assert.equal(failure.status, 1);
  assert.equal(failure.stdout, '');
  assert.match(failure.stderr, /invalid hashstash-release signature/);
  for (const malformed of [
    sums.slice(0, -1), sums.replaceAll('\n', '\r\n'), sums + sums, sums.replace('  ', ' '),
    sums.replace('cold.html', 'light.html'), sums.replace('light.html', '../light.html'),
    sums.replace(commit, commit.toUpperCase()), sums.replace(commit, commit.slice(0, 8)),
  ]) {
    publish(malformed);
    assert.throws(verify, /unexpected SHA256SUMS/);
  }
});

test('require both apps from v0.2.5 and the exact signer filename for each release', { skip }, (t) => {
  const { dir, write, pin, sign } = fixture(t);
  const commit = 'b'.repeat(40);
  function line(name) {
    const bytes = Buffer.from('contents of ' + name);
    write(name, bytes);
    return createHash('sha256').update(bytes).digest('hex') + '  ' + name + '\n';
  }
  function publish(text) {
    write('SHA256SUMS', text);
    write('SHA256SUMS.sig', sign(Buffer.from(text), 'hashstash-release'));
  }
  for (const [version, signer] of [
    ['v0.2.4', 'cold.html'], ['v0.2.5', 'cold.html'], ['v0.2.10', 'cold.html'],
    ['v0.3.0', 'cold.html'], ['v0.4.0', 'cold.html'], ['v0.4.19', 'cold.html'],
    ['v0.4.20', 'signer.html'], ['v0.5.0', 'signer.html'], ['v1.0.0', 'signer.html'],
  ]) {
    const verify = () => verifyRelease(dir, version, pin);
    const base = line(signer) + line('light.html') + line(`Hashstash-${version}-${commit}.tar`);
    const win = `Hashstash-${version}-windows-x64.zip`;
    const nix = `Hashstash-${version}-linux-x64.tar.gz`;
    const windows = line(win);
    const linux = line(nix);
    const full = base + windows + linux;
    const legacy = version === 'v0.2.4';
    publish(legacy ? full : base);
    assert.throws(verify, /unexpected SHA256SUMS/);
    publish(legacy ? base : full);
    assert.deepEqual(verify(), { version, commit });
    if (version === 'v0.4.19' || version === 'v0.4.20') {
      const other = line(signer === 'cold.html' ? 'signer.html' : 'cold.html');
      publish(other + full.slice(full.indexOf('\n') + 1));
      assert.throws(verify, /unexpected SHA256SUMS/);
      publish(other + full);
      assert.throws(verify, /unexpected SHA256SUMS/);
    }
    if (version !== 'v0.2.5' && version !== 'v0.4.0' && version !== 'v0.4.20') continue;
    publish(full);
    for (const name of [win, nix]) {
      write(name, 'corrupt');
      assert.throws(verify, /SHA-256 mismatch/);
      line(name);
    }
    for (const malformed of [
      base + windows, base + linux, base + linux + windows, full + linux, base + windows + windows,
      full.replace(win, '../' + win), full.replace(nix, nix.replace(version, 'v0.2.4')),
    ]) {
      publish(malformed);
      assert.throws(verify, /unexpected SHA256SUMS/);
    }
  }
});
