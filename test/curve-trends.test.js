import test from 'node:test';
import assert from 'node:assert/strict';
import { bitsToTarget, targetToBits, difficulty, work } from '../src/pow.js';
import { headerSample, networkHistory, trendLine } from '../web/curve/trends.js';

// Nonzero offsets also exercise pages of headers backed by a shared buffer.
function header(time, bits = 0x1a027280) {
  const bytes = new Uint8Array(160).subarray(80);
  const data = new DataView(bytes.buffer, bytes.byteOffset, 80);
  data.setUint32(0, 0x20000000 | 60, true);
  data.setUint32(68, time, true);
  data.setUint32(72, bits, true);
  return bytes;
}

test('Explorer work, difficulty and target interval match the node for every compact exponent', () => {
  for (const bits of [0x1a027280, 0x1d00ffff, ...Array.from({ length: 256 }, (_, k) => targetToBits(1n << BigInt(k)))]) {
    const target = bitsToTarget(bits);
    assert.deepEqual(headerSample(header(0x80000001, bits)), {
      time: 0x80000001, bits, blockTime: 60, work: work(target), difficulty: difficulty(target),
    });
  }
  assert.throws(() => headerSample(null), /header/);
  assert.throws(() => headerSample(header(0, 0)), /target/);
});

test('moving estimates count only work after the start timestamp, including earlier headers outside the chart', () => {
  const a = 0x1a027280, b = 0x1d00ffff;
  const heights = [];
  const chain = { headerAt(h) { heights.push(h); return header(60 * h, h === 1 || h === 3 ? b : a); } };
  assert.deepEqual(networkHistory(chain, 0, 50), []);
  const all = networkHistory(chain, 13, 50);
  assert.deepEqual(heights, Array.from({ length: 13 }, (_, i) => i + 1));
  const first = work(bitsToTarget(a)), second = work(bitsToTarget(b));
  assert.equal(all[0].hashrate, null);
  assert.equal(all[0].interval, null);
  assert.equal(all[1].hashrate, Number(first) / 60);
  assert.equal(all[2].hashrate, Number(first + second) / 120);
  assert.equal(all[11].hashrate, Number(first * 9n + second) / 600);
  assert.equal(all[12].hashrate, Number(first * 10n) / 600);
  assert.equal(all[12].interval, 60);
  assert.equal(all[12].intervals, 10);
  heights.length = 0;
  assert.deepEqual(networkHistory(chain, 13, 2), all.slice(-2));
  assert.deepEqual(heights, Array.from({ length: 12 }, (_, i) => i + 2));
});

test('timestamps can repeat or go back without inventing a zero hashrate or joining the line across a gap', () => {
  const times = [90, 91, 90, 89, 95];
  const history = networkHistory({ headerAt: h => header(times[h - 1]) }, 5, 20);
  assert.deepEqual(history.map(p => p.interval), [null, 1, null, null, 1.25]);
  const { points, path } = trendLine(history.map(p => p.hashrate));
  assert.deepEqual(points.map(p => p?.x), [undefined, 25, undefined, undefined, 100]);
  assert.equal(path.match(/M/g).length, 2);
  assert.doesNotMatch(path, /L|NaN|Infinity/);
  assert.equal(trendLine([null]).path, '');
  assert.deepEqual(trendLine([3]).points, [{ x: 50, y: 50 }]);
  assert.deepEqual(trendLine([2, 2]).points, [{ x: 0, y: 50 }, { x: 100, y: 50 }]);
});
