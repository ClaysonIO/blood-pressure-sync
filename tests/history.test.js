import test from 'node:test';
import assert from 'node:assert/strict';
import { categoryOf, DAY, inRange, localWall, mergeReadings, newReadings, normalize, parseJsonl, runningAverage, sourcesOf, summarize, trend } from '../js/history.js';
import { toLine } from '../js/github.js';

const r = (date, systolic, diastolic, extra) => ({ date, systolic, diastolic, pulse: 60, ...extra });

test('reads both formats and keeps the clock time where the reading was taken', () => {
  assert.deepEqual(normalize({ dateTime: '2026-04-09T07:30:00-04:00', sys: 121, dia: 79 }), { date: '2026-04-09T07:30:00', systolic: 121, diastolic: 79, pulse: null });
  assert.deepEqual(normalize({ date: '2026-04-09', systolic: 121, diastolic: 79, pulse: 60, raw: 'ab', movement: true }), { date: '2026-04-09T00:00:00', systolic: 121, diastolic: 79, pulse: 60, movement: true, raw: 'ab' });
  assert.equal(normalize({ date: '2026-04-09T11:30:00Z', sys: 121, dia: 79 }).date, localWall(new Date('2026-04-09T11:30:00Z')));
});

test('skips lines that are not blood pressure readings', () => {
  assert.equal(parseJsonl('{"date":"2026-01-01","kg":80}\nbroken\nnull\n\n{"date":"2026-01-01","sys":120,"dia":80}').length, 1);
});

test('a reading that reached the folder twice counts once', () => {
  const mine = r('2026-04-09T07:30:41', 121, 79, { raw: 'ab', saved: true });
  const merged = mergeReadings([mine], [r('2026-04-09T07:30:41', 121, 79, { raw: 'ab' }), r('2026-04-09T07:30:00', 121, 79), r('2026-04-09T07:30:00', 125, 79), r('2026-05-01T07:30:00', 118, 76)]);
  assert.deepEqual(merged.map((x) => x.systolic), [118, 121, 125]);
  assert.equal(merged[1], mine);
});

test('an undated reading is placed by when it was synced', () => {
  const merged = mergeReadings([r(null, 119, 77, { raw: 'x', syncedAt: '2026-06-01T00:00:00Z' }), r('2026-05-01T07:30:00', 118, 76)]);
  assert.equal(merged[0].systolic, 119);
  assert.equal(inRange(merged, 'All').length, 1, 'but it is not on the chart');
});

test('ranges and summary', () => {
  const now = Date.parse('2026-06-30T12:00:00');
  const all = mergeReadings([r('2026-06-29T08:00:00', 130, 80), r('2026-06-10T08:00:00', 120, 76), r('2025-01-01T08:00:00', 110, 70)]);
  assert.deepEqual(inRange(all, '1M', now).map((x) => x.systolic), [120, 130]);
  assert.equal(inRange(all, 'All', now).length, 3);
  const s = summarize(inRange(all, '1M', now));
  assert.deepEqual([s.count, s.systolic, s.diastolic, s.highest.systolic, s.lowest.systolic], [2, 125, 78, 130, 120]);
  assert.equal(summarize([]), null);
});

test('averages by day and breaks the line where readings are missing', () => {
  const at = (date, sys, pulse) => ({ ...r(date, sys, 80), pulse, t: Date.parse(date) });
  const runs = trend([at('2026-06-01T08:00:00', 120, null), at('2026-06-01T20:00:00', 130, 70), at('2026-06-02T08:00:00', 118, 60), at('2026-06-20T08:00:00', 119, 60)], 'day');
  assert.deepEqual(runs.map((x) => x.length), [2, 1]);
  assert.deepEqual([runs[0][0].systolic, runs[0][0].pulse], [125, 70]);
  assert.ok(runs[1][0].t - runs[0][1].t > 7 * DAY);
});

test('sources: a list, one name, or the older device field, without repeats', () => {
  assert.deepEqual(sourcesOf({ source: [' Doctor ', 'doctor', 'Home  cuff', 3, ''] }), ['Doctor', 'Home cuff']);
  assert.deepEqual(sourcesOf({ source: 'Doctor' }), ['Doctor']);
  assert.deepEqual(sourcesOf({ device: 'Omron BP5250' }), ['Omron BP5250']);
  assert.deepEqual(sourcesOf({}), []);
});

test('an import brings only what is missing', () => {
  const have = [r('2026-04-09T07:30:41', 121, 79, { raw: 'ab' })];
  const fresh = newReadings(have, [r('2026-04-09T07:30:00', 121, 79), r('2026-04-10T07:30:00', 121, 79), r('2026-04-10T07:30:00', 121, 79), r(null, 121, 79)]);
  assert.deepEqual(fresh.map((x) => x.date), ['2026-04-10T07:30:00']);
});

test('exported lines read back the same', () => {
  const full = { date: '2026-04-09T07:30:41', systolic: 121, diastolic: 79, pulse: 60, irregularHeartbeat: false, movement: true, sequence: 7, source: ['Omron BP5250'], syncedAt: '2026-04-09T12:00:00.000Z', raw: 'ab' };
  assert.deepEqual(parseJsonl(toLine(full)), [full]);
});

test('categories follow "and" for the low ranges and "or" for the high ones', () => {
  const name = (sys, dia) => categoryOf({ systolic: sys, diastolic: dia }).id;
  assert.deepEqual(
    [[119, 79], [120, 79], [129, 79], [130, 79], [119, 80], [139, 89], [140, 70], [115, 90], [180, 120], [181, 80], [150, 121]].map((p) => name(...p)),
    ['normal', 'elevated', 'elevated', 'stage1', 'stage1', 'stage1', 'stage2', 'stage2', 'stage2', 'severe', 'severe'],
  );
});

test('the running average looks back a few readings and restarts after a long gap', () => {
  const list = [[0, 120], [1, 130], [2, 140], [200, 110]].map(([day, sys]) => ({ t: day * DAY, systolic: sys, diastolic: 80 }));
  assert.deepEqual(runningAverage(list, 2).map((p) => [p.systolic, p.restart]), [[120, false], [125, false], [135, false], [110, true]]);
});
