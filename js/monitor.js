// One Bluetooth conversation with the monitor, over Web Bluetooth.
import * as P from './protocol.js';

const REPLY_TIMEOUT = 2500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class PairingNeeded extends Error {}

export const isSupported = () => Boolean(globalThis.navigator?.bluetooth);

const ACCESS = { optionalServices: [...P.SERVICES, P.DEVICE_INFO] };

/** Opens the browser's device picker. Must run from a tap. */
export const chooseMonitor = () =>
  navigator.bluetooth.requestDevice({
    filters: [...P.SERVICES.map((s) => ({ services: [s] })), { namePrefix: 'BLEsmart_' }, { namePrefix: 'BLESmart_' }],
    ...ACCESS,
  });

/** The monitor allowed on an earlier visit, in browsers that remember it. */
export async function rememberedMonitor(id) {
  if (!id || !navigator.bluetooth?.getDevices) return null;
  try { return (await navigator.bluetooth.getDevices()).find((d) => d.id === id) ?? null; } catch { return null; }
}

/** Resolves when the monitor is heard, or after `ms`. Does nothing where unsupported. */
export async function waitForAdvertisement(device, ms, signal) {
  if (!device.watchAdvertisements) return sleep(Math.min(ms, 1500));
  const stop = new AbortController();
  const cancel = () => stop.abort();
  signal?.addEventListener('abort', cancel);
  const timer = setTimeout(cancel, ms);
  try {
    await new Promise((resolve) => {
      device.addEventListener('advertisementreceived', resolve, { once: true, signal: stop.signal });
      stop.signal.addEventListener('abort', resolve);
      device.watchAdvertisements({ signal: stop.signal }).catch(() => setTimeout(resolve, 1500));
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    stop.abort();
  }
}

class Link {
  #lost;
  #rejectLost;
  #waiters = new Map();
  #assembler = new P.Assembler();
  #cleanup = [];

  constructor(device, log) {
    this.device = device;
    this.log = log;
    this.#lost = new Promise((_, reject) => { this.#rejectLost = reject; });
    this.#lost.catch(() => {});
    const onLost = () => this.#rejectLost(new Error('The monitor disconnected'));
    device.addEventListener('gattserverdisconnected', onLost);
    this.#cleanup.push(() => device.removeEventListener('gattserverdisconnected', onLost));
  }

  guard(promise) { return Promise.race([promise, this.#lost]); }

  async open() {
    const server = await this.device.gatt.connect();
    let service;
    for (const uuid of P.SERVICES) {
      service = await this.guard(server.getPrimaryService(uuid)).catch((e) => {
        if (e.name === 'NotFoundError') return null;
        throw e;
      });
      if (service) break;
    }
    if (!service) throw new Error('This device is not a supported Omron monitor');
    const found = await this.guard(service.getCharacteristics());
    this.chars = new Map(found.map((c) => [c.uuid, c]));
    if (![P.UNLOCK, P.TX[0], P.RX[0]].every((u) => this.chars.has(u))) {
      throw new Error('This Omron model uses a different Bluetooth protocol');
    }
    this.model = await this.#readModel(server);
    this.log(`Connected. Model: ${this.model ?? 'not reported'}`);
  }

  async #readModel(server) {
    try {
      const info = await this.guard(server.getPrimaryService(P.DEVICE_INFO));
      const c = await this.guard(info.getCharacteristic(P.MODEL_NUMBER));
      return new TextDecoder().decode(await this.guard(c.readValue())).replace(/\0/g, '').trim() || null;
    } catch {
      if (!this.device.gatt.connected) throw new Error('The monitor disconnected');
      return null;
    }
  }

  /** Subscribing is what makes the phone bond with the monitor, so allow time for the prompt. */
  async subscribe(uuid, handler) {
    const c = this.chars.get(uuid);
    if (!c) return;
    const listener = (e) => {
      const v = e.target.value;
      handler(new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice());
    };
    c.addEventListener('characteristicvaluechanged', listener);
    this.#cleanup.push(() => c.removeEventListener('characteristicvaluechanged', listener));
    for (let attempt = 1; ; attempt++) {
      try { return await this.guard(c.startNotifications()); } catch (e) {
        if (attempt === 5 || !this.device.gatt.connected) throw e;
        this.log(`Subscribe attempt ${attempt} failed: ${e.message}`);
        await this.guard(sleep(1000));
      }
    }
  }

  subscribeUnlock() { return this.subscribe(P.UNLOCK, (b) => this.#deliver('unlock', b)); }

  subscribeData(channel) {
    return this.subscribe(P.RX[channel], (b) => {
      const frame = this.#assembler.add(channel, b);
      if (frame) this.#deliver('data', frame);
    });
  }

  #deliver(kind, bytes) { this.#waiters.get(kind)?.(bytes); }

  /** Waits for a message `accept` turns into a value; `accept` returns undefined to skip strays. */
  async #exchange(kind, send, accept, timeout) {
    let timer;
    try {
      const reply = new Promise((resolve, reject) => {
        this.#waiters.set(kind, (bytes) => {
          try {
            const value = accept(bytes);
            if (value !== undefined) resolve(value);
          } catch (e) { reject(e); }
        });
        timer = setTimeout(() => reject(new Error('The monitor did not answer')), timeout);
      });
      reply.catch(() => {});
      await this.guard(send());
      return await this.guard(reply);
    } finally {
      clearTimeout(timer);
      this.#waiters.delete(kind);
    }
  }

  #write(uuid, bytes) {
    const c = this.chars.get(uuid);
    if (!c) throw new Error('The monitor is missing a data channel');
    return c.properties.write ? c.writeValueWithResponse(bytes) : c.writeValueWithoutResponse(bytes);
  }

  /** Sends opcode + 16 bytes to the unlock channel; returns [opcode | 0x80, status]. */
  unlockCommand(opcode, body, timeout = REPLY_TIMEOUT) {
    const message = new Uint8Array(17);
    message[0] = opcode;
    message.set(body, 1);
    return this.#exchange('unlock', () => this.#write(P.UNLOCK, message),
      (b) => (b[0] === (opcode | 0x80) ? (b[1] ?? 0) : undefined), timeout);
  }

  async command(frame, { attempts = 4 } = {}) {
    const sent = P.parseFrame(frame);
    for (let attempt = 1; ; attempt++) {
      this.#assembler.reset();
      try {
        return await this.#exchange('data', async () => {
          for (const [i, piece] of P.splitFrame(frame).entries()) await this.#write(P.TX[i], piece);
        }, (bytes) => {
          const reply = P.parseFrame(bytes);
          // A late answer to a repeated question is not the answer to this one.
          if (reply.command !== (sent.command | 0x8000) || reply.address !== sent.address) return undefined;
          return reply;
        }, REPLY_TIMEOUT);
      } catch (e) {
        if (attempt >= attempts || !this.device.gatt.connected) throw e;
        this.log(`Retrying: ${e.message}`);
        await this.guard(sleep(200));
      }
    }
  }

  async read(address, count) {
    const reply = await this.command(P.readFrame(address, count));
    if (reply.data.length !== count) throw new Error('The monitor sent less data than requested');
    return reply.data;
  }

  async writeBlock(address, data) {
    const reply = await this.command(P.writeFrame(address, data), { attempts: 1 });
    if (reply.status !== 0) throw new Error(`The monitor refused the change (code ${reply.status})`);
  }

  close() {
    this.#cleanup.forEach((f) => f());
    this.device.gatt.disconnect();
  }
}

async function programKey(link, key) {
  // The monitor refuses until the phone has finished bonding, so ask repeatedly.
  for (let attempt = 1; ; attempt++) {
    const status = await link.unlockCommand(0x02, new Uint8Array(16)).catch((e) => {
      if (!link.device.gatt.connected) throw e;
      return e.message;
    });
    if (status === 0) break;
    link.log(`Pairing attempt ${attempt}: ${status}`);
    if (attempt === 15) throw new PairingNeeded('The monitor is not in pairing mode');
    await link.guard(sleep(1000));
  }
  if ((await link.unlockCommand(0x00, key)) !== 0) throw new PairingNeeded('The monitor did not accept the pairing');
  link.log('Pairing key stored on the monitor');
}

async function unlock(link, key) {
  for (let attempt = 1; ; attempt++) {
    const status = await link.unlockCommand(0x01, key).catch((e) => {
      if (!link.device.gatt.connected) throw e;
      return e.message;
    });
    if (status === 0) return;
    link.log(`Unlock attempt ${attempt}: ${status}`);
    if (attempt === 4) throw new PairingNeeded('The monitor does not recognise this phone');
    await link.guard(sleep(700));
  }
}

async function readRecords(link, index, { known, full, onProgress }) {
  const readSlot = (slot) => link.read(P.RECORDS_START + slot * P.RECORD_SIZE, P.RECORD_SIZE);
  const allSlots = Array.from({ length: P.SLOTS }, (_, i) => i);
  const collect = async (slots, stopAtKnown) => {
    const records = [];
    for (const [i, slot] of slots.entries()) {
      onProgress?.(i, slots.length);
      const bytes = await readSlot(slot);
      if (stopAtKnown && known.has(P.toHex(bytes))) break;
      if (P.isBlank(bytes)) {
        // The index promised a reading here, so it cannot be relied on.
        if (stopAtKnown) return null;
        continue;
      }
      const record = P.parseRecord(bytes);
      if (record) records.push(record);
      else link.log(`Skipped slot ${slot}: ${P.toHex(bytes)}`);
    }
    return records;
  };

  let records = null;
  if (!full && index.valid) records = await collect(P.slotsNewestFirst(index), true);
  records ??= await collect(allSlots, false);
  // Drop damaged slots, unless every slot fails the check, which would mean the
  // check itself does not apply to this firmware.
  const good = records.filter((r) => r.checksumOk);
  if (good.length < records.length) link.log(`${records.length - good.length} readings failed the checksum`);
  return (good.length ? good : records).map(({ checksumOk, ...r }) => r);
}

/**
 * Connects, reads what is new, optionally sets the clock, and disconnects.
 *
 * known      Set of raw records already saved
 * full       read all 80 slots instead of stopping at the first known one
 * onRecords  called with the new readings; they must be saved when it returns
 * getClock   called at the end of reading; return true to set the monitor's clock
 * markSent   tell the monitor its readings were collected
 */
export async function runSession(device, options) {
  const { key, pair = false, known = new Set(), full = false, onConnected, onProgress, onRecords, getClock, markSent = false } = options;
  const link = new Link(device, options.log ?? (() => {}));
  let started = false;
  try {
    await link.open();
    onConnected?.();
    await link.subscribeData(0);
    await link.subscribeUnlock();
    if (pair) {
      await programKey(link, key);
      options.onPaired?.();
    }
    await unlock(link, key);
    for (let i = 1; i < P.RX.length; i++) await link.subscribeData(i);

    await link.command(P.startFrame());
    started = true;
    const indexBytes = await link.read(P.INDEX_READ, 16);
    const clockBytes = await link.read(P.CLOCK_READ, 16);
    const clockReadAt = new Date();
    const index = P.parseIndex(indexBytes);
    const clock = P.parseClock(clockBytes);
    link.log(`Index ${P.toHex(indexBytes)}, clock ${P.toHex(clockBytes)}`);

    const records = await readRecords(link, index, { known, full, onProgress });
    onRecords?.(records.filter((r) => !known.has(r.raw)));

    // Settings live beside data this app knows nothing about, so only write to
    // the exact model whose layout is documented.
    const rightModel = !link.model || /7151T|BP5250/i.test(link.model);
    const result = { model: link.model, clock: null, clockSet: false, writeError: null };
    if (clock.trusted) {
      result.clock = { date: clock.date, offset: clock.date ? Math.round((new Date(clock.date) - clockReadAt) / 1000) : null };
    }
    try {
      if (getClock?.()) {
        if (!rightModel) throw new Error(`Setting the clock is not supported on ${link.model}`);
        await link.writeBlock(P.CLOCK_WRITE, P.buildClock(clockBytes, new Date()));
        result.clockSet = true;
        link.log('Clock set');
      }
      if (markSent && rightModel && index.valid && index.unsent > 0) {
        await link.writeBlock(P.INDEX_WRITE, P.clearUnsent(indexBytes));
        link.log('Readings marked as transferred');
      }
    } catch (e) {
      result.writeError = e.message;
      link.log(`Write failed: ${e.message}`);
    }
    return result;
  } finally {
    if (started && device.gatt.connected) await link.command(P.endFrame(), { attempts: 1 }).catch(() => {});
    link.close();
  }
}
