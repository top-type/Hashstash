// The API returns newest first. A rate at block H counts the work *after*
// the older timestamp, including H itself. Genesis has no mining interval.
const INTERVALS = 10;

export function networkHistory(blocks) {
  const mined = blocks.filter((b) => b.height > 0).reverse();
  let work = 0n;
  return mined.map((b, i) => {
    if (i > 0) work += BigInt(b.expectedHashes);
    if (i > INTERVALS) work -= BigInt(mined[i - INTERVALS].expectedHashes);
    const intervals = Math.min(i, INTERVALS);
    const seconds = b.time - mined[i - intervals].time;
    return {
      height: b.height, time: b.time, difficulty: b.difficulty, intervals, seconds,
      // Timestamps may repeat or go backwards. Leave a gap rather than inventing a measurement.
      hashrate: seconds > 0 ? Number(work) / seconds : null,
    };
  });
}

const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// A cut through an isometric block. The three faces use the same ink at different strengths.
function cube() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 32 36');
  svg.setAttribute('aria-hidden', 'true');
  for (const [d, opacity] of [['M16 1 31 9 16 17 1 9Z', 0.95], ['M1 11 15 19V35L1 27Z', 0.6], ['M31 11 17 19V35L31 27Z', 0.32]]) {
    const face = document.createElementNS(svg.namespaceURI, 'path');
    face.setAttribute('d', d);
    face.setAttribute('fill', 'currentColor');
    face.setAttribute('opacity', opacity);
    svg.append(face);
  }
  return svg;
}

/** A live strip shared by Explorer and Mine. Retain existing links and their focus
 * on each tip change, including while someone is reading farther back. */
export function blockStream({ h, full, when, since }) {
  const strip = h('div', { class: 'hs-block-strip', role: 'group', 'aria-label': 'Latest blocks, newest first' });
  const announcement = h('span', { class: 'hs-arrivals', role: 'status' });
  const note = h('span', { class: 'muted small' });
  const move = (direction) => strip.scrollBy({ left: direction * strip.clientWidth * 0.8, behavior: reduceMotion() ? 'instant' : 'smooth' });
  const arrow = (direction, label, text) => h('button', {
    type: 'button', class: 'small', title: label, 'aria-label': label, onclick: () => move(direction),
  }, text);
  const newer = arrow(-1, 'Show newer blocks', '←');
  const older = arrow(1, 'Show older blocks', '→');
  const controls = h('div', { class: 'hs-strip-controls' }, newer, older);
  const element = h('section', { class: 'hs-stream' },
    h('div', { class: 'hs-section-head' }, h('h2', null, 'Latest blocks'), note, announcement, controls),
    strip);
  function scrolled() {
    const max = strip.scrollWidth - strip.clientWidth;
    controls.hidden = max <= 1;
    older.disabled = strip.scrollLeft >= max - 1;
    newer.disabled = strip.scrollLeft < 1;
  }
  strip.addEventListener('scroll', scrolled, { passive: true });
  let shown = new Map();
  let lastTip;

  function update(blocks) {
    const latest = blocks.filter((b) => b.height > 0).slice(0, 16);
    const tip = latest[0]?.hash ?? null;
    if (tip !== lastTip) {
      const next = new Map();
      const prior = strip.firstElementChild;
      const previousLeft = prior?.getBoundingClientRect().left;
      const offset = strip.scrollLeft;
      let fresh = 0;
      for (const b of latest) {
        let tile = shown.get(b.hash);
        if (!tile) {
          tile = h('a', { class: 'hs-block-tile', href: `#/block/${b.hash}`, title: `Block ${full(b.height)} · ${when(b.time)}` },
            cube(), h('strong', null, `#${full(b.height)}`),
            h('span', null, `${full(b.transactions)} tx`), h('time', { datetime: new Date(b.time * 1000).toISOString() }));
          if (lastTip !== undefined) {
            fresh++;
            if (!reduceMotion()) tile.classList.add('hs-just-mined');
          }
        }
        next.set(b.hash, tile);
      }
      for (const [hash, tile] of shown) if (!next.has(hash)) tile.remove();
      // New entries normally go at the front. Insert only what moved.
      let anchor = strip.firstElementChild;
      for (const tile of next.values()) {
        if (tile !== anchor) strip.insertBefore(tile, anchor);
        else anchor = tile.nextElementSibling;
      }
      if (prior && prior.isConnected) {
        const distance = prior.getBoundingClientRect().left - previousLeft;
        if (offset > 1) strip.scrollLeft = offset + distance;
        else if (distance && !reduceMotion()) {
          for (const [hash, tile] of next) {
            if (shown.has(hash)) tile.animate?.([{ transform: `translateX(${-distance}px)` }, { transform: 'translateX(0)' }], { duration: 380, easing: 'ease-out' });
          }
        }
      }
      note.textContent = latest.length ? '' : 'Waiting for the first block';
      announcement.textContent = fresh ? `Latest block #${full(latest[0].height)}` : '';
      strip.hidden = !latest.length;
      lastTip = tip;
      shown = next;
    }
    for (const b of latest) shown.get(b.hash).lastElementChild.textContent = since(b.time);
    scrolled();
  }
  return { element, update };
}

// Preserve real horizontal distances across a missing sample. A flat history
// stays flat at mid-height. Do not create a zero baseline for unknown data.
export function chartSeries(values) {
  const valid = values.filter(Number.isFinite);
  if (valid.length === 0) return null;
  const high = Math.max(...valid);
  const low = Math.min(...valid);
  const segments = [];
  const points = values.map((v, i) => {
    if (!Number.isFinite(v)) return null;
    const x = values.length === 1 ? 50 : i * 100 / (values.length - 1);
    const y = high === low ? 50 : 7 + 86 * (high - v) / (high - low);
    if (!Number.isFinite(values[i - 1])) segments.push([]);
    segments.at(-1).push([x, y]);
    return { x, y };
  });
  return { low, high, points, segments };
}

function lines(series) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 100 100');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const path = (kind, d) => {
    const shape = document.createElementNS(svg.namespaceURI, 'path');
    shape.setAttribute('class', kind);
    shape.setAttribute('vector-effect', 'non-scaling-stroke');
    shape.setAttribute('d', d);
    svg.append(shape);
  };
  for (const segment of series.segments) {
    const points = segment.map(([x, y]) => `${x.toFixed(3)} ${y.toFixed(3)}`).join(' L');
    if (segment.length > 1) path('hs-area', `M${points} L${segment.at(-1)[0]} 100 H${segment[0][0]} Z`);
    path('hs-line', `M${points}${segment.length === 1 ? 'h0.01' : ''}`);
  }
  return svg;
}

/** Two linked, height-based graphs. Mouse, touch and keyboard all select the
 * same block across panels. The graph never substitutes next-block estimates. */
export function trendCharts({ h, fill, full, rate, difficultyText, when, help }) {
  let history = [];
  let samples = [];
  let span = 50;
  let selected = null;
  const options = [20, 50, 90];
  const buttons = options.map((n) => h('button', {
    class: 'small', type: 'button', 'aria-label': `Last ${n} blocks`,
    onclick: () => { span = n; selected = null; plot(); },
  }, String(n)));
  const controls = h('div', { class: 'hs-range', role: 'group', 'aria-label': 'History length in blocks' }, buttons);
  const bounds = h('span', { class: 'hs-bounds' });
  const head = h('div', { class: 'hs-section-head' }, h('h2', null, 'Network history'), bounds, controls);

  function select(height) {
    const index = samples.findIndex((point) => point.height === height);
    if (index < 0) return;
    selected = index === samples.length - 1 ? null : height;
    for (const panel of panels) panel.show(index);
  }

  function panel(name, key, format, explanation) {
    const value = h('strong', { class: 'hs-reading' });
    const note = h('span', { class: 'hs-measure' });
    const detail = h('a', { class: 'hs-cursor-link' });
    const canvas = h('div', { class: 'hs-plot-ink' });
    const marker = h('div', { class: 'hs-guide' }, h('span'));
    const axis = h('div', { class: 'hs-scale' });
    const labels = h('div', { class: 'hs-axis' });
    const scrub = h('input', { type: 'range', step: '1', 'aria-label': `Inspect ${name.toLowerCase()} by block` });
    scrub.addEventListener('input', () => select(Number(scrub.value)));
    scrub.addEventListener('pointermove', (event) => {
      if (event.pointerType !== 'mouse' || !samples.length) return;
      const rect = scrub.getBoundingClientRect();
      const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
      select(samples[Math.round(fraction * (samples.length - 1))].height);
    });
    scrub.addEventListener('pointerleave', (event) => {
      if (event.pointerType === 'mouse' && samples.length && document.activeElement !== scrub) select(samples.at(-1).height);
    });
    scrub.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && samples.length) select(samples.at(-1).height);
    });
    const surface = h('div', { class: 'hs-plot' }, canvas, marker, scrub);
    const chart = h('div', { class: 'hs-graph' }, axis, surface, labels);
    const empty = h('div', { class: 'hs-no-data' });
    const element = h('section', { class: `card hs-chart hs-${key}` },
      h('div', { class: 'hs-chart-caption' }, h('h3', null, name), help(explanation), detail),
      h('div', { class: 'hs-chart-caption' }, value, note),
      chart, empty);
    let series;

    function draw() {
      series = chartSeries(samples.map((point) => point[key]));
      chart.hidden = !series;
      empty.hidden = !!series;
      if (!series) {
        empty.textContent = samples.length ? 'Waiting for a measurable interval between blocks.' : 'History begins with the first mined block.';
        value.textContent = '—';
        note.textContent = '';
        detail.hidden = true;
        return;
      }
      detail.hidden = false;
      const first = samples[0];
      const last = samples.at(-1);
      scrub.min = String(first.height);
      scrub.max = String(last.height);
      scrub.disabled = samples.length === 1;
      fill(canvas, lines(series));
      fill(axis, series.low === series.high
        ? h('span', { class: 'hs-middle' }, format(series.low))
        : [h('span', null, format(series.high)), h('span', null, format(series.low))]);
      const tick = (point) => h('span', { title: when(point.time) }, `#${full(point.height)} · ${when(point.time).slice(11, 16)}`);
      fill(labels, tick(first), samples.length > 1 && tick(last));
    }

    function show(index) {
      if (!series) return;
      const point = samples[index];
      const hit = series.points[index];
      const reading = hit ? format(point[key]) : 'Unavailable';
      const stamp = when(point.time);
      const exact = hit ? String(point[key]) + (key === 'hashrate' ? ' H/s' : '') : reading;
      value.textContent = reading;
      value.title = exact;
      note.textContent = key === 'hashrate' && hit ? `${point.intervals} interval${point.intervals === 1 ? '' : 's'} · ${full(point.seconds)} s` : '';
      detail.textContent = `#${full(point.height)} · ${stamp.slice(11, 19)} UTC`;
      detail.title = stamp;
      detail.href = `#/block/${point.height}`;
      scrub.value = String(point.height);
      scrub.setAttribute('aria-valuetext', `Block ${point.height}, ${stamp}, ${exact}`);
      marker.hidden = !hit;
      if (hit) {
        marker.style.left = `${hit.x}%`;
        marker.firstElementChild.style.top = `${hit.y}%`;
      }
    }
    return { element, draw, show };
  }

  const panels = [
    panel('Network hashrate', 'hashrate', rate, 'Estimated from the expected hashes mined over the preceding ten block intervals, or fewer near the start of the chain. Gaps mean no positive elapsed time.'),
    panel('Difficulty', 'difficulty', difficultyText, 'The mining difficulty recorded in each block header. Both charts use block height along the horizontal axis.'),
  ];
  const element = h('section', { class: 'hs-trends' }, head, h('div', { class: 'hs-graphs' }, panels.map((p) => p.element)));
  function plot() {
    samples = history.slice(-span);
    buttons.forEach((button, i) => {
      button.setAttribute('aria-pressed', String(options[i] === span));
      button.hidden = i > 0 && history.length <= options[i - 1] && span !== options[i];
    });
    controls.hidden = history.length <= options[0];
    const date = (p) => when(p.time).slice(0, 16);
    if (samples.length) {
      const start = date(samples[0]);
      const end = date(samples.at(-1));
      const finish = start.slice(0, 10) === end.slice(0, 10) ? end.slice(11) : end;
      bounds.textContent = `${samples.length} block${samples.length === 1 ? '' : 's'} · ${start}${start === end ? '' : ` – ${finish}`} UTC`;
    } else bounds.textContent = '';
    for (const p of panels) p.draw();
    if (samples.length) select(samples.some((p) => p.height === selected) ? selected : samples.at(-1).height);
  }
  return { element, update(points) { history = points; plot(); } };
}
