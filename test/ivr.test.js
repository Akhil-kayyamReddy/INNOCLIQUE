import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import twilio from 'twilio';
import { startTestServer, stopTestServer, Client, signIn, db, seedId, runWorker } from './helpers.js';

let admin, other, recruiter, candidate, reminder, config, ivr;
const rules='/api/notifications/rules', log='/api/notifications/deliveries', preference='/api/me/voice-reminders';
const change = (channel,enabled=true,client=admin)=>client.patch(rules+'/'+reminder.id,{channel,enabled});
const calls = async (client=admin)=>(await client.get(log)).body.filter(row=>row.channelCode==='ivr');
const tasks = async (client=admin)=>(await client.get('/api/queue')).body.filter(row=>row.categoryCode==='reminder_followup');
const query = (sql,args=[])=>db().withSystem(tx=>tx.query(sql,args));

before(async()=>{
  await startTestServer();
  ({config}=await import('../src/config.js'));
  ivr=await import('../src/services/ivr.js');
  admin=await signIn('Isha Rao');
  other=await signIn('Sam Iyer');
  recruiter=await signIn('Jordan Lee');
  candidate=await signIn({candidate:'Maya Chen'});
  reminder=(await admin.get(rules)).body.find(r=>r.triggerCode==='reminder_1h');
});
after(stopTestServer);

beforeEach(async()=>{
  await query("DELETE FROM notification_deliveries WHERE channel='ivr'");
  await query("DELETE FROM work_queue_tasks WHERE category='reminder_followup'");
  await query("UPDATE candidates SET phone_e164='+919811100001' WHERE id=$1",[seedId('cand-1')]);
  await query(`UPDATE interviews SET scheduled_start_at=date_trunc('second',now())+interval '58 minutes',
    scheduled_end_at=date_trunc('second',now())+interval '118 minutes',status='scheduled' WHERE id=$1`,[seedId('int-1')]);
  assert.equal((await change('ivr')).status,200);
  assert.equal((await change('escalate',false)).status,200);
  assert.equal((await candidate.patch(preference,{enabled:true})).status,200);
});

async function queue() {
  const {loadInterview}=await import('../src/services/interviews.js');
  await db().withTx({tenantId:seedId('org-1')},async tx=>ivr.queueCall(tx,await loadInterview(tx,seedId('int-1'))));
}

test('rules are reminder-only, admin-only and tenant-scoped, consent belongs to the candidate and phone',async()=>{
  assert.equal(reminder.ivr,false);
  assert.equal((await change('ivr',true,recruiter)).status,403);
  assert.equal((await change('ivr',true,other)).status,404);
  const invite=(await admin.get(rules)).body.find(r=>r.triggerCode==='candidate_invite');
  assert.equal((await admin.patch(rules+'/'+invite.id,{channel:'ivr',enabled:true})).status,400);
  assert.equal((await admin.patch(preference,{enabled:true})).status,403);
  await change('ivr',false);
  await queue();
  assert.equal((await calls()).length,0);
  await change('ivr');
  await queue();
  await candidate.patch(preference,{enabled:false});
  await ivr.processCalls();
  assert.equal((await calls())[0].callOutcome,'skipped');
  await candidate.patch(preference,{enabled:true});
  await query("UPDATE candidates SET phone_e164='+919811100099' WHERE id=$1",[seedId('cand-1')]);
  assert.equal((await candidate.get('/api/me/privacy')).body.voice.enabled,false);
});

test('duplicate reminder jobs create one simulated call and one recruiter task, isolated from other organizations',async()=>{
  const {enqueueJob}=await import('../src/services/events.js');
  await db().withSystem(async tx=>{
    const start=await tx.val('SELECT scheduled_start_at FROM interviews WHERE id=$1',[seedId('int-1')]);
    for(let n=0;n<2;n++) await enqueueJob(tx,{tenantId:seedId('org-1'),jobType:'interview_reminder_1h',
      payload:{interviewId:seedId('int-1'),startAt:start.toISOString()}});
  });
  await runWorker();
  const list=await calls();
  assert.equal(list.length,1);
  assert.equal(list[0].simulate,true);
  assert.doesNotMatch(list[0].to,/981110/);
  assert.deepEqual(await calls(other),[]);
  const path=log+'/'+list[0].id+'/simulate';
  assert.equal((await other.post(path,{outcome:'callback'})).status,404);
  assert.equal((await recruiter.post(path,{outcome:'callback'})).status,403);
  await Promise.all([admin.post(path,{outcome:'callback'}),admin.post(path,{outcome:'callback'})]);
  assert.equal((await calls())[0].callOutcome,'callback');
  assert.equal((await tasks(recruiter)).length,1);
  assert.equal((await tasks())[0].interviewId,seedId('int-1'));
  assert.deepEqual(await tasks(other),[]);
  assert.equal((await admin.get('/api/alerts')).body.alerts.filter(a=>a.title==='Candidate requested a callback').length,1);
});

test('no answer follows escalation policy and a cancelled interview ignores late responses',async()=>{
  await queue();
  await ivr.processCalls();
  const path=log+'/'+(await calls())[0].id+'/simulate';
  assert.equal((await admin.post(path,{outcome:'no_answer'})).body.outcome,'no_answer');
  assert.deepEqual(await tasks(),[]);
  await change('escalate');
  await query("UPDATE interviews SET scheduled_start_at=scheduled_start_at+interval '1 minute' WHERE id=$1",[seedId('int-1')]);
  await queue();
  await ivr.processCalls();
  const next=log+'/'+(await calls())[0].id+'/simulate';
  await query("UPDATE interviews SET status='cancelled' WHERE id=$1",[seedId('int-1')]);
  assert.equal((await admin.post(next,{outcome:'callback'})).body.outcome,'skipped');
  assert.deepEqual(await tasks(),[]);
});

const sid='CA'+'b'.repeat(32), accountSid='AC'+'a'.repeat(32);
async function mockVoice(t,status=201) {
  const original={...config.twilio}, base=config.baseUrl;
  t.after(()=>{
    config.baseUrl=base;
    for(const key of ['accountSid','authToken','voiceFrom']) config.twilio[key]=original[key];
  });
  config.baseUrl='https://example.test';
  Object.assign(config.twilio,{accountSid,authToken:'test-secret',voiceFrom:'+12025550123'});
  // Queue only the IVR delivery. No live providers are contacted.
  await queue();
  const sent=[];
  const fetchBefore=globalThis.fetch;
  t.mock.method(globalThis,'fetch',(url,opts)=>{
    if(!String(url).startsWith('https://api.twilio.com/')) return fetchBefore(url,opts);
    sent.push(opts.body);
    return Response.json({sid},{status});
  });
  await Promise.all([ivr.processCalls(),ivr.processCalls()]);
  assert.equal(sent.length,1);
  const [row]=await calls();
  return {row,form:sent[0]};
}

function webhook(id,action,data,valid=true) {
  const path='/api/ivr/'+id+'/'+action;
  const params={AccountSid:accountSid,CallSid:sid,To:'+919811100001',...data};
  const signature=twilio.getExpectedTwilioSignature(config.twilio.authToken,config.baseUrl+path,params);
  return new Client().request('POST',path,{raw:new URLSearchParams(params).toString(),
    headers:{'content-type':'application/x-www-form-urlencoded','x-twilio-signature':valid?signature:'invalid'}});
}

test('voice adapter sends a private keypad prompt, authenticates Twilio and preserves confirmation on replay',async t=>{
  await change('escalate');
  const {row,form}=await mockVoice(t);
  assert.match(form.get('Twiml'),/Gather.*numDigits="1"/);
  assert.doesNotMatch(form.get('Twiml'),/Maya|join\/|example.in/);
  assert.equal(form.get('StatusCallback'),config.baseUrl+'/api/ivr/'+row.id+'/status');
  assert.equal((await webhook(row.id,'answer',{Digits:'2'},false)).status,403);
  await webhook(row.id,'answer',{Digits:'2',CallSid:'CA'+'c'.repeat(32)});
  assert.equal((await calls())[0].callOutcome,null);
  const reply=await webhook(row.id,'answer',{Digits:'1'});
  assert.match(reply.body,/Attendance confirmed/);
  await webhook(row.id,'status',{CallStatus:'completed'});
  await webhook(row.id,'answer',{Digits:'2'});
  assert.equal((await calls())[0].callOutcome,'confirmed');
  assert.deepEqual(await tasks(),[]);
});

test('an early signed callback must match the voice caller ID and binds its call before the API response',async t=>{
  const {row}=await mockVoice(t);
  await query("UPDATE notification_deliveries SET provider_message_id=NULL WHERE id=$1",[row.id]);
  await webhook(row.id,'answer',{Digits:'2',From:'+12025550124'});
  assert.equal((await calls())[0].callOutcome,null);
  await webhook(row.id,'answer',{Digits:'2',From:config.twilio.voiceFrom});
  assert.equal((await calls())[0].callOutcome,'callback');
  assert.equal((await tasks()).length,1);
});

for (const outcome of ['no_answer','failed','timeout']) {
  test(outcome+' escalates once without redialing',async t=>{
    await change('escalate');
    const {row}=await mockVoice(t,outcome==='failed'?503:201);
    if(outcome==='timeout') await query("UPDATE notification_deliveries SET ivr_attempt_at=now()-interval '6 minutes' WHERE id=$1",[row.id]);
    if(outcome==='no_answer') await webhook(row.id,'status',{CallStatus:'no-answer'});
    await ivr.processCalls();
    await webhook(row.id,'status',{CallStatus:'completed'});
    assert.equal((await calls())[0].callOutcome,outcome);
    assert.equal((await tasks()).length,1);
  });
}

test('pending erasure suppresses calls, subsequent approval removes the delivery',async()=>{
  await queue();
  const {body:{devCode}}=await candidate.post('/api/me/privacy/code');
  const {body:request}=await candidate.post('/api/me/privacy/requests',{code:devCode,confirm:true});
  await ivr.processCalls();
  assert.equal((await calls())[0].callOutcome,'skipped');
  const path='/api/settings/privacy/'+request.id;
  const {body:inventory}=await admin.get(path);
  const result=await admin.post(path,{action:'approve',confirmation:'ERASE '+request.reference,inventory});
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.deepEqual(await calls(),[]);
});
