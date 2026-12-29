// Only read the local, verified header chain. The tip's cached difficulty
// describes the next block, so it cannot be substituted for a sample.
export function headerSample(header) {
  if (header?.byteLength !== 80) throw new Error('Missing verified header');
  const view = new DataView(header.buffer, header.byteOffset, 80);
  const bits = view.getUint32(72, true);
  const target = BigInt(bits & 0x7fffff) << BigInt(((bits >>> 24) - 3) * 8);
  if (!target || bits & 0x800000 || target >= 1n << 256n) throw new Error('Invalid header target');
  return {
    time: view.getUint32(68, true), blockTime: view.getUint32(0, true) & 0x1fff, bits,
    work: (1n << 256n) / (target + 1n),
    difficulty: Number(((0xffffn << 208n) * 1_000_000_000_000n) / target) / 1e12,
  };
}

const WINDOW = 10;
const ranges = [20, 50, 90, 200, 1440];

// Include earlier blocks outside the visible range so changing the chart
// length cannot change the estimate for a given block. Skip genesis.
export function networkHistory(chain, height, length) {
  const first = Math.max(1, height - length + 1);
  const recent = [], points = [];
  let work = 0n;
  for (let h = Math.max(1, first - WINDOW); h <= height; h++) {
    const sample = headerSample(chain.headerAt(h));
    recent.push(sample);
    if (recent.length > 1) work += sample.work;
    if (recent.length > WINDOW + 1) {
      recent.shift();
      work -= recent[0].work;
    }
    if (h < first) continue;
    const seconds = sample.time - recent[0].time;
    const intervals = recent.length - 1;
    points.push({
      height: h, time: sample.time, difficulty: sample.difficulty, intervals,
      // Timestamp order is not guaranteed. Neither negative nor zero
      // elapsed time provides an estimate of the network's speed.
      hashrate: seconds > 0 ? Number(work) / seconds : null,
      interval: seconds > 0 ? seconds / intervals : null,
    });
  }
  return points;
}

// Use a fixed SVG coordinate space. Unknown readings make gaps without
// shifting subsequent points, and a constant series stays at mid-height.
export function trendLine(values) {
  const valid = values.filter(Number.isFinite);
  const low = Math.min(...valid), high = Math.max(...valid);
  let path = '', gap = true;
  const points = values.map((value, i) => {
    if (!Number.isFinite(value)) { gap = true; return null; }
    const x = values.length === 1 ? 50 : 100 * i / (values.length - 1);
    const y = low === high ? 50 : 9 + 82 * (high - value) / (high - low);
    path += (gap ? 'M' : 'L') + x.toFixed(2) + ' ' + y.toFixed(2);
    if (gap && !Number.isFinite(values[i + 1])) path += 'h0.01';
    gap = false;
    return { x, y };
  });
  return { path, points };
}

function compact(value, suffix = '') {
  const units = ['', 'k', 'M', 'G', 'T', 'P', 'E', 'Z', 'Y'];
  let i = 0;
  while (value >= 1000 && i + 1 < units.length) { value /= 1000; i++; }
  return Number(value.toPrecision(5)) + (suffix ? ' ' : '') + units[i] + suffix;
}

function node(name, cls, ...parts) {
  const element = document.createElement(name);
  element.className = cls;
  element.append(...parts);
  return element;
}

function graph(label, key, format, unit, select) {
  const value = node('span', '');
  const marker = node('div', 'trend-mark', node('i', ''));
  const slider = node('input', '');
  slider.type = 'range';
  slider.setAttribute('aria-label', label + ' by block height');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 100 100');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  for (const [attr, setting] of Object.entries({
    fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round',
    'stroke-linejoin': 'round', 'vector-effect': 'non-scaling-stroke',
  })) path.setAttribute(attr, setting);
  svg.append(path);
  const element = node('div', 'trend', node('div', 'trend-label', label, value),
    node('div', 'trend-plot', svg, marker, slider));
  if (key !== 'difficulty') element.title = 'Estimated over the last ten block intervals, or fewer near launch.';
  slider.oninput = () => select(Number(slider.value), key);
  slider.onpointermove = event => {
    if (event.pointerType !== 'mouse' || slider.disabled) return;
    const rect = slider.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    select(Math.round(+slider.min + fraction * (slider.max - slider.min)), key);
  };
  slider.onpointerleave = event => {
    if (event.pointerType === 'mouse' && document.activeElement !== slider) select();
  };
  slider.onblur = () => select();
  slider.onkeydown = event => { if (event.key === 'Escape') select(); };
  let points;
  return {
    element, key,
    draw(samples) {
      const series = trendLine(samples.map(s => s[key]));
      points = series.points;
      path.setAttribute('d', series.path);
      slider.min = String(samples[0].height);
      slider.max = String(samples.at(-1).height);
      slider.disabled = samples.length < 2;
    },
    show(sample, index) {
      const point = points[index];
      const raw = point ? String(sample[key]) + unit : 'Unavailable';
      value.textContent = point ? format(sample[key]) : '—';
      value.title = raw;
      slider.value = String(sample.height);
      slider.setAttribute('aria-valuetext', 'Block ' + sample.height + ' · ' + raw);
      marker.hidden = !point;
      if (point) {
        marker.style.left = point.x + '%';
        marker.firstElementChild.style.top = point.y + '%';
      }
      return raw;
    },
  };
}

function charts(host) {
  const block = node('a', ''), note = node('span', '');
  const span = node('select', '');
  span.setAttribute('aria-label', 'Network history length');
  for (const n of ranges) span.append(new Option(n + ' blocks', String(n)));
  span.value = '50';
  const panels = [
    graph('Est. hashrate', 'hashrate', n => compact(n, 'H/s'), ' H/s', select),
    graph('Difficulty', 'difficulty', compact, '', select),
    graph('Avg. interval', 'interval', n => Number(n.toPrecision(4)) + ' s', ' s', select),
  ];
  const plots = node('div', 'trend-plots', ...panels.map(p => p.element));
  host.replaceChildren(plots, node('div', 'trend-bar', block, note, span));
  let history, samples, selected, active;
  function select(height, key) {
    const index = height == null ? samples.length - 1 : height - samples[0].height;
    const sample = samples[index];
    if (!sample) return;
    selected = height;
    active = key;
    block.textContent = '#' + sample.height;
    block.href = '#/block/' + sample.height;
    const date = new Date(sample.time * 1000).toISOString();
    block.title = date.slice(0, 10) + ' ' + date.slice(11, 19) + ' UTC';
    note.textContent = date.slice(11, 19) + ' UTC';
    for (const panel of panels) {
      const raw = panel.show(sample, index);
      if (panel.key === key) note.textContent = raw;
    }
  }
  function draw() {
    samples = history.slice(-Number(span.value));
    for (const panel of panels) panel.draw(samples);
    if (selected >= samples[0].height && selected <= samples.at(-1).height) select(selected, active);
    else select();
  }
  span.onchange = () => { selected = undefined; draw(); };
  return {
    plots,
    update(view) {
      const { chain, tip } = view;
      if (tip.hash && this.hash === tip.hash) return;
      history = networkHistory(chain, tip.height, ranges.at(-1));
      this.hash = tip.hash;
      span.hidden = history.length <= ranges[0];
      draw();
    },
  };
}

const mounted = new WeakMap();
export function showTrends(host, view) {
  if (!view?.tip.height) {
    mounted.delete(host);
    host.replaceChildren();
    return;
  }
  let panel = mounted.get(host);
  if (!panel || panel.plots.parentNode !== host) {
    panel = charts(host);
    mounted.set(host, panel);
  }
  panel.update(view);
}
