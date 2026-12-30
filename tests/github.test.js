import test from 'node:test';
import assert from 'node:assert/strict';
import { listRepositories, loadHistory, mergeLines, saveReadings } from '../js/github.js';

const r = (date, raw, extra = {}) => ({ date, systolic: 120, diastolic: 80, pulse: 60, irregularHeartbeat: false, movement: false, sequence: 1, source: ['Omron BP5250'], syncedAt: '2026-12-30T12:00:00.000Z', raw, saved: false, ...extra });

export function fakeGitHub(files = {}) {
  const gh = { files, puts: [], blobs: 0, conflicts: 0, status: 0 };
  const sha = (text) => `sha${text.length}`;
  const json = (status, body) => new Response(JSON.stringify(body), { status });
  gh.fetch = async (url, { method, body, headers }) => {
    assert.equal(headers.Authorization, 'Bearer tok');
    const path = decodeURIComponent(new URL(url).pathname);
    if (gh.status) return json(gh.status, { message: 'no' });
    if (path === '/user/repos') return json(200, [{ full_name: 'a/b', private: true, permissions: { push: true } }, { full_name: 'a/readonly', permissions: { push: false } }]);
    const name = path.replace('/repos/a/b/contents/', '');
    if (method === 'GET') {
      if (path === '/repos/a/b/contents/data') {
        const dirs = [...new Set(Object.keys(gh.files).filter((f) => f.split('/').length > 2).map((f) => f.split('/').slice(0, 2).join('/')))];
        return dirs.length ? json(200, dirs.map((d) => ({ type: 'dir', path: d, sha: d }))) : json(404, {});
      }
      if (path.includes('/git/trees/')) {
        const dir = `${path.split('/git/trees/')[1]}/`;
        return json(200, { tree: Object.keys(gh.files).filter((f) => f.startsWith(dir)).map((f) => ({ type: 'blob', path: f.slice(dir.length), sha: sha(gh.files[f]) })) });
      }
      if (path.includes('/git/blobs/sha')) {
        gh.blobs++;
        return json(200, { content: Buffer.from(Object.values(gh.files).find((t) => path.endsWith(`/${sha(t)}`))).toString('base64') });
      }
      if (path.includes('/git/blobs/')) return json(200, { content: Buffer.from(gh.files[gh.big]).toString('base64') });
      if (!(name in gh.files)) return json(404, { message: 'Not Found' });
      if (gh.big === name) return json(200, { sha: 'big', encoding: 'none', content: '' });
      return json(200, { sha: `sha${gh.files[name].length}`, encoding: 'base64', content: Buffer.from(gh.files[name]).toString('base64').replace(/.{60}/g, '$&\n') });
    }
    const b = JSON.parse(body);
    if (gh.conflicts-- > 0) return json(409, { message: 'conflict' });
    if (name in gh.files && !gh.big) assert.equal(b.sha, `sha${gh.files[name].length}`);
    gh.files[name] = Buffer.from(b.content, 'base64').toString();
    gh.puts.push({ name, message: b.message });
    return json(200, {});
  };
  return gh;
}
const save = async (gh, list) => { globalThis.fetch = gh.fetch; const saved = []; await saveReadings('tok', 'a/b', list, (g) => saved.push(...g)); return saved; };

test('writes one JSON line per reading into a file per year', async () => {
  const gh = fakeGitHub();
  const saved = await save(gh, [r('2027-01-01T00:05:00', 'c'), r('2026-12-31T23:59:00', 'b'), r('2026-03-01T08:00:00', 'a')]);
  assert.equal(saved.length, 3);
  assert.deepEqual(Object.keys(gh.files), ['data/blood pressure/2026.jsonl', 'data/blood pressure/2027.jsonl']);
  const lines = gh.files['data/blood pressure/2026.jsonl'].trimEnd().split('\n').map(JSON.parse);
  assert.deepEqual(lines.map((l) => l.raw), ['a', 'b']);
  assert.deepEqual(Object.keys(lines[0]), ['date', 'systolic', 'diastolic', 'pulse', 'irregularHeartbeat', 'movement', 'sequence', 'source', 'syncedAt', 'raw']);
  assert.equal(gh.puts[0].message, 'Add 2 blood pressure readings (2026)');
});

test('saving twice adds nothing and makes no commit', async () => {
  const gh = fakeGitHub();
  await save(gh, [r('2026-03-01T08:00:00', 'a')]);
  assert.equal((await save(gh, [r('2026-03-01T08:00:00', 'a')])).length, 1);
  assert.equal(gh.puts.length, 1);
});

test('keeps lines it did not write, and inserts by date', () => {
  const text = '{"date":"2026-01-01T00:00:00","note":"näïve"}\nnot json\n{"date":"2026-05-01T00:00:00","raw":"z"}';
  const out = mergeLines(text, [r('2026-02-01T00:00:00', 'n')]);
  assert.equal(out.added, 1);
  const lines = out.text.trimEnd().split('\n');
  assert.deepEqual([lines[0], lines[1], lines[3]], text.split('\n'));
});

test('retries when the file changed underneath it', async () => {
  const gh = fakeGitHub({ 'data/blood pressure/2026.jsonl': '{"date":"2026-01-01T00:00:00","raw":"é"}\n' });
  gh.conflicts = 2;
  await save(gh, [r('2026-03-01T08:00:00', 'a')]);
  assert.equal(gh.files['data/blood pressure/2026.jsonl'].split('\n')[0], '{"date":"2026-01-01T00:00:00","raw":"é"}');
});

test('reads files over 1 MB through the blob API instead of overwriting them', async () => {
  const name = 'data/blood pressure/2026.jsonl';
  const gh = fakeGitHub({ [name]: '{"date":"2026-01-01T00:00:00","raw":"old"}\n' });
  gh.big = name;
  await save(gh, [r('2026-03-01T08:00:00', 'a')]);
  assert.equal(gh.files[name].trimEnd().split('\n').length, 2);
});

test('an undated reading goes by its sync year; errors are explained', async () => {
  const gh = fakeGitHub();
  await save(gh, [r(null, 'x')]);
  assert.ok(gh.files['data/blood pressure/2026.jsonl']);
  gh.status = 401;
  await assert.rejects(save(gh, [r('2026-01-01T00:00:00', 'y')]), /rejected the token/);
});

test('offers only repositories the user can write to', async () => {
  globalThis.fetch = fakeGitHub().fetch;
  assert.deepEqual(await listRepositories('tok'), [{ name: 'a/b', private: true }]);
});

test('reads every JSONL file in the folder, whatever its capitals, and nothing else', async () => {
  const gh = fakeGitHub({
    'data/Blood Pressure/data.jsonl': '{"dateTime":"2026-04-09T07:30:00-04:00","sys":121,"dia":79,"pulse":60}',
    'data/Blood Pressure/old/2024.JSONL': '{"date":"2024-01-01T07:30:00","systolic":125,"diastolic":80}\n',
    'data/Blood Pressure/notes.md': 'hello',
    'data/Weight/data.jsonl': '{"date":"2024-01-01T07:30:00","kg":1}',
  });
  globalThis.fetch = gh.fetch;
  const first = await loadHistory('tok', 'a/b');
  assert.deepEqual(Object.keys(first).sort(), ['data/Blood Pressure/data.jsonl', 'data/Blood Pressure/old/2024.JSONL']);
  assert.deepEqual(first['data/Blood Pressure/data.jsonl'].readings, [{ date: '2026-04-09T07:30:00', systolic: 121, diastolic: 79, pulse: 60 }]);
  assert.equal(gh.blobs, 2);
  assert.deepEqual(await loadHistory('tok', 'a/b', first), first);
  assert.equal(gh.blobs, 2, 'unchanged files are not downloaded again');
});

test('a repository without the folder has no history', async () => {
  globalThis.fetch = fakeGitHub().fetch;
  assert.deepEqual(await loadHistory('tok', 'a/b'), {});
});

test('new readings join an existing folder and leave its other files alone', async () => {
  const gh = fakeGitHub({ 'data/Blood Pressure/data.jsonl': 'x' });
  await save(gh, [r('2026-03-01T08:00:00', 'a')]);
  assert.deepEqual(Object.keys(gh.files), ['data/Blood Pressure/data.jsonl', 'data/Blood Pressure/2026.jsonl']);
  assert.equal(gh.files['data/Blood Pressure/data.jsonl'], 'x');
});

test('a typed reading is written with its source and without fields nobody knows', () => {
  const typed = { date: '2026-03-01T08:00:00', systolic: 121, diastolic: 79, pulse: null, source: ['Doctor'], syncedAt: 'x' };
  const { text, added } = mergeLines('', [typed]);
  assert.equal(added, 1);
  assert.deepEqual(JSON.parse(text), { date: '2026-03-01T08:00:00', systolic: 121, diastolic: 79, pulse: null, source: ['Doctor'], syncedAt: 'x' });
  assert.equal(mergeLines(text, [typed]).added, 0);
  assert.equal(mergeLines('{"dateTime":"2026-03-01T08:00:00-05:00","sys":121,"dia":79}', [typed]).added, 0);
});
