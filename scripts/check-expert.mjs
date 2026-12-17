// Local regression test. This resets ONLY the disposable, loopback innoclique_test database.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { BASE, startTestServer, stopTestServer } from '../test/helpers.js';
const { chromium } = createRequire(import.meta.url)('playwright');
for (const url of [process.env.DATABASE_URL,process.env.MIGRATION_DATABASE_URL]) {
  const target = new URL(url);
  assert.equal(target.hostname,'127.0.0.1');
  assert.equal(target.pathname,'/innoclique_test');
  assert.equal(target.search,'');
}
process.env.EXPERT_SIGNUP = 'true';
let browser;
const errors = [];
async function open() {
  const page = await browser.newPage({viewport:{width:1366,height:900}});
  page.setDefaultTimeout(25000);
  page.on('pageerror',err=>errors.push(err.message));
  page.on('response',r=>{ if (r.status()>=400) errors.push(r.status()+' '+r.url()); });
  await page.route('**/*',r=>r.request().url().startsWith(BASE+'/') ? r.continue() : r.abort());
  await page.goto(BASE);
  return page;
}
try {
  await startTestServer();
  browser = await chromium.launch({args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']});
  const page = await open();
  await page.click('a[href="#/apply-expert"]');
  await page.fill('#expertName','Test Panelist');
  await page.fill('#expertEmail','panelist@example.org');
  const submit = () => page.click('#expertSignup [type=submit]');
  await submit();
  await page.waitForSelector('#expertCode');
  await page.click('#expertEdit');
  await submit();
  await page.waitForSelector('#expertCode');
  await page.fill('#expertCode',(await page.innerText('#expertCodeNote')).match(/\d{6}/)[0]);
  await submit();
  await page.waitForSelector('#stepForm');
  assert.equal(await page.locator('#sidebar nav a').count(),2);
  await page.fill('[name=headline]','PostgreSQL specialist');
  await page.click('#stepForm [type=submit]');
  await page.waitForSelector('#kycFile');
  await page.reload();
  await page.setInputFiles('#kycFile',{name:'demo.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.4\nsynthetic browser fixture\n%%EOF')});
  await page.fill('[name=pan]','ABCDE1234F');
  await page.fill('[name=ifsc]','HDFC0001234');
  await page.fill('[name=bankAccount]','12345678901');
  await page.click('#stepForm [type=submit]');
  await page.click('#content a[href="#/availability"]');
  await page.click('#addSlot');
  await page.click('#slotForm [type=submit]');
  await page.waitForSelector('[data-rem]');
  await page.click('#content a[href="#/expert"]');
  await page.click('#stepBtn');
  await page.check('#introConsent');
  await page.click('#recordIntro');
  await page.waitForFunction(()=>document.querySelector('#introPreview')?.currentTime>1);
  await page.click('#recordIntro');
  await page.click('#submitIntro');
  await page.getByText(/application is under review/i).waitFor();
  console.log('Email signup, profile, document, availability and synthetic introduction passed');
  const admin = await open();
  await admin.getByRole('button',{name:/Morgan Hale/}).click();
  await admin.click('a[href="#/platform/experts"]');
  const row = admin.locator('tr').filter({hasText:'Test Panelist'});
  const approve = row.locator('[data-decision=approved]');
  assert(await approve.isDisabled());
  const saved = admin.waitForEvent('download');
  await row.locator('a[download]').click();
  const download = await saved;
  assert.equal(await download.failure(),null);
  await download.delete();
  await row.locator('[data-result=verified]').click();
  await admin.click('[data-yes]');
  await approve.click();
  await admin.click('[data-yes]');
  await row.getByText('Approved',{exact:true}).waitFor();
  await page.reload();
  await page.getByText(/application is approved/i).waitFor();
  assert.equal(await page.locator('#sidebar nav a').count(),2);
  assert.deepEqual(errors,[]);
  console.log('Separate administrator review, approval and applicant status passed');
} catch (err) {
  console.error(errors);
  for (const ctx of browser?.contexts() || []) for (const p of ctx.pages()) {
    console.error(p.url(),await p.locator('.toast, #signupError:not([hidden]), #introState, .error-card').allTextContents());
  }
  throw err;
} finally {
  await browser?.close();
  await stopTestServer();
}
