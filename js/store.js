// Everything the app remembers, on this phone only.
import { keyOf, sourcesOf } from './history.js';
import { toHex, fromHex } from './protocol.js';

const get = (k, fallback) => { try { return JSON.parse(localStorage.getItem(`bp.${k}`)) ?? fallback; } catch { return fallback; } };
const set = (k, v) => (v === null ? localStorage.removeItem(`bp.${k}`) : localStorage.setItem(`bp.${k}`, JSON.stringify(v)));

// Readings that are not on GitHub stay on the phone without limit, so the app also
// works with no GitHub at all. Of those already saved there, the phone keeps enough
// to recognise everything still on the monitor (80), plus some history to show.
const KEEP_SAVED = 1000;

export const settings = {
  get monitor() { return get('monitor', null); },
  set monitor(v) { set('monitor', v); },
  get token() { return get('token', null); },
  set token(v) { set('token', v); },
  get repo() { return get('repo', null); },
  set repo(v) { set('repo', v); },
  get range() { return get('range', 'All'); },
  set range(v) { set('range', v); },
  /** Which chart is open: 'time' or 'zones'. */
  get view() { return get('view', 'time'); },
  set view(v) { set('view', v); },
  /** Readings last seen on GitHub, so the chart opens at once and works offline. */
  get history() { return get('history', {}); },
  set history(v) { try { set('history', v); } catch { set('history', null); } },
  /** The user chose to keep readings on the phone, so stop suggesting GitHub. */
  get localOnly() { return get('localOnly', false); },
  set localOnly(v) { set('localOnly', v); },
  get markSent() { return get('markSent', false); },
  set markSent(v) { set('markSent', v); },
};

/** The key this phone gives the monitor when pairing. Made once and stored before it is used. */
export function pairingKey() {
  let hex = get('key', null);
  if (!hex) { hex = toHex(crypto.getRandomValues(new Uint8Array(16))); set('key', hex); }
  return fromHex(hex);
}

const when = (r) => r.date ?? r.syncedAt;
export const readings = {
  all: () => get('readings', []),
  unsaved: () => get('readings', []).filter((r) => !r.saved),
  /** `source` goes on every record that does not name its own. Returns how many were new. */
  add(records, source) {
    const list = this.all();
    const have = new Set(list.map(keyOf));
    const syncedAt = new Date().toISOString();
    const fresh = records.filter((r) => !have.has(keyOf(r)) && have.add(keyOf(r)))
      .map((r) => ({ ...r, source: sourcesOf(r).length ? sourcesOf(r) : [source], syncedAt: r.syncedAt ?? syncedAt, saved: false }));
    this.write([...list, ...fresh]);
    return fresh.length;
  },
  markSaved(group) {
    const keys = new Set(group.map(keyOf));
    this.write(this.all().map((r) => (keys.has(keyOf(r)) ? { ...r, saved: true } : r)));
  },
  /** Takes back a reading that has not gone to GitHub yet. False when it is too late. */
  undo(reading) {
    const list = this.all();
    const left = list.filter((r) => r.saved || keyOf(r) !== keyOf(reading));
    this.write(left);
    return left.length < list.length;
  },
  /** After switching repository every reading has to go to the new one. */
  markAllUnsaved() { this.write(this.all().map((r) => ({ ...r, saved: false }))); },
  write(list) {
    list.sort((a, b) => when(b).localeCompare(when(a)));
    let kept = 0;
    const keep = list.filter((r) => !r.saved || ++kept <= KEEP_SAVED);
    try { set('readings', keep); } catch {
      // Out of space. The copy of GitHub's files can be fetched again; readings cannot.
      set('history', null);
      set('readings', keep);
    }
  },
};
