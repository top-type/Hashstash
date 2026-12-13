import test from 'node:test';
import assert from 'node:assert/strict';
import { networkHistory, chartSeries, trendCharts } from '../web/lib/metrics.js';

const mined = (height, time, work) => ({ height, time, expectedHashes: String(work), difficulty: height / 2 });

test('network history uses mined heights in order and counts work only after the first timestamp', () => {
  const genesis = { height: 0, time: 0 };
  assert.deepEqual(networkHistory([genesis]), []);
  const blocks = [mined(3, 130, 410), mined(2, 110, 70), mined(1, 100, 999), genesis];
  assert.deepEqual(networkHistory(blocks), [
    { height: 1, time: 100, difficulty: 0.5, hashrate: null, intervals: 0, seconds: 0 },
    { height: 2, time: 110, difficulty: 1, hashrate: 7, intervals: 1, seconds: 10 },
    { height: 3, time: 130, difficulty: 1.5, hashrate: 16, intervals: 2, seconds: 30 },
  ]);
  assert.equal(blocks[0].height, 3, 'the newest-first API data still feeds the block list');
});

test('each chart point counts at most ten intervals, even on a partial page with very large work', () => {
  const blocks = Array.from({ length: 100 }, (_, i) => mined(500 - i, 2000 - 2 * i, 20));
  // The outlier at height 410 should affect the next ten readings, then leave
  // the window without rounding away the much smaller work of adjacent blocks.
  blocks[90].expectedHashes = String(2n ** 120n);
  const history = networkHistory(blocks);
  const [start, after] = history.slice(-90);
  assert.equal(start.height, 411);
  assert.equal(start.intervals, 10);
  assert.equal(start.seconds, 20);
  assert.equal(start.hashrate, Number(2n ** 120n + 180n) / 20);
  assert.equal(after.intervals, 10);
  assert.equal(history.find((point) => point.height === 419).hashrate, start.hashrate);
  assert.equal(history.find((point) => point.height === 420).hashrate, 10);
  assert.equal(history.at(-1).hashrate, 10);
});

test('zero or negative elapsed time leaves a gap without hiding recorded difficulty', () => {
  const blocks = [mined(4, 108, 2), mined(3, 98, 2), mined(2, 100, 4), mined(1, 100, 2)];
  const history = networkHistory(blocks);
  assert.deepEqual(history.map((point) => point.hashrate), [null, null, null, 1]);
  assert.deepEqual(history.map((point) => point.difficulty), [0.5, 1, 1.5, 2]);
});

test('chart coordinates keep missing measurements separate and preserve horizontal distances', () => {
  const series = chartSeries([10, 15, null, 20, 10]);
  assert.equal(series.low, 10);
  assert.equal(series.high, 20);
  assert.deepEqual(series.segments, [[[0, 93], [25, 50]], [[75, 7], [100, 93]]]);
  assert.equal(series.points[2], null);
  assert.deepEqual(series.points[3], { x: 75, y: 7 });
});

test('single, flat and empty charts do not introduce artificial variation', () => {
  assert.equal(chartSeries([]), null);
  assert.equal(chartSeries([null, null]), null);
  assert.deepEqual(chartSeries([7]).points, [{ x: 50, y: 50 }]);
  assert.deepEqual(chartSeries([9, 9]).segments, [[[0, 50], [100, 50]]]);
});

test('both inspection controls follow the same height, including across a new tip and a range change', (t) => {
  // Stand in for the DOM only. Exercise the real event handlers, labels and links.
  const original = globalThis.document;
  t.after(() => {
    if (original === undefined) delete globalThis.document;
    else globalThis.document = original;
  });
  const elements = [];
  const h = (tag, props, ...children) => {
    const node = {
      tag, ...props, children, firstElementChild: children[0], style: {},
      setAttribute(key, value) { this[key] = value; },
      addEventListener(key, fn) { this[key] = fn; },
      append(child) { this.children.push(child); },
    };
    elements.push(node);
    return node;
  };
  globalThis.document = { createElementNS: (_, tag) => h(tag) };
  const charts = trendCharts({
    h, full: String, rate: String, difficultyText: String, help: String,
    fill(node, ...children) { node.children = children; },
    when: (time) => new Date(time * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' UTC',
  });
  const sliders = elements.filter((n) => n.type === 'range');
  const links = elements.filter((n) => n.class === 'hs-cursor-link');
  const update = (tip) => charts.update(networkHistory(Array.from({ length: 100 }, (_, i) => mined(tip - i, tip - i, 10))));
  update(100);
  assert.equal(sliders.length, 2);
  assert.equal(sliders[0].min, '51');
  assert.equal(sliders[0].max, '100');
  sliders[0].value = '81';
  sliders[0].input();
  update(101);
  assert.equal(sliders[1].value, '81');
  assert.match(sliders[1]['aria-valuetext'], /Block 81, .* UTC, 40\.5/);
  assert.deepEqual(links.map((n) => n.href), ['#/block/81', '#/block/81']);
  elements.find((n) => n['aria-label'] === 'Last 20 blocks').onclick();
  assert.equal(sliders[1].min, '82');
  assert.equal(sliders[0].value, '101');
  update(102);
  assert.equal(sliders[0].value, '102', 'newest selection tracks a new tip');
  sliders[1].value = '98';
  sliders[1].input();
  assert.equal(sliders[0].value, '98');
  sliders[1].keydown({ key: 'Escape' });
  assert.equal(sliders[0].value, '102');
});
