import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {startTestServer,stopTestServer,signIn,Client,db,seedId,ALL_CONSENTS,DEVICE,runWorker} from './helpers.js';
import {stableReading} from '../public/js/presence.js';

before(startTestServer);
after(stopTestServer);
const choices={...ALL_CONSENTS,camera_presence:true};
async function invite(name){
  const c=new Client();
  const hop=await c.get('/join/dev-invite-'+name);
  const id=hop.headers.get('location').split('/').pop();
  const base='/api/interviews/'+id+'/room';
  let code=(await c.post(base+'/otp')).body.devCode;
  const consent=async(consents=choices)=>{
    const response=await c.post(base+'/consent',{code,consents});
    assert.equal(response.status,200,JSON.stringify(response.body));
    code=undefined;
    return response;
  };
  const join=(consentId,consents=choices)=>c.post(base+'/join',{consentId,consents,device:DEVICE});
  const send=(receipt,state,other={})=>c.post(base+'/camera-presence',{receipt,state,...other});
  return {c,base,id,consent,join,send};
}

test('transient changes and sampling gaps do not become sustained observations',()=>{
  const observe=stableReading();
  for(let s=0;s<5;s++) assert.equal(observe('no_face',s*1000),null);
  assert.equal(observe('one_face',5000),null);
  assert.equal(observe('one_face',20000),null);
  for(let s=21;s<25;s++) assert.equal(observe('one_face',s*1000),null);
  assert.equal(observe('one_face',25000),'one_face');
  assert.equal(observe('multiple_faces',26000),null);
});

test('lobby motion permission alone never starts in-call checks and superseding consent revokes them',async()=>{
  const {base,c,join,send,consent}=await invite('maya-chen');
  const first=await consent(ALL_CONSENTS);
  assert.equal(first.status,200);
  const id=first.body.consentId;
  assert.equal((await join(id,ALL_CONSENTS)).body.presenceReceipt,null);
  assert.equal((await send(id,'no_face')).status,403);
  assert.equal((await join(undefined)).status,400);
  assert.equal((await join(id)).status,409);
  const receipt=(await consent()).body.consentId;
  assert.equal((await send(receipt,'check')).status,403);
  assert.equal((await join(receipt)).body.presenceReceipt,receipt);
  assert.equal((await send(receipt,'check')).body.active,true);
  assert.equal((await consent({...choices,camera_presence:false})).status,200);
  assert.equal((await send(receipt,'one_face')).status,403);
  assert.equal((await c.get(base)).body.presenceReceipt,null);
  const next=(await consent()).body.consentId;
  await join(next);
  assert.equal((await c.post(base+'/end')).body.left,true);
  assert.equal((await send(next,'one_face')).status,403);
});

test('only live candidate can record transitions, stop permanently for this receipt and export a separate timeline',async()=>{
  const {base,c,id,join,consent,send}=await invite('rohan');
  const receipt=(await consent()).body.consentId;
  const joined=await join(receipt);
  assert.equal(joined.status,200,JSON.stringify(joined.body));
  assert.equal(joined.body.presenceReceipt,receipt);
  const recruiter=await signIn('Jordan Lee');
  const other=await signIn('Sam Iyer');
  const second=new Client();
  await second.get('/join/dev-invite-rohan');
  const path=base+'/camera-presence';
  for(const client of [second,recruiter,other]){
    assert.equal((await client.post(path,{receipt,state:'no_face'})).status,403);
  }
  assert.equal((await send(receipt,'one_face',{image:'forbidden'})).status,400);
  assert.equal((await send(receipt,'verified')).status,400);
  assert.equal((await send(receipt,'multiple_faces')).status,200);
  assert.equal((await send(receipt,'multiple_faces')).status,200);
  assert.equal((await send(receipt,'no_face')).body.retry,true);
  assert.equal((await send(receipt,'stopped')).body.active,false);
  assert.equal((await send(receipt,'one_face')).status,403);
  assert.equal((await join(receipt)).status,409);
  assert.equal((await c.get(base)).body.presenceReceipt,null);
  assert.equal((await c.post(base+'/end')).status,200);
  assert.equal((await send(receipt,'check')).status,409);
  const report='/api/reports/'+id;
  const r=(await recruiter.get(report)).body;
  assert.deepEqual(r.cameraEvents.map(e=>e.state),['multiple_faces','stopped']);
  assert.equal(r.antiSpoof.status,'pending');
  assert.equal((await other.get(report)).status,404);
  assert.equal((await c.get(report)).status,403);
  assert.match((await recruiter.get(report+'/export.txt')).body,/multiple faces/);
  assert.equal(await db().withTx({tenantId:seedId('org-2')},q=>q.val('SELECT count(*) FROM interview_camera_events')),0);
  const granted=await db().withSystem(q=>q.val(`SELECT granted FROM consent_records WHERE interview_id=$1
    AND consent_type='camera_presence' ORDER BY recorded_at DESC LIMIT 1`,[id]));
  assert.equal(granted,false);
  await db().withSystem(q=>q.query("UPDATE interviews SET actual_started_at=now()-interval '501 days',actual_ended_at=now()-interval '500 days' WHERE id=$1",[id]));
  const {enqueueJob}=await import('../src/services/events.js');
  assert.deepEqual((await recruiter.get(report)).body.cameraEvents,[]);
  assert.equal(await db().withSystem(q=>q.val('SELECT count(*) FROM interview_camera_events WHERE interview_id=$1',[id])),2);
  await db().withSystem(q=>enqueueJob(q,{jobType:'dpdp_retention_sweep'}));
  await runWorker();
  assert.equal(await db().withSystem(q=>q.val('SELECT count(*) FROM interview_camera_events WHERE interview_id=$1',[id])),0);
});
