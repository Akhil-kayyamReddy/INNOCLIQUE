// Runs only on the resettable local test DB. No external sites or CRM calls.
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import path from 'node:path';
import {BASE,startTestServer,stopTestServer} from '../test/helpers.js';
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
  async function page(width){
    const p=await browser.newPage({viewport:{width,height:980},timezoneId:'Asia/Kolkata'});
    p.setDefaultTimeout(9000);
    p.on('pageerror',e=>{console.error(e.message);errors.push(e.message);});
    p.on('response',r=>{if(r.status()>=400) errors.push([r.status(),r.url()]);});
    await p.route('**/*',r=>r.request().url().startsWith(BASE+'/')?r.continue():r.abort());
    return p;
  }
  async function capture(p,name){
    await p.evaluate(()=>document.fonts.ready);
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),name+' overflow');
    if(process.env.SCREEN_DIR) await p.screenshot({path:path.join(process.env.SCREEN_DIR,'Public-'+name+'.png')});
  }
  const staff=await page(1440);
  await staff.goto(BASE);
  await staff.getByRole('button',{name:/Morgan Hale/}).click();
  await staff.locator('a[href="#/platform/plans"]').first().click();
  const launch=staff.locator('[data-plan]').filter({hasText:'Launch'}).first();
  await launch.locator('[name=published]').check();
  const saved=staff.waitForResponse(r=>r.request().method()==='PATCH' && r.url().includes('/platform/plans/'));
  await launch.locator('[data-save-plan]').click();
  assert.equal((await saved).status(),200);
  await staff.locator('a[href="#/platform/inquiries"]').first().click();
  const future=new Date((Math.floor(Date.now()/1800000)+120)*1800000);
  await staff.fill('#addSlot input',new Date(future.getTime()+330*60000).toISOString().slice(0,16));
  await staff.click('#addSlot button');
  await staff.waitForSelector('[data-withdraw]');

  const visitor=await page(390);
  await visitor.goto(BASE+'/interviews/');
  await visitor.waitForSelector('#plans [data-plan]');
  await visitor.getByRole('button',{name:'AI avatar'}).click();
  assert.match(await visitor.textContent('#round'),/Avatar/);
  await visitor.getByRole('button',{name:'Human 1:1'}).click();
  assert.match(await visitor.textContent('#round'),/Live video/);
  await visitor.click('#plans [data-plan]');
  assert.equal(await visitor.inputValue('[name=cost]'),'75000');
  assert.equal(await visitor.textContent('#net'),'-₹5,000');
  await visitor.fill('[name=count]','200');
  assert.equal(await visitor.textContent('#net'),'₹65,000');
  await visitor.click('#guides details:first-child summary');
  await visitor.click('#faq details:first-child summary');
  await visitor.click('header [data-purpose=demo]');
  await visitor.selectOption('[name=slotId]',{index:1});
  await visitor.fill('[name=name]','Asha Roy');
  await visitor.fill('[name=company]','Example Studio');
  await visitor.fill('[name=email]','asha@example.org');
  await visitor.fill('[name=message]','Can we see a structured first round?');
  await visitor.check('[name=consent]');
  await capture(visitor,'Reservation');
  await visitor.click('#inquiry button');
  await visitor.getByText(/Reserved for/).waitFor();
  await visitor.click('#pricing [data-purpose=contact]');
  assert.equal(await visitor.locator('[name=slotId] option').count(),1);
  assert.ok(await visitor.isHidden('#when'));
  await visitor.fill('[name=name]','Mira Nair');
  await visitor.fill('[name=company]','Sample Labs');
  await visitor.fill('[name=email]','mira@example.org');
  await visitor.fill('[name=message]','Could you explain credits for avatar interviews?');
  await visitor.check('[name=consent]');
  await visitor.click('#inquiry button');
  await visitor.getByText(/Request received/).waitFor();
  await staff.click('#inboxRefresh');
  await staff.click('[data-action=confirmed]');
  await staff.locator('.sales-entry .badge').filter({hasText:'Confirmed'}).waitFor();
  await capture(staff,'Inbox');
  await staff.locator('[data-action=closed]').last().click();
  await staff.click('[data-yes]');
  await staff.waitForSelector('[data-withdraw]');
  await staff.click('[data-withdraw]');
  await staff.click('[data-yes]');
  await staff.waitForSelector('[data-withdraw]',{state:'detached'});
  assert.deepEqual(errors,[]);
  console.log('Plan publication, pricing, calculator, tour, contact, demo booking, confirmation, release and withdrawal passed.');
} finally {
  await browser?.close();
  await stopTestServer();
}
