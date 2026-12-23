import {before,after,test} from 'node:test';
import assert from 'node:assert/strict';
import {startTestServer,stopTestServer,db,seedId,signIn,runWorker} from './helpers.js';

const path='/api/ai-workspace';
let operator,admin,other,tid;
before(async()=>{
  await startTestServer();
  operator=await signIn('Nila Patel');
  admin=await signIn('Isha Rao');
  other=await signIn('Sam Iyer');
  tid=seedId('org-1');
});
after(stopTestServer);
const view=async (c=operator)=>{
  const r=await c.get(path);
  assert.equal(r.status,200,JSON.stringify(r.body));
  return r.body;
};
const hook=(action,url)=>operator.post(path+'/webhook',{action,url});

test('workspace is restricted to organization admins and AI operators',async()=>{
  for(const who of ['Jordan Lee','Avery Brooks',{candidate:'Maya Chen'}]){
    const c=await signIn(who);
    assert.equal((await c.get(path)).status,403);
    assert.equal((await c.put(path+'/key',{key:null})).status,403);
    assert.equal((await c.post(path+'/webhook',{action:'test'})).status,403);
  }
  assert.ok((await view()).usage.length);
  assert.deepEqual((await view(other)).usage,[]);
});

test('tenant interviewer credential is encrypted, rotated and removable without exposing the values',async()=>{
  const {interviewerKey}=await import('../src/services/aiWorkspace.js');
  for(const key of ['sample-secret-value-111111','sample-secret-value-222222',null]){
    const r=await operator.put(path+'/key',{key});
    assert.equal(r.status,200,JSON.stringify(r.body));
    const data=await view(admin);
    assert.equal(data.settings.hasKey,Boolean(key));
    assert.equal((await view(other)).settings.hasKey,false);
    assert.doesNotMatch(JSON.stringify([data,r.body]),/sample-secret/);
    await db().withTx({tenantId:tid},async tx=>{
      assert.equal(await interviewerKey(tx,tid),key);
      assert.doesNotMatch(String(await tx.val('SELECT interviewer_key_enc FROM ai_workspaces')),/sample-secret/);
      const logs=await tx.many("SELECT * FROM entity_audit_logs WHERE entity_type='ai_workspace'");
      assert.ok(logs.length);
      assert.doesNotMatch(JSON.stringify(logs),/sample-secret/);
    });
  }
});

test('an AI call generates one signed event and one cost entry, while human calls remain separate',async()=>{
  const {completeInterview}=await import('../src/services/interviews.js');
  const body={voiceId:seedId('voice-rhea'),voiceRate:3,avatarRate:null};
  assert.equal((await operator.put(path+'/preferences',{...body,voiceRate:-1})).status,400);
  assert.equal((await operator.put(path+'/preferences',body)).status,200);
  assert.equal((await view()).settings.voiceId,body.voiceId);
  assert.equal((await hook('connect','http://localhost/')).status,400);
  const connected=await hook('connect','demo://post-call');
  assert.equal(connected.status,200,JSON.stringify(connected.body));
  assert.match(connected.body.secret,/^whsec_/);
  const ctx={tenantId:tid};
  await db().withTx(ctx,async tx=>{
    const id=seedId('int-2');
    await tx.query("UPDATE interviews SET actual_started_at=now()-interval '2 minutes' WHERE id=$1",[id]);
    assert.equal(await completeInterview(tx,ctx,id,'ai_agent'),true);
    assert.equal(await completeInterview(tx,ctx,id,'ai_agent'),false);
    await completeInterview(tx,ctx,seedId('int-1'),'host');
    const rows=await tx.many("SELECT payload_json FROM ats_webhook_deliveries WHERE event_type='ai.call.completed'");
    assert.equal(rows.length,1);
    assert.deepEqual(Object.keys(rows[0].payload_json).sort(),['duration_seconds','ended_at','interview_id','mode']);
  });
  await runWorker();
  const data=await view();
  assert.equal(data.deliveries.length,1);
  assert.equal(data.deliveries[0].status,'delivered');
  assert.equal(data.usage.find(u=>u.provider==='Senoryx interview').cost,6);
  assert.equal((await view(other)).hook,null);
  assert.doesNotMatch(JSON.stringify(data),/whsec_/);
  assert.ok(!(await admin.get('/api/settings/ats')).body.webhooks.some(h=>h.url==='demo://post-call'));
});

test('signing key rotation retires pending events and disabling stops tests',async()=>{
  const result=await hook('test');
  assert.equal(result.status,200);
  const rotated=await hook('rotate');
  assert.match(rotated.body.secret,/^whsec_/);
  assert.equal((await view()).deliveries.find(d=>d.id===result.body.id).status,'dead_letter');
  assert.equal((await hook('disable')).status,200);
  assert.equal((await hook('test')).status,409);
  assert.equal((await hook('enable')).status,200);
  assert.equal((await hook('test')).status,200);
  await runWorker();
  assert.equal((await view()).deliveries[0].status,'delivered');
});

test('approved HTTPS delivery signs the exact body, redacts responses and retries errors',async t=>{
  const {config}=await import('../src/config.js');
  const {verifySignature}=await import('../src/services/webhooks.js');
  const url='https://receiver.example.test/events';
  config.ai.callbackTargets[tid]=[url];
  const connected=await hook('connect',url);
  const sent=[];
  const original=globalThis.fetch;
  t.mock.method(globalThis,'fetch',(target,options)=>{
    if(target!==url) return original(target,options);
    sent.push(options);
    return new Response('private-response',{status:503});
  });
  const result=await hook('test');
  await runWorker();
  assert.equal(sent.length,1);
  assert.ok(verifySignature(connected.body.secret,sent[0].body,sent[0].headers['X-Innoclique-Signature']));
  assert.equal(sent[0].redirect,'manual');
  const row=await db().withSystem(tx=>tx.one('SELECT * FROM ats_webhook_deliveries WHERE id=$1',[result.body.id]));
  assert.equal(row.status,'retrying');
  assert.doesNotMatch(JSON.stringify(row),/private-response/);
});
