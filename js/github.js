// Stores readings as data/blood pressure/<year>.jsonl in the chosen repository.
const API = 'https://api.github.com';
export const FOLDER = 'data/blood pressure';

export class GitHubError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

async function call(token, path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(API + path, {
      method,
      cache: 'no-store',
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' },
      body: body && JSON.stringify(body),
    });
  } catch { throw new GitHubError('GitHub could not be reached', 0); }
  if (res.ok) return res.json();
  const detail = (await res.json().catch(() => ({}))).message ?? '';
  const message = {
    401: 'GitHub rejected the token. It may have expired.',
    403: 'The token is not allowed to do this. It needs read and write access to Contents.',
    404: 'Not found. Check that the token includes this repository.',
  }[res.status] ?? `GitHub error ${res.status}: ${detail}`;
  throw new GitHubError(/rate limit/i.test(detail) ? 'GitHub rate limit reached. Try again later.' : message, res.status);
}

export async function listRepositories(token) {
  const repos = [];
  for (let page = 1; page <= 20; page++) {
    const batch = await call(token, `/user/repos?per_page=100&sort=pushed&page=${page}`);
    repos.push(...batch);
    if (batch.length < 100) break;
  }
  return repos.filter((r) => r.permissions?.push && !r.archived).map((r) => ({ name: r.full_name, private: r.private }));
}

const decode = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, '')), (c) => c.charCodeAt(0)));
function encode(text) {
  let s = '';
  for (const b of new TextEncoder().encode(text)) s += String.fromCharCode(b);
  return btoa(s);
}

/** Fields in the order they are written. `raw` keeps the monitor's own 16 bytes. */
export function toLine(r) {
  return JSON.stringify({
    date: r.date,
    systolic: r.systolic,
    diastolic: r.diastolic,
    pulse: r.pulse,
    irregularHeartbeat: r.irregularHeartbeat,
    movement: r.movement,
    sequence: r.sequence,
    device: r.device,
    syncedAt: r.syncedAt,
    raw: r.raw,
  });
}

/** Adds readings the file lacks. Lines already there are never altered or dropped. */
export function mergeLines(text, readings) {
  const lines = text.split('\n').filter((l) => l.trim());
  const seen = new Set();
  const dates = lines.map((l) => {
    try { const o = JSON.parse(l); if (o.raw) seen.add(o.raw); return o.date ?? ''; } catch { return ''; }
  });
  const fresh = readings.filter((r) => !seen.has(r.raw) && seen.add(r.raw)).sort((a, b) => (a.date ?? '').localeCompare(b.date ?? ''));
  for (const r of fresh) {
    let at = lines.length;
    if (r.date) while (at > 0 && dates[at - 1] > r.date) at--;
    lines.splice(at, 0, toLine(r));
    dates.splice(at, 0, r.date ?? '');
  }
  return { text: lines.length ? lines.join('\n') + '\n' : '', added: fresh.length };
}

/** A reading taken before the clock was set has no date, so it goes by when it was synced. */
export const yearOf = (r) => (r.date ?? r.syncedAt).slice(0, 4);

const encodePath = (p) => p.split('/').map(encodeURIComponent).join('/');

async function saveYear(token, repo, year, readings) {
  const path = `/repos/${repo}/contents/${encodePath(`${FOLDER}/${year}.jsonl`)}`;
  for (let attempt = 1; ; attempt++) {
    let text = '';
    let sha;
    try {
      const file = await call(token, path);
      sha = file.sha;
      // Files over 1 MB come back without their content.
      text = decode(file.encoding === 'base64' ? file.content : (await call(token, `/repos/${repo}/git/blobs/${sha}`)).content);
    } catch (e) { if (e.status !== 404) throw e; }
    const merged = mergeLines(text, readings);
    if (!merged.added) return;
    const n = merged.added;
    try {
      await call(token, path, {
        method: 'PUT',
        body: { message: `Add ${n} blood pressure reading${n === 1 ? '' : 's'} (${year})`, content: encode(merged.text), ...(sha && { sha }) },
      });
      return;
    } catch (e) {
      // Someone else changed the file in between: read it again and merge again.
      if (attempt === 4 || ![409, 422].includes(e.status)) throw e;
      await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
}

export async function saveReadings(token, repo, readings, onSaved) {
  const years = Map.groupBy ? Map.groupBy(readings, yearOf) : readings.reduce((m, r) => m.set(yearOf(r), [...(m.get(yearOf(r)) ?? []), r]), new Map());
  for (const [year, group] of [...years].sort()) {
    await saveYear(token, repo, year, group);
    onSaved(group);
  }
}
