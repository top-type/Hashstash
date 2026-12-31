import test from 'node:test';
import assert from 'node:assert/strict';
import { decisionProgress, plotDomain, ticks } from '../web/curve/plot.js';
import { marginalPrice } from '../web/curve/impact.js';
import { priceDomain, pricePath, pricePresets } from '../web/curve/price-history.js';

const E = 10n ** 18n;
const empty = { reserve: 0n, supply: 0n };
const book = { reserve: E, supply: 100n * E };

test('longer price presets appear only once they differ from All and reset on rollback', () => {
  // One header per hour. The first block exactly at a cutoff still belongs
  // to the range, so the option appears one block later.
  const time = h => 1_800_000_000 + (h - 1) * 3600;
  function view(height) {
    return { tip: { height, time: time(height) }, requireCurrent() {}, chain: {
      headerAt(h) {
        const header = Buffer.alloc(80);
        header.writeUInt32LE(time(h), 68);
        return header;
      },
    } };
  }
  const visible = ['1d'];
  const short = pricePresets(view(3), '1d');
  assert.equal(short.span, '1d');
  assert.deepEqual(short.ranges['1d'], short.ranges.all);
  assert.deepEqual(Object.keys(short.ranges), ['1d', 'all']);
  for (const [span, days] of [['1w', 7], ['1m', 30], ['1y', 365]]) {
    const boundary = days * 24 + 1;
    const previous = [...visible, 'all'];
    const longer = pricePresets(view(boundary + 1), span);
    visible.push(span);
    assert.deepEqual(Object.keys(longer.ranges), [...visible, 'all']);
    assert.equal(longer.span, span);
    assert.deepEqual(longer.ranges[span], { first: 2, last: boundary + 1 });
    const rollback = pricePresets(view(boundary), longer.span);
    assert.deepEqual(Object.keys(rollback.ranges), previous);
    assert.equal(rollback.span, 'all');
    assert.equal(pricePresets(view(boundary + 1), rollback.span).span, 'all');
  }
});

test('price history leaves gaps between spot and conditional books and handles a flat price', () => {
  const point = (height, spot, pass = null, fail = null) => ({ height, spot, pass, fail });
  const empty = [point(1, null), point(2, null)];
  assert.equal(priceDomain(empty), null);
  assert.deepEqual(priceDomain([point(1, null), point(41, null)]), { left: 1, right: 41, bottom: null, top: null });
  const single = priceDomain([point(9, 0.01)]);
  assert.equal(single.left, single.right);
  assert.ok(single.bottom < 0.01 && single.top > 0.01);
  const flat = priceDomain([point(2, 0.01), point(14, 0.01)]);
  assert.ok(flat.bottom < 0.01 && flat.top > 0.01);
  const data = [point(3, 1), point(6, 1), point(9, null, 2, 0.5), point(11, 2)];
  const range = priceDomain(data);
  assert.ok(range.bottom < 0.5 && range.top > 2 && range.left === 3 && range.right === 11);
  const path = key => pricePath(data, key, Number, Number);
  assert.equal(path('spot'), 'M3.00 1.00L6.00 1.00M11.00 2.00h0.01');
  assert.equal(path('pass'), 'M9.00 2.00h0.01');
  assert.equal(path('fail'), 'M9.00 0.50h0.01');
});

test('opening, redemption and overlaid books keep both markers inside one finite scale', () => {
  const other = { reserve: 2n * E, supply: 103n * E };
  const series = (before, after) => ({ before, after, anchor: before.supply ? before : book });
  for (const ratio of [1, 1000, 500000, 900000, 999999]) {
    for (const books of [
      [series(empty, empty)], [series(empty, book)], [series(book, empty)],
      [series(book, book), series(book, other)], [series(other, other), series(book, book)],
    ]) {
      const { left, right, bottom, top } = plotDomain(books, ratio);
      assert.ok([left, right, bottom, top].every(Number.isFinite));
      assert.ok(0 <= left && left < right && 0 <= bottom && bottom < top);
      for (const { before, after } of books) for (const point of [before, after]) {
        if (!point.supply) { assert.equal(left, 0); continue; }
        const p = marginalPrice(point, ratio), s = Number(point.supply) / 1e18;
        assert.ok(left < s && s < right && bottom < p && p < top);
      }
      for (const [a, b] of [[left, right], [bottom, top]]) {
        const labels = ticks(a, b, 4);
        assert.ok(labels.length >= 2);
        assert.ok(labels.every(({ value }) => value >= a && value <= b));
        assert.equal(new Set(labels.map(t => t.label)).size, labels.length);
      }
    }
  }
});

test('the meter follows committed time, not next-block prices, and clears at settlement', t => {
  function element() {
    return {
      attrs: {}, children: [], style: {},
      get firstElementChild() { return this.children[0]; },
      setAttribute(k, v) { this.attrs[k] = v; },
      replaceChildren(...nodes) { this.children = nodes; },
      append(...nodes) { this.children.push(...nodes); },
    };
  }
  globalThis.document = { createElement: element };
  t.after(() => { delete globalThis.document; });
  const host = element();
  const round = { ahead: 30, duration: 100, premium: 2500, pass: book, fail: book };
  const status = { height: 3, curve: { round, ratio: 900000 }, nextBlock: { curve: {
    round: { ...round, ahead: 70, pass: { ...book, reserve: 2n * E } },
  } } };
  decisionProgress(host, status, s => s + 's');
  const meter = host.children[1];
  assert.equal(meter.attrs['aria-valuetext'], '30s of 100s');
  assert.equal(meter.firstElementChild.style.width, '30%');
  assert.match(JSON.stringify(host), /Below or tied/);
  status.curve.round = null;
  decisionProgress(host, status, String);
  assert.deepEqual(host.children, []);
});
