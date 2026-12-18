// Interactive audio smoke test for the loopback Windows preview. No real microphone.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const { chromium, request } = createRequire(import.meta.url)('playwright');
const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:3010').origin;
assert.equal(new URL(origin).hostname, '127.0.0.1');
const api = await request.newContext({baseURL:origin});
const dir = mkdtempSync(path.join(tmpdir(), 'innoclique-voice-'));
const fixture = path.join(dir, 'answer.wav');
let browser, page, fileCreated = false;
try {
  assert.equal((await api.post('/api/speech/speak', { data:{text:'test'} })).status(), 401);
  const {dev, features} = await (await api.get('/api/auth/me')).json();
  assert.equal(features.localSpeech, true);
  const candidateId = dev.candidates[0].id;
  assert.ok((await api.post('/api/auth/dev-login', { data:{candidateId} })).ok());
  assert.equal((await api.post('/api/speech/speak', { data:{text:''} })).status(), 400);
  assert.equal((await api.post('/api/speech/listen', { data:Buffer.alloc(5) })).status(), 400);
  const wav = await api.post('/api/speech/speak', { data:{text:'I worked with my team to build a website for our customers.'} });
  assert.equal(wav.status(),200);
  const body = await wav.body();
  assert.equal(body.subarray(0,4).toString(), 'RIFF');
  assert.ok(body.length > 50000);
  writeFileSync(fixture, body);
  fileCreated = true;
  browser = await chromium.launch({ args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream',
    '--use-file-for-fake-audio-capture=' + fixture + '%noloop'] });
  page = await browser.newPage({ storageState:await api.storageState(), viewport:{width:1440,height:980} });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('response', r => { if (r.status() >= 400) errors.push(r.url() + ' ' + r.status()); });
  page.setDefaultTimeout(55000);
  await page.route('**/*', r => r.request().url().startsWith(origin+'/') ? r.continue() : r.abort());
  await page.addInitScript(() => {
    Object.defineProperty(window, 'speechSynthesis', { value: undefined });
    window.played = [];
    const NativeAudio = window.Audio;
    window.Audio = class extends NativeAudio {
      constructor(url) {
        super(url);
        this.onendedForTest = () => window.played.push([url, this.currentTime]);
        this.addEventListener('ended', this.onendedForTest);
      }
    };
  });
  await page.goto(origin + '/#/avatar-practice');
  await page.waitForSelector('#playPrompt');
  await page.click('#playPrompt');
  await page.waitForSelector('#heroAvatar.talking');
  await page.waitForFunction(() => window.played.length === 1);
  console.log('Browser audio completed', await page.evaluate(() => window.played));
  await page.click('#speakAnswer');
  await page.waitForSelector('#speakAnswer.recording', {timeout:8000});
  await page.waitForTimeout(4900);
  const recorded = page.waitForResponse(r => r.url().endsWith('/speech/listen'));
  await page.click('#speakAnswer');
  const response = await recorded;
  assert.equal(response.status(), 200);
  await page.waitForSelector('#practiceNext:enabled');
  const text = await page.inputValue('#practiceText');
  console.log('Synthetic microphone transcript', text);
  assert.match(text, /team|website|customers|worked/i);
  await page.fill('#practiceText','I worked with my team to build a website.');
  await page.click('#practiceNext');
  await page.waitForSelector('#heroAvatar.talking');
  assert.match(await page.textContent('.practice-script h2'),/working with others/);
  await page.click('#playPrompt');
  await page.fill('#practiceText','I improved performance by 25 percent.');
  await page.click('#practiceNext');
  await page.waitForSelector('#heroAvatar.talking');
  assert.match(await page.textContent('.practice-script h2'),/measure/);
  await page.fill('#practiceText','I compared the time with our old benchmark.');
  await page.click('#practiceNext');
  await page.waitForSelector('#heroAvatar.talking');
  assert.equal(await page.locator('.practice-review details').count(),3);
  await page.click('#practiceNext');
  assert.equal(await page.inputValue('#practiceText'),'');
  await page.click('#playPrompt');
  assert.deepEqual(errors,[]);
  console.log('Clip playback, answer capture, transcript, follow-ups, review and reset passed');
} catch (err) {
  if (page) console.log((await page.locator('body').innerText()).slice(-660));
  throw err;
} finally {
  await browser?.close();
  await api.dispose();
  if (fileCreated) unlinkSync(fixture);
  rmdirSync(dir);
}
