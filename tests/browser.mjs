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
window.fake = createFakeMonitor(P, saved ? { key: saved, pairingMode: false, readings: history } : { readings: history, clockOffset: -5400 });
Object.defineProperty(navigator, 'bluetooth', { configurable: true, value: { requestDevice: async (o) => { window.asked = o; return window.fake.device; } } });
await import('./app.real.js');
`;

const browser = await chromium.launch();
const errors = [];
async function open(context) {
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 40[134]/.test(m.text())) errors.push(m.text()); });
  await page.route('**/js/app.js', (r) => r.fulfill({ contentType: 'text/javascript', body: bootstrap }));
  await page.route('**/js/app.real.js', async (r) => r.fulfill({ contentType: 'text/javascript', body: await fs.readFile(path.join(root, 'js/app.js')) }));
  await page.goto(url);
  return page;
}
const files = {};
let failNext = false;
async function mockGitHub(context) {
  await context.route('https://api.github.com/**', async (route) => {
    const req = route.request();
    const json = (status, body) => route.fulfill({ status, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(body) });
    const p = decodeURIComponent(new URL(req.url()).pathname);
    if (req.headers().authorization !== 'Bearer good') return json(401, { message: 'Bad credentials' });
    if (p === '/user/repos') return json(200, [{ full_name: 'me/health', private: true, permissions: { push: true } }, { full_name: 'me/site', private: false, permissions: { push: true } }]);
    const name = p.replace('/repos/me/health/contents/', '');
    if (req.method() === 'GET') return files[name] ? json(200, { sha: 's', encoding: 'base64', content: Buffer.from(files[name]).toString('base64') }) : json(404, {});
    if (failNext) { failNext = false; return json(403, { message: 'Resource not accessible' }); }
    files[name] = Buffer.from(JSON.parse(req.postData()).content, 'base64').toString();
    return json(200, {});
  });
}
const shots = process.env.SHOTS;
const shot = async (page, name) => { if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: true }); };
const count = () => Object.values(files).join('').split('\n').filter(Boolean).length;
const step = (s) => console.log('ok -', s);

try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, serviceWorkers: 'block' });
  await mockGitHub(context);
  let page = await open(context);
  const text = (id) => page.locator(`#${id}`);
  const see = (id, t) => page.locator(`#${id}`, { hasText: t }).waitFor({ timeout: 6000 });

  await see('status-title', 'Pair your monitor');
  await shot(page, '1-pair');
  await page.click('#main-action');
  await see('status-text', '12 new readings received');
  assert.equal(await text('latest-sys').innerText(), String(118 + (11 * 7) % 17));
  await see('clock-text', '90 minutes behind');
  step('pairs and imports history');

  failNext = true;
  await page.fill('#token', 'bad');
  await page.click('#token-form button');
  await see('github-text', 'rejected the token');
  await page.fill('#token', 'good');
  await page.click('#token-form button');
  await page.selectOption('#repo', 'me/site');
  assert.ok(await text('repo-warning').isVisible());
  await page.selectOption('#repo', 'me/health');
  assert.ok(!(await text('repo-warning').isVisible()));
  await shot(page, '2-repo');
  await page.click('#repo-form button');
  await see('github-text', 'read and write access to Contents');
  await page.click('#github-action');
  await see('github-text', 'All readings saved to me/health');
  assert.deepEqual(Object.keys(files).sort(), ['data/blood pressure/2025.jsonl', 'data/blood pressure/2026.jsonl']);
  assert.equal(count(), 12);
  step('explains token errors, then saves by year');

  await page.click('#clock-set');
  await page.evaluate(() => { window.fake.awake = true; });
  await page.click('#main-action');
  await see('clock-text', 'Set to this phone');
  assert.deepEqual(await page.evaluate(() => window.fake.writes.map((w) => w.address)), [0x80]);
  step('sets the clock');

  await page.waitForTimeout(300);
  await page.evaluate(() => window.fake.measure({ sys: 127, dia: 81, pulse: 66, date: '2026-12-30T08:15:00' }));
  await page.click('#main-action');
  await see('status-text', '1 new reading received');
  await page.locator('#latest-sys', { hasText: '127' }).waitFor();
  await see('github-text', 'All readings saved');
  assert.equal(count(), 13);
  await shot(page, '3-listening');
  step('picks up a new reading while open and saves it');

  await page.evaluate(() => { sessionStorage.fake = JSON.stringify(window.fake.key); });
  await page.reload();
  await see('status-title', 'Connect your monitor');
  await page.click('#main-action');
  await see('status-text', 'Still listening');
  assert.equal(count(), 13);
  step('reconnects after reopening without pairing again or duplicating');

  const dark = await browser.newContext({ viewport: { width: 360, height: 740 }, colorScheme: 'dark', storageState: await context.storageState(), serviceWorkers: 'block' });
  await mockGitHub(dark);
  page = await open(dark);
  await page.click('summary');
  await page.waitForTimeout(200);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scrolling');
  await shot(page, '4-dark');

  const offline = await browser.newContext();
  const plain = await offline.newPage();
  await plain.goto(url);
  await plain.evaluate(() => navigator.serviceWorker.ready);
  await plain.reload();
  await offline.setOffline(true);
  await plain.reload();
  assert.ok(await plain.locator('#status-title').innerText());
  step('opens offline');
  assert.deepEqual(errors, []);
} catch (e) { console.error('Page errors:', errors); throw e; } finally { await browser.close(); server.close(); }
