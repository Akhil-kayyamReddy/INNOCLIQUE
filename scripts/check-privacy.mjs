// Destructive test for a freshly seeded loopback innoclique_test database only.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
const {chromium}=createRequire(import.meta.url)('playwright');
assert.equal(process.env.NODE_ENV,'test');
const target=new URL(process.env.DATABASE_URL);
assert.equal(target.hostname,'127.0.0.1');
assert.equal(target.pathname,'/innoclique_test');
Object.assign(process.env,{ DEV_LOGIN:'true',DEV_SHOW_OTP:'true',WORKER_INLINE:'false',
  SES_FROM_EMAIL:'',TWILIO_ACCOUNT_SID:'',S3_BUCKET:'',REALTIME_BUS:'memory',LOCAL_STORAGE_DIR:'storage-test' });
const {createApp}=await import('../src/server.js');
const {pool}=await import('../src/db.js');
const {tick}=await import('../src/worker.js');
const server=createApp().listen(0,'127.0.0.1');
await new Promise(resolve=>server.once('listening',resolve));
const base='http://127.0.0.1:'+server.address().port;
let browser;
try {
  browser=await chromium.launch();
  const c=await browser.newPage({viewport:{width:390,height:844}});
  const a=await browser.newPage({viewport:{width:1440,height:960}});
  const errors=[];
  for (const page of [c,a]) {
    page.on('pageerror',e=>errors.push(e.message));
    page.on('response',r=>{if(r.status()>=400) errors.push([r.status(),r.url()]);});
    await page.route('**/*',r=>r.request().url().startsWith(base+'/')?r.continue():r.abort());
    await page.goto(base);
  }
  async function capture(page,name) {
    await page.evaluate(()=>document.fonts.ready);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),name+' overflow');
    if (process.env.SCREEN_DIR) await page.screenshot({path:path.join(process.env.SCREEN_DIR,'Privacy-'+name+'.png')});
  }
  await c.getByRole('button',{name:/Maya Chen/}).click();
  await c.waitForSelector('#content[data-route="#/interviews"]');
  await c.goto(base+'/#/profile');
  await c.waitForSelector('#requestErasure');
  await c.locator('#privacy').evaluate(el=>{el.scrollIntoView();window.scrollBy(0,-76);});
  await capture(c,'Candidate');
  const submit=async()=>{
    await c.click('#requestErasure');
    await c.click('#privacyCode');
    await c.getByText(/Dev code [0-9]{6}/).waitFor();
    const code=(await c.textContent('#codeState')).match(/Dev code (\d{6})/)[1];
    await c.fill('#eraseOtp',code);
    await c.check('#eraseRequest [name=consent]');
    await c.click('#submitErasure');
    await c.waitForSelector('[data-withdraw]');
  };
  await submit();
  await c.click('[data-withdraw]');
  await c.click('#modalBox [data-yes]');
  await c.waitForSelector('#requestErasure');
  await submit();
  console.log('Candidate submitted, withdrew and resubmitted by OTP');
  await a.getByRole('button',{name:/Isha Rao/}).click();
  await a.waitForSelector('#content[data-route="#/overview"]');
  await a.goto(base+'/#/settings?tab=compliance');
  await a.waitForSelector('[data-review]');
  await capture(a,'Admin');
  await a.fill('#resumeDays','28');
  await a.click('#compForm [type=submit]');
  await a.click('#modalBox [data-yes]');
  await a.waitForFunction(()=>document.querySelector('#resumeDays')?.defaultValue==='28');
  await a.click('[data-review]');
  await a.selectOption('#decision','approve');
  await a.locator('#eraseConfirm').focus();
  await capture(a,'Review');
  const phrase=await a.getAttribute('#eraseConfirm','pattern');
  await a.fill('#eraseConfirm',phrase);
  const decision=a.waitForResponse(r=>r.request().method()==='POST'&&r.url().includes('/settings/privacy/'));
  await a.click('#saveDecision');
  const response=await decision;
  assert.equal(response.status(),200,await response.text());
  await tick();
  await a.reload();
  await a.locator('#privacyQueue').getByText('Erased',{exact:true}).waitFor();
  await a.locator('.privacy-request').filter({hasText:'Erased'}).getByRole('button',{name:'History'}).click();
  await a.locator('#modalBox').getByText(/Application data and managed files removed/).waitFor();
  assert.doesNotMatch(await a.locator('#modalBox').innerText(), /Maya Chen|maya.chen@/);
  assert.equal((await c.request.get(base+'/api/me/profile')).status(),401);
  assert.deepEqual(errors,[]);
  console.log('Admin updated retention, reviewed data and approved. Candidate access revoked.');
} finally {
  await browser?.close();
  server.closeAllConnections();
  server.close();
  await pool.end();
}
