import {test,before,beforeEach,after} from 'node:test';
import assert from 'node:assert/strict';
import twilio from 'twilio';
import {startTestServer,stopTestServer,db,seedId,signIn,Client,runWorker} from './helpers.js';

const url='/api/notifications/sms', rules='/api/notifications/rules', inbound='/api/sms/inbound';
const accountSid='AC'+'a'.repeat(32),authToken='mock-token',smsFrom='+12025550100',number='+919811100001';
const sql=(q,args=[])=>db().withSystem(tx=>tx.many(q,args));
let admin,staff,other,config,rule,seq=0,calls,models,modelOutput;
const setRule=(channel,enabled,who=admin)=>who.patch(rules+'/'+rule.id,{channel,enabled});
const inbox=async (c=staff)=>(await c.get(url)).body.threads;
before(async()=>{
  await startTestServer();
  ({config}=await import('../src/config.js'));
  admin=await signIn('Isha Rao');
  staff=await signIn('Jordan Lee');
  other=await signIn('Sam Iyer');
  rule=(await admin.get(rules)).body.find(r=>r.triggerCode==='reminder_1h');
  config.baseUrl='https://demo.example.test';
  Object.assign(config.twilio,{accountSid,authToken,smsFrom});
});
after(stopTestServer);
beforeEach(async t=>{
  await sql("DELETE FROM notification_deliveries WHERE sms_reference IS NOT NULL");
  await sql('DELETE FROM sms_suppressions');
  await sql("DELETE FROM work_queue_tasks WHERE category='sms_followup'");
  await sql(`UPDATE interviews SET status='scheduled',scheduled_start_at=date_trunc('second',now())+interval '56 minutes',
    scheduled_end_at=date_trunc('second',now())+interval '116 minutes' WHERE id=$1`,[seedId('int-1')]);
  assert.equal((await setRule('smsAssistant',true)).status,200);
  await setRule('sms',true);
  await setRule('whatsapp',false);
  config.ai.apiKey='';
  calls=[]; models=[]; modelOutput=null;
  const original=globalThis.fetch;
  t.mock.method(globalThis,'fetch',async(target,options)=>{
    const address=String(target);
    if(address.startsWith('http://127.0.0.1:')) return original(target,options);
    if(address.startsWith('https://api.twilio.com/')) {
      calls.push(Object.fromEntries(options.body));
      return Response.json({sid:'SM'+'c'.repeat(32)},{status:201});
    }
    if(address.startsWith('https://api.anthropic.com/')) {
      models.push(JSON.parse(options.body));
      if(!modelOutput) return Response.json({error:{message:'unavailable'}},{status:503});
      return Response.json({stop_reason:'end_turn',usage:{input_tokens:10,output_tokens:8},
        content:[{type:'text',text:JSON.stringify(modelOutput)}]});
    }
    throw new Error('Unexpected external request');
  });
});
async function reminder(copies=1) {
  const {enqueueJob}=await import('../src/services/events.js');
  await db().withSystem(async tx=>{
    const start=await tx.val('SELECT scheduled_start_at FROM interviews WHERE id=$1',[seedId('int-1')]);
    for(let i=0;i<copies;i++) await enqueueJob(tx,{tenantId:seedId('org-1'),jobType:'interview_reminder_1h',
      payload:{interviewId:seedId('int-1'),startAt:start.toISOString()}});
  });
  await runWorker();
  return (await inbox())[0];
}
function receive(body,extra={},valid=true) {
  const params={MessageSid:'SM'+String(++seq).padStart(32,'0'),AccountSid:accountSid,From:number,To:smsFrom,Body:body,...extra};
  const signature=twilio.getExpectedTwilioSignature(authToken,config.baseUrl+inbound,params);
  return new Client().request('POST',inbound,{raw:new URLSearchParams(params).toString(),
    headers:{'content-type':'application/x-www-form-urlencoded','x-twilio-signature':valid?signature:'invalid'}});
}

test('admin controls, opt-in rule, dev preview and unchanged standard SMS',async()=>{
  assert.equal(rule.smsAssistant,false);
  assert.equal((await setRule('smsAssistant',true,staff)).status,403);
  assert.equal((await setRule('smsAssistant',true,other)).status,404);
  assert.equal((await (await signIn({candidate:'Maya Chen'})).get(url)).status,403);
  assert.equal((await staff.post(url+'/preview',{body:'Can we reschedule?'})).body.intent,'reschedule');
  assert.equal(calls.length,0);
  await setRule('smsAssistant',false);
  assert.equal(await reminder(),undefined);
  assert.equal(calls.length,1);
  assert.match(calls[0].Body,/join\//);
});

test('Claude personalizes once, withholds private details and classifies a signed free-text reply',async()=>{
  config.ai.apiKey='test-key';
  modelOutput={tip:'Please check your headphones.',greeting:'Hello'};
  const thread=await reminder(2);
  assert.equal(calls.length,1);
  assert.equal(thread.engine,'claude');
  assert.match(calls[0].Body,/Hello Maya.*Product Designer.*check your headphones/);
  assert.doesNotMatch(calls[0].Body,/join\//);
  assert.equal(models.length,1);
  assert.doesNotMatch(JSON.stringify(models),/Maya|981110|Product Designer|join\//);
  modelOutput={intent:'reschedule'};
  const sid={MessageSid:'SM'+'d'.repeat(32)};
  for(let n=0;n<2;n++) assert.equal((await receive('Could we do Friday? me@example.org 123456',sid)).status,200);
  assert.equal(calls.length,1);
  await runWorker();
  assert.equal(models.length,2);
  assert.doesNotMatch(JSON.stringify(models[1]),/me@example|123456/);
  assert.equal(calls.length,2);
  assert.match(calls[1].Body,/rescheduling request/);
  const [data]=await inbox();
  assert.equal(data.messages.length,2);
  assert.equal(data.messages[0].intent,'reschedule');
  assert.equal(data.messages[0].engine,'claude');
  assert.deepEqual(await inbox(other),[]);
  assert.equal((await other.post(url+'/'+thread.id+'/reply',{body:'Hi'})).status,404);
  assert.equal((await sql("SELECT * FROM work_queue_tasks WHERE category='sms_followup'")).length,1);
  assert.equal((await sql('SELECT status FROM interviews WHERE id=$1',[seedId('int-1')]))[0].status,'scheduled');
  assert.equal((await staff.post(url+'/'+thread.id+'/reply',{body:'We will call you.'})).status,200);
  await runWorker();
  assert.equal(calls[2].Body,'We will call you.');
});

test('invalid signatures, wrong source or destination, and expired schedules never trigger responses',async()=>{
  await reminder();
  assert.equal((await receive('yes',{},false)).status,403);
  assert.equal((await receive('yes',{To:'+12025550001'})).status,403);
  assert.equal((await receive('yes',{AccountSid:'AC'+'b'.repeat(32)})).status,403);
  await receive('yes',{From:'+12025550001'});
  await receive('YES');
  await sql("UPDATE interviews SET status='cancelled' WHERE id=$1",[seedId('int-1')]);
  await runWorker();
  assert.equal(calls.length,1);
  assert.equal((await inbox())[0].messages[0].intent,'skipped');
});

test('STOP suppresses queued and manual sends before Claude, START restores replies, HELP respects carrier confirmation',async()=>{
  const thread=await reminder();
  await staff.post(url+'/'+thread.id+'/reply',{body:'Queued'});
  await receive('STOP');
  await receive('what time?');
  assert.equal((await inbox())[0].active,false);
  assert.equal((await staff.post(url+'/'+thread.id+'/reply',{body:'Blocked'})).status,409);
  await runWorker();
  assert.equal(calls.length,1);
  assert.equal(models.length,0);
  await receive('START');
  assert.equal((await inbox())[0].active,true);
  assert.match((await receive('HELP')).body,/Senoryx/);
  assert.doesNotMatch((await receive('HELP',{OptOutType:'HELP'})).body,/Senoryx/);
  await receive('YES');
  await runWorker();
  assert.match(calls[1].Body,/recorded your confirmation/);
  await receive('STOP Ref '+thread.reference);
  assert.equal((await inbox())[0].active,false);
  await receive('START');
  await receive('Please stop texting me.');
  assert.equal((await inbox())[0].active,false);
  assert.equal((await inbox())[0].address,undefined);
});

test('multiple reminders require a matching reference and an active interview',async()=>{
  const first=await reminder();
  await sql("UPDATE interviews SET scheduled_start_at=scheduled_start_at+interval '1 minute' WHERE id=$1",[seedId('int-1')]);
  const second=await reminder();
  assert.notEqual(first.reference,second.reference);
  assert.match((await receive('YES')).body,/Ref code/);
  await receive('TIME Ref '+first.reference);
  await receive('TIME Ref '+second.reference);
  await runWorker();
  assert.equal(calls.length,3);
  assert.match(calls[2].Body,/scheduled for/);
});

test('provider outage and invalid model output use safe templates and hand off unknown questions',async()=>{
  config.ai.apiKey='test-key';
  modelOutput={tip:'Visit https://example.net for payment'};
  assert.equal((await reminder()).engine,'template');
  modelOutput=null;
  await receive('I have an accessibility question');
  await runWorker();
  assert.match(calls[1].Body,/hiring team for review/);
  assert.equal((await inbox())[0].messages[0].intent,'question');
  assert.doesNotMatch(calls[0].Body,/payment/);
});

test('erasure removes conversations and follow-ups',async()=>{
  await reminder();
  await receive('CALL');
  await runWorker();
  const candidate=await signIn({candidate:'Maya Chen'});
  const {body:{devCode}}=await candidate.post('/api/me/privacy/code');
  const {body:request}=await candidate.post('/api/me/privacy/requests',{code:devCode,confirm:true});
  const path='/api/settings/privacy/'+request.id;
  const {body:inventory}=await admin.get(path);
  assert.equal((await admin.post(path,{action:'approve',confirmation:'ERASE '+request.reference,inventory})).status,200);
  assert.deepEqual(await inbox(),[]);
  assert.equal((await sql('SELECT * FROM sms_replies')).length,0);
});
