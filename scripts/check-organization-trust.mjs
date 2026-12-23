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
    if(process.env.SCREEN_DIR) await p.screenshot({path:path.join(process.env.SCREEN_DIR,'Trust-'+name+'.png')});
  }
  const admin=await login('Isha Rao');
  await admin.click('#sidebar a[href="#/settings"]');
  await admin.getByText('Organization Profile',{exact:true}).click();
  await admin.fill('#org-name','Northstar Research');
  await admin.fill('#org-website','https://northstar.example');
  await admin.fill('#org-about','Our Bengaluru team builds tools for researchers.');
  await admin.locator('#orgPreview').getByText('Northstar Research').waitFor();
  await capture(admin,'Profile');
  await admin.click('#orgProfile [type=submit]');
  await admin.waitForFunction(()=>document.querySelector('#org-name')?.defaultValue==='Northstar Research');
  await admin.getByText('Trust Center',{exact:true}).click();
  await admin.fill('#org-privacyEmail','privacy@northstar.example');
  await admin.fill('#org-privacyUrl','https://northstar.example/privacy');
  await admin.fill('#org-notice','Our hiring team reviews your responses. Contact us to ask about your interview data.');
  await admin.uncheck('[name=requireAntiSpoof]');
  await admin.click('#compForm [type=submit]');
  await admin.waitForFunction(()=>document.querySelector('#org-notice')?.defaultValue.startsWith('Our hiring team'));
  await capture(admin,'Center');
  await admin.setViewportSize({width:390,height:844});
  await capture(admin,'Mobile');
  await admin.goto(BASE+'/#/settings?tab=compliance');
  await admin.waitForSelector('#privacyQueue');
  assert.equal(await admin.isChecked('[name=requireAntiSpoof]'),false);
  const recruiter=await login('Jordan Lee');
  await recruiter.click('#sidebar a[href="#/organization"]');
  await recruiter.locator('.org-notice').getByText('Northstar Research').waitFor();
  assert.equal(await recruiter.locator('#orgProfile,#compForm').count(),0);
  assert.doesNotMatch(await recruiter.locator('#content').textContent(),/billing@|27ABCDE/);
  const candidate=await login('Maya Chen');
  await candidate.goto(BASE+'/#/profile');
  await candidate.locator('#privacy a[href="mailto:privacy@northstar.example"]').waitFor();
  await candidate.goto(BASE+'/#/room/'+seedId('int-1'));
  await candidate.locator('.org-notice a[href="https://northstar.example/privacy"]').waitFor();
  await candidate.getByText(/Our hiring team reviews/).waitFor();
  assert.equal(await candidate.locator('[data-consent]:checked').count(),0);
  await capture(candidate,'Lobby');
  assert.deepEqual(errors,[]);
  console.log('Profile, Trust Center, mobile, recruiter visibility, candidate privacy and lobby passed.');
} finally {
  await browser?.close();
  await stopTestServer();
}
