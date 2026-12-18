// Browser regression checks for the seeded development instance. No production login.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
const origin = new URL(process.env.PREVIEW_ORIGIN || 'http://127.0.0.1:3010').origin;
assert.equal(new URL(origin).hostname,'127.0.0.1');
const browser = await chromium.launch();
const page = await browser.newPage({viewport:{width:1440,height:980}});
page.setDefaultTimeout(20000);
const errors = [];
let checks = 0, tabs = 0;
page.on('pageerror', e => errors.push([page.url(),e.message]));
page.on('response', r => { if(r.status() >= 400) errors.push([page.url(), r.status(), r.url()]); });
await page.route('**/*', r => r.request().url().startsWith(origin+'/') ? r.continue() : r.abort());
const loaded = async (hash,role) => {
  await page.waitForFunction(({hash,role}) => location.hash === hash &&
    document.querySelector('#roleSelect')?.value === role &&
    !document.querySelector('#appShell').inert && document.querySelector('#content')?.innerText.trim() &&
    (document.querySelector('#content').dataset.route === hash || document.querySelector('#retryBtn')), {hash,role});
  const error = page.locator('#content .error-card, #content #retryBtn');
  if (await error.count()) errors.push([role,hash,await page.locator('#content').innerText()]);
};
const select = async (role,home) => {
  await page.selectOption('#roleSelect',role);
  await loaded(home,role);
  const me = await (await page.request.get(origin+'/api/auth/me')).json();
  assert.equal(me.role,role);
};
const homes = {recruiter:'#/overview',org_admin:'#/overview',candidate:'#/interviews',
  internal_interviewer:'#/interviews',external_expert:'#/interviews',ai_operator:'#/ai-interviews',platform_admin:'#/overview'};
try {
  await page.goto(origin);
  await page.getByRole('button',{name:/Jordan Lee/}).click();
  await loaded(homes.recruiter,'recruiter');
  assert.deepEqual(await page.locator('#roleSelect optgroup').evaluateAll(groups =>
    groups.map(group => [group.label, [...group.children].map(option => option.value)])), [
    ['Administration', ['platform_admin','org_admin']],
    ['Hiring & interviews', ['recruiter','internal_interviewer','external_expert','candidate']],
    ['AI workspace', ['ai_operator']]
  ]);
  assert.equal(await page.inputValue('#roleSelect'),'recruiter');
  for (const [role,home] of Object.entries(homes)) {
    if(role !== 'recruiter') await select(role,home);
    const links = await page.locator('#sidebar nav a').evaluateAll(as=>as.map(a=>a.getAttribute('href')));
    assert.ok(links.includes(home));
    for(const href of links) {
      await page.locator('#sidebar nav a[href="'+href+'"]').click();
      await loaded(href,role);
      checks++;
      const sub = await page.locator('#content .tabs a').evaluateAll(as=>as.map(a=>a.getAttribute('href')));
      for (const tab of new Set(sub)) {
        if (!tab?.startsWith(href+'?')) continue;
        await page.locator('#content .tabs a[href="'+tab+'"]').first().click();
        await loaded(tab,role);
        tabs++;
      }
    }
    console.log(role, links.length,'sections',tabs,'tabs so far',JSON.stringify(errors));
    await page.reload();
    await page.waitForSelector('#roleSelect');
    assert.equal(await page.inputValue('#roleSelect'),role);
  }
  await select('candidate',homes.candidate);
  await page.click('#sidebar a[href="#/avatar-practice"]');
  await loaded('#/avatar-practice','candidate');
  await page.waitForSelector('canvas[data-ready="true"]',{timeout:20000});
  if (process.env.SCREENSHOT) await page.screenshot({path:process.env.SCREENSHOT});
  await page.fill('#practiceText','First practice answer');
  await page.click('#practiceNext');
  assert.equal(await page.inputValue('#practiceText'),'');
  await page.click('#practicePrev');
  assert.equal(await page.inputValue('#practiceText'),'First practice answer');
  await page.click('#playPrompt');
  await page.getByRole('button',{name:'Replay question'}).waitFor({timeout:22000});
  await page.setViewportSize({width:390,height:844});
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'mobile overflow');
  await page.setViewportSize({width:1440,height:980});
  const rohan = page.locator('#previewPerson option').filter({hasText:'Rohan Verma'});
  const id = await rohan.getAttribute('value');
  await page.selectOption('#previewPerson',id);
  await page.locator('.sidebar-foot').getByText('Rohan Verma').waitFor();
  await loaded(homes.candidate,'candidate');
  await page.getByText('AI Avatar',{exact:true}).first().waitFor();
  const candidate = await (await page.request.get(origin+'/api/auth/me')).json();
  assert.equal(candidate.user.id,id);
  assert.equal((await page.request.get(origin+'/api/platform/orgs')).status(),403);
  await select('recruiter',homes.recruiter);
  await page.selectOption('#previewPerson',await page.locator('#previewPerson option').filter({hasText:'Priya Shah'}).getAttribute('value'));
  await page.locator('.sidebar-foot').getByText('Priya Shah').waitFor();
  console.log({checks,tabs,errors});
  assert.deepEqual(errors,[]);
} catch (error) {
  console.error(page.url(),(await page.locator('body').innerText()).slice(0,850),errors);
  throw error;
} finally { await browser.close(); }
