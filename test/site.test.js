// The node serving its own site: files from the web folder next to the API, and nothing else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { hostedHome } from '../deploy/site.mjs';
import { scaled } from '../test-support/scaled.js';
import { Chain } from '../src/chain.js';
import { ApiServer } from '../src/api.js';
import { getPublicParams } from '../src/params.js';
import { mineBlock } from '../src/mining.js';
import { keyFromSeed, seedFromPassphrase, encodeAddress } from '../src/keys.js';
import { signTx } from '../src/tx.js';
import { sha256, toHex } from '../src/util.js';

const PARAMS = scaled({ initialBits: 0x2000ffff });
const miner = keyFromSeed(seedFromPassphrase('seed:site'));

test('only the hosted Overview offers the intro and it preserves the signed script and policy', () => {
  const home = hostedHome();
  const wallet = fs.readFileSync(new URL('../web/light.html', import.meta.url), 'utf8');
  assert.doesNotMatch(wallet, /intro\.html/);
  assert.match(wallet, /<small>Light wallet v\d+\.\d+\.\d+<\/small>/);
  assert.doesNotMatch(home, /Light wallet v/);
  const layout = fs.readFileSync(new URL('../deploy/site.css', import.meta.url), 'utf8');
  const head = wallet.slice(0, wallet.indexOf('<body'));
  assert.equal(home.slice(0, home.indexOf('<body')),
    head.replace('</head>', '<style id="hosted-layout">\n' + layout + '</style>\n</head>'));
  assert.equal(home.slice(home.indexOf('<script>')), wallet.slice(wallet.indexOf('<script>')));
  const top = home.slice(0, home.indexOf('id="start"'));
  assert.match(top, /href="intro\.html"/);
  assert.doesNotMatch(top, /Verify downloads|Full node/);
  const footer = home.slice(home.indexOf('class="controls download-links"'), home.indexOf('</main>'));
  assert.match(footer, /href="\/light\.html" download="light\.html"/);
  assert.match(footer, /href="https:\/\/github\.com\/top-type\/Hashstash\/blob\/v\d+\.\d+\.\d+\/RELEASING\.md#verify-a-download"/);
  assert.match(footer, /href="node\.html"/);
  assert.match(footer, /href="api\/status"/);
  assert.doesNotMatch(home, /<video|intro\.mp4/);
});

test('the site, saved wallet and full node share one watched balance in the header', () => {
  const saved = ['light', 'index'].map(name => fs.readFileSync(new URL('../web/' + name + '.html', import.meta.url), 'utf8'));
  for (const wallet of saved) assert.doesNotMatch(wallet, /wallet-tutorial/);
  for (const html of [hostedHome(), ...saved]) {
    const body = html.split('<body')[1].split('<template')[0];
    assert.equal(body.match(/class="wallet-link"/g)?.length, 1);
    const header = body.split('</header>')[0];
    assert.match(header, /<\/nav>\s*<div class="site-status">\s*<a class="wallet-link" id="wallet-balance" href="#wallet" hidden><\/a>\s*<span class="tip" id="tip"/);
  }
});

test('Wallet follows Overview and contains setup on the website and in both local dashboards', () => {
  for (const html of [hostedHome(), ...['index', 'light'].map(name => fs.readFileSync(new URL('../web/' + name + '.html', import.meta.url), 'utf8'))]) {
    const body = html.slice(html.indexOf('<body'), html.indexOf('<template'));
    const nav = body.match(/<nav [^>]*>([\s\S]*?)<\/nav>/)[1];
    assert.deepEqual(Array.from(nav.matchAll(/<a href="#([^"]+)"[^>]*>([^<]+)<\/a>/g), ([, id, name]) => [id, name]), [
      ['overview', 'Overview'], ['wallet', 'Wallet'], ['trade', 'Trade'],
      ['governance', 'Governance'], ['explorer', 'Explorer'], ['mine', 'Mine'],
    ]);
    const overview = body.match(/<section id="overview"[\s\S]*?<\/section>/)[0];
    for (const id of ['overview-totals', 'overview-history', 'overview-chart', 'overview-proposals']) assert.ok(overview.includes('id="' + id + '"'));
    assert.equal(overview.includes('href="intro.html"'), body.includes('href="intro.html"'));
    const wallet = body.match(/<section id="wallet"[\s\S]*?<\/section>/)[0];
    assert.equal(wallet.includes('href="wallet-tutorial.html"'), overview.includes('href="intro.html"'));
    assert.ok(!body.replace(wallet, '').includes('wallet-tutorial.html'));
    for (const id of ['start', 'signer-tools', 'download-signer', 'open-signer', 'watch', 'address', 'balance', 'wallet-actions']) {
      assert.ok(wallet.includes('id="' + id + '"'));
      assert.ok(!body.replace(wallet, '').includes('id="' + id + '"'));
    }
    assert.match(wallet, /id="download-signer"[\s\S]*id="open-signer"[\s\S]*for="address">Public address[\s\S]*id="watch"/);
    assert.doesNotMatch(wallet, /<form id="watch"[^>]*hidden|<input id="address"[^>]*hidden|watch-existing/);
    assert.match(wallet, /<input id="address" aria-label="Public address"/);
    assert.match(body, /id="save-light">Save light wallet/);
    assert.match(body, /<details id="selection"/);
    assert.match(wallet, /id="wallet-actions"[^>]*hidden/);
  }
});

test('Explorer keeps search, compact verified blocks and detail pages in both public builds', () => {
  for (const html of [hostedHome(), fs.readFileSync(new URL('../web/light.html', import.meta.url), 'utf8')]) {
    const explorer = html.match(/<section [^>]*id="explorer"[\s\S]*?<\/section>/)[0];
    assert.match(explorer, /<table [^>]*aria-label="Verified blocks">/);
    assert.match(explorer, /<th scope="col">Height<\/th>.*Miner.*Txs.*Reward.*Miner fees.*Difficulty.*Time · UTC/);
    assert.match(explorer, /<tbody id="recent-blocks">/);
    assert.match(explorer, /<input id="block-search"[^>]+aria-label="Block height, block hash, transaction ID or address"/);
    for (const id of ['explorer-detail', 'network-trends', 'explorer-queue', 'explorer-policy']) {
      assert.ok(explorer.includes('id="' + id + '"'));
    }
    assert.match(explorer, /<button id="latest" type="button"/);
    assert.match(explorer, /<button id="older"[^>]*hidden/);
  }
});

test('the public intro plays on demand and has optional captions', () => {
  const intro = fs.readFileSync(new URL('../web/intro.html', import.meta.url), 'utf8');
  assert.match(intro, /<video controls playsinline preload="none" poster="intro\.jpg"/);
  assert.doesNotMatch(intro, /autoplay|<script/);
  assert.match(intro, /<source src="intro\.mp4" type="video\/mp4">/);
  assert.match(intro, /<track kind="captions" src="intro\.vtt" srclang="en"/);
  assert.match(fs.readFileSync(new URL('../web/intro.vtt', import.meta.url), 'utf8'), /^WEBVTT/);
  for (const asset of ['intro.jpg', 'intro.mp4']) assert.ok(fs.statSync(new URL('../web/' + asset, import.meta.url)).size > 0);
  assert.ok(fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8').includes('https://hashstash.org/intro.html'));
});

test('the tutorial opens separately, with captions and no automatic video download', () => {
  assert.match(hostedHome(), /href="wallet-tutorial\.html" target="_blank" rel="noopener"[^>]*>.*2:16/);
  const asset = suffix => new URL('../web/wallet-tutorial.' + suffix, import.meta.url);
  const html = fs.readFileSync(asset('html'), 'utf8');
  assert.match(html, /href="\.\/#wallet"/);
  assert.match(html, /<video controls playsinline preload="none" poster="wallet-tutorial\.jpg"/);
  assert.match(html, /<source src="wallet-tutorial\.mp4" type="video\/mp4">/);
  assert.match(html, /<track kind="captions" src="wallet-tutorial\.vtt" srclang="en"/);
  assert.doesNotMatch(html, /autoplay|<script/);
  for (const suffix of ['mp4', 'jpg']) assert.ok(fs.statSync(asset(suffix)).size > 0);
  assert.match(fs.readFileSync(asset('vtt'), 'utf8'), /^WEBVTT[\s\S]+small test amounts only[\s\S]+cold Signer for real funds/);
});

async function withSite(run, { params = PARAMS, height = 5, ...options } = {}) {
  const chain = new Chain({ params });
  for (let i = 0; i < height; i++) chain.addBlock(mineBlock(chain, { minerId: miner.id }));
  const api = new ApiServer({ chain, ...options });
  const port = await api.listen();
  try {
    await run((path, init) => fetch(`http://127.0.0.1:${port}${path}`, init), chain, port);
  } finally {
    await api.close();
    chain.close();
  }
}

test('a large competition cannot hide older closed proposals or change their ID order', () => {
  const chain = new Chain({ params: PARAMS });
  try {
    const api = new ApiServer({ chain });
    chain.state.nextProposalId = 22_000;
    for (const id of [2, 3, 1]) {
      chain.closed.set(id, {
        id, status: 'dropped', proposer: toHex(miner.id), raise: 300n,
        payments: [], paymentCount: 300, trimmed: true, policy: {}, burn: 0n, backed: 1n,
      });
    }
    const page = (before) => api.proposals(new URLSearchParams({ status: 'closed', limit: '2', before }));
    assert.deepEqual(page('22000').map((p) => p.id), [3, 2]);
    assert.deepEqual(page('2').map((p) => p.id), [1]);
    assert.equal(page('22000')[0].instruction.paymentCount, 300);
  } finally {
    chain.close();
  }
});

test('the node serves the site, and the API both at the top and under /api', async () => {
  await withSite(async (get) => {
    const page = await get('/');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /^text\/html/);
    assert.equal(page.headers.get('content-security-policy'), null);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
    const html = await page.text();
    assert.match(html, /<title>hashstash<\/title>/);
    assert.ok(html.includes('rel="canonical" href="https://hashstash.org/"'));
    const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url)));
    const guideLink = 'href="https://github.com/top-type/Hashstash/blob/v' + version + '/RELEASING.md#verify-a-download"';
    assert.ok(html.includes(guideLink));
    const guide = await get('/verify.html');
    assert.equal(guide.status, 200);
    assert.match(guide.headers.get('content-security-policy'), /default-src 'self'/);
    const verification = await guide.text();
    assert.doesNotMatch(verification, /<script|fingerprint\.txt|ssh-keygen|hashstash\.org\/releases/i);
    assert.ok(verification.includes(guideLink));
    assert.ok(verification.includes('href="https://github.com/top-type/Hashstash/releases/tag/v' + version + '"'));
    assert.equal((await get('/verify.css')).status, 200);
    const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    for (const url of ['https://hashstash.org/', 'https://x.com/HashstashOrg', 'https://t.me/HashstashOrg']) {
      assert.ok(html.includes(`href="${url}"`), url);
      assert.ok(readme.includes(`](${url})`), url);
    }

    assert.ok(html === await (await get('/light.html')).text());
    assert.match(html, /http-equiv="Content-Security-Policy" content="default-src 'none'/);
    assert.doesNotMatch(html, /<script[^>]+src=|<video|\.mp4/);
    assert.doesNotMatch(html, /type="password"|onlineSession|sign-broadcast/);
    assert.match(html, /id="handoff">[\s\S]*id="request"[\s\S]*id="reply"[\s\S]*id="broadcast"/);
    assert.equal((await get('/lib/online.js')).status, 404);
    assert.equal((await get('/lib/hashstash.js')).status, 200);
    for (const font of ['space-grotesk', 'inter']) {
      const response = await get(`/fonts/${font}.woff2`);
      assert.equal(response.headers.get('content-type'), 'font/woff2');
      assert.equal(Buffer.from(await response.arrayBuffer()).subarray(0, 4).toString(), 'wOF2');
    }
    for (const removed of ['/app.js', '/metrics.css', '/intro.mp4', '/wallet-tutorial.mp4', '/intro.vtt', '/wallet-tutorial.vtt']) {
      assert.equal((await get(removed)).status, 404, removed);
    }
    const favicon = await get('/logo-64.png');
    assert.equal(favicon.headers.get('content-type'), 'image/png');
    assert.match(favicon.headers.get('cache-control'), /max-age=86400/);
    assert.doesNotMatch(html, /\bhero\b|art\/.*\.webp/);
    assert.doesNotMatch(await (await get('/style.css')).text(), /\.webp/);

    // The cold wallet carries its own policy, stricter than the site's, so the site's is not put on top of it.
    const cold = await get('/signer.html');
    assert.equal(cold.headers.get('content-security-policy'), null);
    const bytes = Buffer.from(await cold.arrayBuffer());
    assert.match(bytes.toString(), /http-equiv="Content-Security-Policy" content="default-src 'none'/);
    assert.deepEqual(Buffer.from(await (await get('/cold.html')).arrayBuffer()), bytes);
    assert.deepEqual(bytes, fs.readFileSync(new URL('../web/signer.html', import.meta.url)));

    for (const path of ['/status', '/api/status', '/api']) {
      const status = await (await get(path)).json();
      assert.equal(status.height, 0, path);
      assert.equal(status.profile, 'curve-main');
      assert.ok(html.includes(status.chainId));
    }
  }, { params: getPublicParams(), height: 0 });
});

test('the funded account API is accessible alongside the site', async () => {
  await withSite(async (get) => {
    const account = await (await get(`/api/account/${encodeAddress(PARAMS.hrp, miner.id)}`)).json();
    assert.equal(account.exists, true);
    assert.equal((await get('/api/nothing')).status, 404);
    assert.equal((await get('/api/tx', { method: 'POST', body: '{"hex":"zz"}' })).status, 400);
  });
});

test('recent blocks come newest first, a page at a time', async () => {
  await withSite(async (get, chain) => {
    const blocks = await (await get('/api/blocks?limit=3')).json();
    assert.deepEqual(blocks.map((b) => b.height), [5, 4, 3]);
    assert.equal(blocks[0].miner, encodeAddress(PARAMS.hrp, miner.id));
    assert.equal(blocks[0].reward, chain.blockSummary(5).reward.toString());
    const older = await (await get('/api/blocks?limit=10&before=3')).json();
    assert.deepEqual(older.map((b) => b.height), [2, 1, 0]);
    assert.equal(older.at(-1).miner, null); // the first block of all has no miner
    assert.equal((await (await get('/api/blocks?limit=100000')).json()).length, 6);
    assert.deepEqual(await (await get('/api/blocks?before=0')).json(), []);
  });
});

test('only files of the site are served: nothing outside the web folder, nothing of another kind', async () => {
  await withSite(async (get) => {
    for (const path of [
      '/../package.json',
      '/..%2fpackage.json',
      '/%2e%2e/package.json',
      '/%2e%2e%2fpackage.json',
      '/lib/..%2f..%2fpackage.json',
      '/lib/../../src/api.js',
      '/..%5cpackage.json',
      '/art/..%2f..%2fwallet.json',
      '/%00',
      '/lib',
      '/missing.html',
      '/app.js.map',
      '/%E0%A4%A',
    ]) {
      const response = await get(path);
      assert.ok([400, 404].includes(response.status), `${path} -> ${response.status}`);
      assert.doesNotMatch(await response.text(), /"name": "hashstash"|import http/, path);
    }
    assert.equal((await get('/app.js', { method: 'POST' })).status, 405);
    assert.equal((await get('/', { method: 'DELETE' })).status, 405);
  });
});

test('without a web folder the node is the API alone, as before', async () => {
  await withSite(
    async (get) => {
      assert.equal((await (await get('/')).json()).height, 5);
      assert.equal((await get('/app.js')).status, 404);
      assert.equal((await (await get('/api/status')).json()).height, 5);
    },
    { webDir: null },
  );
});

test('a posted transaction too long for a block is refused with the length that fits, however long the body is', async () => {
  await withSite(
    async (get, chain, port) => {
      const post = async (body) => {
        const response = await get('/api/tx', { method: 'POST', body });
        return { status: response.status, ...(await response.json()) };
      };
      const somebody = toHex(sha256(Buffer.from('somebody')).subarray(0, 20));
      const signed = (memoBytes, nonce = 0) =>
        JSON.stringify({ hex: toHex(signTx({ type: 'transfer', to: somebody, amount: 1n, fee: 0n, nonce, born: 1, memo: 'ab'.repeat(memoBytes) }, miner, chain.chainId)) });
      /** The same post with no length stated: the body goes out in pieces. */
      const inPieces = (body) =>
        new Promise((resolve, reject) => {
          const request = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/tx', agent: false, headers: { 'transfer-encoding': 'chunked' } }, (response) => {
            const parts = [];
            response.on('data', (part) => parts.push(part));
            response.on('end', () => resolve({ status: response.statusCode, ...JSON.parse(Buffer.concat(parts).toString('utf8')) }));
          });
          request.on('error', reject);
          for (let at = 0; at < body.length; at += 65536) request.write(body.subarray(at, at + 65536));
          request.end();
        });
      /** What the node answers to a post that states this length, before a byte of the body is sent. */
      const stating = (length) =>
        new Promise((resolve, reject) => {
          let answer = '';
          const socket = net.connect(port, '127.0.0.1', () => socket.write(`POST /api/tx HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${length}\r\n\r\n`));
          socket.on('data', (part) => {
            answer += part;
            if (/\r\n\r\n[\s\S]*\}\s*$/.test(answer)) {
              socket.destroy();
              resolve(answer);
            }
          });
          socket.on('error', reject);
          socket.on('close', () => reject(new Error(`the node hung up after "${answer.slice(0, 40)}"`)));
        });

      assert.equal(chain.blockBytes(), 100000);
      const tooLong = { status: 413, error: 'request too large: a block has room for a transaction of 99595 bytes at most' };
      // The longest transaction a block has room for is taken. One a byte longer is still
      // read whole, and told so in the node's own words.
      assert.equal((await post(signed(99350))).status, 200);
      assert.deepEqual(await post(signed(99351, 1)), { status: 400, error: 'the transaction is 99596 bytes, and a block has room for one of 99595 at most' });
      // A file put into a memo that no block has room for: the post is longer than the node
      // keeps of one, and the answer still says what fits.
      assert.deepEqual(await post(signed(150000, 1)), tooLong);
      // Megabytes that are no transaction: read past, with none of it kept. The sender hears the same.
      const megabytes = Buffer.from(`{"hex":"${'ab'.repeat(1_500_000)}"}`);
      assert.deepEqual(await post(megabytes), tooLong);
      assert.deepEqual(await inPieces(megabytes), tooLong); // no length stated: the node counts as it reads
      // A length far beyond the current block budget is answered before reading the body.
      const atOnce = await stating(70_000_000);
      assert.match(atOnce, /^HTTP\/1\.1 413 /);
      assert.match(atOnce, /a block has room for a transaction of 99595 bytes at most/);
      // None of this has left anything behind: one transaction waits, and the node answers as before.
      assert.deepEqual(await post(signed(99350)), { status: 400, error: 'transaction is already waiting' });
      assert.equal(chain.mempool.length, 1);
      assert.equal((await (await get('/api/status')).json()).height, 5);
    },
    { params: scaled({ initialBits: 0x2000ffff, minFee: 0n }), webDir: null }, // no fees: this is about lengths alone
  );
});
