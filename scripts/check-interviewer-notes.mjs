// Local browser smoke test. The test harness reseeds only the disposable database.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import path from 'node:path';
import { BASE, startTestServer, stopTestServer, userId, seedId } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)('playwright');
for (const value of [process.env.DATABASE_URL, process.env.MIGRATION_DATABASE_URL]) {
  const url = new URL(value);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/innoclique_test');
}
await startTestServer();
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  const p = await browser.newPage({ viewport: { width: 1440, height: 1280 } });
  p.setDefaultTimeout(15000);
  const errors = [];
  p.on('pageerror', e => { errors.push(e.message); console.error(e.message); });
  await p.route('**/*', r => r.request().url().startsWith(BASE + '/') ? r.continue() : r.abort());
  const capture = async (selector, name) => {
    if (process.env.SCREEN_DIR) await p.locator(selector).screenshot({
      path: path.join(process.env.SCREEN_DIR, 'Notes-' + name + '.png')
    });
  };
  const login = await p.request.post(BASE + '/api/auth/dev-login', { data: { userId: await userId('Avery Brooks') } });
  assert.equal(login.status(), 200);
  const id = seedId('int-1'), room = BASE + '/api/interviews/' + id + '/room';
  await p.goto(BASE + '/#/room/' + id);
  await p.click('#joinBtn');
  const notes = '[data-drawer-tab="Notes"]';
  await p.click(notes);
  const evidence = 'Compared two prototypes with users and explained the trade-offs.';
  await p.fill('#noteEvidence', evidence);
  await p.selectOption('#noteQuestion', {index:1});
  assert.equal(await p.inputValue('#noteEvidence'), '');
  await p.fill('#noteStrengths', 'Clear product reasoning');
  await p.click('[data-drawer-tab="Questions"]');
  await p.click(notes);
  await p.selectOption('#noteQuestion', {index:0});
  assert.equal(await p.inputValue('#noteEvidence'), evidence);
  const saved = () => p.waitForFunction(() => document.querySelector('#noteStatus')?.textContent === 'Saved');
  await saved();
  await p.reload();
  await p.click(notes);
  assert.equal(await p.inputValue('#noteEvidence'), evidence);
  assert.equal(await p.inputValue('#noteStrengths'), 'Clear product reasoning');
  await capture('#meetShell', 'Live');
  // A failed save must leave both the call and the typed text intact.
  const rejectSave = r => r.fulfill({ status: 503, json: {error:'Please retry'} });
  await p.route(room + '/notes', rejectSave);
  await p.fill('#noteGaps', 'Ask about accessibility testing');
  await p.click('#dEnd');
  await p.click('[data-yes]');
  await p.getByText('Unsaved private notes', { exact: true }).waitFor();
  await p.click('[data-no]');
  assert.equal(await p.inputValue('#noteGaps'), 'Ask about accessibility testing');
  await p.unroute(room + '/notes', rejectSave);
  await p.click('#dEnd');
  await p.click('[data-yes]');
  await p.waitForSelector('.note-review');
  assert.equal(await p.inputValue('#fbStrengths'), '');
  await p.fill('#fbStrengths', 'Well structured case study.');
  await p.click('[data-append="fbStrengths"]');
  await p.click('[data-append="fbGaps"]');
  assert.equal(await p.inputValue('#fbStrengths'), 'Well structured case study.\n' + evidence);
  assert.equal(await p.inputValue('#fbGaps'), 'Ask about accessibility testing');
  await p.waitForSelector('#toast.show', { state: 'hidden' });
  await capture('.fb-shell', 'Review');
  const response = p.waitForResponse(r => r.url().endsWith('/scorecard'));
  await p.click('#fbForm [type="submit"]');
  assert.equal((await response).status(), 200);
  assert.equal((await (await p.request.get(room + '/notes')).json()).revision, 0);
  assert.deepEqual(errors, []);
  console.log('PASS: interviewer autosave, drawer switches, reload, end call, selective transfer, submission and cleanup');
} finally {
  await browser?.close();
  await stopTestServer();
}
