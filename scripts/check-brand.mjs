// Visual smoke check against the seeded development preview. No remote navigation.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
const { chromium } = createRequire(import.meta.url)('playwright');
const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:3010').origin;
assert.equal(new URL(origin).hostname,'127.0.0.1');
const browser = await chromium.launch();
const page = await browser.newPage({viewport:{width:1440,height:940}});
const errors = [];
page.on('pageerror',e=>errors.push(e.message));
page.on('response',r=>{if (r.status()>=400) errors.push([r.status(),r.url()]);});
await page.route('**/*',route=>route.request().url().startsWith(origin+'/') ? route.continue() : route.abort());
async function check(name) {
  const status = await page.evaluate(async()=>{
    await document.fonts.ready;
    const loaded = family => [...document.fonts].some(face =>
      face.family.replace(/["']/g,'') === family && face.status === 'loaded');
    const wordmark = document.querySelector('img[src*="senoryx-wordmark"]');
    await wordmark.decode();
    return [document.documentElement.scrollWidth-innerWidth,wordmark.naturalWidth,
      loaded('Archivo'),loaded('Martian Mono'),
      getComputedStyle(document.body).backgroundColor];
  });
  console.log(name,...status);
  if (process.env.SCREEN_DIR) await page.screenshot({path:path.join(process.env.SCREEN_DIR,'Senoryx-'+name+'.png')});
  assert.deepEqual(status,[0,1538,true,true,'rgb(10, 16, 34)']);
  assert.match(await page.title(),/Senoryx/);
}
try {
  await page.goto(origin);
  await page.waitForSelector('#loginBtn');
  await check('Sign-in');
  await page.setViewportSize({width:390,height:844});
  await check('Mobile');
  await page.click('a[href="#/apply-expert"]');
  await page.waitForSelector('#expertName');
  await check('Application');
  await page.click('a[href="#/login"]');
  await page.setViewportSize({width:1440,height:940});
  await page.click('#jumpToRoles');
  await page.getByRole('button',{name:/Isha Rao/}).click();
  await page.waitForSelector('#content[data-route="#/overview"]');
  await check('Overview');
  await page.click('#sidebar a[href="#/settings"]');
  await page.click('a[href="#/settings?tab=billing"]');
  await page.waitForSelector('#buyCredits');
  await check('Billing');
  await page.setViewportSize({width:390,height:844});
  await check('Mobile-billing');
  await page.setViewportSize({width:1440,height:940});
  await page.selectOption('#roleSelect','candidate');
  await page.click('#sidebar a[href="#/avatar-practice"]');
  await page.waitForSelector('canvas[data-ready="true"]',{timeout:45000});
  await check('Avatar');
  assert.deepEqual(errors,[]);
} finally {await browser.close();}
