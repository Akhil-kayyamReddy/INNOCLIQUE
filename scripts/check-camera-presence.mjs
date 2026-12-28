// Use real local MediaPipe inference on Chromium's synthetic camera only.
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import path from 'node:path';
import {BASE,startTestServer,stopTestServer,signIn} from '../test/helpers.js';
const {chromium}=createRequire(import.meta.url)('playwright');
for(const value of [process.env.DATABASE_URL,process.env.MIGRATION_DATABASE_URL]){
  const t=new URL(value);
  assert.equal(t.hostname,'127.0.0.1');
  assert.equal(t.pathname,'/innoclique_test');
}
await startTestServer();
let browser;
try{
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,
    args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']});
  const p=await browser.newPage({viewport:{width:1440,height:1050}});
  const errors=[],events=[];
  p.setDefaultTimeout(65000);
  p.on('pageerror',e=>{errors.push(e.message);console.error(e.message);});
  await p.route('**/*',r=>r.request().url().startsWith(BASE+'/')?r.continue():r.abort());
  p.on('request',r=>{
    if(r.url().endsWith('/camera-presence')) {
      const body=r.postDataJSON();
      assert.deepEqual(Object.keys(body).sort(),['receipt','state']);
      events.push(body.state);
    }
  });
  const capture=async (el,name)=>{
    if(process.env.SCREEN_DIR) await el.screenshot({path:path.join(process.env.SCREEN_DIR,'Camera-'+name+'.png')});
  };
  await p.goto(BASE+'/join/dev-invite-maya-chen');
  await p.waitForSelector('#sendOtp');
  const id=p.url().split('/').pop();
  const room='/api/interviews/'+id+'/room';
  const data=await (await p.request.get(BASE+room)).json();
  await p.click('#sendOtp');
  await p.waitForSelector('.dev-code');
  await p.fill('#otpInput',(await p.textContent('.dev-code')).match(/\d{6}/)[0]);
  const opt=p.locator('[data-consent="camera_presence"]');
  assert.equal(await opt.isChecked(),false);
  assert.equal(await opt.isDisabled(),true);
  for(const el of await p.locator('[data-consent]').all()) await el.check();
  assert.equal(events.length,0);
  await p.click('#joinBtn');
  await p.waitForSelector('#stopPresence');
  await p.waitForFunction(()=>document.querySelector('#presenceStatus')?.textContent==='No face in view');
  await p.waitForRequest(r=>r.url().endsWith('/camera-presence') && r.postDataJSON().state==='no_face');
  await capture(p.locator('.meet-top'),'Live');
  await p.click('#dCam');
  await p.waitForRequest(r=>r.url().endsWith('/camera-presence') && r.postDataJSON().state==='camera_off');
  await p.click('#stopPresence');
  await p.waitForSelector('#stopPresence',{state:'hidden'});
  assert.equal(events[0],'check');
  assert.equal(events.at(-1),'stopped');
  const n=events.length;
  await p.reload();
  await p.waitForSelector('#dCam');
  assert.equal(await p.locator('#stopPresence').count(),0);
  assert.equal(events.length,n);
  const directory=await (await browser.newPage()).request.get(BASE+'/api/auth/me');
  const user=(await directory.json()).dev.users.find(u=>u.id===data.interview.interviewerUserId);
  const host=await signIn(user.name);
  assert.equal((await host.post(room+'/join',{})).status,200);
  assert.equal((await host.post(room+'/end',{})).status,200);
  const reviewer=await browser.newPage({viewport:{width:1440,height:1000}});
  reviewer.setDefaultTimeout(30000);
  await reviewer.goto(BASE);
  await reviewer.getByRole('button',{name:/Jordan Lee/}).click();
  await reviewer.waitForSelector('#content[data-route]');
  await reviewer.goto(BASE+'/#/reports/'+id);
  const timeline=reviewer.locator('#cameraTimeline');
  await timeline.waitFor();
  assert.match(await timeline.innerText(),/No face detected/);
  assert.match(await timeline.innerText(),/Camera off/);
  assert.match(await timeline.innerText(),/Candidate stopped checks/);
  await capture(timeline,'Timeline');
  await p.goto(BASE+'/join/dev-invite-rohan');
  await p.click('#sendOtp');
  await p.waitForSelector('.dev-code');
  await p.fill('#otpInput',(await p.textContent('.dev-code')).match(/\d{6}/)[0]);
  for(const el of await p.locator('[data-consent]:not([data-consent="camera_presence"])').all()) await el.check();
  await p.waitForFunction(()=>document.querySelector('video[data-local]')?.readyState>=2);
  await p.click('#lobbyCam');
  await p.click('#joinBtn');
  await p.waitForSelector('#dCam');
  assert.equal(await p.locator('#stopPresence').count(),0);
  assert.equal(events.length,n,'AI interview without presence consent never sends observations');
  assert.deepEqual(errors,[]);
  console.log('Synthetic camera, local inference, sustained state changes, stopping, reload and recruiter timeline passed.');
}finally{
  await browser?.close();
  await stopTestServer();
}
