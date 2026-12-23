// Runs only on the resettable, seeded loopback test database.
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import path from 'node:path';
import {BASE,startTestServer,stopTestServer,seedId} from '../test/helpers.js';
const {chromium}=createRequire(import.meta.url)('playwright');
for(const value of [process.env.DATABASE_URL,process.env.MIGRATION_DATABASE_URL]) {
  const target=new URL(value);
  assert.equal(target.hostname,'127.0.0.1');
  assert.equal(target.pathname,'/innoclique_test');
}
await startTestServer();
let browser;
try {
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  const errors=[];
  async function login(name) {
    const p=await browser.newPage({viewport:{width:1440,height:980}});
    p.on('pageerror',e=>errors.push(e.message));
    p.on('response',r=>{if(r.status()>=400) errors.push([r.status(),r.url()]);});
    await p.route('**/*',r=>r.request().url().startsWith(BASE+'/')?r.continue():r.abort());
    await p.goto(BASE);
    await p.getByRole('button',{name:new RegExp(name)}).click();
    await p.waitForSelector('#content[data-route]');
    return p;
  }
  async function capture(p,name) {
    await p.evaluate(()=>document.fonts.ready);
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),name+' overflow');
    assert.ok(await p.locator('#modalBox').evaluate(el=>el.scrollWidth<=el.clientWidth),name+' dialog overflow');
    if(process.env.SCREEN_DIR) await p.screenshot({path:path.join(process.env.SCREEN_DIR,'Calendar-'+name+'.png')});
  }
  const admin=await login('Isha Rao');
  admin.setDefaultTimeout(6500);
  await admin.click('#sidebar a[href="#/settings"]');
  await admin.getByText('Trust Center',{exact:true}).click();
  await admin.click('.org-defaults summary');
  await admin.check('[name=autoSlotSelection]');
  await admin.click('#compForm [type=submit]');
  await admin.waitForFunction(()=>document.querySelector('[name=autoSlotSelection]')?.defaultChecked);
  const recruiter=await login('Jordan Lee');
  recruiter.setDefaultTimeout(6500);
  await recruiter.goto(BASE+'/#/interviews');
  await recruiter.click('#openSchedule');
  await recruiter.selectOption('#schedForm [name=candidateId]',seedId('cand-5'));
  await recruiter.selectOption('#roundSel',seedId('job-2-r2'));
  await recruiter.click('#earliest');
  await recruiter.locator('#slotInfo').getByText(/Avery/).waitFor();
  assert.equal(await recruiter.inputValue('[name=interviewerUserId]'),seedId('u-avery'));
  await recruiter.click('#slotSearch');
  await recruiter.waitForSelector('#slotList select');
  await recruiter.selectOption('#slotList select','0');
  await capture(recruiter,'Booking');
  await recruiter.setViewportSize({width:390,height:844});
  await capture(recruiter,'Mobile');
  await recruiter.selectOption('#scheduleChoice','invite');
  await recruiter.selectOption('[name=interviewerUserId]','');
  await recruiter.click('#schedForm [type=submit]');
  await recruiter.waitForSelector('#joinUrl');
  const url=await recruiter.inputValue('#joinUrl');
  assert.equal(new URL(url).origin,BASE);
  const guest=await browser.newPage({viewport:{width:390,height:844}});
  guest.setDefaultTimeout(6500);
  guest.on('pageerror',e=>errors.push(e.message));
  await guest.route('**/*',r=>r.request().url().startsWith(BASE+'/')?r.continue():r.abort());
  await guest.goto(url);
  await guest.waitForSelector('#chooseTime select');
  assert.equal(await guest.locator('#chooseTime').getByText(/Avery/).count(),0);
  await capture(guest,'Choose');
  await guest.click('#chooseTime [type=submit]');
  await guest.waitForSelector('#chooseTime',{state:'hidden'});
  await guest.getByRole('row').filter({hasText:'Product Designer'}).filter({hasText:'Avery Brooks'}).getByText('Join Room',{exact:true}).waitFor();
  await recruiter.reload();
  await recruiter.getByRole('row').filter({hasText:'Priya Nair'}).filter({hasText:'Avery Brooks'}).first().waitFor();
  assert.deepEqual(errors,[]);
  console.log('Trust Center, automatic assignment, opening search, candidate scheduling and mobile confirmation passed.');
} finally {
  await browser?.close();
  await stopTestServer();
}
