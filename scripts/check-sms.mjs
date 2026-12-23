// UI regression test for the local simulation. No candidate records or settings change.
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import path from 'node:path';
const {chromium}=createRequire(import.meta.url)('playwright');
const base=new URL(process.env.PREVIEW_ORIGIN||'http://127.0.0.1:3010').origin;
assert.equal(new URL(base).hostname,'127.0.0.1');
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
try {
  const page=await browser.newPage({viewport:{width:1440,height:960}});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('response',r=>{if(r.status()>=400) errors.push([r.status(),r.url()]);});
  await page.route('**/*',r=>r.request().url().startsWith(base+'/')?r.continue():r.abort());
  async function capture(name) {
    await page.evaluate(()=>document.fonts.ready);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),name+' overflow');
    if(process.env.SCREEN_DIR) await page.screenshot({path:path.join(process.env.SCREEN_DIR,'SMS-'+name+'.png')});
  }
  await page.goto(base);
  const me=await (await page.request.get(base+'/api/auth/me')).json();
  assert.ok(me.features.devLogin && me.features.smsAssistant);
  await page.getByRole('button',{name:/Isha Rao/}).click();
  await page.locator('a[href="#/alerts"]').first().click();
  await page.getByText('Notification Rules',{exact:true}).click();
  await page.waitForSelector('[data-ch=smsAssistant]');
  await capture('Rules');
  await page.locator('.tabs').getByText('SMS replies',{exact:true}).click();
  await page.waitForSelector('#smsPreview');
  await page.fill('#candidateSms','Could we reschedule the interview?');
  await page.click('#smsPreview [type=submit]');
  await page.getByText(/Recruiter task preview/).waitFor();
  await capture('Conversation');
  await page.click('[data-example="YES"]');
  await page.getByText(/recorded your confirmation/).waitFor();
  await page.click('[data-example="STOP"]');
  await page.getByText(/Carrier handles STOP/).waitFor();
  await page.setViewportSize({width:390,height:844});
  await page.click('[data-example="What time is it?"]');
  await page.getByText(/Your interview is scheduled/).waitFor();
  await capture('Mobile');
  assert.deepEqual(errors,[]);
  console.log('Rules and simulation passed on desktop and mobile. No messages sent.');
} finally { await browser.close(); }
