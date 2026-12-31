// Quote labels and settlement are computed independently of the SVG. Floating
// point is used only to draw the local shape of each verified reserve curve.
import { priceImpact, priceChange, marginalPrice, priceAt } from './impact.js';
import { abovePremium, quote } from '../lib/curve.js';
import { effectivePremiumText } from './wallet.js';

const colors = { spot: 'var(--stash-light)', pass: 'var(--stash-light)', fail: 'var(--hash-light)' };
const names = { spot: 'Spot', pass: 'Pass', fail: 'Fail' };
const whole = n => Number(n) / 1e18;
export const short = (n, digits = 6) => {
  if (n === null) return '—';
  if (!n) return '0';
  const rounded = Number(n.toPrecision(digits));
  return rounded >= 1e9 || rounded < 0.000001 ? rounded.toExponential() : String(rounded);
};

function tag(type, cls, ...content) {
  const node = document.createElement(type);
  node.className = cls;
  node.append(...content);
  return node;
}
export function add(parent, name, attrs, text) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  if (text !== undefined) node.textContent = text;
  parent.append(node);
  return node;
}

// Use one pair of axes even when the two outcomes have different supplies.
// Pad in supply space, narrowing the padding for unusually steep curves.
export function plotDomain(series, ratio) {
  const points = series.flatMap(s => [s.before, s.after, s.anchor]).filter(b => b.supply && b.reserve);
  const supplies = points.map(b => whole(b.supply));
  const lo = Math.min(...supplies), hi = Math.max(...supplies);
  const pad = Math.min(0.23, ratio / 1e6);
  const left = series.some(s => !s.before.supply || !s.after.supply) ? 0 : lo * (1 - pad);
  const right = hi * (1 + pad);
  const prices = points.map(b => marginalPrice(b, ratio));
  // Limit vertical padding to the neighborhood of each book. Extrapolating
  // a very steep Pass curve all the way to Fail's supply can hide both prices.
  if (!left) prices.push(0);
  for (const point of points) {
    prices.push(priceAt(point, ratio, whole(point.supply) * (1 - pad)),
      priceAt(point, ratio, whole(point.supply) * (1 + pad)));
  }
  const finite = prices.filter(n => n !== null && Number.isFinite(n));
  const low = Math.min(...finite), high = Math.max(...finite);
  const gap = Math.max(high - low, high * 1e-10);
  return { left, right, bottom: Math.max(0, low - gap * 0.08), top: high + gap * 0.08 };
}

// Prefer evenly spaced, rounded ticks. A ratio close to either endpoint
// can put all visible labels in the same fifth significant digit.
export function ticks(min, max, count) {
  const spacing = (max - min) / count;
  const unit = 10 ** Math.floor(Math.log10(spacing));
  const stride = ([1, 2, 2.5, 5].find(n => n * unit >= spacing) ?? 10) * unit;
  const start = Math.ceil(min / stride);
  const values = [];
  for (let i = 0; i <= count && (start + i) * stride <= max; i++) values.push((start + i) * stride);
  if (values.length < 2) values.splice(0, values.length, min, max);
  for (let digits = 4; digits <= 16; digits++) {
    const result = values.map(value => ({ value, label: short(value, digits) }));
    if (new Set(result.map(tick => tick.label)).size === values.length) return result;
  }
  return values.map(value => ({ value, label: String(value) }));
}

// Both Overview charts use the same price axis, margins and label spacing.
export function plotAxes(host, { left, right, bottom, top }, blocks = false) {
  const plot = host.querySelector('.curve-plot'), svg = plot.querySelector('svg');
  const width = svg.clientWidth, height = svg.clientHeight;
  if (!width || !height) return; // A hidden tab will resize on navigation.
  const narrow = width < 475;
  const dx = right - left, dy = top - bottom;
  const yTicks = top === null ? [] : ticks(bottom, top, 5);
  const l = Math.max(0, ...yTicks.map(tick => tick.label.length)) * 7.6 + 11, r = width - 10, t = 15, b = height - 48;
  const x = value => dx ? l + (value - left) / dx * (r - l) : (l + r) / 2;
  const y = p => b - (p - bottom) / dy * (b - t);
  const text = (x, y, value, align = 'middle') =>
    add(svg, 'text', { x, y, 'text-anchor': align }, value);
  svg.replaceChildren();
  const tip = plot.querySelector('.readout');
  tip.hidden = true;
  yTicks.forEach(({ value, label }) => {
    const py = y(value);
    add(svg, 'line', { x1: l, x2: r, y1: py, y2: py, class: 'guide' });
    text(l - 9, py + 4, label, 'end');
  });
  const count = Math.min(dx, narrow ? 2 : 4);
  const xTicks = blocks ? Array.from({ length: count + 1 }, (_, i) => {
    const value = count ? Math.round(left + i * dx / count) : left;
    return { value, label: String(value) };
  }) : ticks(left, right, narrow ? 3 : 6);
  let lastEnd = 0;
  for (const { value, label } of xTicks) {
    const half = label.length * 3.9;
    const position = Math.min(width - half, Math.max(x(value), half));
    if (position - half < lastEnd) continue;
    text(position, b + 19, label);
    lastEnd = position + half + 8;
  }
  text((l + r) / 2, height - 3, blocks ? 'Block height' : 'Stash supply').classList.add('axis-title');
  return { svg, width, tip, l, r, b, t, x, y };
}

function draw(host, { series, ratio, example }) {
  const domain = plotDomain(series, ratio);
  const frame = plotAxes(host, domain);
  if (!frame) return;
  const { left, right, bottom, top } = domain;
  const dx = right - left;
  const { svg, width, tip, l, r, b, t, x, y } = frame;
  for (const { name, anchor, before, after, leg } of series) {
    // Higher sampling density at the origin where the slope can be infinite.
    const path = (from, to) => {
      const line = [];
      let move = true;
      for (let i = 0; i <= 128; i++) {
        const a = i / 128;
        const supply = from + (to - from) * (!from ? a ** 6 : !to ? 1 - (1 - a) ** 6 : a);
        const p = priceAt(anchor, ratio, supply);
        if (p === null || p > top || p < bottom) { move = true; continue; }
        line.push((move ? 'M' : 'L') + x(supply).toFixed(2) + ' ' + y(p).toFixed(2));
        move = false;
      }
      return line.join(' ');
    };
    const attrs = { stroke: colors[name], fill: 'none', 'stroke-width': 2.3,
      'stroke-linecap': 'round', 'stroke-dasharray': name === 'fail' ? '7 6' : 'none' };
    add(svg, 'path', { ...attrs, 'data-book': name, d: path(left, right), opacity: leg ? 0.48 : 1 });
    const start = whole(before.supply), end = whole(after.supply);
    if (start !== end) {
      const d = path(start, end);
      if (d) {
        add(svg, 'path', { d: d + ' L' + x(end) + ' ' + b + ' L' + x(start) + ' ' + b + ' Z', fill: colors[name], opacity: 0.1 });
        add(svg, 'path', { ...attrs, d, 'stroke-width': 3.5 });
      }
    }
  }
  // A circle and a diamond remain distinguishable even on coincident books.
  if (!example) for (const point of ['before', 'after']) {
    for (const s of series) {
      if (point === 'after' && !s.leg && s.before.supply === s.after.supply) continue;
      const book = s[point], price = marginalPrice(book, ratio);
      if (price === null) continue;
      const cx = x(whole(book.supply)), cy = y(price), color = colors[s.name];
      add(svg, 'line', { x1: cx, x2: cx, y1: cy, y2: b, stroke: color, opacity: 0.6, 'stroke-dasharray': '3 4' });
      const attrs = { 'data-point': point, stroke: color, 'stroke-width': 2, fill: point === 'before' ? 'var(--panel)' : color };
      if (s.name === 'fail') {
        add(svg, 'polygon', { ...attrs, points: [[cx,cy-4],[cx+4,cy],[cx,cy+4],[cx-4,cy]].join(' ') });
      } else add(svg, 'circle', { ...attrs, cx, cy, r: s.name === 'pass' ? 7 : 5 });
    }
  }
  const cursor = add(svg, 'line', { y1: t, y2: b, stroke: 'var(--muted)', visibility: 'hidden' });
  svg.onpointermove = svg.onpointerdown = event => {
    const px = Math.min(r, Math.max(l, event.clientX - svg.getBoundingClientRect().left));
    const supply = left + dx * ((px - l) / (r - l));
    cursor.setAttribute('x1', px);
    cursor.setAttribute('x2', px);
    cursor.setAttribute('visibility', 'visible');
    tip.replaceChildren(short(supply) + ' stash', ...series.map(s =>
      tag('span', 'key-' + s.name, (example ? 'Opening' : names[s.name]) + ' · ' + short(priceAt(s.anchor, ratio, supply)) + ' EH')));
    tip.hidden = false;
    tip.style.left = Math.max(0, px + tip.offsetWidth + 10 < width ? px + 10 : px - tip.offsetWidth - 10) + 'px';
  };
  svg.onpointerleave = svg.onpointercancel = () => {
    cursor.setAttribute('visibility', 'hidden');
    tip.hidden = true;
  };
}

function stat(key, label, value, cls = '') {
  const item = tag('div', 'impact-stat ' + cls, tag('span', 'caption', label),
    value.length > 10 && key !== 'change' ? tag('span', 'long-price', value) : value);
  item.dataset.stat = key;
  return item;
}

// Reuse each plot across resizes and redraw when a hidden tab becomes visible.
const models = new WeakMap();
const observer = typeof ResizeObserver === 'function' && new ResizeObserver(entries => {
  for (const { target } of entries) {
    const model = models.get(target);
    if (model) draw(target, model);
  }
});

export function showImpact(host, curve, estimate = null) {
  const { ratio } = curve;
  const series = priceImpact(curve, estimate);
  const opening = !curve.round && !curve.spot.supply;
  const example = opening && !estimate;
  for (const s of series) {
    // An empty market has no current price. Anchor its hypothetical path to
    // the protocol's first-buy rule. Never add this example to an order.
    s.anchor = s.before.supply ? s.before : s.after;
    if (!s.anchor.supply) {
      const reserve = 10n ** 18n;
      s.anchor = { reserve, supply: quote(s.before, ratio, 'buy', reserve) };
    }
  }
  const title = opening ? 'Opening curve' : curve.round ? 'Pass and Fail' : 'Bonding curve';
  const key = tag('div', 'curve-key');
  const heading = curve.round
    ? tag('div', 'curve-key', tag('strong', 'key-pass', 'Pass'), tag('strong', 'key-fail', 'Fail'))
    : tag('h3', '', title);
  if (estimate) key.append(tag('span', '', opening ? '● After' : '○ Before · ● After'));
  key.append(tag('span', '', 'EH per stash'));
  const header = tag('div', 'field-head', heading, key);
  const plot = tag('div', 'curve-plot');
  add(plot, 'svg', { role: 'img', 'aria-label': title + ' · price in EH per stash by stash supply' });
  const tip = tag('div', 'readout');
  tip.hidden = true;
  tip.setAttribute('aria-hidden', 'true');
  plot.append(tip);
  host.replaceChildren(header, plot);
  if (example) host.append(tag('span', 'caption', 'First buy example · 1 EH → 100 stash before fees'));
  for (const s of series) {
    if (!estimate) continue;
    const change = priceChange(s.before, s.after);
    host.append(tag('div', 'impact-row', tag('strong', 'key-' + s.name, names[s.name]),
      stat('before', 'Before', short(marginalPrice(s.before, ratio))),
      stat('average', 'Average', s.leg ? short(Number(s.leg.hashes) / Number(s.leg.stash)) : '—'),
      stat('after', 'After', s.after.supply ? short(marginalPrice(s.after, ratio)) : 'Empty', 'key-' + s.name),
      stat('change', 'Change', change ?? '—')));
  }
  const model = { series, ratio, example };
  models.set(host, model);
  if (observer) observer.observe(host);
  draw(host, model);
}

export function decisionProgress(host, status, duration) {
  host.replaceChildren();
  const r = status.curve?.round;
  if (!r) return;
  const ratio = status.curve.ratio;
  const percentage = 100 * r.ahead / r.duration;
  const bar = tag('div', 'time-bar', tag('span', ''));
  bar.firstElementChild.style.width = percentage + '%';
  bar.setAttribute('role', 'meter');
  bar.setAttribute('aria-valuenow', String(percentage));
  bar.setAttribute('aria-valuemax', '100');
  const times = duration(r.ahead) + ' of ' + duration(r.duration);
  bar.setAttribute('aria-valuetext', times);
  const premium = effectivePremiumText(r.premium, ratio);
  const condition = abovePremium(r, ratio) ? 'Above threshold' : 'Below or tied';
  const target = (premium.startsWith('≈') ? 'Pass lead over ' : 'Pass lead > ') + premium;
  bar.setAttribute('aria-label', 'Time with Pass ahead of Fail by more than ' + premium);
  host.append(tag('div', 'field-head', tag('strong', '', target), times),
    bar, tag('div', 'field-head caption', tag('span', '', 'Requires over half the window'), tag('span', '', condition)));
}
