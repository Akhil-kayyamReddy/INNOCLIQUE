// Run only against the disposable loopback innoclique_test DB, with Playwright installed.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import path from 'node:path';
import { BASE, startTestServer, stopTestServer, seedId, runWorker, db } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)('playwright');
for (const url of [process.env.DATABASE_URL,process.env.MIGRATION_DATABASE_URL]) {
  const target = new URL(url);
  assert.equal(target.hostname,'127.0.0.1');
  assert.equal(target.pathname,'/innoclique_test');
}
await startTestServer();
let browser;
try {
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  const candidate=await browser.newPage({viewport:{width:390,height:844}});
  const admin=await browser.newPage({viewport:{width:1440,height:960}});
  const errors=[];
  for (const page of [candidate,admin]) {
    page.on('pageerror',e=>errors.push(e.message));
    page.on('response',r=>{if(r.status()>=400) errors.push([r.status(),r.url()]);});
    await page.route('**/*',r=>r.request().url().startsWith(BASE+'/')?r.continue():r.abort());
    await page.goto(BASE);
  }
  async function capture(page,name) {
    await page.evaluate(()=>document.fonts.ready);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),name+' overflow');
    if(process.env.SCREEN_DIR) await page.screenshot({path:path.join(process.env.SCREEN_DIR,'IVR-'+name+'.png')});
  }
  await candidate.getByRole('button',{name:/Maya Chen/}).click();
  await candidate.waitForSelector('#content[data-route="#/interviews"]');
  await candidate.goto(BASE+'/#/profile');
  await candidate.click('#voicePreference');
  await candidate.waitForSelector('#voicePreference[aria-pressed=true]');
  await candidate.locator('#voicePreference').evaluate(el=>el.scrollIntoView({block:'center'}));
  await capture(candidate,'Candidate');
  await admin.getByRole('button',{name:/Isha Rao/}).click();
  await admin.waitForSelector('#content[data-route="#/overview"]');
  await admin.goto(BASE+'/#/alerts?tab=rules');
  for(const key of ['ivr','escalate']) {
    await admin.click('[data-ch='+key+']');
    await admin.waitForSelector('[data-ch='+key+'][aria-checked=true]');
  }
  await capture(admin,'Rules');

  const {enqueueJob}=await import('../src/services/events.js');
  await db().withSystem(async tx=>{
    const start=await tx.val(`UPDATE interviews SET scheduled_start_at=date_trunc('second',now())+interval '59 minutes',
      scheduled_end_at=date_trunc('second',now())+interval '119 minutes' WHERE id=$1 RETURNING scheduled_start_at`,[seedId('int-1')]);
    await enqueueJob(tx,{tenantId:seedId('org-1'),jobType:'interview_reminder_1h',
      payload:{interviewId:seedId('int-1'),startAt:start.toISOString()}});
  });
  await runWorker();
  await admin.goto(BASE+'/#/alerts?tab=log');
  await admin.waitForSelector('[data-simulate]');
  await capture(admin,'Delivery');
  await admin.click('[data-outcome=callback]');
  await admin.locator('[data-outcome=callback]').waitFor({state:'detached'});
  await admin.getByText('callback',{exact:true}).first().waitFor();
  await admin.goto(BASE+'/#/queue');
  await admin.getByText('Candidate requested a callback',{exact:true}).first().waitFor();
  await capture(admin,'Queue');
  await candidate.click('#voicePreference');
  await candidate.waitForSelector('#voicePreference[aria-pressed=false]');
  assert.deepEqual(errors,[]);
  console.log('Mobile opt-in and withdrawal, admin rules, simulated callback and recruiter queue passed.');
} finally {
  await browser?.close();
  await stopTestServer();
}
