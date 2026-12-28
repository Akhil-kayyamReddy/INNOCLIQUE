// Synthetic delivery and loopback receiver only, with an isolated test database.
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {BASE,startTestServer,stopTestServer,signIn,seedId,runWorker,db} from '../test/helpers.js';
const {chromium}=createRequire(import.meta.url)('playwright');
for(const value of [process.env.DATABASE_URL,process.env.MIGRATION_DATABASE_URL]){
  const t=new URL(value);
  assert.equal(t.hostname,'127.0.0.1');
  assert.equal(t.pathname,'/innoclique_test');
}
await startTestServer();
const calls=[];
let code=503,browser;
const server=http.createServer(async(req,res)=>{
  let raw='';
  for await(const chunk of req) raw+=chunk;
  calls.push(raw);
  res.writeHead(code).end(code===503?'Maintenance in progress':'Accepted');
});
try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url='http://127.0.0.1:'+server.address().port+'/recruiting';
  const admin=await signIn('Isha Rao');
  const hook=await admin.post('/api/settings/ats/webhooks',{url,events:['candidate.created']});
  assert.equal(hook.status,200);
  const {emitEvent}=await import('../src/services/events.js');
  const tenant=seedId('org-1');
  await db().withSystem(q=>emitEvent(q,tenant,{eventName:'candidate.created',aggregateId:seedId('cand-1'),
    aggregateType:'candidate',payload:{candidate_id:seedId('cand-1')}}));
  await runWorker();
  assert.equal(calls.length,1);
  const id=JSON.parse(calls[0]).id;
  for(let i=0;i<5;i++){
    await db().withSystem(q=>q.query(`UPDATE background_jobs SET run_after=now() WHERE job_type='deliver_ats_webhook'
      AND payload_json->>'deliveryId'=$1 AND status='queued'`,[id]));
    await runWorker();
  }
  assert.equal(calls.length,6);
  code=200;
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
  const p=await browser.newPage({viewport:{width:1440,height:920}});
  p.setDefaultTimeout(15000);
  const errors=[];
  p.on('pageerror',e=>{console.error(e.message);errors.push(e.message);});
  await p.route('**/*',r=>r.request().url().startsWith(BASE+'/')?r.continue():r.abort());
  await p.goto(BASE);
  await p.getByRole('button',{name:/Isha Rao/}).click();
  await p.locator('a[href="#/settings"]').first().click();
  await p.click('a[href="#/settings?tab=ats"]');
  const download=p.waitForEvent('download');
  await p.click('[download][href="/ats-openapi.json"]');
  assert.equal((await download).suggestedFilename(),'ats-openapi.json');
  await p.selectOption('#deliveryHook',hook.body.id);
  await p.selectOption('#deliveryStatus','dead_letter');
  const panel=p.locator('#atsDeliveries');
  await panel.getByText('HTTP 503',{exact:false}).first().waitFor();
  async function capture(name){
    await p.evaluate(()=>document.fonts.ready);
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    if(process.env.SCREEN_DIR) await panel.screenshot({path:path.join(process.env.SCREEN_DIR,'ATS-'+name+'.png')});
  }
  await capture('Failed');
  await p.setViewportSize({width:390,height:844});
  await capture('Mobile');
  assert.ok(await panel.locator('.table-wrap').evaluate(el=>el.scrollWidth<=el.clientWidth),'delivery actions must fit without scrolling sideways');
  await p.click('[data-replay]');
  await p.click('[data-no]');
  assert.equal(calls.length,6);
  await p.setViewportSize({width:1440,height:920});
  await p.click('[data-replay]');
  await p.click('[data-yes]');
  await panel.getByText('No matching deliveries.').waitFor();
  await runWorker();
  await p.selectOption('#deliveryStatus','delivered');
  await panel.getByText('Replay 1').waitFor();
  await capture('Delivered');
  assert.equal(calls.length,7);
  assert.equal(calls[0],calls[6]);
  assert.deepEqual(errors,[]);
  console.log('Spec download, filters, mobile, cancellation, replay confirmation and successful delivery passed.');
}finally{
  await browser?.close();
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
  await stopTestServer();
}
