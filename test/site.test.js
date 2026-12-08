// The node serving its own site: files from the web folder next to the API, and nothing else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scaled } from '../test-support/scaled.js';
import { Chain } from '../src/chain.js';
import { ApiServer } from '../src/api.js';
import { mineBlock } from '../src/mining.js';
import { keyFromSeed, seedFromPassphrase, encodeAddress } from '../src/keys.js';
import { sha256 } from '../src/util.js';

const PARAMS = scaled({ initialBits: 0x2000ffff, rentDivisor: 0 });
const miner = keyFromSeed(seedFromPassphrase('seed:site'));

async function withSite(run, options = {}) {
  const chain = new Chain({ params: PARAMS });
  for (let i = 0; i < 5; i++) chain.addBlock(mineBlock(chain, { minerId: miner.id }));
  const api = new ApiServer({ chain, ...options });
  const port = await api.listen();
  try {
    await run((path, init) => fetch(`http://127.0.0.1:${port}${path}`, init), chain);
  } finally {
    await api.close();
    chain.close();
  }
}

test('the node serves the site, and the API both at the top and under /api', async () => {
  await withSite(async (get) => {
    const page = await get('/');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /^text\/html/);
    assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal(page.headers.get('cache-control'), 'no-cache');
    assert.match(await page.text(), /<title>hashstash<\/title>/);

    const script = await get('/app.js');
    assert.match(script.headers.get('content-type'), /^text\/javascript/);
    assert.equal(script.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await get('/lib/hashstash.js')).status, 200);
    const picture = await get('/art/hero.webp');
    assert.equal(picture.headers.get('content-type'), 'image/webp');
    assert.match(picture.headers.get('cache-control'), /max-age=86400/);

    // The cold signer carries its own policy, stricter than the site's, so the site's is not put on top of it.
    const cold = await get('/cold.html');
    assert.equal(cold.headers.get('content-security-policy'), null);
    assert.match(await cold.text(), /http-equiv="Content-Security-Policy" content="default-src 'none'/);

    for (const path of ['/status', '/api/status', '/api']) {
      const status = await (await get(path)).json();
      assert.equal(status.height, 5, path);
    }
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
