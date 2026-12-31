// Run with Node and Chrome. See .github/workflows/layout-check.yml for the
// isolated Playwright install. No wallet, credentials or running node required.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hostedHome } from '../deploy/site.mjs';
import { quantity } from '../web/curve/handoff.js';
import { quote } from '../web/lib/curve.js';
import { exa } from '../web/lib/hashstash.js';
import { PUBLIC_NODES } from '../web/lib/light.js';
import { fromBase64Url } from '../web/lib/offline.js';
import { fixture } from './fixture.mjs';

const { chromium } = createRequire(import.meta.url)('playwright-core');
const widths = [320, 390, 740, 741, 960, 961, 1099, 1100, 1440];

// Check text inside the boxes too. Wrapped or clipped words can still fit the viewport.
async function checkLayout() {
  await document.fonts.ready;
  const one = selector => document.querySelector(selector);
  const box = element => element.getBoundingClientRect();
  const center = r => (r.top + r.bottom) / 2;
  const check = (ok, issue) => {
    if (!ok) throw new Error(innerWidth + 'px ' + location.hash + ' ' + issue);
  };
  const line = element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const text = range.getBoundingClientRect();
    const bounds = box(element);
    check(text.width && text.height < parseFloat(getComputedStyle(element).fontSize) * 1.8,
      'wrapped or empty: ' + element.textContent);
    check(text.left >= bounds.left - 1 && text.right <= bounds.right + 1,
      'clipped: ' + element.textContent);
    return text;
  };
  check(document.documentElement.scrollWidth <= innerWidth, 'horizontal overflow');
  if (!one('#overview').hidden) {
    const history = box(one('#overview-history svg')), curve = box(one('#overview-chart svg'));
    check(history.width > 0 && curve.width > 0, 'missing market plot');
    check(box(one('#overview-history h3')).right <= box(one('#price-span')).left, 'wrapped price ranges');
    if (innerWidth > 740) check(history.right < curve.left && Math.abs(history.top - curve.top) < 1, 'misaligned charts');
    else check(history.bottom < curve.top, 'stack the charts on mobile');
  }
  const brand = line(one('.brand'));
  const nav = [...document.querySelectorAll('nav a:not([hidden])')].map(line);
  const balance = one('#wallet-balance');
  const hashes = line(balance.querySelector('.hash'));
  const stash = line(balance.querySelector('.stash'));
  const tip = one('#tip');
  check(getComputedStyle(one('.top')).position === 'sticky', 'watched header must remain visible');
  check(Math.abs(center(hashes) - center(stash)) < 2, 'unaligned balances');
  check(Math.abs(center(brand) - center(hashes)) < 4, 'misplaced balance group');
  check(hashes.right < stash.left && stash.right < box(tip).left, 'balances overlap');
  check(tip.title === tip.textContent && tip.title, 'missing sync status');
  if (innerWidth > 960) {
    check(nav.every(r => Math.abs(center(r) - center(hashes)) < 3), 'misaligned navigation');
    check(brand.right < nav[0].left && nav.at(-1).right < hashes.left, 'navigation overlap');
  } else {
    check(nav.every(r => r.top > brand.bottom && Math.abs(center(r) - center(nav[0])) < 2) &&
      brand.right < hashes.left, 'mobile header overlap');
  }
  if (!one('#wallet').hidden) {
    check(Math.abs(box(one('.wallet-core')).left - box(one('main')).left) < 1, 'wallet left edge');
    line(one('#watching-address'));
    for (const value of document.querySelectorAll('#balance .metric strong')) line(value);
  }
}

// Inspect the actual request that would go to the Signer, never a rounded label.
async function checkSwap(find, network) {
  const status = await network.get(new URL('https://wallet.invalid/api/status'));
  const { spot, ratio } = JSON.parse(status.body).nextBlock.curve;
  const book = { reserve: BigInt(spot.reserve), supply: BigInt(spot.supply) };
  const amount = 10n ** 18n;
  const exact = quote(book, ratio, 'buy', amount);
  async function checkMinimum(expected) {
    await find('#swap > button').click();
    await find('#review').waitFor();
    const request = await find('#request').inputValue();
    const { tx } = JSON.parse(fromBase64Url(request.slice('hashstash:curve:'.length)));
    assert.equal(tx.amount, String(amount));
    assert.equal(tx.minOut, String(expected));
    await find('#cancel').click();
  }
  await find('nav a[href="#trade"]').click();
  await find('#amount').fill('1');
  await checkMinimum(exact - exact / 200n);
  await find('#trade-options').click();
  await find('#exact').click();
  await checkMinimum(exact);
  const manual = exact - 1n;
  await find('#minimum').fill(exa(manual));
  await checkMinimum(manual);
  await find('#minimum').fill('');
  await checkMinimum(exact - exact / 200n);
}

async function exercise(browser, network, mode, home) {
  const desktop = mode === 'desktop', saved = mode === 'saved';
  const ctx = await browser.newContext({
    offline: true, serviceWorkers: 'block', viewport: { width: 1100, height: 860 },
  });
  ctx.setDefaultTimeout(8000);
  const errors = [];
  try {
    await ctx.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      const local = url.origin === home.origin;
      if (desktop && local && request.method() === 'HEAD' && url.pathname === '/node') {
        return route.fulfill({ contentType: 'text/html', body: '' });
      }
      if (request.method() === 'GET') {
        if (url.href.split('#')[0] === home.href) {
          if (saved) return route.continue(); // Just the temporary HTML file.
          const html = desktop ? readFileSync(new URL('../web/index.html', import.meta.url), 'utf8') : hostedHome();
          return route.fulfill({ contentType: 'text/html', body: network.pin(html) });
        }
        if ((saved ? PUBLIC_NODES.includes(url.origin) : local) && url.pathname.startsWith('/api/')) {
          return route.fulfill(await network.get(url, desktop));
        }
      }
      errors.push('Unexpected request ' + url.href);
      return route.abort();
    });
    const page = await ctx.newPage();
    page.on('pageerror', error => errors.push(error.message));
    const find = selector => page.locator(selector);
    const link = find('#wallet-balance'), change = find('#change-address');
    await page.goto(home.href + '#wallet');
    assert.equal(await find('.wallet-link').count(), 1);
    assert.equal(await link.isVisible(), false);
    assert.equal(await find('.wallet-tutorial').isVisible(), mode === 'hosted');
    for (const { address, hashes, stash } of network.balances) {
      if (await change.isVisible()) await change.click();
      assert.equal(await link.isVisible(), false);
      await find('#address').fill(address);
      await find('#watch button').click();
      await link.waitFor();
      assert.equal(await find('#watching-address').innerText(), address);
      assert.equal(await link.getAttribute('title'), 'Available · ' + quantity(hashes) + ' · ' + quantity(stash, 'stash'));
      if (address === network.balances[0].address) assert.equal(await find('#balance .metric').count(), 3);
      for (const width of widths) {
        await page.setViewportSize({ width, height: 860 });
        await page.evaluate(checkLayout);
      }
    }
    await change.click();
    await change.click(); // Cancel without losing the previously verified balance.
    assert.equal(await link.isVisible(), true);
    for (const width of [320, 1100]) {
      await page.setViewportSize({ width, height: 860 });
      for (const tab of await find('nav a:visible').all()) {
        const panel = await tab.getAttribute('href');
        await tab.click();
        await find(panel).waitFor();
        if (panel === '#overview') {
          const chart = find('#overview-history .curve-plot');
          await chart.locator('path[data-book="spot"]').waitFor({ state: 'attached' });
          assert.deepEqual(await find('#price-span button:visible').allTextContents(), ['1D', 'All']);
          const selected = find('#price-span [aria-pressed=true]');
          assert.equal(await selected.innerText(), 'All');
          for (const label of ['1D', 'All']) {
            await find('#price-span button').getByText(label, { exact: true }).click();
            assert.equal(await selected.innerText(), label);
          }
          await chart.press('ArrowLeft');
          assert.match(await chart.getAttribute('aria-valuetext'), /#2 .*Spot .* EH/);
          await chart.press('Home');
          assert.match(await chart.getAttribute('aria-valuetext'), /#1 .*No price/);
          await chart.press('Escape');
          assert.equal(await chart.locator('.readout').isVisible(), false);
        }
        await page.evaluate(checkLayout);
      }
    }
    await checkSwap(find, network);
    await link.press('Enter');
    await find('#wallet').waitFor();
    await page.reload();
    await link.waitFor();
    assert.equal(await find('#watching-address').innerText(), network.balances.at(-1).address);
    if (desktop) {
      network.advanceToDecision();
      await page.goto(home.href + '#overview');
      await page.reload();
      await find('#overview-history path[data-book="fail"]').waitFor({ state: 'attached' });
      const chart = find('#overview-history .curve-plot');
      assert.match(await chart.getAttribute('aria-valuetext'), /#72 .*Pass .*Fail /);
      assert.equal(await chart.getAttribute('aria-valuemin'), '1');
      assert.deepEqual(await find('#price-span button:visible').allTextContents(), ['1D', 'All']);
      const selected = find('#price-span [aria-pressed=true]');
      await find('#price-span [value="1d"]').click();
      assert.equal(await selected.innerText(), '1D');
      await chart.press('Home');
      await chart.press('+');
      await find('#overview-history [aria-valuemax="19"]').waitFor();
      assert.equal(await selected.count(), 0);
      assert.equal(await chart.getAttribute('aria-valuenow'), '1');
      await chart.press('End');
      assert.match(await chart.getAttribute('aria-valuetext'), /#19 .*Spot/);
      await chart.press('Escape');
      await find('#overview-history [aria-valuemax="72"]').waitFor();
      assert.equal(await selected.innerText(), '1D');
      const rect = await chart.boundingBox();
      await page.mouse.move(rect.x + rect.width * 0.65, rect.y + 50);
      await page.mouse.down();
      await page.mouse.move(rect.x + rect.width * 0.4, rect.y + 55, { steps: 5 });
      await page.mouse.up();
      await find('#overview-history [role=slider]:not([aria-valuemax="72"])').waitFor();
      assert.ok(Number(await chart.getAttribute('aria-valuemin')) > 1);
      assert.equal(await selected.count(), 0);
      await find('#price-span [value=all]').click();
      await find('#overview-history [aria-valuemin="1"][aria-valuemax="72"]').waitFor();
      assert.equal(await selected.innerText(), 'All');
      await chart.press('End');
      assert.match(await chart.getAttribute('aria-valuetext'), /#72 .*Pass .*Fail /);
      await chart.press('Escape');
      for (const width of widths) {
        await page.setViewportSize({ width, height: 860 });
        await page.evaluate(checkLayout);
      }
    }
    assert.deepEqual(errors, []);
    console.log(mode + ' passed at ' + widths.join(', ') + 'px');
  } finally {
    await ctx.close();
  }
}

const browser = await chromium.launch({ channel: 'chrome', args: ['--disable-background-networking'] });
const network = fixture();
const dir = mkdtempSync(join(tmpdir(), 'hashstash-layout-'));
const saved = join(dir, 'light.html');
try {
  writeFileSync(saved, network.pin(readFileSync(new URL('../web/light.html', import.meta.url), 'utf8')));
  await exercise(browser, network, 'hosted', new URL('https://wallet.invalid/'));
  await exercise(browser, network, 'saved', pathToFileURL(saved));
  await exercise(browser, network, 'desktop', new URL('http://127.0.0.1:8442/'));
} finally {
  await browser.close();
  network.close();
  rmSync(dir, { recursive: true });
}
