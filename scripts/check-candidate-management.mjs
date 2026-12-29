// Browser walkthrough for the disposable local database only.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import path from 'node:path';
import { BASE, startTestServer, stopTestServer, userId, seedId, db } from '../test/helpers.js';
const { chromium } = createRequire(import.meta.url)('playwright');
for (const value of [process.env.DATABASE_URL, process.env.MIGRATION_DATABASE_URL]) {
  const url = new URL(value);
  assert.equal(url.hostname,'127.0.0.1');
  assert.equal(url.pathname,'/innoclique_test');
}
await startTestServer();
let browser;
try {
  await db().withSystem(async tx => {
    await tx.query(`INSERT INTO candidates(tenant_id,full_name,email,created_at)
      SELECT $1,'Test profile '||x,'test'||x||'@example.test',now()-interval '6 months'
      FROM generate_series(1,13) x`,[seedId('org-1')]);
    await tx.query(`INSERT INTO interviews(tenant_id,application_id,job_id,candidate_id,interview_mode,status,created_at)
      SELECT tenant_id,application_id,job_id,candidate_id,'ai_voice','cancelled',now()-interval '2 weeks'
      FROM interviews WHERE id=$1`,[seedId('int-1')]);
  });
  browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  const p = await browser.newPage({viewport:{width:1440,height:1060}});
  p.setDefaultTimeout(15000);
  const errors = [];
  p.on('pageerror', e=>{errors.push(e.message); console.error(e.message);});
  await p.route('**/*', r=>r.request().url().startsWith(BASE+'/') ? r.continue() : r.abort());
  const capture = async (selector, name) => {
    if (process.env.SCREEN_DIR) await p.locator(selector).screenshot({path:path.join(process.env.SCREEN_DIR,'Candidates-'+name+'.png')});
  };
  const login = await p.request.post(BASE+'/api/auth/dev-login',{data:{userId:await userId('Jordan Lee')}});
  assert.equal(login.status(),200);
  await p.goto(BASE+'/#/candidates');
  await p.waitForSelector('#candRows [data-edit]');
  assert.equal(await p.locator('#candRows [data-edit]').count(),10);
  await p.click('#candNext');
  await p.waitForFunction(()=>document.querySelector('#candRange').textContent.startsWith('11–'));
  await p.locator('#candRows [data-edit]').first().click();
  await p.fill('#editLocation','Jaipur');
  await p.click('#editCandidate [type=submit]');
  await p.waitForSelector('#modalBackdrop.open',{state:'hidden'});
  await p.waitForFunction(()=>document.querySelector('#candRange').textContent.startsWith('11–'));
  await p.locator('#candRows [data-edit]').first().click();
  assert.equal(await p.inputValue('#editLocation'),'Jaipur');
  await p.click('[data-cancel]');
  await p.selectOption('#candSize','5');
  await p.waitForFunction(()=>document.querySelectorAll('#candRows [data-edit]').length===5);
  await p.selectOption('#candSize','25');
  await p.waitForFunction(()=>document.querySelectorAll('#candRows [data-edit]').length>10);
  await p.fill('#candSearch','Product Designer');
  const row = p.locator('[data-candidate="'+seedId('cand-1')+'"]');
  await p.waitForFunction(()=>document.querySelectorAll('#candRows [data-edit]').length<10);
  await row.locator('[data-history]').click();
  await p.waitForSelector('.directory-rounds');
  assert.equal(await p.locator('.directory-rounds article').count(),2);
  assert.match(await p.textContent('.directory-rounds'), /Cancelled/);
  await capture('#modalBox','History');
  await p.click('[data-close-modal]');
  await row.locator('[data-edit]').click();
  await p.fill('#editEmail','aarav.k@example.in');
  await p.check('#confirmContact');
  await p.click('#editCandidate [type=submit]');
  await p.waitForSelector('#editError:not(:empty)');
  assert.match(await p.textContent('#editError'),/already exists/);
  await p.click('[data-cancel]');
  await row.locator('[data-edit]').click();
  assert.equal(await p.inputValue('#editEmail'),'maya.chen@example.in');
  await capture('#modalBox','Edit');
  await p.fill('#editName','Maya Chen Liu');
  await p.fill('#editExperience','0');
  await p.click('#editCandidate [type=submit]');
  await row.getByText('Maya Chen Liu',{exact:true}).waitFor();
  await row.getByText('Bengaluru · 0 yrs',{exact:true}).waitFor();
  assert.equal(await p.inputValue('#candSearch'),'Product Designer');
  await p.waitForSelector('#toast.show',{state:'hidden'});
  await capture('#candidateDirectory','List');
  await p.setViewportSize({width:390,height:1320});
  await capture('#candidateDirectory','Mobile');
  assert.equal(await p.locator('#candidateDirectory').evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
  await row.locator('[data-sched-cand]').click();
  await p.waitForSelector('#modalBackdrop.open');
  assert.match(await p.textContent('#modalBox'),/Maya Chen Liu/);
  assert.deepEqual(errors,[]);
  console.log('PASS candidate paging, editing, duplicates, history, search, mobile width and scheduling');
} finally {
  await browser?.close();
  await stopTestServer();
}
