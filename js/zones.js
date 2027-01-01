// One chart for both numbers: each reading is a point, diastolic across and
// systolic up, over the guideline's ranges. Play moves through them in order.
import { CATEGORIES, runningAverage } from './history.js';
import { el, fillTip } from './chart.js';

const M = { left: 36, right: 12, top: 26, bottom: 40 };
const TRAIL = 25; // readings
const lerp = (a, b, f) => a + (b - a) * f;

/**
 * `list` is oldest first. `onStep(i, playing)` hears which reading is shown and
 * whether the animation runs. Returns { play, pause, go }.
 */
export function drawZones(root, { list, label, describe, onStep }) {
  root.replaceChildren();
  const width = Math.max(260, root.clientWidth);
  const height = Math.min(440, Math.round(width * 1.05));
  const inner = { w: width - M.left - M.right, h: height - M.top - M.bottom };
  const of = (key) => list.map((r) => r[key]);
  const dia = [Math.min(55, Math.min(...of('diastolic')) - 4), Math.max(100, Math.max(...of('diastolic')) + 4)];
  const sys = [Math.min(95, Math.min(...of('systolic')) - 5), Math.max(155, Math.max(...of('systolic')) + 5)];
  const x = (v) => M.left + ((v - dia[0]) / (dia[1] - dia[0])) * inner.w;
  const y = (v) => M.top + inner.h - ((v - sys[0]) / (sys[1] - sys[0])) * inner.h;
  const svg = el('svg', { width, height, viewBox: `0 0 ${width} ${height}`, role: 'img', tabindex: 0, 'aria-label': label });

  // Widest range first. Each lower one covers its corner, which leaves the L
  // shapes that "or" in the definitions means.
  for (const c of [...CATEGORIES].reverse()) {
    const right = x(Math.min(c.diastolic, dia[1]));
    const top = y(Math.min(c.systolic, sys[1]));
    for (const cls of ['zone-base', `zone ${c.id}`]) {
      svg.append(el('rect', { class: cls, x: M.left, y: top, width: right - M.left, height: M.top + inner.h - top }));
    }
  }
  let floor = sys[0];
  for (const c of CATEGORIES) {
    const top = Math.min(c.systolic, sys[1]);
    if (y(floor) - y(top) >= 16) svg.append(el('text', { class: 'zone-name', x: M.left + 7, y: y(top) + 15 }, c.name));
    floor = top;
    if (floor >= sys[1]) break;
  }

  const ticks = (lo, hi, marks) => marks.filter((v) => v >= lo && v <= hi);
  for (const v of ticks(...sys, [60, 80, 100, 120, 130, 140, 160, 180, 200, 220, 240])) {
    svg.append(el('text', { class: 'tick', x: M.left - 7, y: y(v) + 4, 'text-anchor': 'end' }, v));
  }
  for (const v of ticks(...dia, [30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 140, 160])) {
    svg.append(el('text', { class: 'tick', x: x(v), y: height - M.bottom + 16, 'text-anchor': 'middle' }, v));
  }
  svg.append(
    el('text', { class: 'panel-name', x: M.left, y: 14 }, 'Systolic (top number)'),
    el('text', { class: 'panel-name', x: width - M.right, y: height - 6, 'text-anchor': 'end' }, 'Diastolic (bottom number)'),
  );

  const dots = list.map((r) => {
    const c = el('circle', { class: 'point', cx: x(r.diastolic), cy: y(r.systolic), r: list.length > 300 ? 2.5 : 3.5 });
    svg.append(c);
    return c;
  });
  const average = runningAverage(list);
  const spot = (p) => `${x(p.diastolic).toFixed(1)} ${y(p.systolic).toFixed(1)}`;
  const halo = el('path', { class: 'average-halo' });
  const path = el('path', { class: 'average' });
  const now = el('circle', { class: 'now', r: 7 });
  const value = el('text', { class: 'latest-label' });
  svg.append(halo, path, now, value);
  const tip = document.createElement('div');
  tip.className = 'tip';
  tip.hidden = true;
  tip.setAttribute('role', 'status');
  root.append(svg, tip);

  let at = list.length - 1; // may fall between two readings while playing
  let frame = 0;
  let visible = list.length;
  function show() {
    const i = Math.floor(at);
    const next = Math.min(i + 1, list.length - 1);
    const f = at - i;
    while (visible > i + 1) dots[--visible].setAttribute('visibility', 'hidden');
    while (visible < i + 1) dots[visible++].removeAttribute('visibility');
    const px = x(lerp(list[i].diastolic, list[next].diastolic, f));
    const py = y(lerp(list[i].systolic, list[next].systolic, f));
    now.setAttribute('cx', px);
    now.setAttribute('cy', py);
    // Only the recent stretch: years of it would be a knot.
    const from = Math.max(0, i - TRAIL + 1);
    let d = average.slice(from, i + 1).map((p, k) => `${k && !p.restart ? 'L' : 'M'}${spot(p)}`).join('');
    if (f && !average[next].restart) {
      d += `L${spot({ diastolic: lerp(average[i].diastolic, average[next].diastolic, f), systolic: lerp(average[i].systolic, average[next].systolic, f) })}`;
    }
    path.setAttribute('d', d);
    halo.setAttribute('d', d);
    const nearest = list[Math.round(at)];
    value.textContent = `${nearest.systolic}/${nearest.diastolic}`;
    const flip = px > width - M.right - 74;
    value.setAttribute('x', px + (flip ? -13 : 13));
    value.setAttribute('y', py + 5);
    value.setAttribute('text-anchor', flip ? 'end' : 'start');
    onStep(Math.round(at), Boolean(frame));
  }
  const pause = () => { cancelAnimationFrame(frame); frame = 0; at = Math.round(at); show(); };
  const go = (i) => {
    cancelAnimationFrame(frame);
    frame = 0;
    at = Math.min(list.length - 1, Math.max(0, i));
    hideTip();
    show();
  };
  const play = () => {
    if (list.length < 2) return;
    hideTip();
    if (at >= list.length - 1) at = 0;
    // A few readings step slowly; a long history still fits in 20 seconds.
    const perReading = Math.max(40, Math.min(500, 20_000 / list.length));
    let before = null;
    const tick = (time) => {
      if (!svg.isConnected) return;
      if (before !== null) at = Math.min(list.length - 1, at + Math.min(100, time - before) / perReading);
      before = time;
      if (at >= list.length - 1) return pause();
      frame = requestAnimationFrame(tick);
      show();
    };
    frame = requestAnimationFrame(tick);
    show();
  };

  function hideTip() { tip.hidden = true; }
  const point = (e) => {
    if (frame) return;
    const box = svg.getBoundingClientRect();
    const px = e.clientX - box.left;
    const py = e.clientY - box.top;
    let best = -1;
    let least = 28 ** 2;
    for (let i = 0; i < visible; i++) {
      const away = (x(list[i].diastolic) - px) ** 2 + (y(list[i].systolic) - py) ** 2;
      if (away <= least) { least = away; best = i; }
    }
    if (best < 0) return hideTip();
    fillTip(tip, describe(list[best]));
    const bx = x(list[best].diastolic);
    const by = y(list[best].systolic);
    tip.style.left = `${Math.min(width - tip.offsetWidth, Math.max(0, bx - tip.offsetWidth / 2))}px`;
    tip.style.top = `${by > tip.offsetHeight + 14 ? by - tip.offsetHeight - 14 : by + 14}px`;
  };
  svg.addEventListener('pointermove', point);
  svg.addEventListener('pointerdown', point);
  svg.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') hideTip(); });
  svg.addEventListener('keydown', (e) => {
    const next = { ArrowLeft: Math.round(at) - 1, ArrowRight: Math.round(at) + 1, Home: 0, End: list.length - 1 }[e.key];
    if (e.key === ' ') { e.preventDefault(); return frame ? pause() : play(); }
    if (next === undefined) return;
    e.preventDefault();
    go(next);
  });
  show();
  return { play, pause, go };
}
