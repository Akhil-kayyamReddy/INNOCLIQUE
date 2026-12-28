import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {startTestServer,stopTestServer,signIn,Client,seedId,db,runWorker,BASE} from './helpers.js';

const path='/api/settings/ats';
const hits=[];
let admin,other,recruiter,url,code=503,verifySignature,enqueueJob,emitEvent;
const receiver=http.createServer(async(req,res)=>{
  let raw='';
  for await(const chunk of req) raw+=chunk;
  hits.push({raw,headers:req.headers,event:JSON.parse(raw)});
  res.writeHead(code).end('receiver');
});
before(async()=>{
  await startTestServer();
  ({verifySignature}=await import('../src/services/webhooks.js'));
  ({enqueueJob,emitEvent}=await import('../src/services/events.js'));
  await new Promise(resolve=>receiver.listen(0,'127.0.0.1',resolve));
  url='http://127.0.0.1:'+receiver.address().port+'/ats';
  [admin,other,recruiter]=await Promise.all(['Isha Rao','Sam Iyer','Jordan Lee'].map(who=>signIn(who)));
});
after(async()=>{
  receiver.closeAllConnections();
  await new Promise(resolve=>receiver.close(resolve));
  await stopTestServer();
});
const system=fn=>db().withSystem(fn);
const list=async(id,status='all',page=1)=>(await admin.get(path+'?hook='+id+'&status='+status+'&page='+page)).body;
const replay=(client,key,count=0)=>client.post(path+'/deliveries/'+key+'/replay',{replayCount:count});
async function advance(id){
  const due=await system(q=>q.query(`UPDATE background_jobs SET run_after=now()
    WHERE status='queued' AND job_type='deliver_ats_webhook' AND payload_json->>'deliveryId'=$1`,[id]));
  assert.equal(due.rowCount,1);
  await runWorker();
}
async function hook(events){
  const r=await admin.post(path+'/webhooks',{url,events});
  assert.equal(r.status,200);
  return r.body;
}

test('downloadable OpenAPI contract covers the ATS routes and every selectable event',async()=>{
  const res=await new Client().get('/ats-openapi.json');
  assert.equal(res.status,200);
  const spec=res.body;
  assert.equal(spec.openapi,'3.1.0');
  assert.equal(spec.servers[0].url,'/api/v1/ats');
  const settings=(await admin.get(path)).body;
  const routes=settings.endpoints.filter(e=>!e.startsWith('WEBHOOK')).map(e=>e.split('#')[0].trim().replace(/\s+/g,' '));
  const documented=[];
  for(const [url,verbs] of Object.entries(spec.paths)){
    for(const verb of Object.keys(verbs)){
      const route=verb.toUpperCase()+' '+spec.servers[0].url+url.replace(/\{(\w+)\}/g,':$1');
      documented.push(route);
    }
  }
  assert.deepEqual(documented.sort(),routes.sort());
  const variants=spec.components.schemas.Event.oneOf;
  assert.deepEqual(variants.map(v=>v.properties.type.const).sort(),[...settings.events,'webhook.test'].sort());
  function walk(node){
    if(!node || typeof node!=='object') return;
    if(node.$ref) assert.ok(node.$ref.slice(2).split('/').reduce((p,k)=>p?.[k],spec),node.$ref);
    for(const child of Object.values(node)) walk(child);
  }
  walk(spec);
});

test('failed synchronous probes are final and cannot be replayed',async()=>{
  const h=await hook(['interview.cancelled']);
  const r=await admin.post(path+'/webhooks/'+h.id+'/test',{});
  assert.equal(r.body.ok,false);
  const [d]=(await list(h.id,'dead_letter')).deliveries;
  assert.equal(d.attempts,1);
  assert.equal(d.nextRetryAt,null);
  assert.match(d.blocked,/new test/);
  assert.equal((await replay(admin,d.id)).status,409);
});

test('a committed report is retrievable, six failures lead to one auditable replay, retry succeeds with stable identity',async()=>{
  const h=await hook(['report.ready']);
  const iv=seedId('int-4');
  await system(q=>enqueueJob(q,{tenantId:seedId('org-1'),jobType:'generate_ai_report',payload:{interviewId:iv}}));
  hits.length=0;
  await runWorker();
  assert.equal(hits.length,1);
  const {event,raw,headers}=hits[0];
  assert.equal(event.type,'report.ready');
  assert.equal(event.data.interview_id,iv);
  assert.equal(event.data.report_url,BASE+'/#/reports/'+iv);
  assert.equal(event.data.report_api_url,BASE+'/api/v1/ats/reports/'+iv);
  assert.ok(verifySignature(h.signingSecret,raw,headers['x-innoclique-signature']));
  const route=new URL(event.data.report_api_url).pathname;
  assert.equal((await new Client().get(route)).status,401);
  const key=await admin.post(path+'/keys',{name:'Report reader',scopes:['reports:read']});
  const report=await new Client().get(route,{headers:{authorization:'Bearer '+key.body.key}});
  assert.equal(report.status,200,JSON.stringify(report.body));
  assert.ok(report.body.ai_report);
  assert.equal(report.body.interview_id,iv);
  const schemas=(await new Client().get('/ats-openapi.json')).body.components.schemas;
  const ready=schemas.Event.oneOf.find(e=>e.properties.type.const==='report.ready');
  for(const name of ready.properties.data.required) assert.ok(name in event.data,name);
  for(const name of schemas.Report.required) assert.ok(name in report.body,name);
  const [d]=(await list(h.id,'retrying')).deliveries;
  assert.equal(d.attempts,1);
  assert.equal((await replay(admin,d.id)).status,409);
  for(let n=2;n<=6;n++) await advance(d.id);
  const [failed]=(await list(h.id,'dead_letter')).deliveries;
  assert.equal(failed.attempts,6);
  assert.equal(failed.blocked,null);
  assert.equal((await replay(recruiter,d.id)).status,403);
  assert.equal((await replay(other,d.id)).status,404);
  assert.equal((await other.get(path+'?hook='+h.id)).body.deliveries.length,0);
  const responses=await Promise.all([replay(admin,d.id),replay(admin,d.id)]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
  assert.equal((await list(h.id,'pending')).deliveries[0].replayCount,1);
  await runWorker();
  assert.equal((await list(h.id,'retrying')).deliveries[0].attempts,1);
  code=200;
  await advance(d.id);
  const [sent]=(await list(h.id,'delivered')).deliveries;
  assert.equal(sent.attempts,2);
  assert.equal(sent.id,d.id);
  assert.equal(hits.length,8);
  assert.ok(hits.every(hit=>hit.raw===raw && verifySignature(h.signingSecret,hit.raw,hit.headers['x-innoclique-signature'])));
  assert.equal((await replay(admin,d.id,1)).status,409);
  assert.equal(await system(q=>q.val("SELECT count(*) FROM entity_audit_logs WHERE action='webhook_requeued' AND entity_id=$1",[d.id])),1);
});

test('no redirection of queued data, no replay after a change of endpoint or loss of subscription',async()=>{
  const h=await hook(['candidate.created']);
  code=500;
  await system(q=>emitEvent(q,seedId('org-1'),{aggregateId:seedId('cand-1'),aggregateType:'candidate',eventName:'candidate.created',payload:{candidate_id:seedId('cand-1')}}));
  await runWorker();
  const [d]=(await list(h.id,'retrying')).deliveries;
  const edit=async change=>assert.equal((await admin.post(path+'/webhooks',{id:h.id,url,...change})).status,200);
  await edit({active:false});
  hits.length=0;
  await advance(d.id);
  assert.equal((await replay(admin,d.id)).status,409);
  await edit({active:true,events:['report.ready']});
  assert.equal((await replay(admin,d.id)).status,409);
  await edit({events:['candidate.created']});
  assert.equal((await replay(admin,d.id)).status,200);
  await edit({url:url+'/changed'});
  await runWorker();
  assert.equal(hits.length,0);
  await edit({});
  const [blocked]=(await list(h.id,'dead_letter')).deliveries;
  assert.match(blocked.blocked,/changed/);
  assert.equal(blocked.attempts,0);
  assert.equal((await replay(admin,d.id,1)).status,409);
});

test('older deliveries are accessible without exposing payloads or allowing unverified destinations',async()=>{
  const h=await hook(['scorecard.submitted']);
  await system(q=>q.query(`INSERT INTO ats_webhook_deliveries(tenant_id,webhook_id,event_type,payload_json,status)
    SELECT $1,$2,'scorecard.submitted','{"internal":"hidden-value"}','dead_letter' FROM generate_series(1,27)`,[seedId('org-1'),h.id]));
  const a=await list(h.id,'dead_letter'), b=await list(h.id,'dead_letter',2);
  assert.equal(a.deliveryPage.hasMore,true);
  assert.equal(b.deliveryPage.hasMore,false);
  assert.equal(new Set([...a.deliveries,...b.deliveries].map(x=>x.id)).size,27);
  assert.doesNotMatch(JSON.stringify(b),/hidden-value/);
  assert.equal((await replay(admin,b.deliveries[0].id)).status,409);
  assert.equal((await admin.get(path+'?page=0')).status,400);
});
