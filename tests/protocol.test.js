import test from 'node:test';
import assert from 'node:assert/strict';
import * as P from '../js/protocol.js';

const hex = (h) => P.fromHex(h.replace(/\s/g, ''));

test('frames match the published byte sequences', () => {
  assert.equal(P.toHex(P.startFrame()), '0800000000100018');
  assert.equal(P.toHex(P.endFrame()), '080f000000000007');
  assert.equal(P.toHex(P.readFrame(0x0260, 0x26)), '080100026026004d');
});

test('decodes the open-pressure reference records for this model', () => {
  const a = P.parseRecord(hex('694e4319261da6030000010000000000'));
  assert.deepEqual([a.systolic, a.diastolic, a.pulse, a.date], [130, 78, 67, '2025-07-09T06:14:38']);
  assert.deepEqual([a.irregularHeartbeat, a.movement, a.sequence], [false, false, 1]);
  // Both flag bits set: irregular heartbeat wins. Reserved year bits are ignored.
  const b = P.parseRecord(hex('694e43d926dda6030000010000008000'));
  assert.deepEqual([b.date, b.irregularHeartbeat, b.movement], ['2025-07-09T06:14:38', true, false]);
  assert.ok(a.checksumOk && b.checksumOk);
});

test('rejects blank and impossible slots, keeps readings without a valid date', () => {
  assert.equal(P.parseRecord(new Uint8Array(16).fill(0xff)), null);
  assert.equal(P.parseRecord(new Uint8Array(16)), null);
  assert.equal(P.parseRecord(hex('10ff4319261da6030000010000000000')), null);
  const r = P.parseRecord(hex('694e4319000000000000010000000000'));
  assert.deepEqual([r.systolic, r.date], [130, null]);
});

test('walks the ring newest first', () => {
  assert.deepEqual(P.slotsNewestFirst({ next: 3, full: false }), [2, 1, 0]);
  const wrapped = P.slotsNewestFirst({ next: 2, full: true });
  assert.deepEqual([wrapped.length, ...wrapped.slice(0, 3)], [80, 1, 0, 79]);
  assert.equal(P.slotsNewestFirst({ next: 0, full: true })[0], 79);
  assert.equal(P.slotsNewestFirst({ next: 80, full: true })[0], 79);
});

test('clock write matches the frame Omron’s own library sends for this model', () => {
  // From open-pressure's hem-7151t-z fixture, count byte 0x10, clock 2026-01-02 03:04:06.
  const block = P.buildClock(new Uint8Array(16), new Date(2026, 0, 2, 3, 4, 6));
  assert.equal(P.toHex(P.writeFrame(P.CLOCK_WRITE, block)), '1801c000801000000000000000001a01020304062a00007b');
});

test('never builds a clock write from a block that fails its checksum', () => {
  assert.throws(() => P.buildClock(new Uint8Array(16).fill(0xff), new Date()));
});

test('clearing the unsent counter changes only that counter', () => {
  const before = hex('05000000050000800100000000000000');
  assert.equal(P.toHex(P.clearUnsent(before)), '05000000008000800100000000000000');
});

test('rejoins replies in any order and rejects corruption', () => {
  const frame = P.buildFrame(0x8100, 0x98, 16, new Uint8Array(16).fill(7));
  const [a, b] = P.splitFrame(frame);
  const asm = new P.Assembler();
  assert.equal(asm.add(1, b), null);
  assert.deepEqual(asm.add(0, a), frame);
  assert.throws(() => P.parseFrame(frame.map((x, i) => (i === 9 ? x ^ 1 : x))), /corrupted/);
});
