import test from 'node:test';
import assert from 'node:assert/strict';
import * as P from '../js/protocol.js';
import { PairingNeeded, runSession } from '../js/monitor.js';
import { createFakeMonitor } from './fake-monitor.js';

const key = new Uint8Array(16).fill(5);
const K = P.toHex(key);
const reading = (i) => ({ sys: 110 + (i % 30), dia: 70 + (i % 10), pulse: 60 + (i % 20), date: new Date(Date.UTC(2026, 0, 1, 8, 0, i * 61)).toISOString().slice(0, 19) });
const many = (n, from = 0) => Array.from({ length: n }, (_, i) => reading(i + from));

async function run(m, options = {}) {
  const got = [];
  m.awake = true;
  const result = await runSession(m.device, { key, onRecords: (r) => got.push(...r), ...options });
  return { got, result };
}

// The simulated clock stands still during a session, hence the few seconds of tolerance.
test('pairs, waits out bonding, and reads history in the same session', async () => {
  const m = createFakeMonitor(P, { readings: many(5), bondDelay: 1 });
  const { got, result } = await run(m, { pair: true, full: true });
  assert.equal(m.key, K);
  assert.deepEqual(got.map((r) => r.date), many(5).map((r) => r.date));
  assert.equal(result.model, 'HEM-7151T-Z');
  assert.ok(Math.abs(result.clock.offset) <= 3);
  assert.equal(m.sessions, 1, 'the transfer was closed properly');
  assert.equal(m.writes.length, 0, 'reading must not write to the monitor');
  assert.equal(m.connected, false);
});

test('a later sync reads only what is new, also after the memory has wrapped', async () => {
  const m = createFakeMonitor(P, { key: K, pairingMode: false, readings: many(95) });
  const first = await run(m, { full: true });
  assert.equal(first.got.length, 80);
  const known = new Set(first.got.map((r) => r.raw));
  many(2, 95).forEach(m.measure);
  m.reads = 0;
  const second = await run(m, { known });
  assert.deepEqual(second.got.map((r) => r.date), many(2, 95).map((r) => r.date).reverse());
  assert.equal(m.reads, 5, 'index, clock, two new slots, one known slot');
});

test('sets the clock only when asked, changing nothing else', async () => {
  const m = createFakeMonitor(P, { key: K, clockOffset: -7200, readings: many(1) });
  const before = P.toHex(m.mem);
  assert.ok(Math.abs((await run(m)).result.clock.offset + 7200) <= 1);
  assert.equal(P.toHex(m.mem), before);
  assert.equal((await run(m, { getClock: () => true })).result.clockSet, true);
  assert.deepEqual(m.writes.map((w) => w.address), [P.CLOCK_WRITE]);
  assert.ok(Math.abs((await run(m)).result.clock.offset) <= 1);
  assert.equal(P.toHex(m.mem.slice(P.RECORDS_START)), before.slice(P.RECORDS_START * 2));
});

test('refuses to write to another model or over an unverified clock block', async () => {
  const other = createFakeMonitor(P, { key: K, model: 'HEM-7600T' });
  assert.match((await run(other, { getClock: () => true })).result.writeError, /not supported/);
  const damaged = createFakeMonitor(P, { key: K });
  damaged.mem[P.CLOCK_READ + 14] ^= 1;
  assert.match((await run(damaged, { getClock: () => true })).result.writeError, /could not be verified/);
  assert.equal(other.writes.length + damaged.writes.length, 0);
});

test('marks readings as transferred only when enabled', async () => {
  const m = createFakeMonitor(P, { key: K, readings: many(3) });
  await run(m, { markSent: true });
  assert.deepEqual(m.writes.map((w) => w.address), [P.INDEX_WRITE]);
  assert.deepEqual(P.parseIndex(m.mem.slice(0x10, 0x20)), { next: 3, full: false, unsent: 0, valid: true });
});

test('reports a wrong key as needing pairing', async () => {
  const m = createFakeMonitor(P, { key: '00'.repeat(16), pairingMode: false });
  await assert.rejects(run(m), PairingNeeded);
});

test('a dropped connection fails cleanly and hands over nothing', async () => {
  const m = createFakeMonitor(P, { key: K, readings: many(10) });
  m.dropAfterReads = 6;
  const got = [];
  await assert.rejects(run(m, { onRecords: (r) => got.push(...r) }), /disconnected/);
  assert.equal(got.length, 0);
});

test('falls back to every slot when the index points at an empty one', async () => {
  const m = createFakeMonitor(P, { key: K, readings: many(4) });
  m.mem[P.INDEX_READ] = 20;
  assert.equal((await run(m)).got.length, 4);
});

test('skips a damaged slot and keeps the rest', async () => {
  const m = createFakeMonitor(P, { key: K, readings: many(4) });
  m.mem[P.RECORDS_START + 16] ^= 4;
  assert.equal((await run(m)).got.length, 3);
});
