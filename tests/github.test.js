import test from 'node:test';
import assert from 'node:assert/strict';
import { listRepositories, mergeLines, saveReadings } from '../js/github.js';

const r = (date, raw, extra = {}) => ({ date, systolic: 120, diastolic: 80, pulse: 60, irregularHeartbeat: false, movement: false, sequence: 1, device: 'Omron BP5250', syncedAt: '2026-12-30T12:00:00.000Z', raw, saved: false, ...extra });

export function fakeGitHub(files = {}) {
  const gh = { files, puts: [], conflicts: 0, status: 0 };
  const json = (status, body) => new Response(JSON.stringify(body), { status });
  gh.fetch = async (url, { method, body, headers }) => {
    assert.equal(headers.Authorization, 'Bearer tok');
    const path = decodeURIComponent(new URL(url).pathname);
    if (gh.status) return json(gh.status, { message: 'no' });
    if (path === '/user/repos') return json(200, [{ full_name: 'a/b', private: true, permissions: { push: true } }, { full_name: 'a/readonly', permissions: { push: false } }]);
    const name = path.replace('/repos/a/b/contents/', '');
    if (method === 'GET') {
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
  assert.deepEqual(Object.keys(lines[0]), ['date', 'systolic', 'diastolic', 'pulse', 'irregularHeartbeat', 'movement', 'sequence', 'device', 'syncedAt', 'raw']);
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
