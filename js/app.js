import { chooseMonitor, isSupported, PairingNeeded, rememberedMonitor, runSession, waitForAdvertisement } from './monitor.js';
import { listRepositories, saveReadings } from './github.js';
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

// ---- State -----------------------------------------------------------------
let device = null; // the Bluetooth handle, which most browsers drop when the page closes
let mode = 'idle'; // idle | pairing | listening | busy | error
let message = '';
let clock = null; // { date, offset } from the last connection
let clockRequested = false;
let clockNote = '';
let fullRead = false;
let shown = 20;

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
    onConnected: () => setMode('busy', 'Connected. Checking for new readings.'),
    onProgress: (i, n) => setMode('busy', `Reading ${i + 1} of up to ${n}.`),
    onRecords: (records) => {
      added = readings.add(records, 'Omron BP5250');
      if (wantsFull) fullRead = false;
      log(`${plural(added, 'new reading')}`);
      render();
    },
    getClock: () => clockRequested,
    ...extra,
  });
  if (result.clock) clock = result.clock;
  if (clockRequested) {
    clockRequested = false;
    clockNote = result.clockSet ? 'Set to this phone’s time.' : `Could not be set. ${result.writeError ?? ''}`;
    if (result.clockSet) clock = { offset: 0 };
  } else if (Math.abs(clock?.offset ?? 0) > 60) clockNote = '';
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
      saveToGitHub();
      // The monitor can stay reachable for a while after a reading. Ease off so
      // reconnecting does not drain its batteries.
      rest = added ? 15_000 : Math.min(rest * 2, 120_000);
      await pause(rest, signal);
    } catch (e) {
      if (signal.aborted) break;
      if (e instanceof PairingNeeded) {
        log(e.message);
        loop = null;
        return setMode('error', `${e.message}. Pair it again to continue.`);
      }
      if (/no longer in range/i.test(e.message)) {
        if (!device.watchAdvertisements) {
          log(e.message);
          loop = null;
          device = null;
          return setMode('error', 'Chrome lost track of the monitor. Tap Connect to find it again.');
        }
      } else if (mode === 'busy') {
        log(`Session ended early: ${e.message}`);
        lastNote = 'The last sync was interrupted. It will retry when the monitor is back.';
        setMode('listening', lastNote);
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
  if (mode !== 'error') setMode('idle');
}

let wakeLock = null;
async function keepAwake() {
  try { wakeLock ??= await navigator.wakeLock?.request('screen'); wakeLock?.addEventListener('release', () => { wakeLock = null; }); } catch { /* not essential */ }
}

document.addEventListener('visibilitychange', () => {
  if (mode === 'busy' && !loop) return; // pairing prompts can hide the page
  if (document.hidden) { if (mode === 'listening') stopListening(); } else { listen(); saveToGitHub(); }
});

// ---- Monitor buttons ---------------------------------------------------------
async function pick() {
  try { return await chooseMonitor(); } catch (e) {
    log(`Picker: ${e.message}`);
    if (e.name !== 'NotFoundError') setMode('error', e.message);
    return null;
  }
}

async function connect() {
  const chosen = await pick();
  if (!chosen) return;
  device = chosen;
  settings.monitor = { id: chosen.id, name: chosen.name };
  listen();
}

async function pair() {
  const chosen = await pick();
  if (!chosen) return;
  stopListening();
  device = chosen;
  setMode('busy', 'Pairing. Accept the Bluetooth prompt if one appears.');
  let note;
  try {
    const added = await session({
      pair: true,
      onPaired: () => { settings.monitor = { id: chosen.id, name: chosen.name }; },
      onConnected: () => {},
    });
    note = `Paired. ${plural(added, 'new reading')} received. Still listening.`;
    saveToGitHub();
  } catch (e) {
    log(`Pairing session: ${e.message}`);
    if (!settings.monitor || e instanceof PairingNeeded) {
      return setMode('error', `Pairing did not finish. ${e.message}. Hold the monitor's Bluetooth button until P flashes, then try again.`);
    }
  }
  listen(note);
}

$('main-action').onclick = () => {
  if (!settings.monitor || mode === 'pairing') return pair();
  if (mode === 'error' && /Pair it again/.test(message)) return setMode('pairing');
  if (mode === 'listening') return loop?.wake();
  return connect();
};
$('cancel-pair').onclick = () => { setMode('idle'); listen(); };
$('pair-again').onclick = () => { stopListening(); setMode('pairing'); scrollTo({ top: 0 }); };
$('read-all').onclick = () => { fullRead = true; scrollTo({ top: 0 }); syncSoon(); };
$('clock-set').onclick = () => {
  clockRequested = !clockRequested;
  clockNote = '';
  render();
  if (clockRequested) syncSoon();
};
function syncSoon() {
  if (loop) loop.wake();
  else if (device) listen();
  else if (settings.monitor) connect();
}

// ---- GitHub ------------------------------------------------------------------
let saving = false;
let githubError = '';
let choosingRepo = false;

async function saveToGitHub() {
  const { token, repo } = settings;
  if (saving || !token || !repo || !readings.unsaved().length || !navigator.onLine) return render();
  saving = true;
  githubError = '';
  render();
  try {
    await saveReadings(token, repo, readings.unsaved(), (group) => {
      if (settings.repo === repo) readings.markSaved(group);
    });
    log('Saved to GitHub');
  } catch (e) {
    githubError = e.message;
    log(`GitHub: ${e.message}`);
  }
  saving = false;
  render();
  // Readings may have arrived, or the repository changed, while this was running.
  if (!githubError && readings.unsaved().length) saveToGitHub();
}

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
  if (settings.repo && settings.repo !== repo) readings.markAllUnsaved();
  settings.repo = repo;
  choosingRepo = false;
  saveToGitHub();
};
$('change-repo').onclick = (e) => {
  if (!settings.token) return $('token').focus();
  withBusy(e.target, async () => { await chooseRepo(settings.token); $('github').scrollIntoView({ behavior: 'smooth' }); });
};
$('forget-token').onclick = () => { settings.token = null; choosingRepo = false; githubError = ''; render(); };
$('github-action').onclick = saveToGitHub;
addEventListener('online', saveToGitHub);

// ---- Rendering -----------------------------------------------------------------
const dayTime = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const fullDate = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
function formatDate(r) {
  if (!r.date) return 'Time unknown';
  const d = new Date(r.date);
  return (d.getFullYear() === new Date().getFullYear() ? dayTime : fullDate).format(d);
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

  const all = readings.all();
  const last = all[0];
  $('latest').hidden = !last;
  if (last) {
    $('latest-when').textContent = formatDate(last);
    $('latest-sys').textContent = last.systolic;
    $('latest-dia').textContent = last.diastolic;
    $('latest-pulse').textContent = last.pulse;
    $('latest-flags').textContent = flags(last);
    $('latest-flags').hidden = !flags(last);
  }

  $('clock').hidden = !clock && !clockRequested;
  $('clock-text').textContent = clockRequested ? 'Will be set when the monitor next connects.' : clockNote || (clock ? describeOffset(clock) : '');
  $('clock-set').textContent = clockRequested ? 'Cancel' : 'Set time';
  $('clock-set').disabled = mode === 'busy';

  const { token, repo } = settings;
  const waiting = readings.unsaved().length;
  $('token-form').hidden = Boolean(token) || choosingRepo;
  $('repo-form').hidden = !choosingRepo;
  $('github-text').textContent = githubError
    || (choosingRepo ? 'Choose where to store your readings.'
      : !token ? 'Connect to store your readings.'
      : !repo ? 'No repository chosen yet.'
      : saving ? `Saving to ${repo}…`
      : waiting ? `${plural(waiting, 'reading')} waiting to be saved to ${repo}.`
      : `${all.length ? 'All readings saved to' : 'Readings will be saved to'} ${repo}.`);
  $('github-text').classList.toggle('warn', Boolean(githubError));
  $('github-action').hidden = !(token && repo && waiting) || choosingRepo;
  $('github-action').textContent = githubError ? 'Try again' : 'Save now';
  $('github-action').disabled = saving;

  $('history').hidden = all.length < 2;
  $('history-list').replaceChildren(...all.slice(0, shown).map((r) => {
    const li = document.createElement('li');
    const cell = (tag, t) => { const el = document.createElement(tag); el.textContent = t; li.append(el); return el; };
    const when = cell('span', formatDate(r));
    if (flags(r)) { const s = document.createElement('small'); s.textContent = flags(r); when.append(s); }
    cell('b', `${r.systolic}/${r.diastolic}`);
    cell('span', `${r.pulse} bpm`);
    return li;
  }));
  $('history-more').hidden = all.length <= shown;
  $('mark-sent').checked = settings.markSent;
  $('remember-tip').hidden = !supported || Boolean(navigator.bluetooth.getDevices);
}

$('history-more').onclick = () => { shown += 50; render(); };
$('mark-sent').onchange = (e) => { settings.markSent = e.target.checked; };
$('copy-log').onclick = async (e) => {
  await navigator.clipboard.writeText(logLines.join('\n'));
  e.target.textContent = 'Copied';
  setTimeout(() => { e.target.textContent = 'Copy connection log'; }, 1500);
};

// ---- Start -----------------------------------------------------------------------
render();
saveToGitHub();
navigator.storage?.persist?.();
if (settings.token && !settings.repo) chooseRepo(settings.token).catch((e) => { githubError = e.message; }).finally(render);
if (settings.monitor) {
  device = await rememberedMonitor(settings.monitor.id);
  listen();
}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
