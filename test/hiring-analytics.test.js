import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {startTestServer,stopTestServer,signIn,Client,db,seedId} from './helpers.js';

const url='/api/hiring-analytics';
let recruiter,admin;
before(async()=>{
  await startTestServer();
  recruiter=await signIn('Jordan Lee');
  admin=await signIn('Isha Rao');
});
after(stopTestServer);

test('analytics are tenant-specific, aggregate only and limited to recruiting and organization administration',async()=>{
  assert.equal((await new Client().get(url)).status,401);
  for (const user of ['Morgan Hale','Avery Brooks','Nila Patel','Alex Morgan',{candidate:'Maya Chen'}]) {
    assert.equal((await (await signIn(user)).get(url)).status,403);
  }
  const result=await recruiter.get(url);
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.deepEqual(result.body,(await admin.get(url)).body);
  assert.deepEqual(result.body.totals,{applications:7,arranged:4,completed:1,scored:1,hired:0});
  assert.equal(result.body.channels.find(row=>row.name==='manual').applications,6);
  assert.equal(result.body.sources.find(row=>row.name==='unknown').applications,1);
  assert.doesNotMatch(JSON.stringify(result.body),/Maya Chen|@|Risk Analyst/);
  const other=await signIn('Sam Iyer');
  assert.equal((await other.get(url+'?jobId='+seedId('job-1'))).status,404);
  assert.equal((await recruiter.get(url+'?jobId='+seedId('m-job-1'))).status,404);
  assert.deepEqual((await other.get(url)).body.jobs.map(j=>j.id),[seedId('m-job-1')]);
});

test('several rounds and scorecards count once, and application dates use inclusive organization days',async()=>{
  await db().withSystem(async tx=>{
    await tx.query("UPDATE applications SET created_at='2024-01-31 18:30:00Z',stage='hired' WHERE id=$1",[seedId('app-cand-3')]);
    await tx.query("UPDATE applications SET created_at='2024-02-01 18:30:00Z' WHERE id=$1",[seedId('app-cand-6')]);
    await tx.query(`INSERT INTO interviews (tenant_id,application_id,job_id,candidate_id,interview_mode,status)
      SELECT tenant_id,id,job_id,candidate_id,'ai_voice','completed' FROM applications WHERE id=$1`,[seedId('app-cand-3')]);
    await tx.query(`INSERT INTO scorecards(tenant_id,interview_id,application_id,job_id,candidate_id,overall_score,recommendation,strengths)
      SELECT tenant_id,interview_id,application_id,job_id,candidate_id,75,'hold','Communication' FROM scorecards WHERE id=$1`,[seedId('rep-1')]);
  });
  const job=url+'?jobId='+seedId('job-3');
  const result=await admin.get(job+'&from=2024-02-01&to=2024-02-01');
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.deepEqual(result.body.totals,{applications:1,arranged:1,completed:1,scored:1,hired:1});
  assert.deepEqual(result.body.sources,[{name:'referral',...result.body.totals}]);
  const empty=(await recruiter.get(job+'&to=2024-01-31')).body;
  assert.equal(empty.totals.applications,0);
  assert.deepEqual(empty.sources,[]);
  for(const query of ['jobId=bad','from=2024-02-30','from=2025-01-01&to=2024-12-31','tenantId=other']){
    assert.equal((await admin.get(url+'?'+query)).status,400);
  }
});

test('source corrections are audited, tenant-scoped and leave the entry method intact',async()=>{
  const id=seedId('app-cand-7');
  const path='/api/applications/'+id+'/source';
  const body={acquisitionSource:'referral'};
  assert.equal((await (await signIn('Sam Iyer')).patch(path,body)).status,404);
  assert.equal((await (await signIn('Nila Patel')).patch(path,body)).status,403);
  assert.equal((await recruiter.patch(path,{})).status,400);
  assert.equal((await recruiter.patch(path,body)).status,200);
  const profile=(await admin.get('/api/candidates/'+seedId('cand-7'))).body;
  assert.equal(profile.applications[0].acquisitionSource,'referral');
  assert.equal(profile.applications[0].source,'csv_import');
  assert.equal((await admin.get(url)).body.sources.find(r=>r.name==='referral').applications,3);
  await admin.patch(path,body);
  assert.equal((await admin.patch(path,{acquisitionSource:null})).status,200);
  assert.equal(await db().withSystem(tx=>tx.val("SELECT count(*) FROM entity_audit_logs WHERE action='recruiting_source_changed'")),2);
});

test('manual, CSV and ATS entries preserve independent sources when a candidate applies to multiple jobs',async()=>{
  const email='source-test@example.org',name='Source Test';
  const input={email,name,jobId:seedId('job-1')};
  assert.equal((await recruiter.post('/api/candidates',{...input,acquisitionSource:'invalid'})).status,400);
  const first=await recruiter.post('/api/candidates',{...input,acquisitionSource:'campus'});
  assert.equal(first.status,200,JSON.stringify(first.body));
  const batch={jobId:seedId('job-2'),csv:name+','+email,acquisitionSource:'agency'};
  assert.equal((await recruiter.post('/api/candidates/import',batch)).body.reused,1);
  assert.equal((await recruiter.post('/api/candidates/import',{...batch,acquisitionSource:'campus'})).body.duplicate_skipped,1);
  const ats=await new Client().post('/api/v1/ats/candidates',{name,email,job_id:seedId('job-3'),acquisition_source:'other'},
    {headers:{authorization:'Bearer ik_dev_northstar_0123456789abcdef'}});
  assert.equal(ats.status,200,JSON.stringify(ats.body));
  assert.equal(ats.body.status,'linked_existing');
  const data=(await admin.get(url)).body;
  for (const source of ['campus','agency','other']) assert.equal(data.sources.find(r=>r.name===source).applications,1);
  assert.equal(data.channels.find(r=>r.name==='ats_api').applications,1);
  await db().withSystem(tx=>tx.query('UPDATE candidates SET deleted_at=now() WHERE id=$1',[first.body.id]));
  assert.equal((await admin.get(url)).body.totals.applications,7);
});
