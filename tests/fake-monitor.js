// A simulated BP5250 that speaks the real wire protocol through a fake Web
// Bluetooth API. Loaded as a plain module in Node and injected into a page in
// the browser test. It checks what the app sends as strictly as it can.
export function createFakeMonitor(P, { pairingMode = true, model = 'HEM-7151T-Z', readings = [], clockOffset = 0, bondDelay = 1, key = null } = {}) {
  const mem = new Uint8Array(0x700).fill(0xff);
  const m = { awake: true, connected: false, pairingMode, key, writes: [], sessions: 0, reads: 0, mem, dropAfterReads: Infinity, refuse: bondDelay };
  const sum = (b) => b.reduce((a, x) => (a + x) & 0xff, 0);
  let next = 0, full = false, unsent = 0, seq = 0;

  const putIndex = () => {
    mem.fill(0, P.INDEX_READ, P.INDEX_READ + 16);
    mem.set([next, full ? 0x40 : 0, 0, 0, unsent, 0x80, 0, 0, seq & 255, seq >> 8], P.INDEX_READ);
  };
  m.measure = ({ sys, dia, pulse, date, irregular = false, movement = false }) => {
    const [y, mo, d, h, mi, s] = date.match(/\d+/g).map(Number);
    seq++;
    const day = h | (d << 5) | (mo << 10) | (irregular ? 0x4000 : 0) | (movement ? 0x8000 : 0);
    const time = s | (mi << 6);
    const r = new Uint8Array(16);
    r.set([sys - 25, dia, pulse, y - 2000, day & 255, day >> 8, time & 255, time >> 8, 0, 0, seq & 255, seq >> 8]);
    r[14] = sum(r.slice(0, 14));
    mem.set(r, P.RECORDS_START + next * 16);
    next++; if (next === P.SLOTS) { next = 0; full = true; }
    unsent++;
    putIndex();
    m.awake = true;
  };
  m.setClock = (t) => {
    const b = new Uint8Array(16);
    b.set([0x10, 0, 7, 0, 0, 0, 0, 0, t.getFullYear() - 2000, t.getMonth() + 1, t.getDate(), t.getHours(), t.getMinutes(), t.getSeconds()]);
    b[14] = sum(b.slice(0, 14));
    mem.set(b, P.CLOCK_READ);
  };
  putIndex();
  m.setClock(new Date(Date.now() + clockOffset * 1000));
  readings.forEach(m.measure);

  const err = (name, msg) => Object.assign(new Error(msg), { name });
  const tick = () => new Promise((r) => setTimeout(r, 0));
  let unlocked, open, busy = false, parts;
  const subscribed = new Set();

  // Real GATT stacks refuse overlapping operations, so this one does too.
  const op = async (f) => {
    if (!m.connected) throw err('NetworkError', 'GATT Server is disconnected.');
    if (busy) throw err('NetworkError', 'GATT operation already in progress.');
    busy = true;
    try { await tick(); return await f(); } finally { busy = false; }
  };
  class Char extends EventTarget {
    constructor(uuid, properties) { super(); this.uuid = uuid; this.properties = properties; }
    startNotifications() { return op(() => { subscribed.add(this.uuid); return this; }); }
    readValue() { return op(() => new DataView(new TextEncoder().encode(model).buffer)); }
    writeValueWithResponse(b) { const copy = new Uint8Array(b); return op(() => received(this.uuid, copy)); }
    notify(bytes) {
      if (!subscribed.has(this.uuid)) throw new Error(`notified without subscription: ${this.uuid}`);
      this.value = new DataView(Uint8Array.from(bytes).buffer);
      this.dispatchEvent(new Event('characteristicvaluechanged'));
    }
  }
  const chars = Object.fromEntries([
    [P.UNLOCK, { write: true, notify: true }], ...P.TX.map((u) => [u, { write: true }]), ...P.RX.map((u) => [u, { notify: true }]),
  ].map(([u, p]) => [u, new Char(u, p)]));

  const reply = (command, address, count, data = []) => {
    const pieces = P.splitFrame(P.buildFrame(command, address, count, data));
    // Later channels first, because arrival order is not guaranteed.
    pieces.map((p, i) => [i, p]).reverse().forEach(([i, p]) => {
      const padded = new Uint8Array(16); padded.set(p);
      setTimeout(() => m.connected && chars[P.RX[i]].notify(padded), 0);
    });
  };

  function received(uuid, bytes) {
    if (uuid === P.UNLOCK) {
      if (bytes.length !== 17) throw new Error('unlock messages are 17 bytes');
      const [opcode, body] = [bytes[0], P.toHex(bytes.slice(1))];
      let status = 0x0f;
      if (opcode === 2) { if (m.refuse > 0) m.refuse--; else if (m.pairingMode) { status = 0; m.programming = true; } }
      if (opcode === 0 && m.programming) { m.key = body; m.programming = false; m.pairingMode = false; status = 0; }
      if (opcode === 1 && m.key === body) { status = 0; unlocked = true; }
      setTimeout(() => m.connected && chars[P.UNLOCK].notify([opcode | 0x80, status]), 0);
      return;
    }
    const ch = P.TX.indexOf(uuid);
    if (ch === 0) parts = [];
    parts[ch] = bytes;
    const joined = parts.flatMap((p) => [...p]);
    if (joined.length < parts[0][0]) return;
    const f = P.parseFrame(Uint8Array.from(joined));
    if (!unlocked) throw new Error('command before unlock');
    if (f.command === P.CMD.START) { open = true; return reply(0x8000, 0, 0x10, new Uint8Array(16)); }
    if (!open) throw new Error('command before start');
    if (f.command === P.CMD.END) { open = false; m.sessions++; return reply(0x8f00, 0, 0); }
    if (f.command === P.CMD.READ) {
      if (++m.reads > m.dropAfterReads) { m.dropAfterReads = Infinity; return m.disconnect(); }
      return reply(0x8100, f.address, f.count, mem.slice(f.address, f.address + f.count));
    }
    if (f.command === P.CMD.WRITE) {
      if (f.address === P.CLOCK_WRITE && f.count === 16) {
        if (sum(f.data.slice(0, 14)) !== f.data[14]) throw new Error('bad clock checksum');
        mem.set(f.data, P.CLOCK_READ);
      } else if (f.address === P.INDEX_WRITE && f.count === 16) { mem.set(f.data, P.INDEX_READ); unsent = 0; }
      else throw new Error(`write to unexpected address ${f.address}`);
      m.writes.push({ address: f.address, data: P.toHex(f.data) });
      return reply(0x81c0, f.address, f.count, f.data);
    }
  }

  const missing = () => { throw err('NotFoundError', 'No Services matching UUID found.'); };
  const device = new EventTarget();
  Object.assign(device, { id: 'fake-1', name: 'BLEsmart_000001600011223344' });
  device.gatt = {
    get connected() { return m.connected; },
    async connect() {
      await tick();
      if (!m.awake) throw err('NetworkError', 'Connection attempt failed.');
      Object.assign(m, { connected: true }); unlocked = open = false; subscribed.clear(); parts = [];
      return {
        getPrimaryService: (uuid) => op(() => {
          if (uuid === P.SERVICES[0]) return { getCharacteristics: () => op(() => Object.values(chars)) };
          if (uuid === P.DEVICE_INFO && model) return { getCharacteristic: () => op(() => new Char(P.MODEL_NUMBER, { read: true })) };
          return missing();
        }),
      };
    },
    disconnect() { m.disconnect(); },
  };
  m.disconnect = () => {
    if (!m.connected) return;
    m.connected = false; m.awake = false; // goes back to sleep after a session
    device.dispatchEvent(new Event('gattserverdisconnected'));
  };
  m.device = device;
  return m;
}
