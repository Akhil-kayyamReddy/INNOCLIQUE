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
  browser=await chromium.launch();
  const page=await open();
  await page.getByRole('button',{name:/Isha Rao/}).click();
  await page.click('#sidebar a[href="#/settings"]');
  await page.click('a[href="#/settings?tab=billing"]');
  const balance=()=>page.locator('.metric').filter({hasText:'Credits Remaining'}).locator('strong').innerText();
  await page.waitForSelector('#buyCredits');
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390);
  await page.setViewportSize({width:1366,height:900});
  await page.click('#buyCredits');
  const before=Number(await balance());
  await page.fill('#quantity','10');
  await page.fill('#coupon','LAUNCH10');
  await page.click('#purchaseForm button');
  await page.getByText('₹1,593.00',{exact:true}).waitFor();
  await page.click('#startCheckout');
  await page.waitForSelector('[data-outcome=paid]');
  await page.reload();
  await page.click('[data-outcome=paid]');
  await page.waitForSelector('#buyCredits');
  assert.equal(Number(await balance()),before+10);
  const saved=page.waitForEvent('download');
  await page.locator('a[download][href*="/billing/invoices/"]').first().click();
  const file=await saved;
  assert.equal(await file.failure(),null);
  assert.match(file.suggestedFilename(),/^TEST-.+\.txt$/);
  await file.delete();
  await page.click('[data-buy-plan=enterprise]');
  await page.click('#purchaseForm button');
  await page.click('#startCheckout');
  await page.click('[data-outcome=failed]');
  await page.waitForSelector('#buyCredits');
  assert.equal(Number(await balance()),before+10);
  await page.click('[data-buy-plan=enterprise]');
  await page.click('#purchaseForm button');
  await page.click('#startCheckout');
  await page.click('[data-outcome=paid]');
  await page.waitForSelector('#buyCredits');
  assert.equal(Number(await balance()),before+1510);
  console.log('Price, coupon, pending checkout reload, invoice download, payment failure and plan change passed');
  await page.selectOption('#roleSelect','platform_admin');
  await page.click('#sidebar a[href="#/platform/plans"]');
  const row=page.locator('tr').filter({hasText:'INV-2041'});
  for (const status of ['failed','processing','paid']) {
    await row.locator('[data-status="'+status+'"]').click();
    await page.click('[data-yes]');
  }
  await row.getByText('paid',{exact:true}).waitFor();
  await page.selectOption('#roleSelect','external_expert');
  await page.click('#sidebar a[href="#/earnings"]');
  await page.locator('.list-item').filter({hasText:'INV-2041'}).getByText(/Paid \(simulated\)/).waitFor();
  console.log('Platform payout failure, retry, simulated settlement and expert earnings passed');
  assert.deepEqual(errors,[]);
} catch(err) {
  console.error(errors);
  for (const context of browser?.contexts() || []) for (const page of context.pages()) {
    console.error(page.url(),await page.locator('.toast,.error-card,.modal-head').allTextContents());
  }
  throw err;
} finally {
  await browser?.close();
  await stopTestServer();
}
