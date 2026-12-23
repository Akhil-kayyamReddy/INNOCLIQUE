// This check resets and seeds only the disposable loopback test database.
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import path from 'node:path';
import {BASE,startTestServer,stopTestServer,runWorker} from '../test/helpers.js';
const {chromium}=createRequire(import.meta.url)('playwright');
for (const url of [process.env.DATABASE_URL,process.env.MIGRATION_DATABASE_URL]) {
  const target=new URL(url);
  assert.equal(target.hostname,'127.0.0.1');
  assert.equal(target.pathname,'/innoclique_test');
}

await startTestServer();
let browser;
try {
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  const page=await browser.newPage({viewport:{width:1440,height:960}});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('response',r=>{if(r.status()>=400) errors.push([r.status(),r.url()]);});
  await page.route('**/*',r=>r.request().url().startsWith(BASE+'/')?r.continue():r.abort());
  async function capture(name){
    await page.evaluate(()=>document.fonts.ready);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),name+' overflow');
    if(process.env.SCREEN_DIR) await page.screenshot({path:path.join(process.env.SCREEN_DIR,'AI-'+name+'.png')});
  }
  await page.goto(BASE);
  await page.getByRole('button',{name:/Nila Patel/}).click();
  await page.locator('a[href="#/ai-workspace"]').click();
  await page.getByText('Usage by provider').waitFor();
  await capture('Usage');
  await page.getByText('Voice library',{exact:true}).click();
  const rhea=page.getByRole('radio',{name:/Rhea/});
  await rhea.check();
  await page.fill('#voiceRate','1.25');
  await page.click('#voiceSettings [type=submit]');
  await page.getByText('Voice and rates saved').waitFor();
  await page.reload();
  await page.waitForSelector('#voiceSettings');
  assert.equal(await rhea.isChecked(),true);
  assert.equal(await page.inputValue('#voiceRate'),'1.25');
  await page.getByText('Keys & webhooks',{exact:true}).click();
  await page.click('#modelKey [type=submit]');
  await page.waitForSelector('#removeKey');
  await page.click('#destination [type=submit]');
  await page.waitForSelector('#signingKey');
  assert.match(await page.inputValue('#signingKey'),/^whsec_/);
  await page.click('#modalBox [data-close-modal]');
  await page.waitForSelector('[data-hook=test]');
  assert.equal(await page.inputValue('#signingKey'),'');
  await page.click('[data-hook=test]');
  await page.getByText('ai.call.test',{exact:true}).waitFor();
  await runWorker();
  await page.click('#refreshCalls');
  await page.getByText('delivered',{exact:true}).waitFor();
  await capture('Connections');
  await page.setViewportSize({width:390,height:844});
  await capture('Mobile');
  await page.click('[data-hook=disable]');
  await page.click('[data-yes]');
  await page.waitForSelector('[data-hook=enable]');
  await page.click('#removeKey');
  await page.click('[data-yes]');
  await page.waitForSelector('#removeKey',{state:'detached'});
  assert.deepEqual(errors,[]);
  console.log('AI Operator usage, voice settings, sample key, simulated webhook and mobile controls passed.');
} finally {
  await browser?.close();
  await stopTestServer();
}
