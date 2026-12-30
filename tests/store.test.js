import test from 'node:test';
import assert from 'node:assert/strict';

const data = new Map();
let room = Infinity;
globalThis.localStorage = {
  getItem: (k) => data.get(k) ?? null,
  setItem: (k, v) => {
    const others = [...data].reduce((n, [key, x]) => n + (key === k ? 0 : x.length), 0);
    if (others + v.length > room) throw new Error('QuotaExceededError');
    data.set(k, v);
  },
  removeItem: (k) => data.delete(k),
};
const { readings, settings } = await import('../js/store.js');
const make = (n, tag) => Array.from({ length: n }, (_, i) => ({ date: `2026-01-01T00:00:00`, systolic: 120, diastolic: 80, pulse: 60, raw: `${tag}${i}` }));

test('without GitHub every reading stays on the phone', () => {
  assert.equal(readings.add(make(1500, 'a'), 'x'), 1500);
  assert.equal(readings.add(make(1500, 'a'), 'x'), 0);
  assert.equal(readings.all().length, 1500);
  assert.equal(readings.unsaved().length, 1500, 'and is ready to upload later');
});

test('when space runs out the copy of GitHub gives way, not new readings', () => {
  readings.write([]);
  settings.history = { f: { sha: '1', readings: make(200, 'h') } };
  room = [...data.values()].join('').length + 100;
  readings.add(make(20, 'b'), 'x');
  assert.equal(readings.all().length, 20);
  assert.deepEqual(settings.history, {});
});

test('typed readings have a source, are not doubled, and can be taken back until uploaded', () => {
  room = Infinity;
  readings.write([]);
  const typed = { date: '2026-02-01T08:00:00', systolic: 121, diastolic: 79, pulse: null };
  assert.equal(readings.add([typed, typed], 'Manual'), 1);
  assert.deepEqual(readings.all()[0].source, ['Manual']);
  assert.equal(readings.undo(typed), true);
  readings.add([typed], 'Manual');
  readings.markSaved([typed]);
  assert.equal(readings.undo(typed), false);
  assert.equal(readings.all().length, 1);
});
