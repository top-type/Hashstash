import { createPriceSampler } from './price-samples.js';
import { add, plotAxes, short } from './plot.js';

const books = ['spot', 'pass', 'fail'];
const labels = { spot: 'Spot', pass: 'Pass', fail: 'Fail' };

// Block height is monotonic even if two miners' clocks disagree. Keep
// missing prices as holes, including the frozen spot book during a round.
export function priceDomain(samples) {
  const prices = samples.flatMap(point => books.map(book => point[book])).filter(Number.isFinite);
  if (!prices.length || samples.length < 2) return null;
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

function draw(host, samples, domain) {
  const frame = plotAxes(host, domain, true);
  if (!frame) return;
  const { svg, tip, width, t, b, x, y } = frame;
  const plot = svg.parentElement;
  const last = samples.at(-1);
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
  function select(i, visible = true) {
    index = Math.min(samples.length - 1, Math.max(0, i));
    const point = samples[index];
    const date = new Date(point.time * 1000).toISOString();
    const px = x(point.height);
    cursor.setAttribute('x1', px);
    cursor.setAttribute('x2', px);
    cursor.setAttribute('visibility', visible ? 'visible' : 'hidden');
    tip.replaceChildren('#' + point.height + ' · ' + date.slice(5, 10) + ' ' + date.slice(11, 16) + ' UTC');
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
  plot.onpointermove = plot.onpointerdown = event => {
    const px = event.clientX - svg.getBoundingClientRect().left;
    // The distance to the tip can be shorter than the sampling interval.
    let best = 0;
    for (let i = 1; i < samples.length; i++) {
      if (Math.abs(x(samples[i].height) - px) < Math.abs(x(samples[best].height) - px)) best = i;
    }
    select(best);
  };
  plot.onfocus = () => select(index);
  plot.onkeydown = event => {
    const keys = { ArrowLeft: index - 1, ArrowRight: index + 1, ArrowUp: index + 1,
      ArrowDown: index - 1, Home: 0, End: samples.length - 1 };
    if (event.key === 'Escape') plot.blur();
    if (!Object.hasOwn(keys, event.key)) return;
    event.preventDefault();
    select(keys[event.key]);
  };
  plot.onblur = plot.onpointercancel = () => select(samples.length - 1, false);
  plot.onpointerleave = event => { if (event.pointerType === 'mouse') select(samples.length - 1, false); };
  select(index, document.activeElement === plot);
}

export function createPriceHistory(host) {
  const sample = createPriceSampler();
  const span = host.querySelector('select');
  const plot = host.querySelector('.curve-plot');
  const empty = host.querySelector('p');
  let current, request, shown, samples, domain;
  const redraw = () => { if (!host.hidden && domain) draw(host, samples, domain); };
  if (typeof ResizeObserver === 'function') new ResizeObserver(redraw).observe(host);
  span.onchange = () => update(current);
  async function update(view) {
    current = view;
    const height = view.tip.height;
    const length = Number(span.value);
    if (request?.hash === view.tip.hash && request?.length === length) return;
    const pending = { hash: view.tip.hash, length };
    request = pending;
    // A reorg can replace the whole displayed range at the same height.
    try {
      if (shown && (shown.height > height || view.chain.hashAt(shown.height) !== shown.hash)) host.hidden = true;
      let result;
      try { result = await sample(view, length); }
      catch (error) {
        // A node may still be constructing its recent proofs on first use.
        if (error.status !== 503) throw error;
        await new Promise(resolve => setTimeout(resolve, 600));
        if (request !== pending) return;
        result = await sample(view, length);
      }
      if (request !== pending) return;
      view.requireCurrent();
      shown = { height, hash: view.tip.hash };
      samples = result;
      domain = priceDomain(samples);
      host.hidden = !domain && (length === 1440 || length >= height);
      plot.hidden = !domain;
      empty.hidden = !!domain;
      span.hidden = height <= 60;
      span.options[1].hidden = height <= 360 && length !== 360;
      span.options[2].text = height < 1440 ? 'Since launch' : '1,440 blocks';
      redraw();
    } catch (error) {
      // Older nodes may lack this optional endpoint. No unverified fallback,
      // and a missing chart must never interrupt the wallet's own refresh.
      if (request !== pending) return;
      host.hidden = true;
      if (error.status !== 404) request = null;
    }
  }
  return update;
}
