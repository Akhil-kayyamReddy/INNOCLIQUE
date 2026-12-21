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
  const base = 'http://127.0.0.1:' + server.address().port;
  await checkHumanCaptions(browser, base);
  const page = await browser.newPage({ viewport: { width: 1366, height: 850 } });
  page.setDefaultTimeout(45000);
  await page.route('**/*', route => route.request().url().startsWith(base + '/') ? route.continue() : route.abort());
  // Simulate browser speech events deterministically, without contacting a speech provider.
  await page.addInitScript(() => {
    window.dictationStarts = 0;
    window.SpeechRecognition = class {
      start() { window.dictationStarts++; }
      stop() {}
    };
    window.speechSynthesis.speak = utterance => { utterance.onstart(); };
    window.speechSynthesis.cancel = () => {};
  });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => { if (/Motion check|Content Security|wasm|Failed to load/i.test(msg.text())) console.log(msg.text().slice(0,240)); });
  await page.goto(base + '/join/dev-invite-rohan');
  await page.click('#sendOtp');
  const code = (await page.textContent('.dev-code')).match(/\d{6}/)[0];
  await page.fill('#otpInput', code === '000000' ? '111111' : '000000');
  for (const el of await page.locator('[data-consent]').all()) await el.check();
  await page.waitForFunction(() => document.querySelector('video[data-local]')?.readyState >= 2);
  const entry = [];
  page.on('request', r => {
    if (r.url().endsWith('/room/join')) entry.push('join');
    if (r.url().endsWith('/vision/vision_bundle.mjs')) entry.push('camera');
  });
  page.on('response', r => {
    if (r.url().endsWith('/room/consent')) entry.push(r.status());
  });
  await page.click('#joinBtn');
  await page.waitForSelector('#joinBtn:enabled');
  assert.deepEqual(entry, [400], 'Invalid OTP must not start motion analysis or join');
  await page.fill('#otpInput', code);
  // Pause the module request to make cancellation deterministic on fast machines.
  let resume;
  const paused = new Promise(resolve => { resume = resolve; });
  await page.route('**/vision/vision_bundle.mjs', async route => {
    await paused;
    await route.fallback();
  }, { times: 1 });
  const loading = page.waitForRequest(r => r.url().endsWith('/vision/vision_bundle.mjs'));
  await page.click('#joinBtn');
  await loading;
  await page.uncheck('[data-consent="ai_face_anti_spoof"]');
  resume();
  await page.waitForSelector('#joinBtn:enabled');
  assert.deepEqual(entry, [400,200,'camera'], 'Consent must precede motion analysis, and cancellation must stop entry');
  await page.check('[data-consent="ai_face_anti_spoof"]');
  const joined = page.waitForResponse(r => r.url().endsWith('/room/join'));
  await page.click('#joinBtn');
  const response = await joined;
  assert.equal(response.status(),200);
  assert.deepEqual(entry, [400,200,'camera',200,'join']);
  console.log('OTP rejection, consent before motion, cancellation and retry passed');
  const data = await response.json();
  console.log('Motion (synthetic camera)', data.motion);
  await page.waitForSelector('.studio-portrait canvas[data-ready="true"]');
  await page.waitForFunction(() => document.querySelector('#spokenPrompt')?.textContent.length > 5);
  if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT });
  assert.equal(data.motion, 'incomplete', 'Synthetic frames should initialize the detector but never pass');
  await page.waitForSelector('#heroAvatar.talking');
  await page.click('#recordRoom');
  await page.click('#modalBox [data-yes]');
  await page.getByRole('button',{name:'Stop & save'}).waitFor();
  await page.click('#aiReplay'); // skip the opening audio
  await page.waitForSelector('#aiText:enabled');
  assert.equal(await page.evaluate(() => window.dictationStarts), 1);
  await page.click('#aiMic');
  const answer = 'I designed a React dashboard and used a queue to process document uploads.';
  await page.fill('#aiText', answer);
  await page.click('#aiReplay');
  await page.waitForSelector('#heroAvatar.talking');
  assert.ok(await page.isDisabled('#aiSend'));
  await page.click('#aiReplay');
  await page.waitForSelector('#aiSend:enabled');
  assert.equal(await page.locator('#heroAvatar.talking').count(), 0);
  assert.equal(await page.inputValue('#aiText'), answer);
  assert.equal(await page.evaluate(() => window.dictationStarts), 1);
  await page.click('#dMic');
  assert.ok(await page.isDisabled('#aiMic'));
  await page.click('#dMic');
  assert.equal(await page.textContent('#aiMic'), 'Resume dictation');
  assert.equal(await page.evaluate(() => window.dictationStarts), 1);
  await page.click('#aiMic');
  assert.equal(await page.evaluate(() => window.dictationStarts), 2);
  const first = await page.textContent('#spokenPrompt');
  const next = page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/room/ai'));
  await page.click('#aiSend');
  assert.equal((await next).status(),200);
  await page.waitForFunction(first => document.querySelector('#spokenPrompt')?.textContent !== first, first);
  await page.waitForSelector('#heroAvatar.talking');
  const uploaded = page.waitForResponse(r => r.url().endsWith('/recording/clip'));
  await page.click('#recordRoom');
  const saved = await uploaded;
  assert.equal(saved.status(),200,await saved.text());
  const mediaUrl = base+'/api/media/'+(await saved.json()).id;
  await page.getByRole('button',{name:'Record',exact:true}).waitFor();
  assert.equal((await page.request.get(mediaUrl)).status(),403);
  const staff = await browser.newContext();
  const dir = (await (await staff.request.get(base+'/api/auth/me')).json()).dev;
  const login = async name => {
    const user = dir.users.find(u => u.name === name);
    assert.equal((await staff.request.post(base+'/api/auth/dev-login',{data:{userId:user.id,tenantId:user.tenant_id}})).status(),200);
  };
  await login('Sam Iyer');
  assert.equal((await staff.request.get(mediaUrl)).status(),404);
  await login('Jordan Lee');
  const partial = await staff.request.get(mediaUrl,{headers:{Range:'bytes=0-15'}});
  assert.equal(partial.status(),206);
  assert.equal((await partial.body()).length,16);
  const watch = await staff.newPage();
  await watch.goto(base);
  const playback = await watch.evaluate(async url => {
    const video = document.createElement('video');
    video.muted = true;
    video.src = url;
    await video.play();
    return [video.videoWidth,video.videoHeight];
  },mediaUrl);
  assert.deepEqual(playback,[960,540]);
  console.log('WebM playback passed, denied to candidates and other organizations');
  await staff.close();
  assert.deepEqual(errors, []);
  console.log('Avatar, replay, dictation pause, mute, answer and next question OK');
} finally {
  await browser?.close();
  server.closeAllConnections();
  server.close();
  await pool.end();
}

// Separate browser sessions exercise the host arriving before the candidate.
async function checkHumanCaptions(browser, base) {
  const host = await browser.newPage();
  const candidate = await browser.newPage();
  const errors = [];
  try {
    for (const client of [host,candidate]) {
      client.on('pageerror', err => errors.push(err.message));
      await client.route('**/*', route => route.request().url().startsWith(base + '/') ? route.continue() : route.abort());
      await client.addInitScript(() => {
        window.captionStarts = 0;
        window.SpeechRecognition = class {
          start() { window.captionStarts++; window.listening = true; }
          stop() { window.listening = false; }
        };
      });
    }
    await candidate.goto(base + '/join/dev-invite-maya-chen');
    await candidate.waitForSelector('#sendOtp');
    const users = (await (await host.request.get(base + '/api/auth/me')).json()).dev.users;
    const user = users.find(u => u.name === 'Avery Brooks');
    const login = await host.request.post(base + '/api/auth/dev-login', {data:{userId:user.id, tenantId:user.tenant_id}});
    assert.equal(login.status(),200);
    await host.goto(candidate.url());
    await host.click('#joinBtn');
    await host.waitForSelector('#dCC:disabled');
    await candidate.click('#sendOtp');
    await candidate.fill('#otpInput', (await candidate.textContent('.dev-code')).match(/\d{6}/)[0]);
    for (const el of await candidate.locator('[data-consent]').all()) await el.check();
    await candidate.click('#lobbyCam');
    assert.equal(await host.evaluate(() => window.captionStarts),0);
    await candidate.click('#joinBtn');
    await host.waitForSelector('#dCC:enabled');
    await host.waitForFunction(() => window.listening);
    assert.equal(await host.evaluate(() => window.captionStarts),1);
    await candidate.click('#dEnd');
    await candidate.click('#modalBox [data-yes]');
    await host.waitForSelector('#dCC:disabled');
    assert.equal(await host.evaluate(() => window.listening),false);
    assert.deepEqual(errors,[]);
    console.log('Host captions waited for consent and entry, then stopped on candidate departure');
  } finally {
    await candidate.close();
    await host.close();
  }
}
