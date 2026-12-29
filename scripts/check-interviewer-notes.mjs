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
  await p.click('[data-skill="design systems"]');
  await p.selectOption('.rating-category', 'technical');
  await p.fill('.rating-score', '88.5');
  await p.fill('.rating-evidence', 'Used a shared component library to simplify a multi-step form.');
  await p.click('#addRating');
  const second = p.locator('.rating-row').nth(1);
  await second.locator('.rating-name').fill('Design Systems');
  assert.equal(await second.locator('.rating-name').evaluate(el => el.checkValidity()), false);
  await second.locator('.rating-name').fill('Explaining trade-offs');
  await second.locator('.rating-category').selectOption('communication');
  await second.locator('.rating-score').fill('92');
  await second.locator('.rating-evidence').fill('Compared user research with implementation cost.');
  await p.click('[data-verdict="Hold"]');
  await p.fill('#fbScore', '84');
  await capture('.rating-editor', 'Skills');
  await p.setViewportSize({ width: 390, height: 844 });
  assert.equal(await p.locator('.rating-editor').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  await p.setViewportSize({ width: 1440, height: 1280 });
  const response = p.waitForResponse(r => r.url().endsWith('/scorecard'));
  await p.click('#fbForm [type="submit"]');
  assert.equal((await response).status(), 200);
  assert.equal((await (await p.request.get(room + '/notes')).json()).revision, 0);
  await p.waitForURL('**/#/interviews');
  await p.goto(BASE + '/#/room/' + id + '/feedback');
  await p.waitForSelector('.rating-row');
  assert.equal(await p.inputValue('#fbScore'), '84');
  assert.equal(await p.locator('[data-verdict].active').getAttribute('data-verdict'), 'Hold');
  assert.equal(await p.inputValue('#fbStrengths'), 'Well structured case study.\n' + evidence);
  assert.equal(await p.inputValue('.rating-score'), '88.5');
  assert.equal(await second.locator('.rating-score').inputValue(), '92');
  await p.click('#addRating');
  await p.locator('.rating-row button').last().click();
  assert.equal(await p.locator('.rating-row').count(), 2);
  await second.locator('.rating-score').fill('93');
  await p.click('#fbForm [type="submit"]');
  await p.waitForURL('**/#/interviews');
  const recruiter = await p.request.post(BASE + '/api/auth/dev-login', { data: { userId: await userId('Jordan Lee') } });
  assert.equal(recruiter.status(), 200);
  await p.goto(BASE + '/');
  await p.goto(BASE + '/#/reports/' + id);
  await p.waitForSelector('.rated-skill');
  assert.match(await p.textContent('.rating-report'), /93 \/ 100/);
  assert.match(await p.textContent('.rating-report'), /shared component library/);
  await capture('.rating-report', 'SkillReport');
  assert.deepEqual(errors, []);
  console.log('PASS: notes, retry, selective transfer, skill ratings, mobile layout, saved edits and recruiter evidence');
} finally {
  await browser?.close();
  await stopTestServer();
}
