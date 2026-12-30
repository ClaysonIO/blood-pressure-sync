// Omron's memory protocol for the BP5250 (HEM-7151T-Z). Pure functions only:
// nothing here touches Bluetooth, so all of it runs under `node --test`.
// See docs/protocol.md for where each fact comes from.

/** The source recorded with every reading that comes from this monitor. */
export const SOURCE = 'Omron BP5250';

export const SERVICES = [
  'ecbe3980-c9a2-11e1-b1bd-0002a5d5c51b',
  '0000fe4a-0000-1000-8000-00805f9b34fb',
];
export const UNLOCK = 'b305b680-aee7-11e1-a730-0002a5d5c51b';
export const TX = [
  'db5b55e0-aee7-11e1-965e-0002a5d5c51b',
  'e0b8a060-aee7-11e1-92f4-0002a5d5c51b',
  '0ae12b00-aee8-11e1-a192-0002a5d5c51b',
  '10e1ba60-aee8-11e1-89e5-0002a5d5c51b',
];
export const RX = [
  '49123040-aee8-11e1-a74d-0002a5d5c51b',
  '4d0bf320-aee8-11e1-a0d9-0002a5d5c51b',
  '5128ce60-aee8-11e1-b84b-0002a5d5c51b',
  '560f1420-aee8-11e1-8184-0002a5d5c51b',
];
export const DEVICE_INFO = '0000180a-0000-1000-8000-00805f9b34fb';
export const MODEL_NUMBER = '00002a24-0000-1000-8000-00805f9b34fb';

export const RECORDS_START = 0x0098;
export const RECORD_SIZE = 16;
export const SLOTS = 80;
export const INDEX_READ = 0x0010;
export const INDEX_WRITE = 0x0054;
export const CLOCK_READ = 0x003c;
export const CLOCK_WRITE = 0x0080;

export const CMD = { START: 0x0000, READ: 0x0100, WRITE: 0x01c0, END: 0x0f00 };
const CHANNEL_WIDTH = 16;

export const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
export const fromHex = (h) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
const xor = (b) => b.reduce((a, x) => a ^ x, 0);
const sum8 = (b) => b.reduce((a, x) => (a + x) & 0xff, 0);

/** length | command(2) | address(2) | count | data | 00 | xor of everything before it */
export function buildFrame(command, address = 0, count = 0, data = []) {
  const f = new Uint8Array(8 + data.length);
  f.set([f.length, command >> 8, command & 0xff, address >> 8, address & 0xff, count]);
  f.set(data, 6);
  f[f.length - 1] = xor(f);
  return f;
}
export const startFrame = () => buildFrame(CMD.START, 0, 0x10);
export const endFrame = () => buildFrame(CMD.END);
export const readFrame = (address, count) => buildFrame(CMD.READ, address, count);
export const writeFrame = (address, data) => buildFrame(CMD.WRITE, address, data.length, data);

/** A frame goes out in 16-byte pieces, piece N on transmit channel N. */
export function splitFrame(frame) {
  const out = [];
  for (let i = 0; i < frame.length; i += CHANNEL_WIDTH) out.push(frame.slice(i, i + CHANNEL_WIDTH));
  return out;
}

export function parseFrame(f) {
  if (f.length < 8 || f[0] !== f.length) throw new Error('Reply has the wrong length');
  if (xor(f) !== 0) throw new Error('Reply was corrupted in transit');
  const count = f[5];
  const complete = count <= f.length - 8;
  return {
    command: (f[1] << 8) | f[2],
    address: (f[3] << 8) | f[4],
    count,
    status: f[f.length - 2],
    // A reply too short for the count it states is how the monitor reports
    // memory that was never written.
    data: complete ? f.slice(6, 6 + count) : new Uint8Array(count).fill(0xff),
  };
}

/** Rejoins the pieces of a reply, which may arrive on the channels in any order. */
export class Assembler {
  #parts = [];
  reset() { this.#parts = []; }
  /** Returns the whole frame once every piece is in, otherwise null. */
  add(channel, bytes) {
    this.#parts[channel] = bytes;
    const first = this.#parts[0];
    if (!first?.length) return null;
    const length = first[0];
    if (first.length >= length) { this.reset(); return first.slice(0, length); }
    const needed = Math.ceil(length / CHANNEL_WIDTH);
    const parts = this.#parts.slice(0, needed);
    if (parts.length < needed || Array.from(parts).some((p) => !p)) return null;
    const joined = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { joined.set(p, at); at += p.length; }
    this.reset();
    return joined.slice(0, length);
  }
}

const pad = (n, w = 2) => String(n).padStart(w, '0');
function localIso(y, mo, d, h, mi, s) {
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  const real = t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d && h < 24 && mi < 60 && s < 60;
  return real ? `${y}-${pad(mo)}-${pad(d)}T${pad(h)}:${pad(mi)}:${pad(s)}` : null;
}

export const isBlank = (b) => b.every((x) => x === 0xff) || b.every((x) => x === 0);

/** Decodes one 16-byte slot. Null when the slot does not hold a believable reading. */
export function parseRecord(b) {
  if (b.length !== RECORD_SIZE || isBlank(b)) return null;
  const systolic = b[0] + 25;
  const diastolic = b[1];
  const pulse = b[2];
  if (b[0] > 0xe1 || diastolic < 20 || diastolic >= systolic || pulse < 20) return null;
  const d = b[4] | (b[5] << 8);
  const t = b[6] | (b[7] << 8);
  // The seconds field can hold up to 63; anything past 59 is stored as 59.
  const date = localIso(2000 + (b[3] & 0x3f), (d >> 10) & 15, (d >> 5) & 31, d & 31, (t >> 6) & 63, Math.min(t & 63, 59));
  const irregularHeartbeat = Boolean(d & 0x4000);
  return {
    date,
    systolic,
    diastolic,
    pulse,
    irregularHeartbeat,
    // This model only reports movement when the heartbeat was regular.
    movement: Boolean(d & 0x8000) && !irregularHeartbeat,
    sequence: b[10] | (b[11] << 8),
    checksumOk: sum8(b.slice(0, 14)) === b[14],
    raw: toHex(b),
  };
}

/** Where the monitor will write next, and how many readings it thinks are unsent. */
export function parseIndex(b) {
  const next = b[0];
  return { next, full: Boolean(b[1] & 0x40), unsent: (b[4] | (b[5] << 8)) & 0x7fff, valid: next <= SLOTS };
}

/** Slots that hold readings, newest first. */
export function slotsNewestFirst({ next, full }) {
  const n = full ? SLOTS : next;
  return Array.from({ length: n }, (_, i) => (next - 1 - i + SLOTS) % SLOTS);
}

/** The index block with user 1's unsent counter cleared, as Omron's own app writes it. */
export function clearUnsent(index) {
  const out = index.slice();
  out.set([0x00, 0x80], 4);
  return out;
}

/** `trusted` is false when the checksum fails: then the block must never be written back. */
export function parseClock(b) {
  return {
    trusted: b.length === 16 && sum8(b.slice(0, 14)) === b[14],
    date: localIso(2000 + b[8], b[9], b[10], b[11], b[12], b[13]),
  };
}

/** Same block with only the six clock bytes and the checksum changed. */
export function buildClock(b, now) {
  if (!parseClock(b).trusted) throw new Error('The clock settings could not be verified, so nothing was written');
  const out = b.slice();
  out.set([now.getFullYear() - 2000, now.getMonth() + 1, now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds()], 8);
  out[14] = sum8(out.slice(0, 14));
  return out;
}
