// Drives the real app in Chromium with a simulated monitor and a simulated
// GitHub. Run: npm run test:browser (needs Playwright). Screenshots: SHOTS=dir.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
const { chromium } = await import(process.env.PLAYWRIGHT ?? 'playwright');

const root = path.resolve(import.meta.dirname, '..');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const server = http.createServer(async (req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  try {
    const body = await fs.readFile(path.join(root, p === '/' ? 'index.html' : p));
    res.writeHead(200, { 'content-type': types[path.extname(p)] ?? 'text/html' }).end(body);
  } catch { res.writeHead(404).end(); }
}).listen(0);
const url = `http://localhost:${server.address().port}/`;

const bootstrap = `
import * as P from './protocol.js';
import { createFakeMonitor } from '/tests/fake-monitor.js';
const saved = JSON.parse(sessionStorage.fake ?? 'null');
const history = Array.from({ length: 12 }, (_, i) => ({ sys: 118 + (i * 7) % 17, dia: 74 + (i * 5) % 11, pulse: 61 + (i * 3) % 14,
  date: i < 5 ? \`2025-12-\${20 + i}T07:1\${i}:20\` : \`2026-12-\${15 + i}T07:0\${i % 10}:20\`, irregular: i === 9, movement: i === 4 }));
window.fake = createFakeMonitor(P, saved ? { key: saved, pairingMode: false, readings: history, clockOffset: -5400 } : { readings: history, clockOffset: -5400 });
Object.defineProperty(navigator, 'bluetooth', { configurable: true, value: { requestDevice: async (o) => { window.asked = o; return window.fake.device; } } });
await import('./app.real.js');
`;

const browser = await chromium.launch();
const errors = [];
async function open(context) {
  const page = await context.newPage();
  // The simulated readings have fixed dates, so the page's clock starts from one too.
  await page.addInitScript(() => {
    const RealDate = Date;
    const started = RealDate.now();
    sessionStorage.started ??= started;
    const shift = new RealDate('2026-12-30T15:14:00').getTime() - Number(sessionStorage.started);
    globalThis.Date = class extends RealDate {
      constructor(...a) { if (a.length) super(...a); else super(RealDate.now() + shift); }
      static now() { return RealDate.now() + shift; }
    };
  });
  page.setDefaultTimeout(8000);
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/status of (40[134]|500)/.test(m.text())) errors.push(m.text()); });
  await page.route('**/js/app.js', (r) => r.fulfill({ contentType: 'text/javascript', body: bootstrap }));
  await page.route('**/js/app.real.js', async (r) => r.fulfill({ contentType: 'text/javascript', body: await fs.readFile(path.join(root, 'js/app.js')) }));
  await page.goto(url);
  return page;
}
// Made-up history in the format of another app, in a folder with other capitals.
const files = {
  'data/Blood Pressure/data.jsonl': Array.from({ length: 150 }, (_, i) => {
    const d = new Date(Date.UTC(2024, 4, 7 + i * 4.6 + (i > 90 ? 130 : 0)));
    const drift = 9 * Math.sin(i / 24);
    return JSON.stringify({ dateTime: `${d.toISOString().slice(0, 10)}T07:${10 + (i % 40)}:00-04:00`, sys: Math.round(124 + drift + (i * 37) % 13 - 6), dia: Math.round(79 + drift / 2 + (i * 23) % 9 - 4), pulse: 58 + (i * 11) % 15 });
  }).join('\n'),
  'data/Weight/data.jsonl': '{"dateTime":"2024-05-07T07:00:00-04:00","kg":80}',
};
const OLD = 150;
let failNext = false;
let hold = null; // a promise GitHub's answers wait for
async function mockGitHub(context) {
  await context.route('https://api.github.com/**', async (route) => {
    await hold;
    const req = route.request();
    const json = (status, body) => route.fulfill({ status, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(body) });
    const p = decodeURIComponent(new URL(req.url()).pathname);
    if (req.headers().authorization !== 'Bearer good') return json(401, { message: 'Bad credentials' });
    if (p === '/user/repos') return json(200, [{ full_name: 'me/health', private: true, permissions: { push: true } }, { full_name: 'me/site', private: false, permissions: { push: true } }]);
    if (failNext === 'read' && p.endsWith('/contents/data')) { failNext = false; return json(500, { message: 'Server error' }); }
    if (p.endsWith('/contents/data')) return json(200, ['data/Blood Pressure', 'data/Weight'].map((d) => ({ type: 'dir', path: d, sha: d })));
    if (p.includes('/git/trees/')) {
      const dir = `${p.split('/git/trees/')[1]}/`;
      return json(200, { tree: Object.keys(files).filter((f) => f.startsWith(dir)).map((f) => ({ type: 'blob', path: f.slice(dir.length), sha: `${f.replaceAll('/', '_')}${files[f].length}` })) });
    }
    if (p.includes('/git/blobs/')) return json(200, { content: Buffer.from(files[Object.keys(files).find((f) => p.endsWith(`/${f.replaceAll('/', '_')}${files[f].length}`))]).toString('base64') });
    const name = p.replace('/repos/me/health/contents/', '');
    if (req.method() === 'GET') return files[name] ? json(200, { sha: 's', encoding: 'base64', content: Buffer.from(files[name]).toString('base64') }) : json(404, {});
    if (failNext) { failNext = false; return json(403, { message: 'Resource not accessible' }); }
    files[name] = Buffer.from(JSON.parse(req.postData()).content, 'base64').toString();
    return json(200, {});
  });
}
const shots = process.env.SHOTS;
const shot = async (page, name) => { if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: true }); };
const count = () => Object.keys(files).filter((f) => /\/\d{4}\.jsonl$/.test(f)).map((f) => files[f]).join('').split('\n').filter(Boolean).length;
const step = (s) => console.log('ok -', s);

try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, serviceWorkers: 'block' });
  await mockGitHub(context);
  let page = await open(context);
  const text = (id) => page.locator(`#${id}`);
  const see = (id, t) => page.locator(`#${id}`, { hasText: t }).waitFor({ timeout: 6000 });

  const toast = (t, state) => page.locator(`#toast[data-state="${state}"]`, { hasText: t }).waitFor({ timeout: 6000 });
  const dots = () => page.locator('#chart g.systolic .reading').count();

  await see('empty', 'No readings yet');
  await shot(page, '1-empty');
  await page.click('#empty-pair');
  await see('status-title', 'Pair your monitor');
  await shot(page, '2-pair');
  await page.click('#main-action');
  await toast('12 new readings received', 'success');
  assert.ok(!(await text('settings').isVisible()), 'pairing leads to the chart');
  await see('latest-bp', `${118 + (11 * 7) % 17}/${74 + (11 * 5) % 11}`);
  assert.equal(await dots(), 12);
  await see('clock-notice-text', '90 minutes behind');
  await see('connect-text', 'Listening');
  step('pairs, imports readings and charts them');

  await page.evaluate(() => { sessionStorage.fake = JSON.stringify(window.fake.key); });
  await page.reload();
  await see('latest-bp', '127/74');
  assert.equal(await dots(), 12);
  assert.equal(count(), 0);
  await shot(page, '2a-notice');
  await page.click('#github-notice-local');
  assert.ok(!(await text('github-notice').isVisible()));
  await shot(page, '2b-local');
  step('keeps and charts readings on the phone without GitHub');

  await page.click('#connect'); // the clock offset is known only while connected
  await toast('Up to date with your monitor', 'success');
  await page.click('#open-settings');
  await see('github-text', 'kept on this phone');
  await page.fill('#token', 'bad');
  await page.click('#token-form button');
  await see('github-text', 'rejected the token');
  await page.fill('#token', 'good');
  await page.click('#token-form button');
  await page.selectOption('#repo', 'me/site');
  assert.ok(await text('repo-warning').isVisible());
  await page.selectOption('#repo', 'me/health');
  assert.ok(!(await text('repo-warning').isVisible()));
  await shot(page, '3-repo');
  failNext = true;
  await page.click('#repo-form button');
  await toast('GitHub sync failed. The token is not allowed', 'error');
  await shot(page, '4-error');
  await page.click('#toast-action');
  await toast('12 new readings saved to GitHub', 'success');
  assert.deepEqual(Object.keys(files).sort(), ['data/Blood Pressure/2025.jsonl', 'data/Blood Pressure/2026.jsonl', 'data/Blood Pressure/data.jsonl', 'data/Weight/data.jsonl']);
  assert.equal(count(), 12);
  assert.equal(await dots(), OLD + 12);
  step('explains errors, retries, saves by year and charts every file');

  await page.click('#clock-notice-set');
  await page.evaluate(() => { window.fake.awake = true; });
  await page.click('#connect');
  await toast('Monitor clock set', 'success');
  assert.deepEqual(await page.evaluate(() => window.fake.writes.map((w) => w.address)), [0x80]);
  assert.ok(!(await text('clock-notice').isVisible()));
  step('sets the clock');

  await page.waitForTimeout(300);
  await page.evaluate(() => window.fake.measure({ sys: 127, dia: 81, pulse: 66, date: '2026-12-30T08:15:00' }));
  await page.click('#connect');
  await toast('1 new reading saved to GitHub', 'success');
  await see('latest-bp', '127/81');
  assert.equal(await page.locator('#chart g.systolic .latest-dot').first().isVisible(), true);
  assert.equal(count(), 13);
  assert.equal(await dots(), OLD + 13);
  await shot(page, '5-main');
  step('picks up a new reading while open, saves it and marks it on the chart');

  await page.click('#ranges button:has-text("1M")');
  assert.equal(await dots(), 8);
  await page.locator('#chart svg').focus();
  await page.keyboard.press('ArrowLeft');
  await see('chart', 'systolic');
  await page.locator('#chart svg').hover({ position: { x: 270, y: 100 } });
  await shot(page, '6-month');
  step('filters by range and shows a reading on touch');

  await page.click('#ranges button:has-text("All")');
  await page.click('#views >> text=Ranges');
  const points = () => page.locator('#zones .point:not([visibility])').count();
  assert.equal(await points(), OLD + 13);
  await see('zones-now', 'High, stage 1'); // 127/81: the lower number decides
  await page.waitForTimeout(4200);
  await shot(page, '11-zones');
  await page.click('#play');
  await page.waitForTimeout(700);
  const early = await points();
  assert.ok(early > 1 && early < 60, `plays from the start, ${early} shown`);
  await page.evaluate(() => dispatchEvent(new Event('online'))); // a sync in the middle
  await page.waitForTimeout(700);
  const later = await points();
  assert.ok(later > early && later < 90, `keeps playing through a sync, ${later} shown`);
  await page.click('#play');
  const paused = await points();
  await shot(page, '12-zones-playing');
  assert.equal(await points(), paused);
  await page.locator('#scrub').fill('20');
  assert.equal(await points(), 21);
  await page.locator('#zones svg').focus();
  await page.keyboard.press('End');
  assert.equal(await points(), OLD + 13);
  const shares = await page.locator('#zone-table tbody td').allInnerTexts();
  assert.equal(shares.reduce((n, t) => n + parseInt(t, 10), 0), OLD + 13);
  const now = await page.locator('#zones .now').boundingBox();
  await page.mouse.move(now.x + 7, now.y + 7);
  await see('zones', 'High, stage 1. Omron BP5250');
  await page.click('#views >> text=Over time');
  await page.click('#ranges button:has-text("1M")');
  step('shows readings on the ranges and plays them in order');

  await page.evaluate(() => { sessionStorage.fake = JSON.stringify(window.fake.key); });
  let release;
  hold = new Promise((r) => { release = r; });
  await page.reload();
  await toast('Syncing with GitHub', 'busy');
  assert.equal(await dots(), 8, 'the chart is there before GitHub answers');
  release();
  await toast('History is up to date', 'success');
  await see('connect-text', 'Connect');
  await page.click('#connect');
  await toast('Up to date with your monitor', 'success');
  assert.equal(count(), 13);
  failNext = 'read';
  await page.reload();
  await toast('GitHub sync failed', 'error');
  assert.equal(await dots(), 8, 'a failed sync keeps the chart');
  step('reopens from cache, reconnects without duplicating, survives a failed sync');

  const add = async (sys, dia) => {
    await page.click('#add');
    await page.fill('#add-systolic', sys);
    await page.fill('#add-diastolic', dia);
  };
  const last = () => JSON.parse(files['data/Blood Pressure/2026.jsonl'].trimEnd().split('\n').at(-1));
  const uploaded = async (n) => { for (let i = 0; count() !== n && i < 120; i++) await page.waitForTimeout(100); assert.equal(count(), n); };
  await add('80', '120');
  await page.click('#add-form .primary');
  assert.ok(await text('add-dialog').isVisible(), 'swapped numbers are refused');
  await page.fill('#add-systolic', '122');
  await page.fill('#add-diastolic', '77');
  assert.equal(await page.locator('#source-options [aria-pressed="true"]').innerText(), 'Manual');
  await page.fill('#add-source', 'Doctor');
  await page.click('#source-add');
  assert.equal(await page.locator('#source-options [aria-pressed="true"]').innerText(), 'Doctor');
  await page.click('#source-options >> text=Manual');
  await shot(page, '9-add');
  await page.click('#add-form .primary');
  await toast('Reading added', 'success');
  await see('latest-bp', '122/77');
  await page.click('#toast-action');
  await toast('Reading removed', 'success');
  await see('latest-bp', '127/81');
  await add('123', '78');
  await page.fill('#add-source', 'Doctor'); // not confirmed with Add, still counts
  await page.click('#add-form .primary');
  await uploaded(14);
  assert.deepEqual([last().systolic, last().pulse, last().source], [123, null, ['Doctor']]);
  await page.click('#add');
  assert.deepEqual(await page.locator('#source-options button').allInnerTexts(), ['Manual', 'Doctor', 'Omron BP5250']);
  await page.click('#add-cancel');
  step('adds a reading by hand with sources, and takes one back');

  await page.click('#open-settings');
  await shot(page, '10-settings');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#export')]);
  const exported = await fs.readFile(await download.path(), 'utf8');
  assert.match(download.suggestedFilename(), /^blood-pressure-\d{4}-\d\d-\d\d\.jsonl$/);
  assert.equal(exported.trimEnd().split('\n').length, OLD + 14);
  await page.setInputFiles('#import-file', { name: 'x.jsonl', mimeType: '', buffer: Buffer.from(`${exported}{"date":"2026-11-01T08:00","sys":119,"dia":75}\nnonsense\n`) });
  await toast(`1 reading imported. ${OLD + 14} already here. 1 line skipped`, 'success');
  await uploaded(15);
  assert.ok(files['data/Blood Pressure/2026.jsonl'].includes('"source":["Imported"]'));
  await page.reload();
  await toast('History is up to date', 'success');
  step('exports everything and imports only what is missing');

  await page.click('#open-settings');
  await page.click('summary');
  await page.click('#forget-token');
  await page.click('#close-settings');
  await page.click('#ranges button:has-text("All")');
  assert.equal(await dots(), OLD + 15);
  await page.reload();
  await page.locator('#chart g.systolic .reading').first().waitFor();
  assert.equal(await dots(), OLD + 15, 'disconnecting GitHub keeps the history on the phone');
  step('disconnects GitHub without losing the history');

  const dark = await browser.newContext({ viewport: { width: 360, height: 740 }, colorScheme: 'dark', storageState: await context.storageState(), serviceWorkers: 'block' });
  await mockGitHub(dark);
  page = await open(dark);
  await page.click('#ranges button:has-text("All")');
  await page.waitForTimeout(200);
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.querySelector('#settings').scrollWidth <= innerWidth);
  assert.ok(await fits(), 'no sideways scrolling');
  await shot(page, '7-dark');
  await page.click('#views >> text=Ranges');
  assert.ok(await fits(), 'no sideways scrolling in the ranges view');
  await shot(page, '7b-dark-zones');
  await page.click('#open-settings');
  await page.click('summary');
  assert.ok(await fits(), 'no sideways scrolling in settings');
  await shot(page, '8-dark-settings');

  const offline = await browser.newContext();
  const plain = await offline.newPage();
  await plain.goto(url);
  await plain.evaluate(() => navigator.serviceWorker.ready);
  await plain.reload();
  await offline.setOffline(true);
  await plain.reload();
  assert.ok(await plain.locator('#connect-text').innerText());
  step('opens offline');
  assert.deepEqual(errors, []);
} catch (e) { console.error('Page errors:', errors); throw e; } finally { await browser.close(); server.close(); }
