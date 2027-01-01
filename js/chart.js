// The long-term chart: blood pressure above, pulse below, one shared time axis.
// Faint dots are readings, lines are averages, ringed dots are the latest reading.
import { bucketFor, DAY, trend } from './history.js';

const NS = 'http://www.w3.org/2000/svg';
const HIGH = { systolic: 130, diastolic: 80 };
const M = { left: 34, right: 40, top: 10 };
const BP_HEIGHT = 230;
const PULSE_TOP = BP_HEIGHT + 44;
const PULSE_HEIGHT = 80;
const HEIGHT = PULSE_TOP + PULSE_HEIGHT + 26;

export function el(name, attrs = {}, text) {
  const e = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text !== undefined) e.textContent = text;
  return e;
}

/** `rows` are [series, name, value]. Text only, so nothing in a file can become markup. */
export function fillTip(tip, { title, rows, note }) {
  const line = (...content) => { const p = document.createElement('p'); p.append(...content); return p; };
  tip.replaceChildren(line(title), ...rows.map(([key, name, value]) => {
    const mark = document.createElement('i');
    mark.className = key;
    const b = document.createElement('b');
    b.textContent = value;
    return line(mark, b, ` ${name}`);
  }), ...(note ? [line(note)] : []));
  tip.hidden = false;
}

/** Evenly meaningful dates: days, weeks, months or years, whichever fits. */
function timeTicks(from, to, max) {
  const days = (to - from) / DAY;
  const out = [];
  const step = [1, 2, 7, 14].find((s) => days / s <= max);
  const d = new Date(from);
  d.setHours(0, 0, 0, 0);
  if (step && days < 75) {
    const end = new Date(to);
    end.setHours(0, 0, 0, 0);
    for (; end.getTime() >= from; end.setDate(end.getDate() - step)) out.unshift(end.getTime());
    return { ticks: out, format: new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }) };
  }
  const months = [1, 2, 3, 6, 12, 24, 60].find((s) => days / 30.4 / s <= max) ?? 120;
  d.setDate(1);
  while (d.getTime() < from || (d.getFullYear() * 12 + d.getMonth()) % months) d.setMonth(d.getMonth() + 1);
  for (; d.getTime() <= to; d.setMonth(d.getMonth() + months)) out.push(d.getTime());
  const crossesYear = new Date(from).getFullYear() !== new Date(to).getFullYear();
  return { ticks: out, format: new Intl.DateTimeFormat(undefined, months >= 12 ? { year: 'numeric' } : crossesYear ? { month: 'short', year: '2-digit' } : { month: 'short' }) };
}

function valueTicks(lo, hi, step) {
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) out.push(v);
  return out;
}

/** `list` is oldest first with a time `t`. `describe` turns a reading into tooltip rows. */
export function drawChart(root, { list, from, to, label, describe }) {
  root.replaceChildren();
  const width = Math.max(260, root.clientWidth);
  const svg = el('svg', { width, height: HEIGHT, viewBox: `0 0 ${width} ${HEIGHT}`, role: 'img', tabindex: 0, 'aria-label': label });
  const inner = width - M.left - M.right;
  const x = (t) => M.left + ((t - from) / Math.max(1, to - from)) * inner;
  const unit = bucketFor((to - from) / DAY);
  const runs = trend(list, unit);
  const last = list.at(-1);

  const panel = (top, height, keys, step, lo, hi) => {
    const y = (v) => top + height - ((v - lo) / (hi - lo)) * height;
    for (const v of valueTicks(lo, hi, step)) {
      svg.append(el('line', { class: 'grid', x1: M.left, x2: width - M.right, y1: y(v), y2: y(v) }));
      svg.append(el('text', { class: 'tick', x: M.left - 8, y: y(v) + 4, 'text-anchor': 'end' }, v));
    }
    for (const key of keys) {
      if (!HIGH[key]) continue;
      const at = y(HIGH[key]);
      svg.append(el('line', { class: 'limit', x1: M.left, x2: width - M.right, y1: at, y2: at }));
      if (HIGH[key] % step) svg.append(el('text', { class: 'tick', x: M.left - 8, y: at + 4, 'text-anchor': 'end' }, HIGH[key]));
    }
    for (const key of keys) {
      const g = el('g', { class: key });
      const few = list.length <= 60;
      for (const r of list) if (r[key]) g.append(el('circle', { class: 'reading', cx: x(r.t), cy: y(r[key]), r: few ? 3 : 2.25 }));
      for (const run of runs) {
        const points = run.filter((p) => p[key] !== null);
        if (points.length > 1) g.append(el('path', { class: 'trend', d: points.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)} ${y(p[key]).toFixed(1)}`).join('') }));
      }
      svg.append(g);
    }
    for (const key of keys) {
      if (!last[key]) continue;
      const g = el('g', { class: key });
      g.append(el('circle', { class: 'latest-dot', cx: x(last.t), cy: y(last[key]), r: 5 }));
      svg.append(g, el('text', { class: 'latest-label', x: x(last.t) + 10, y: y(last[key]) + 5 }, last[key]));
    }
    return y;
  };

  const low = Math.min(75, ...list.map((r) => r.diastolic));
  const high = Math.max(135, ...list.map((r) => r.systolic));
  const yBp = panel(M.top, BP_HEIGHT - M.top, ['systolic', 'diastolic'], 20, Math.floor((low - 3) / 10) * 10, Math.ceil((high + 3) / 10) * 10);
  const pulses = list.map((r) => r.pulse).filter(Boolean);
  let yPulse = null;
  if (pulses.length) {
    svg.append(el('text', { class: 'panel-name', x: M.left, y: PULSE_TOP - 14 }, 'Pulse, beats per minute'));
    yPulse = panel(PULSE_TOP, PULSE_HEIGHT, ['pulse'], 20, Math.floor((Math.min(...pulses) - 3) / 10) * 10, Math.ceil((Math.max(...pulses) + 3) / 10) * 10);
  }
  const bottom = yPulse ? PULSE_TOP + PULSE_HEIGHT : BP_HEIGHT;
  svg.setAttribute('height', bottom + 26);
  svg.setAttribute('viewBox', `0 0 ${width} ${bottom + 26}`);
  const { ticks, format } = timeTicks(from, to, Math.max(2, Math.floor(inner / 62)));
  for (const t of ticks) svg.append(el('text', { class: 'tick', x: x(t), y: bottom + 19, 'text-anchor': 'middle' }, format.format(t)));

  // Crosshair and tooltip, snapping to the nearest reading.
  const cross = el('g', { class: 'cross', visibility: 'hidden' });
  const line = el('line', { y1: M.top, y2: bottom });
  cross.append(line);
  const marks = ['systolic', 'diastolic', 'pulse'].map((key) => {
    const g = el('g', { class: key });
    const c = el('circle', { class: 'latest-dot', r: 5 });
    g.append(c);
    cross.append(g);
    return [key, c];
  });
  svg.append(cross);
  const tip = document.createElement('div');
  tip.className = 'tip';
  tip.hidden = true;
  tip.setAttribute('role', 'status');
  root.append(svg, tip);

  let index = -1;
  const show = (i) => {
    index = Math.min(list.length - 1, Math.max(0, i));
    const r = list[index];
    const at = x(r.t);
    cross.setAttribute('visibility', 'visible');
    line.setAttribute('x1', at);
    line.setAttribute('x2', at);
    for (const [key, c] of marks) {
      const y = key === 'pulse' ? yPulse : yBp;
      const visible = Boolean(r[key] && y);
      c.setAttribute('visibility', visible ? 'inherit' : 'hidden');
      if (visible) { c.setAttribute('cx', at); c.setAttribute('cy', y(r[key])); }
    }
    fillTip(tip, describe(r));
    const w = tip.offsetWidth;
    const leftSide = at + 14 + w > width;
    tip.style.left = `${Math.max(0, leftSide ? at - 14 - w : at + 14)}px`;
  };
  const hide = () => { index = -1; tip.hidden = true; cross.setAttribute('visibility', 'hidden'); };
  const nearest = (e) => {
    const px = e.clientX - svg.getBoundingClientRect().left;
    let best = 0;
    list.forEach((r, i) => { if (Math.abs(x(r.t) - px) <= Math.abs(x(list[best].t) - px)) best = i; });
    show(best);
  };
  svg.addEventListener('pointermove', nearest);
  svg.addEventListener('pointerdown', nearest);
  svg.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') hide(); });
  svg.addEventListener('blur', hide);
  svg.addEventListener('focus', () => { if (index < 0 && svg.matches(':focus-visible')) show(list.length - 1); });
  svg.addEventListener('keydown', (e) => {
    const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: list.length - 1 }[e.key];
    if (e.key === 'Escape') hide();
    if (next === undefined) return;
    e.preventDefault();
    show(next);
  });
  return unit;
}
