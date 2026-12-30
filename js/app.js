import { chooseMonitor, isSupported, PairingNeeded, rememberedMonitor, runSession, waitForAdvertisement } from './monitor.js';
import { drawChart } from './chart.js';
import { listRepositories, loadHistory, saveReadings } from './github.js';
import { DAY, inRange, mergeReadings, RANGES, summarize } from './history.js';
import { pairingKey, readings, settings } from './store.js';

const $ = (id) => document.getElementById(id);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// ---- Log -------------------------------------------------------------------
const logLines = [];
function log(message) {
  logLines.push(`${new Date().toTimeString().slice(0, 8)} ${message}`);
  if (logLines.length > 400) logLines.shift();
  $('log').textContent = logLines.join('\n');
}

// ---- Toast -------------------------------------------------------------------
let toastTimer = 0;
/** One toast, replaced in place. Work in progress stays up; results leave by themselves. */
function toast(state, text, action) {
  clearTimeout(toastTimer);
  const el = $('toast');
  // Everything behind an open dialog is out of reach, so the toast goes with it.
  const home = $('settings').open ? $('settings') : document.body;
  if (el.parentNode !== home) home.append(el);
  el.dataset.state = state;
  el.hidden = false;
  $('toast-text').textContent = text;
  $('toast-action').hidden = !action;
  $('toast-action').textContent = action?.label ?? '';
  $('toast-action').onclick = () => { hideToast(); action?.run(); };
  if (state !== 'busy') toastTimer = setTimeout(hideToast, state === 'error' ? 12_000 : 4000);
}
function hideToast() { clearTimeout(toastTimer); $('toast').hidden = true; }

// ---- State -----------------------------------------------------------------
let device = null; // the Bluetooth handle, which most browsers drop when the page closes
let mode = 'idle'; // idle | pairing | listening | busy | error
let message = '';
let clock = null; // { date, offset } from the last connection
let clockRequested = false;
let clockNote = '';
let fullRead = false;
let shown = 10;
// The first sync after opening or tapping something always reports how it went.
// Later automatic ones speak up only when they bring something new.
let announce = true;
let lookingUntil = 0; // set while a tapped sync waits for a sleeping monitor
let history = settings.history; // files seen on GitHub: { path: { sha, readings } }

// ---- Listening loop --------------------------------------------------------
let loop = null; // { stop: AbortController, wake: fn }

function pause(ms, signal) {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
    if (loop) loop.wake = done;
  });
}

function setMode(next, text = '') { mode = next; message = text; render(); }

async function session(extra = {}) {
  let added = 0;
  const known = new Set(readings.all().map((r) => r.raw));
  const wantsFull = fullRead || known.size === 0;
  const result = await runSession(device, {
    key: pairingKey(),
    known,
    full: wantsFull,
    markSent: settings.markSent,
    log,
    onConnected: () => {
      setMode('busy', 'Connected. Checking for new readings.');
      lookingUntil = 0;
      if (announce) toast('busy', 'Syncing with your monitor…');
    },
    onProgress: (i, n) => {
      setMode('busy', `Reading ${i + 1} of up to ${n}.`);
      // Getting past the first slot means it held something new.
      if (i || announce) toast('busy', i ? `Syncing with your monitor… ${plural(i, 'reading')}` : 'Syncing with your monitor…');
    },
    onRecords: (records) => {
      added = readings.add(records, 'Omron BP5250');
      if (wantsFull) fullRead = false;
      log(`${plural(added, 'new reading')}`);
      render();
      renderHistory();
    },
    getClock: () => clockRequested,
    ...extra,
  });
  if (result.clock) clock = result.clock;
  if (clockRequested) {
    clockRequested = false;
    clockNote = result.clockSet ? 'Set to this phone’s time.' : `Could not be set. ${result.writeError ?? ''}`;
    if (result.clockSet) clock = { offset: 0 };
    toast(result.clockSet ? 'success' : 'error', result.clockSet ? 'Monitor clock set.' : 'The monitor clock could not be set.');
  } else {
    if (Math.abs(clock?.offset ?? 0) > 60) clockNote = '';
    if (added && !(settings.token && settings.repo)) toast('success', `${plural(added, 'new reading')} received.`);
    else if (!added && announce) toast('success', 'Up to date with your monitor.');
  }
  announce = false;
  return added;
}

async function listen(note = 'Listening. Take a reading, or press the Bluetooth button on the monitor.') {
  if (loop || !device || document.hidden) return;
  const me = (loop = { stop: new AbortController(), wake: () => {} });
  const { signal } = me.stop;
  keepAwake();
  let rest = 15_000;
  let lastNote = note;
  while (!signal.aborted) {
    setMode('listening', lastNote);
    try {
      const added = await session();
      lastNote = added ? `${plural(added, 'new reading')} received. Still listening.` : 'Up to date. Still listening.';
      setMode('listening', lastNote);
      if (readings.unsaved().length) syncGitHub();
      // The monitor can stay reachable for a while after a reading. Ease off so
      // reconnecting does not drain its batteries.
      rest = added ? 15_000 : Math.min(rest * 2, 120_000);
      await pause(rest, signal);
    } catch (e) {
      if (signal.aborted) break;
      if (e instanceof PairingNeeded) {
        log(e.message);
        loop = null;
        toast('error', 'The monitor needs to be paired again.', { label: 'Pair again', run: openPairing });
        return setMode('error', `${e.message}. Pair it again to continue.`);
      }
      if (/no longer in range/i.test(e.message)) {
        if (!device.watchAdvertisements) {
          log(e.message);
          loop = null;
          device = null;
          toast('error', 'Lost track of the monitor.', { label: 'Connect', run: connect });
          return setMode('error', 'Chrome lost track of the monitor. Tap Connect to find it again.');
        }
      } else if (mode === 'busy') {
        log(`Session ended early: ${e.message}`);
        lastNote = 'The last sync was interrupted. It will retry when the monitor is back.';
        setMode('listening', lastNote);
        announce = true;
        toast('error', 'Sync interrupted. It will retry when the monitor is back.');
      }
      if (lookingUntil && Date.now() > lookingUntil) {
        lookingUntil = 0;
        toast('error', 'The monitor did not answer. Still listening.');
      }
      // Not reachable: it is asleep. The next time it answers it has woken up.
      rest = 15_000;
      await waitForAdvertisement(device, 20_000, signal);
    }
  }
  if (loop === me) loop = null;
}

function stopListening() {
  if (!loop) return;
  loop.stop.abort();
  loop = null;
  device?.gatt.disconnect();
  lookingUntil = 0;
  if (!saving && $('toast').dataset.state === 'busy') hideToast();
  if (mode !== 'error') setMode('idle');
}

let wakeLock = null;
async function keepAwake() {
  try { wakeLock ??= await navigator.wakeLock?.request('screen'); wakeLock?.addEventListener('release', () => { wakeLock = null; }); } catch { /* not essential */ }
}

document.addEventListener('visibilitychange', () => {
  if (mode === 'busy' && !loop) return; // pairing prompts can hide the page
  if (document.hidden) { if (mode === 'listening') stopListening(); } else { listen(); syncGitHub({ quiet: true }); }
});

// ---- Monitor buttons ---------------------------------------------------------
async function pick() {
  try { return await chooseMonitor(); } catch (e) {
    log(`Picker: ${e.message}`);
    if (e.name !== 'NotFoundError') { setMode('error', e.message); toast('error', e.message); }
    return null;
  }
}

async function connect() {
  const chosen = await pick();
  if (!chosen) return;
  device = chosen;
  settings.monitor = { id: chosen.id, name: chosen.name };
  announce = true;
  listen();
}

async function pair() {
  const chosen = await pick();
  if (!chosen) return;
  stopListening();
  device = chosen;
  setMode('busy', 'Pairing. Accept the Bluetooth prompt if one appears.');
  announce = true;
  toast('busy', 'Pairing with your monitor…');
  let note;
  try {
    const added = await session({
      pair: true,
      onPaired: () => { settings.monitor = { id: chosen.id, name: chosen.name }; },
      onConnected: () => {},
    });
    note = `Paired. ${plural(added, 'new reading')} received. Still listening.`;
    $('settings').close();
    syncGitHub();
  } catch (e) {
    log(`Pairing session: ${e.message}`);
    if (!settings.monitor || e instanceof PairingNeeded) {
      toast('error', 'Pairing did not finish.');
      return setMode('error', `Pairing did not finish. ${e.message}. Hold the monitor's Bluetooth button until P flashes, then try again.`);
    }
    toast('error', 'Paired, but the first sync was interrupted. It will retry.');
  }
  listen(note);
}

function openSettings() { if (!$('settings').open) $('settings').showModal(); if (!$('toast').hidden) $('settings').append($('toast')); }
function openPairing() {
  if (settings.monitor) { stopListening(); setMode('pairing'); }
  openSettings();
  $('settings').scrollTop = 0;
}
$('open-settings').onclick = openSettings;
$('close-settings').onclick = () => $('settings').close();
$('settings').onclose = () => {
  document.body.append($('toast'));
  if (mode === 'pairing') { setMode('idle'); listen(); }
};
$('empty-pair').onclick = openPairing;
$('empty-github').onclick = $('github-notice-open').onclick = () => { openSettings(); $('github').scrollIntoView(); $('token').focus(); };
$('connect').onclick = () => {
  if (!isSupported()) return openSettings();
  if (!settings.monitor || (mode === 'error' && /Pair it again/.test(message))) return openPairing();
  if (mode === 'busy') return;
  syncSoon();
};

$('main-action').onclick = () => {
  if (!settings.monitor || mode === 'pairing') return pair();
  if (mode === 'error' && /Pair it again/.test(message)) return setMode('pairing');
  if (mode === 'listening') return syncSoon();
  return connect();
};
$('cancel-pair').onclick = () => { setMode('idle'); listen(); };
$('pair-again').onclick = openPairing;
$('read-all').onclick = () => { fullRead = true; syncSoon(); };
$('clock-set').onclick = $('clock-notice-set').onclick = () => {
  clockRequested = !clockRequested;
  clockNote = '';
  render();
  if (clockRequested) syncSoon();
};
function syncSoon() {
  announce = true;
  if (loop) {
    // The monitor sleeps between uses, so say what it is waiting for.
    if (mode === 'listening') { lookingUntil = Date.now() + 20_000; toast('busy', 'Looking for your monitor. Press its Bluetooth button.'); }
    loop.wake();
  }
  else if (device) listen();
  else if (settings.monitor) connect();
}

// ---- GitHub ------------------------------------------------------------------
let saving = false;
let githubError = '';
let choosingRepo = false;

async function syncGitHub({ quiet = false } = {}) {
  const { token, repo } = settings;
  if (saving || !token || !repo) return render();
  if (!navigator.onLine) {
    const waiting = readings.unsaved().length;
    if (waiting) toast('error', `Offline. ${plural(waiting, 'reading')} will be saved when you are back online.`);
    return render();
  }
  saving = true;
  githubError = '';
  render();
  const waiting = readings.unsaved();
  if (waiting.length) toast('busy', `Saving ${plural(waiting.length, 'new reading')} to GitHub…`);
  else if (!quiet) toast('busy', 'Syncing with GitHub…');
  try {
    if (waiting.length) {
      await saveReadings(token, repo, waiting, (group) => { if (settings.repo === repo) readings.markSaved(group); });
      log('Saved to GitHub');
    }
    const files = await loadHistory(token, repo, history);
    if (settings.repo === repo && settings.token === token) { history = files; settings.history = files; }
    if (waiting.length) toast('success', `${plural(waiting.length, 'new reading')} saved to GitHub.`);
    else if (!quiet) toast('success', 'History is up to date.');
  } catch (e) {
    log(`GitHub: ${e.message}`);
    if (settings.repo === repo && settings.token === token) {
      githubError = e.message;
      toast('error', `GitHub sync failed. ${e.message}`, { label: 'Retry', run: () => syncGitHub() });
    } else hideToast();
  }
  saving = false;
  render();
  renderHistory();
  // Readings may have arrived, or the repository changed, while this was running.
  if (settings.repo !== repo || (!githubError && readings.unsaved().length)) syncGitHub();
}
function forgetHistory() { history = {}; settings.history = null; renderHistory(); }

let repos = [];
async function chooseRepo(token) {
  repos = await listRepositories(token);
  if (!repos.length) throw new Error('This token cannot write to any repository.');
  $('repo').replaceChildren(new Option('Choose a repository', ''), ...repos.map((r) => new Option(r.private ? r.name : `${r.name} (public)`, r.name)));
  if (repos.length === 1) $('repo').value = repos[0].name;
  $('repo').onchange();
  choosingRepo = true;
  githubError = '';
}
$('repo').onchange = () => {
  const r = repos.find((x) => x.name === $('repo').value);
  $('repo-warning').hidden = !r || r.private;
};
async function withBusy(button, work) {
  button.disabled = true;
  try { await work(); } catch (e) { githubError = e.message; }
  button.disabled = false;
  render();
}
$('token-form').onsubmit = (e) => {
  e.preventDefault();
  withBusy(e.submitter ?? e.target.querySelector('button'), async () => {
    const token = $('token').value.trim();
    await chooseRepo(token);
    settings.token = token;
    $('token').value = '';
  });
};
$('repo-form').onsubmit = (e) => {
  e.preventDefault();
  const repo = $('repo').value;
  if (settings.repo !== repo) {
    if (settings.repo) readings.markAllUnsaved();
    forgetHistory();
  }
  settings.repo = repo;
  choosingRepo = false;
  $('settings').close();
  syncGitHub();
};
$('change-repo').onclick = (e) => {
  if (!settings.token) return $('token').focus();
  withBusy(e.target, async () => { await chooseRepo(settings.token); $('github').scrollIntoView({ behavior: 'smooth' }); });
};
// Everything seen so far stays on the phone; only the connection goes.
$('forget-token').onclick = () => { settings.token = null; choosingRepo = false; githubError = ''; render(); renderHistory(); };
$('github-notice-local').onclick = () => { settings.localOnly = true; renderHistory(); };
$('github-action').onclick = () => syncGitHub();
addEventListener('online', () => syncGitHub({ quiet: true }));

// ---- Rendering -----------------------------------------------------------------
const dayTime = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const fullDate = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const listTime = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
function formatDate(r, thisYear = dayTime) {
  if (!r.date) return 'Time unknown';
  const d = new Date(r.date);
  return (d.getFullYear() === new Date().getFullYear() ? thisYear : fullDate).format(d);
}
const flags = (r) => [r.irregularHeartbeat && 'Irregular heartbeat detected', r.movement && 'Movement during reading'].filter(Boolean).join('. ');

function describeOffset({ date, offset }) {
  if (offset === null || (date === null && offset === undefined)) return 'Not set.';
  const s = Math.abs(offset);
  if (s <= 60) return 'Correct to within a minute.';
  const amount = s < 7200 ? plural(Math.round(s / 60), 'minute') : s < 172_800 ? plural(Math.round(s / 3600), 'hour') : plural(Math.round(s / 86_400), 'day');
  return `${amount} ${offset < 0 ? 'behind' : 'ahead'}.`;
}

function render() {
  const supported = isSupported();
  const paired = Boolean(settings.monitor);
  const view = !supported
    ? ['error', 'Bluetooth is not available', 'Open this page in Chrome on Android, or in Chrome or Edge on a computer.', null]
    : mode === 'busy' ? ['busy', 'Syncing', message, null]
    : mode === 'listening' ? ['listening', 'Listening for your monitor', message, 'Sync now']
    : mode === 'error' ? ['error', 'Monitor not connected', message, !paired ? 'Find monitor' : /Pair it again/.test(message) ? 'Pair again' : 'Connect']
    : mode === 'pairing' || !paired ? ['idle', 'Pair your monitor', 'Hold the Bluetooth button on the monitor for 3 to 5 seconds until P flashes. Then tap the button below and choose the device that starts with BLEsmart.', 'Find monitor']
    : ['idle', 'Connect your monitor', 'Take a reading or press the Bluetooth button on the monitor, then tap Connect and choose it.', 'Connect'];
  const [state, title, text, action] = view;
  $('status').dataset.state = state;
  $('status-title').textContent = title;
  $('status-text').textContent = text;
  $('main-action').hidden = !action;
  $('main-action').textContent = action ?? '';
  $('main-action').classList.toggle('primary', mode !== 'listening');
  $('cancel-pair').hidden = !(mode === 'pairing' && paired);

  const chip = !supported ? 'No Bluetooth' : { busy: 'Syncing', listening: 'Listening' }[mode] ?? (paired ? 'Connect' : 'Pair monitor');
  $('connect').dataset.state = state;
  $('connect-text').textContent = chip;
  $('connect').title = title;

  $('clock').hidden = !clock && !clockRequested;
  $('clock-text').textContent = clockRequested ? 'Will be set when the monitor next connects.' : clockNote || (clock ? describeOffset(clock) : '');
  $('clock-set').textContent = clockRequested ? 'Cancel' : 'Set time';
  $('clock-set').disabled = $('clock-notice-set').disabled = mode === 'busy';
  const clockWrong = clock && (clock.offset === null || Math.abs(clock.offset ?? 0) > 60 || (clock.date === null && clock.offset === undefined));
  $('clock-notice').hidden = !clockWrong && !clockRequested;
  $('clock-notice-text').textContent = clockRequested ? 'The monitor clock will be set when it next connects.' : `Monitor clock: ${$('clock-text').textContent}`;
  $('clock-notice-set').textContent = $('clock-set').textContent;

  const { token, repo } = settings;
  const waiting = readings.unsaved().length;
  $('token-form').hidden = Boolean(token) || choosingRepo;
  $('repo-form').hidden = !choosingRepo;
  $('github-text').textContent = githubError
    || (choosingRepo ? 'Choose where to store your readings.'
      : !token ? 'Not connected. Readings are kept on this phone. Connect to back them up as well.'
      : !repo ? 'No repository chosen yet.'
      : saving ? `Saving to ${repo}…`
      : waiting ? `${plural(waiting, 'reading')} waiting to be saved to ${repo}.`
      : `${readings.all().length ? 'All readings saved to' : 'Readings will be saved to'} ${repo}.`);
  $('github-text').classList.toggle('warn', Boolean(githubError));
  $('github-action').hidden = !(token && repo && (waiting || githubError)) || choosingRepo;
  $('github-action').textContent = githubError ? 'Try again' : 'Save now';
  $('github-action').disabled = saving;

  $('mark-sent').checked = settings.markSent;
  $('remember-tip').hidden = !supported || Boolean(navigator.bluetooth.getDevices);
}

// The latest reading, the chart and the list. Separate from render(), which runs
// on every step of a sync.
let chartWidth = 0;
function renderHistory() {
  const all = mergeReadings(readings.all(), ...Object.values(history).map((f) => f.readings));
  const last = all[0];
  $('empty').hidden = Boolean(last);
  $('latest').hidden = $('trend').hidden = $('history').hidden = !last;
  $('github-notice').hidden = !last || settings.localOnly || Boolean(settings.token && settings.repo);
  if (!last) return;
  $('latest-when').textContent = formatDate(last);
  $('latest-bp').textContent = `${last.systolic}/${last.diastolic}`;
  $('latest-pulse').textContent = last.pulse ?? '–';
  $('latest-flags').textContent = flags(last);
  $('latest-flags').hidden = !flags(last);

  const range = RANGES[settings.range] ? settings.range : 'All';
  $('ranges').replaceChildren(...Object.keys(RANGES).map((name) => {
    const b = document.createElement('button');
    b.textContent = name;
    b.setAttribute('aria-pressed', name === range);
    b.onclick = () => { settings.range = name; renderHistory(); [...$('ranges').children].find((x) => x.textContent === name).focus(); };
    return b;
  }));
  const list = inRange(all, range);
  const sum = summarize(list);
  $('range-empty').hidden = Boolean(sum);
  $('chart').hidden = $('tiles').hidden = $('legend').hidden = $('limits').hidden = !sum;
  if (sum) {
    const pair = (r) => `${r.systolic}/${r.diastolic}`;
    $('tiles').replaceChildren(...[['Average', pair(sum)], ['Highest', pair(sum.highest)], ['Lowest', pair(sum.lowest)], ['Readings', sum.count]].map(([name, value]) => {
      const div = document.createElement('div');
      const dt = document.createElement('dt');
      const dd = document.createElement('dd');
      dt.textContent = name;
      dd.textContent = value;
      div.append(dt, dd);
      return div;
    }));
    const end = list.at(-1).t;
    const [from, to] = range === 'All' ? [Math.min(list[0].t, end - 7 * DAY), end] : [Date.now() - RANGES[range] * DAY, Math.max(Date.now(), end)];
    chartWidth = $('chart').clientWidth;
    const unit = drawChart($('chart'), {
      list, from, to,
      label: `Blood pressure and pulse, ${plural(sum.count, 'reading')}, average ${pair(sum)}, latest ${pair(last)}. Use the arrow keys to step through readings.`,
      describe: (r) => ({
        title: formatDate(r),
        rows: [['systolic', 'systolic', r.systolic], ['diastolic', 'diastolic', r.diastolic], ...(r.pulse ? [['pulse', 'pulse', r.pulse]] : [])],
        note: flags(r),
      }),
    });
    $('legend-unit').textContent = `Line: ${{ day: 'daily', week: 'weekly', month: 'monthly' }[unit]} average`;
  }

  $('history-list').replaceChildren(...all.slice(0, shown).map((r) => {
    const li = document.createElement('li');
    const cell = (tag, t) => { const el = document.createElement(tag); el.textContent = t; li.append(el); return el; };
    const when = cell('span', formatDate(r, listTime));
    if (flags(r)) { const s = document.createElement('small'); s.textContent = flags(r); when.append(s); }
    cell('b', `${r.systolic}/${r.diastolic}`);
    cell('span', r.pulse ? `${r.pulse} bpm` : '');
    return li;
  }));
  $('history-more').hidden = all.length <= shown;
}
new ResizeObserver(() => { if ($('chart').clientWidth && $('chart').clientWidth !== chartWidth) renderHistory(); }).observe($('chart'));

$('history-more').onclick = () => { shown += 50; renderHistory(); };
$('mark-sent').onchange = (e) => { settings.markSent = e.target.checked; };
$('copy-log').onclick = async (e) => {
  await navigator.clipboard.writeText(logLines.join('\n'));
  e.target.textContent = 'Copied';
  setTimeout(() => { e.target.textContent = 'Copy connection log'; }, 1500);
};

// ---- Start -----------------------------------------------------------------------
render();
renderHistory();
syncGitHub();
navigator.storage?.persist?.();
if (settings.token && !settings.repo) chooseRepo(settings.token).catch((e) => { githubError = e.message; }).finally(render);
if (settings.monitor) {
  device = await rememberedMonitor(settings.monitor.id);
  listen();
}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
