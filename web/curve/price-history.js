import { createPriceSampler, priceRange } from './price-samples.js';
import { add, plotAxes, short } from './plot.js';

const books = ['spot', 'pass', 'fail'];
const labels = { spot: 'Spot', pass: 'Pass', fail: 'Fail' };

// Keep the daily shortcut at launch. Longer ranges appear only once
// they cut off part of the chain, and can disappear again on a reorg.
export function pricePresets(view, selected) {
  const all = priceRange(view, 'all');
  const ranges = { '1d': priceRange(view, '1d') };
  for (const span of ['1w', '1m', '1y']) {
    const bounds = priceRange(view, span);
    if (bounds.first > all.first) ranges[span] = bounds;
  }
  ranges.all = all;
  return { ranges, span: Object.hasOwn(ranges, selected) ? selected : 'all' };
}

// Block height is monotonic even if two miners' clocks disagree. Keep
// missing prices as holes, including the frozen spot book during a round.
export function priceDomain(samples) {
  const prices = samples.flatMap(point => books.map(book => point[book])).filter(Number.isFinite);
  if (!prices.length) {
    // A short-lived price may fall between samples. Leave the block axis
    // available for zoom until every height in the interval was checked.
    if (!samples.length || samples.at(-1).height - samples[0].height < samples.length) return null;
    return { left: samples[0].height, right: samples.at(-1).height, bottom: null, top: null };
  }
  const low = Math.min(...prices), high = Math.max(...prices);
  const pad = Math.max((high - low) * 0.1, high * (high === low ? 0.01 : 1e-6));
  return { left: samples[0].height, right: samples.at(-1).height, bottom: Math.max(0, low - pad), top: high + pad };
}

export function pricePath(samples, book, x, y) {
  let line = '', move = true;
  samples.forEach((point, i) => {
    if (point[book] === null) { move = true; return; }
    line += (move ? 'M' : 'L') + x(point.height).toFixed(2) + ' ' + y(point[book]).toFixed(2);
    // A round with only one observation should still be visible.
    if (move && samples[i + 1]?.[book] == null) line += 'h0.01';
    move = false;
  });
  return line;
}

function draw(host, samples, domain, zoom) {
  const frame = plotAxes(host, domain, true);
  if (!frame) return;
  const { svg, tip, width, t, b, l, r, x, y } = frame;
  const plot = svg.parentElement;
  const last = samples.at(-1);
  if (domain.top === null) {
    add(svg, 'text', { x: (l + r) / 2, y: (t + b) / 2, 'text-anchor': 'middle' }, 'No sampled price · Zoom in');
  }
  for (const book of books) {
    const d = pricePath(samples, book, x, y);
    if (!d) continue;
    const color = book === 'fail' ? 'var(--hash-light)' : 'var(--stash-light)';
    add(svg, 'path', { d, 'data-book': book, fill: 'none', stroke: color, 'stroke-width': 2,
      'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'stroke-dasharray': book === 'fail' ? '6 5' : 'none' });
    if (last[book] !== null) add(svg, 'circle', { cx: x(last.height), cy: y(last[book]), r: 3.5, fill: color });
  }
  const cursor = add(svg, 'line', { y1: t, y2: b, stroke: 'var(--muted)' });
  plot.setAttribute('aria-valuemin', domain.left);
  plot.setAttribute('aria-valuemax', domain.right);
  let index = samples.length - 1;
  if (document.activeElement === plot && plot.hasAttribute('aria-valuenow')) {
    const focus = Number(plot.getAttribute('aria-valuenow'));
    for (let i = 0; i < samples.length; i++) {
      if (Math.abs(samples[i].height - focus) < Math.abs(samples[index].height - focus)) index = i;
    }
  }
  function select(i, visible = true) {
    index = Math.min(samples.length - 1, Math.max(0, i));
    const point = samples[index];
    const date = new Date(point.time * 1000).toISOString();
    const px = x(point.height);
    cursor.setAttribute('x1', px);
    cursor.setAttribute('x2', px);
    cursor.setAttribute('visibility', visible ? 'visible' : 'hidden');
    tip.replaceChildren('#' + point.height + ' · ' + date.slice(0, 10) + ' ' + date.slice(11, 16) + ' UTC');
    for (const book of books) {
      if (point[book] === null) continue;
      const row = document.createElement('span');
      row.className = 'key-' + book;
      row.textContent = labels[book] + ' · ' + short(point[book], 8) + ' EH';
      tip.append(row);
    }
    if (!tip.childElementCount) tip.append(' · No price');
    plot.setAttribute('aria-valuenow', point.height);
    plot.setAttribute('aria-valuetext', [...tip.childNodes].map(n => n.textContent).join(', '));
    tip.hidden = !visible;
    if (visible) tip.style.left = Math.max(0, px + tip.offsetWidth + 10 < width ? px + 10 : px - tip.offsetWidth - 10) + 'px';
  }
  // Resolve the selected interval against the axis, including heights
  // between samples. The narrower view fetches its own verified points.
  const band = add(svg, 'rect', { y: t, height: b - t, fill: 'var(--stash-light)', opacity: 0.18, width: 0 });
  const position = event => Math.min(r, Math.max(l, event.clientX - svg.getBoundingClientRect().left));
  const depth = domain.right - domain.left;
  const heightAt = px => domain.left + (px - l) / (r - l) * depth;
  let drag;
  plot.onpointermove = event => {
    const px = position(event);
    if (drag && drag.id === event.pointerId && Math.abs(px - drag.start) >= 8) {
      band.setAttribute('x', Math.min(px, drag.start));
      band.setAttribute('width', Math.abs(px - drag.start));
      tip.hidden = true;
      return;
    }
    band.setAttribute('width', 0);
    // The distance to the tip can be shorter than the sampling interval.
    let best = 0;
    for (let i = 1; i < samples.length; i++) {
      if (Math.abs(x(samples[i].height) - px) < Math.abs(x(samples[best].height) - px)) best = i;
    }
    select(best);
  };
  plot.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0) return;
    drag = { start: position(event), id: event.pointerId };
    plot.setPointerCapture(event.pointerId);
    plot.onpointermove(event);
  };
  plot.onpointerup = event => {
    if (drag?.id !== event.pointerId) return;
    const start = drag.start, end = position(event);
    drag = null;
    band.setAttribute('width', 0);
    if (depth > 1 && Math.abs(start - end) >= 8) {
      zoom({ first: Math.floor(heightAt(Math.min(start, end))), last: Math.ceil(heightAt(Math.max(start, end))) });
    }
  };
  plot.onfocus = () => select(index);
  plot.onkeydown = event => {
    const keys = { ArrowLeft: index - 1, ArrowRight: index + 1, ArrowUp: index + 1,
      ArrowDown: index - 1, Home: 0, End: samples.length - 1 };
    if (event.key === 'Escape') { plot.blur(); zoom(null); }
    if (event.key === '-' || event.key === '_') zoom(null);
    if (depth > 1 && ['+', '=', 'Enter'].includes(event.key)) {
      event.preventDefault();
      const size = Math.ceil(depth / 4);
      const first = Math.max(domain.left, Math.min(domain.right - size, samples[index].height - Math.floor(size / 2)));
      zoom({ first, last: first + size });
    }
    if (!Object.hasOwn(keys, event.key)) return;
    event.preventDefault();
    select(keys[event.key]);
  };
  plot.onblur = plot.onpointercancel = () => {
    drag = null;
    band.setAttribute('width', 0);
    select(samples.length - 1, false);
  };
  plot.onpointerleave = event => { if (!drag && event.pointerType === 'mouse') select(samples.length - 1, false); };
  select(index, document.activeElement === plot);
}

export function createPriceHistory(host) {
  const sample = createPriceSampler();
  const buttons = host.querySelectorAll('#price-span button');
  const plot = host.querySelector('.curve-plot');
  const empty = host.querySelector('p');
  let current, request, shown, samples, domain, range = null, span = 'all';
  function zoom(bounds) {
    range = bounds;
    update(current);
  }
  const redraw = () => { if (!host.hidden && domain) draw(host, samples, domain, zoom); };
  if (typeof ResizeObserver === 'function') new ResizeObserver(redraw).observe(host);
  for (const button of buttons) button.onclick = () => {
    if (button.hidden || !current) return;
    span = button.value;
    zoom(null);
  };
  async function update(view) {
    current = view;
    const height = view.tip.height;
    if (range?.last > height) range = null;
    if (request?.hash === view.tip.hash && request.span === span && request.range === range) return;
    const pending = { hash: view.tip.hash, range };
    request = pending;
    // A reorg can replace the whole displayed range at the same height.
    try {
      const presets = pricePresets(view, span);
      span = pending.span = presets.span;
      for (const button of buttons) {
        button.hidden = !Object.hasOwn(presets.ranges, button.value);
        button.setAttribute('aria-pressed', !range && button.value === span);
      }
      const { first, last } = range ?? presets.ranges[span];
      if (shown && (shown.height > height || view.chain.hashAt(shown.height) !== shown.hash)) host.hidden = true;
      else if (shown?.first === first && shown.last === last) return;
      let result;
      try { result = await sample(view, first, last); }
      catch (error) {
        // A node may still be indexing earlier blocks on first use.
        if (error.status !== 503) throw error;
        await new Promise(resolve => setTimeout(resolve, 600));
        if (request !== pending) return;
        result = await sample(view, first, last);
      }
      if (request !== pending) return;
      view.requireCurrent();
      shown = { height, hash: view.tip.hash, first, last };
      samples = result;
      domain = priceDomain(samples);
      host.hidden = !domain && !range && span === 'all';
      plot.hidden = !domain;
      empty.hidden = !!domain;
      redraw();
    } catch (error) {
      // Older nodes may lack this optional endpoint. No unverified fallback,
      // and a missing chart must never interrupt the wallet's own refresh.
      if (request !== pending) return;
      shown = null;
      host.hidden = true;
      if (error.status !== 404) request = null;
    }
  }
  return update;
}
