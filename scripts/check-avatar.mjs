// Run against a seeded throwaway database only. Playwright is an optional test dependency.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
assert.equal(process.env.NODE_ENV, 'test');
assert.ok(process.env.DATABASE_URL?.includes('@127.0.0.1:'), 'Use a local throwaway database');
Object.assign(process.env, { WORKER_INLINE:'false', REALTIME_BUS:'memory', DEV_SHOW_OTP:'true',
  SES_FROM_EMAIL:'', ANTHROPIC_API_KEY:'', VIDEOSDK_API_KEY:'', VIDEOSDK_SECRET:'' });
const { createApp } = await import('../src/server.js');
const { pool } = await import('../src/db.js');
const server = createApp().listen(0, '127.0.0.1');
await new Promise(r => server.once('listening',r));
let browser;
try {
  browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream'] });
  const page = await browser.newPage({ viewport: { width: 1366, height: 850 } });
  page.setDefaultTimeout(45000);
  const base = 'http://127.0.0.1:' + server.address().port;
  await page.route('**/*', route => route.request().url().startsWith(base + '/') ? route.continue() : route.abort());
  await page.addInitScript(() => { window.SpeechRecognition = window.webkitSpeechRecognition = undefined; });
  page.on('pageerror', err => console.log('Page error', err.message));
  page.on('console', msg => { if (/Motion check|Content Security|wasm|Failed to load/i.test(msg.text())) console.log(msg.text().slice(0,240)); });
  await page.goto(base + '/join/dev-invite-rohan');
  await page.click('#sendOtp');
  await page.fill('#otpInput', (await page.textContent('.dev-code')).match(/\d{6}/)[0]);
  for (const el of await page.locator('[data-consent]').all()) await el.check();
  await page.waitForFunction(() => document.querySelector('video[data-local]')?.readyState >= 2);
  const joined = page.waitForResponse(r => r.url().endsWith('/room/join'));
  await page.click('#joinBtn');
  const response = await joined;
  assert.equal(response.status(),200);
  const data = await response.json();
  console.log('Motion (synthetic camera)', data.motion);
  await page.waitForSelector('svg.interviewer');
  if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT });
  assert.equal(data.motion, 'incomplete', 'Synthetic frames should initialize the detector but never pass');
  await page.waitForSelector('#aiText:enabled');
  await page.fill('#aiText','I designed a React dashboard and used a queue to process document uploads.');
  const next = page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/room/ai'));
  await page.click('#aiSend');
  assert.equal((await next).status(),200);
  console.log('Avatar, answer and next question OK');
} finally {
  await browser?.close();
  server.closeAllConnections();
  server.close();
  await pool.end();
}
