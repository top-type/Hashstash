#!/usr/bin/env node
// Creates the hashstash server at Vultr and puts the project on it. Run from the project folder:
//
//   node deploy/deploy.mjs plans                 what servers cost (needs no key)
//   node deploy/deploy.mjs create [--plan P] [--region R]
//                                                create the server: a paid Vultr instance
//   node deploy/deploy.mjs push                  copy the project to the server and (re)start it
//   node deploy/deploy.mjs site                  copy only the site (web/); the node keeps running
//   node deploy/deploy.mjs https                 get the site a certificate for the server's address: https from then on
//   node deploy/deploy.mjs open                 let miners (3333) and other nodes (8443) in: the chain can start
//   node deploy/deploy.mjs close                 shut them out again
//   node deploy/deploy.mjs status                is it running, and what block is it on
//   node deploy/deploy.mjs check                 run the server's health check now (non-zero on alert)
//   node deploy/deploy.mjs logs [N]              the node's last N log lines (default 60)
//   node deploy/deploy.mjs run "<command>"       run a command on the server
//
// The Vultr key is read from vultr.txt (VULTR_API_KEY=...) or the environment and is never
// copied to the server. Neither are wallets, chain data or the other key files: only src,
// web, package.json, README.md and the files in deploy that the server uses go up.
//
// Logging in to the server uses its own SSH key, ~/.ssh/hashstash_ed25519, made by
// `create` if it is not there. deploy/server.json remembers which server it is.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chainId } from './monitor.mjs';
import { hostedHome } from './site.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_FILE = path.join(ROOT, 'deploy', 'server.json');
const KEY_FILE = path.join(os.homedir(), '.ssh', 'hashstash_ed25519');
const DEFAULTS = { plan: 'vhp-2c-4gb-amd', region: 'ewr', os: 2284 }; // 2 vCPU / 4 GB / NVMe, New Jersey, Ubuntu 24.04
const SERVER_FILES = [
  'install.sh', 'https.sh', 'hashstash.service', 'nginx.conf', 'nginx-https.conf', 'nginx-site.conf',
  'monitor.mjs', 'hashstash-monitor.service', 'hashstash-monitor.timer',
].map((name) => `deploy/${name}`);
const PUBLIC_WEB = ['light.html', 'signer.html', 'node.html', 'verify.html', 'style.css',
  'intro.html', 'intro.mp4', 'intro.jpg', 'intro.vtt',
  'wallet-tutorial.html', 'wallet-tutorial.mp4', 'wallet-tutorial.jpg', 'wallet-tutorial.vtt',
  'verify.css', 'logo-64.png', 'fonts', 'lib/curve.js', 'lib/curve-state.js', 'lib/curve-policy.js',
  'lib/curve-flow.js', 'lib/storage.js'].map(name => 'web/' + name);
const UPLOAD = ['src', ...PUBLIC_WEB, 'scripts/watch-site.mjs', ...SERVER_FILES, 'package.json', 'README.md'];
const CERTIFICATE = '/etc/letsencrypt/live/hashstash/fullchain.pem'; // on the server, once `https` has got the site one

const [command, ...rest] = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 && rest[i + 1] ? rest[i + 1] : fallback;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function vultrKey() {
  if (process.env.VULTR_API_KEY) return process.env.VULTR_API_KEY.trim();
  const file = path.join(ROOT, 'vultr.txt');
  if (!fs.existsSync(file)) throw new Error('no Vultr key: put VULTR_API_KEY=... in vultr.txt or in the environment');
  const text = fs.readFileSync(file, 'utf8').trim();
  const match = /VULTR_API_KEY\s*=\s*(\S+)/.exec(text);
  return match ? match[1] : text.split(/\s+/)[0];
}

async function vultr(pathname, { method = 'GET', body, auth = true } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (auth) headers.authorization = `Bearer ${vultrKey()}`;
  const response = await fetch(`https://api.vultr.com/v2${pathname}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // not JSON
  }
  if (!response.ok) throw new Error(`Vultr answered ${response.status}: ${json?.error ?? text.slice(0, 200)}`);
  return json;
}

function server() {
  if (!fs.existsSync(SERVER_FILE)) throw new Error('no server yet: run `node deploy/deploy.mjs create` first');
  return JSON.parse(fs.readFileSync(SERVER_FILE, 'utf8'));
}

const sshArgs = (ip) => ['-i', KEY_FILE, '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', `root@${ip}`];

/** Runs a command on the server, showing its output. Resolves with the exit code. */
function ssh(ip, remote, { input = null, quiet = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', [...sshArgs(ip), remote], { stdio: [input ? 'pipe' : 'ignore', quiet ? 'ignore' : 'inherit', quiet ? 'ignore' : 'inherit'] });
    child.on('error', reject);
    child.on('close', resolve);
    if (input) input.pipe(child.stdin);
  });
}

// Both uploads publish only the allowlisted site assets. Build the hosted
// index outside the checkout, leaving the packaged dashboard unchanged.
async function upload(ip, unpack, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hashstash-site-'));
  try {
    fs.mkdirSync(path.join(dir, 'web'));
    fs.writeFileSync(path.join(dir, 'web/index.html'), hostedHome());
    const archive = path.join(dir, 'site.tar.gz');
    const tar = spawnSync('tar', ['-czf', archive, '--exclude=web/curve', '--exclude=web/launch',
      ...files, '-C', dir, 'web/index.html'], { cwd: ROOT, stdio: 'inherit' });
    if (tar.status !== 0) throw new Error('building the site archive failed');
    return await ssh(ip, unpack, { input: fs.createReadStream(archive) });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function waitForSsh(ip) {
  process.stdout.write('waiting for the server to accept logins');
  for (let attempt = 0; attempt < 60; attempt++) {
    if ((await ssh(ip, 'true', { quiet: true })) === 0) {
      console.log(' ok');
      return;
    }
    process.stdout.write('.');
    await sleep(5000);
  }
  throw new Error('the server never accepted an SSH login');
}

/** The site's address: https if the server has a certificate, plain http if not. */
const siteAt = async (ip) => `${(await ssh(ip, `test -e ${CERTIFICATE}`, { quiet: true })) === 0 ? 'https' : 'http'}://${ip}/`;

async function preflight(ip) {
  const check = `systemctl is-active --quiet hashstash && /usr/local/bin/node /opt/hashstash/deploy/monitor.mjs preflight ${chainId()}`;
  if ((await ssh(ip, check)) !== 0) throw new Error('could not verify that the installed node is on this chain');
}

const commands = {
  async plans() {
    const { plans } = await vultr('/plans?per_page=500', { auth: false });
    for (const p of plans.filter((x) => ['vc2', 'vhp', 'vhf'].includes(x.type) && x.monthly_cost <= 50).sort((a, b) => a.monthly_cost - b.monthly_cost)) {
      console.log(`${p.id.padEnd(20)} ${String(p.vcpu_count).padStart(2)} vCPU ${String(p.ram / 1024).padStart(4)} GB ${String(p.disk).padStart(4)} GB disk  $${p.monthly_cost}/month  $${p.hourly_cost}/hour`);
    }
  },

  async create() {
    if (fs.existsSync(SERVER_FILE)) throw new Error(`there is already a server: ${fs.readFileSync(SERVER_FILE, 'utf8').trim()}\nDelete deploy/server.json only if that server is gone.`);
    const plan = flag('plan', DEFAULTS.plan);
    const region = flag('region', DEFAULTS.region);

    // The key this computer logs in to the server with.
    if (!fs.existsSync(KEY_FILE)) {
      fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
      const made = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'hashstash-deploy', '-f', KEY_FILE], { stdio: 'inherit' });
      if (made.status !== 0) throw new Error('could not create the SSH key');
      console.log(`made the SSH key ${KEY_FILE}`);
    }
    const publicKey = fs.readFileSync(`${KEY_FILE}.pub`, 'utf8').trim();
    const { ssh_keys: keys } = await vultr('/ssh-keys?per_page=500');
    const same = keys.find((k) => k.ssh_key.trim().split(/\s+/).slice(0, 2).join(' ') === publicKey.split(/\s+/).slice(0, 2).join(' '));
    const keyId = same ? same.id : (await vultr('/ssh-keys', { method: 'POST', body: { name: 'hashstash-deploy', ssh_key: publicKey } })).ssh_key.id;

    const { instance } = await vultr('/instances', {
      method: 'POST',
      body: { region, plan, os_id: DEFAULTS.os, label: 'hashstash', hostname: 'hashstash', sshkey_id: [keyId], enable_ipv6: true, backups: 'disabled', tags: ['hashstash'] },
    });
    console.log(`created server ${instance.id} (${plan} in ${region}); waiting for it to start`);
    let current = instance;
    for (let attempt = 0; attempt < 120; attempt++) {
      await sleep(5000);
      current = (await vultr(`/instances/${instance.id}`)).instance;
      if (current.status === 'active' && current.power_status === 'running' && current.main_ip && current.main_ip !== '0.0.0.0') break;
    }
    if (!current.main_ip || current.main_ip === '0.0.0.0') throw new Error('the server did not get an address in time; look at it in the Vultr panel');
    fs.writeFileSync(SERVER_FILE, `${JSON.stringify({ id: current.id, ip: current.main_ip, ipv6: current.v6_main_ip || null, region, plan, created: current.date_created }, null, 2)}\n`);
    console.log(`server is up at ${current.main_ip}. Next: node deploy/deploy.mjs push`);
  },

  async push() {
    const id = chainId();
    const { ip } = server();
    await waitForSsh(ip);
    // Do this before replacing even the code of a previous installation.
    const guard = `set -e
      dir=/var/lib/hashstash-curve-v050
      if [ -f "$dir/chain-id" ]; then
        test "$(cat "$dir/chain-id")" = "${id}" || { echo "different launch chain on server" >&2; exit 1; }
      else
        if [ -d "$dir" ] && [ -n "$(ls -A "$dir")" ]; then echo "unmarked launch data" >&2; exit 1; fi
        if command -v ufw >/dev/null; then
          rules=$(ufw show added)
          if echo "$rules" | grep -Eq 'allow.*(3333|8443)'; then echo "run node deploy/deploy.mjs close before switching chains" >&2; exit 1; fi
        fi
      fi`;
    if ((await ssh(ip, guard)) !== 0) throw new Error('launch directory or firewall preflight failed. No files uploaded');
    // Replace the code, keep everything else (the chain's data is not under /opt at all).
    const unpack = `set -e; mkdir -p /opt/hashstash; rm -rf /opt/hashstash/src /opt/hashstash/web /opt/hashstash/deploy; tar -xzf - -C /opt/hashstash; sed -i "s/\\r$//" ${SERVER_FILES.map((file) => `/opt/hashstash/${file}`).join(' ')}`;
    if ((await upload(ip, unpack, UPLOAD)) !== 0) throw new Error('copying the project to the server failed');
    console.log('project copied; installing');
    if ((await ssh(ip, `bash /opt/hashstash/deploy/install.sh ${id}`)) !== 0) throw new Error('the install script failed on the server');
    console.log(`\nsite:    ${await siteAt(ip)}\nMiners and other nodes are let in by: node deploy/deploy.mjs open`);
  },

  /**
   * Publishes the web folder. The node keeps running and miners stay connected.
   */
  async site() {
    const { ip } = server();
    await preflight(ip);
    // The new copy is unpacked next to the old one and then takes its place.
    const unpack =
      'set -e; cd /opt/hashstash; rm -rf web.new web.old; mkdir web.new; tar -xzf - -C web.new; ' +
      'chown -R root:root web.new; chmod -R u=rwX,go=rX web.new; ' +
      // A run that stopped between the two moves left no web folder: the next one still goes through.
      'if [ -d web ]; then mv web web.old; fi; mv web.new/web web; rm -rf web.new web.old';
    if ((await upload(ip, unpack, PUBLIC_WEB)) !== 0) throw new Error('copying the site to the server failed');
    console.log(`site published: ${await siteAt(ip)}`);
  },

  /**
   * Gets the site a certificate for the server's address, from Let's Encrypt, and has nginx
   * serve the site over https with it. This accepts Let's Encrypt's subscriber agreement
   * and opens an account with them that has no email address (deploy/https.sh says all of
   * it). The node is not touched. Once is enough: the server renews the certificate itself.
   */
  async https() {
    const { ip } = server();
    if ((await ssh(ip, `bash /opt/hashstash/deploy/https.sh ${ip}`)) !== 0) throw new Error('the site did not get its certificate: see above');
  },

  /** Lets miners and other nodes in. From this moment anyone can mine on the server's chain. */
  async open() {
    const { ip } = server();
    await preflight(ip);
    if ((await ssh(ip, 'ufw allow 3333/tcp && ufw allow 8443/tcp && ufw status | grep -E "3333|8443"')) !== 0) throw new Error('could not open the ports');
    console.log(`\nminers:  stratum+tcp://${ip}:3333\nnodes:   ${ip}:8443`);
  },

  /** Shuts miners and other nodes out again. */
  async close() {
    const { ip } = server();
    await ssh(ip, 'ufw delete allow 3333/tcp; ufw delete allow 8443/tcp; ufw status');
  },

  async status() {
    const { ip } = server();
    const certificate = `if [ -e ${CERTIFICATE} ]; then echo "certificate good until $(openssl x509 -enddate -noout -in ${CERTIFICATE} | cut -d= -f2)"; else echo "no certificate: the site is on plain http"; fi`;
    await ssh(ip, `systemctl is-active hashstash nginx hashstash-monitor.timer; ${certificate}; ufw status | grep -E "3333|8443" || echo "miners and nodes: shut out (not opened yet)"; echo; curl -s -m 5 http://127.0.0.1:8442/status; echo; echo; curl -s -m 5 http://127.0.0.1:8442/miners; echo; systemctl show hashstash-monitor -p Result`);
  },

  async check() {
    const { ip } = server();
    await preflight(ip);
    const cmd = 'systemctl start hashstash-monitor.service || { journalctl -u hashstash-monitor -n 12 --no-pager; exit 1; }';
    if ((await ssh(ip, cmd)) !== 0) throw new Error('monitor reported a problem');
    console.log('monitor checks passed');
  },

  async logs() {
    const { ip } = server();
    const lines = /^\d+$/.test(rest[0] ?? '') ? rest[0] : '60';
    await ssh(ip, `journalctl -u hashstash -n ${lines} --no-pager -o cat`);
  },

  async run() {
    const { ip } = server();
    if (!rest[0]) throw new Error('give the command to run, in quotes');
    process.exitCode = await ssh(ip, rest.join(' '));
  },
};

if (!commands[command]) {
  console.log('usage: node deploy/deploy.mjs plans | create [--plan P] [--region R] | push | site | https | open | close | status | check | logs [N] | run "<command>"');
  process.exit(command ? 1 : 0);
}
try {
  await commands[command]();
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exit(1);
}
