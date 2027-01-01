// Turns readings from any source into one list, and that list into what the
// chart and the summary show. Pure functions only.

const pick = (o, names) => { for (const n of names) if (o[n] !== undefined && o[n] !== null) return o[n]; };
const pad = (n) => String(n).padStart(2, '0');
export const localWall = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

/** The clock time where the reading was taken. A stated offset is dropped, not converted. */
function wallTime(value) {
  const m = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d)(:\d\d)?(?:\.\d+)?(.*))?$/.exec(String(value ?? ''));
  if (!m) return null;
  if (m[4] === 'Z') return localWall(new Date(value));
  const wall = `${m[1]}T${m[2] ?? '00:00'}${m[3] ?? ':00'}`;
  return Number.isNaN(Date.parse(wall)) ? null : wall;
}

/**
 * Where a reading came from, as a list of names without repeats. Accepts a list,
 * a single name, or the `device` field that the first version of the app wrote.
 */
export function sourcesOf(o) {
  const names = [o.source ?? o.device ?? []].flat().filter((s) => typeof s === 'string').map((s) => s.trim().replace(/\s+/g, ' ')).filter(Boolean);
  return names.filter((s, i) => names.findIndex((x) => x.toLowerCase() === s.toLowerCase()) === i);
}

const minuteKey = (r) => `${(r.date ?? r.syncedAt ?? '').slice(0, 16)} ${r.systolic}/${r.diastolic}`;
/** What makes a reading itself: the monitor's own bytes, or else its minute and values. */
export const keyOf = (r) => r.raw ?? minuteKey(r);

/** Accepts this app's records and older ones that use dateTime, sys and dia. */
export function normalize(o) {
  if (!o || typeof o !== 'object') return null;
  const date = wallTime(pick(o, ['date', 'dateTime', 'datetime', 'timestamp']));
  const systolic = Number(pick(o, ['systolic', 'sys']));
  const diastolic = Number(pick(o, ['diastolic', 'dia']));
  const pulse = Number(pick(o, ['pulse', 'heartRate', 'bpm']));
  if (!(systolic > 0) || !(diastolic > 0)) return null;
  const r = { date, systolic, diastolic, pulse: pulse > 0 ? pulse : null };
  for (const k of ['irregularHeartbeat', 'movement']) if (typeof o[k] === 'boolean') r[k] = o[k];
  if (Number.isInteger(o.sequence)) r.sequence = o.sequence;
  if (sourcesOf(o).length) r.source = sourcesOf(o);
  if (typeof o.syncedAt === 'string') r.syncedAt = o.syncedAt;
  if (typeof o.raw === 'string' && o.raw) r.raw = o.raw;
  return r;
}

export function parseJsonl(text) {
  return text.split('\n').flatMap((line) => {
    if (!line.trim()) return [];
    try { return normalize(JSON.parse(line)) ?? []; } catch { return []; }
  });
}

/**
 * One list, newest first. The same reading can reach the folder twice, from the
 * monitor and through another app that only keeps minutes, so equal values in
 * the same minute count once. Earlier lists win.
 */
export function mergeReadings(...lists) {
  const raws = new Set();
  const minutes = new Set();
  const out = [];
  for (const r of lists.flat()) {
    if (r.raw && raws.has(r.raw)) continue;
    const minute = r.date && minuteKey(r);
    if (minute && minutes.has(minute)) continue;
    if (r.raw) raws.add(r.raw);
    if (minute) minutes.add(minute);
    out.push(r);
  }
  const when = (r) => r.date ?? r.syncedAt ?? '';
  return out.sort((a, b) => when(b).localeCompare(when(a)));
}

/** The readings in `incoming` that `have` lacks. Undated ones count only if the monitor's bytes identify them. */
export function newReadings(have, incoming) {
  const seen = new Set(have.flatMap((r) => [keyOf(r), minuteKey(r)]));
  return incoming.filter((r) => (r.date || r.raw) && !seen.has(keyOf(r)) && !seen.has(minuteKey(r)) && seen.add(keyOf(r)) && seen.add(minuteKey(r)));
}

export const DAY = 86_400_000;
export const RANGES = { '1M': 30, '3M': 91, '1Y': 365, All: Infinity };

/** Dated readings in a range, oldest first, each with its time `t`. */
export function inRange(readings, range, now = Date.now()) {
  const from = now - RANGES[range] * DAY;
  return readings.filter((r) => r.date).map((r) => ({ ...r, t: Date.parse(r.date) })).filter((r) => r.t >= from).reverse();
}

export const mean = (list, key) => {
  const v = list.map((r) => r[key]).filter((x) => x !== null && x !== undefined);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};

export function summarize(list) {
  if (!list.length) return null;
  const by = (f) => list.reduce((a, b) => (f(b, a) ? b : a));
  return {
    count: list.length,
    systolic: Math.round(mean(list, 'systolic')),
    diastolic: Math.round(mean(list, 'diastolic')),
    highest: by((b, a) => b.systolic > a.systolic),
    lowest: by((b, a) => b.systolic < a.systolic),
  };
}

export const bucketFor = (spanDays) => (spanDays <= 45 ? 'day' : spanDays <= 400 ? 'week' : 'month');
const LONGEST_GAP = { day: 7 * DAY, week: 28 * DAY, month: 100 * DAY };

function bucketStart(t, unit) {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  if (unit === 'week') d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  if (unit === 'month') d.setDate(1);
  return d.getTime();
}

/**
 * Averages per day, week or month, as runs that a line can join. A long stretch
 * without readings starts a new run, so the line never suggests data that is not there.
 */
export function trend(list, unit) {
  const groups = new Map();
  for (const r of list) {
    const k = bucketStart(r.t, unit);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const runs = [];
  let last = -Infinity;
  for (const g of groups.values()) {
    const point = { t: mean(g, 't'), systolic: mean(g, 'systolic'), diastolic: mean(g, 'diastolic'), pulse: mean(g, 'pulse') };
    if (point.t - last > LONGEST_GAP[unit]) runs.push([]);
    runs.at(-1).push(point);
    last = point.t;
  }
  return runs;
}

/**
 * Blood pressure categories for adults in the 2025 AHA/ACC guideline, lowest
 * first. A reading belongs to the first one where it is below both limits.
 * https://professional.heart.org/en/science-news/2025-high-blood-pressure-guideline/top-things-to-know
 * "Severe" (above 180 or above 120) is the American Heart Association's addition:
 * https://www.heart.org/en/health-topics/high-blood-pressure/understanding-blood-pressure-readings
 */
export const CATEGORIES = [
  { id: 'normal', name: 'Normal', rule: 'below 120 and below 80', systolic: 120, diastolic: 80 },
  { id: 'elevated', name: 'Elevated', rule: '120 to 129 and below 80', systolic: 130, diastolic: 80 },
  { id: 'stage1', name: 'High, stage 1', rule: '130 to 139 or 80 to 89', systolic: 140, diastolic: 90 },
  { id: 'stage2', name: 'High, stage 2', rule: '140 or more, or 90 or more', systolic: 181, diastolic: 121 },
  { id: 'severe', name: 'Severe', rule: 'above 180 or above 120', systolic: Infinity, diastolic: Infinity },
];
export const categoryOf = (r) => CATEGORIES.find((c) => r.systolic < c.systolic && r.diastolic < c.diastolic);

/** The average of up to `size` readings ending at each one. Starts afresh after a long gap. */
export function runningAverage(list, size = 10) {
  let start = 0;
  return list.map((r, i) => {
    const restart = i > 0 && r.t - list[i - 1].t > LONGEST_GAP.month;
    if (restart) start = i;
    const window = list.slice(Math.max(start, i - size + 1), i + 1);
    return { systolic: mean(window, 'systolic'), diastolic: mean(window, 'diastolic'), restart };
  });
}
