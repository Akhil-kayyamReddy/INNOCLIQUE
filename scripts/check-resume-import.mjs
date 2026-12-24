// Runs only on the resettable, seeded loopback test database.
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import path from 'node:path';
import {makePdf,makeDocx} from '../test/fixtures.js';
import {scanFixture} from '../test/scan-fixtures.js';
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
    if(process.env.SCREEN_DIR) await p.screenshot({path:path.join(process.env.SCREEN_DIR,'Resume-'+name+'.png')});
  }
  const p=await login('Jordan Lee');
  p.setDefaultTimeout(9000);
  await p.goto(BASE+'/#/jobs/'+seedId('job-1'));
  await p.click('#bulkResumes');
  const upload = (name,buffer)=>({name,buffer,mimeType:'application/octet-stream'});
  await p.setInputFiles('#resumeFiles',[
    upload('Mira Nair.pdf',makePdf(['Mira Nair','mira@example.org','6 years Node.js, TypeScript, React and PostgreSQL'])),
    upload('Maya Chen.docx',makeDocx(['Maya Chen','maya.chen@example.in','3 years React and AWS'])),
    upload('Nia Ray.txt',Buffer.from('Nia Ray\n4 years React and AWS'))
  ]);
  const rows=p.locator('.resume-entry');
  await p.waitForSelector('#resumeFiles:enabled');
  assert.equal(await rows.count(),3);
  assert.equal(await rows.nth(0).locator('[data-name]').inputValue(),'Mira Nair');
  assert.equal(await rows.nth(1).locator('[data-person]').inputValue(),'');
  await p.selectOption('#acquisitionSource','job_board');
  await capture(p,'Review');
  const email=rows.nth(2).locator('[data-email]');
  await email.fill('mira@example.org');
  assert.equal(await p.isDisabled('#startBatch'),true);
  await email.fill('nia@example.org');
  await email.blur();
  await p.waitForSelector('#startBatch:enabled');
  await rows.nth(1).locator('[data-person]').selectOption(seedId('cand-1'));
  await p.setViewportSize({width:390,height:844});
  await p.locator('#modalBox').evaluate(el=>el.scrollTop=0);
  await capture(p,'Mobile');
  await p.click('#startBatch');
  await p.getByText('3 imported',{exact:true}).waitFor();
  assert.equal(await p.locator('.resume-done').count(),3);
  assert.equal(await p.isDisabled('#startBatch'),true);
  await p.setViewportSize({width:1440,height:980});
  await capture(p,'Saved');
  await p.click('[data-close-modal]');
  for (const name of ['Mira Nair','Maya Chen','Nia Ray']) await p.locator('#content').getByText(name,{exact:true}).first().waitFor();
  // Correcting a missing address to an existing one must prompt for a
  // deliberate selection before changing that person's primary document.
  await p.click('#bulkResumes');
  await p.setInputFiles('#resumeFiles',[
    upload('Updated.txt',Buffer.from('Mira Nair\nReact and PostgreSQL')),
    upload('Blank.txt',Buffer.alloc(0))
  ]);
  await p.waitForSelector('#resumeFiles:enabled');
  await rows.first().locator('[data-email]').fill('mira@example.org');
  await p.click('#startBatch');
  await rows.first().getByText(/belongs to Mira Nair/).waitFor();
  assert.equal(await p.locator('.resume-done').count(),0);
  await rows.first().locator('[data-person]').selectOption({label:'Mira Nair · mira@example.org'});
  await rows.first().getByText(/Replaces the primary/).waitFor();
  await p.click('#startBatch');
  await p.getByText('1 imported · 1 skipped',{exact:true}).waitFor();
  await rows.first().getByText('Résumé updated · Mira Nair').waitFor();
  await p.click('[data-close-modal]');
  await p.click('#bulkResumes');
  const scan=scanFixture(['Rita Shah','rita.demo@example.org','6 years building React and TypeScript applications','Maintained PostgreSQL databases and Node.js APIs']);
  await p.setInputFiles('#resumeFiles',[upload('Rita-Shah-scan.pdf',scan)]);
  await p.waitForSelector('[data-reviewed]');
  assert.equal(await p.inputValue('[data-email]'),'rita.demo@example.org');
  assert.equal(await p.isDisabled('#startBatch'),true);
  assert.equal(await p.textContent('[data-engine]'),'Skill rules');
  await capture(p,'OCR');
  await p.setViewportSize({width:390,height:844});
  await capture(p,'OCR-Mobile');
  await p.fill('[data-name]','Rita Shah');
  await p.check('[data-reviewed]');
  await p.click('#startBatch');
  await p.getByText('1 imported',{exact:true}).waitFor();
  await p.click('[data-close-modal]');
  await p.setViewportSize({width:1440,height:980});
  await p.getByRole('link',{name:'Rita Shah',exact:true}).first().click();
  await p.waitForSelector('[data-rematch]');
  const completed=p.waitForResponse(r=>r.url().endsWith('/rematch'));
  await p.click('[data-rematch]');
  assert.equal((await completed).status(),200);
  await p.getByText('OCR · 1 page',{exact:true}).waitFor();
  // Exercise the Claude review UI locally. Block all model network traffic
  // and supply an evidence response against the real seeded requirements.
  const {config}=await import('../src/config.js');
  const original=globalThis.fetch;
  let calls=0;
  globalThis.fetch=async (target,options)=>{
    assert.ok(String(target).startsWith('https://api.anthropic.com/'));
    calls++;
    const request=JSON.parse(options.body);
    const payload=JSON.parse(request.messages[0].content);
    const skill=payload.requirements.find(s=>s.skill==='aws lambda');
    assert.ok(skill);
    return Response.json({stop_reason:'end_turn',usage:{input_tokens:10,output_tokens:8},
      content:[{type:'text',text:JSON.stringify({matches:[{index:skill.index,quote:'deployed functions on Lambda'}]})}]});
  };
  config.ai.resumeMatching=true;
  config.ai.apiKey='local-fixture';
  try {
    await p.goto(BASE+'/#/jobs/'+seedId('job-1'));
    await p.reload();
    await p.click('#bulkResumes');
    await p.setInputFiles('#resumeFiles',[upload('Fictional-profile.txt',
      Buffer.from('Lena Hart\nlena@example.org\nBuilt React and TypeScript applications and deployed functions on Lambda.'))]);
    await p.waitForSelector('[data-evidence] summary');
    await p.click('[data-evidence] summary');
    assert.equal(await p.textContent('[data-engine]'),'Claude assisted');
    assert.match(await p.textContent('[data-evidence] ul'),/deployed functions on Lambda/);
    await capture(p,'Mock-Claude');
    await p.click('#startBatch');
    await p.getByText('1 imported',{exact:true}).waitFor();
    assert.equal(await p.textContent('[data-engine]'),'Claude assisted');
    assert.equal(calls,1);
  } finally {
    config.ai.apiKey='';
    config.ai.resumeMatching=false;
    globalThis.fetch=original;
  }
  assert.deepEqual(errors,[]);
  console.log('Batch review, corrections, real scan OCR, mobile confirmation, recheck and simulated Claude evidence passed.');
} finally {
  await browser?.close();
  await stopTestServer();
}
