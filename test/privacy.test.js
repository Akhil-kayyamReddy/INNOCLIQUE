import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, signIn, db, seedId, runWorker } from './helpers.js';
import { makePdf } from './fixtures.js';

before(startTestServer);
after(stopTestServer);

const own='/api/me/privacy', queue='/api/settings/privacy';
const codeFor = async c => {
  const r=await c.post(own+'/code');
  assert.equal(r.status,200,JSON.stringify(r.body));
  assert.match(r.body.devCode,/^\d{6}$/);
  return r.body.devCode;
};
const request = async c => {
  const r=await c.post(own+'/requests',{code:await codeFor(c),confirm:true});
  assert.equal(r.status,201,JSON.stringify(r.body));
  return r.body;
};
const approve = (admin,row,inventory) => admin.post(queue+'/'+row.id,{action:'approve',confirmation:'ERASE '+row.reference,inventory});

test('retention windows are independent, tenant scoped and bounded',async()=>{
  const admin=await signIn('Isha Rao'), other=await signIn('Sam Iyer');
  const path='/api/settings/compliance';
  const initial=(await other.get(path)).body;
  const values={recordingDays:30,transcriptDays:60,resumeDays:14};
  assert.equal((await (await signIn('Jordan Lee')).patch(path,values)).status,403);
  assert.equal((await admin.patch(path,{resumeDays:1})).status,400);
  const r=await admin.patch(path,values);
  assert.equal(r.status,200,JSON.stringify(r.body));
  for (const k in values) assert.equal(r.body[k],values[k]);
  assert.equal((await other.get(path)).body.resumeDays,initial.resumeDays);
  const c=await signIn({candidate:'Maya Chen'});
  assert.deepEqual((await c.get(own)).body.policy,{recordings:30,transcripts:60,resumes:14});
});

test('fresh code, withdrawal, admin decision, replay and tenant boundaries',async()=>{
  const maya=await signIn({candidate:'Maya Chen'}), other=await signIn('Sam Iyer');
  const admin=await signIn('Isha Rao'), recruiter=await signIn('Jordan Lee');
  const code=await codeFor(maya);
  assert.equal((await maya.post(own+'/requests',{code:code==='000000'?'111111':'000000',confirm:true})).status,400);
  assert.equal((await maya.post(own+'/requests',{code,confirm:false})).status,400);
  const {body:row,status}=await maya.post(own+'/requests',{code,confirm:true});
  assert.equal(status,201,JSON.stringify(row));
  assert.equal((await maya.post(own+'/code')).status,409);
  assert.equal((await recruiter.get(queue)).status,403);
  assert.equal((await maya.get(queue)).status,403);
  assert.equal((await other.get(queue+'/'+row.id)).status,404);
  assert.equal((await other.get(queue)).body.length,0);
  assert.equal((await other.post(queue+'/'+row.id,{action:'decline',reason:'other'})).status,404);
  assert.equal((await (await signIn({candidate:'Rohan Verma'})).post(own+'/requests/'+row.id+'/withdraw')).status,404);
  assert.equal((await maya.post(own+'/requests/'+row.id+'/withdraw')).status,200);
  assert.equal((await maya.post(own+'/requests',{code,confirm:true})).status,400);
  assert.equal((await approve(admin,row,{})).status,409);
  const again=await request(maya);
  assert.equal((await admin.post(queue+'/'+again.id,{action:'decline',reason:'retention_hold'})).status,200);
  assert.equal((await maya.get(own)).body.requests[0].reason,'retention_hold');
  assert.equal((await maya.get('/api/me/profile')).status,200);
});

test('approval deletes only the reviewed profile, revokes entry and retries failed files without exposing names',async()=>{
  const candidate=await signIn({candidate:'Rohan Verma'}), admin=await signIn('Isha Rao');
  const row=await request(candidate);
  const id=seedId('cand-4'), path=queue+'/'+row.id;
  const initial=await admin.get(path);
  assert.equal(initial.status,200,JSON.stringify(initial.body));
  const doc=await admin.upload('/api/candidates/'+id+'/documents?type=resume',makePdf(['Rohan Verma, skilled in TypeScript and PostgreSQL.']),'private.pdf','application/pdf');
  assert.equal(doc.status,200,JSON.stringify(doc.body));
  assert.ok(Math.abs((Date.parse(doc.body.document.expiresAt)-Date.now())/86400000-14)<0.1);
  assert.equal((await approve(admin,row,initial.body)).status,409);
  const plan=(await admin.get(path)).body;
  assert.equal(plan.documents,1);
  assert.equal((await admin.post(path,{action:'approve',confirmation:'ERASE',inventory:plan})).status,400);
  assert.equal((await admin.get('/api/candidates/'+id)).status,200);
  const result=await approve(admin,row,plan);
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.equal(result.body.status,'processing');
  assert.equal((await candidate.get(own)).status,401);
  assert.equal((await admin.get('/api/candidates/'+id)).status,404);
  assert.equal((await admin.get('/api/candidates/'+seedId('cand-1'))).status,200);
  assert.equal((await approve(admin,row,plan)).status,409);
  assert.match((await candidate.get('/join/dev-invite-rohan')).headers.get('location'),/invite-invalid/);
  const {cleanupErasure}=await import('../src/services/privacy.js');
  const {getObject}=await import('../src/services/storage.js');
  const file=await db().withSystem(tx=>tx.one('SELECT * FROM erasure_files WHERE request_id=$1',[row.id]));
  assert.ok((await getObject(file.bucket,file.object_key)).length);
  for (let n=0;n<3;n++) {
    await db().withSystem(tx=>tx.query('UPDATE erasure_requests SET next_attempt_at=now() WHERE id=$1',[row.id]));
    await cleanupErasure(async()=>{throw Error('private.pdf');});
  }
  const read=async()=> (await admin.get(queue)).body.find(r=>r.id===row.id);
  assert.equal((await read()).status,'retry');
  assert.equal((await admin.post(path,{action:'retry'})).status,200);
  await runWorker();
  await assert.rejects(getObject(file.bucket,file.object_key),{code:'ENOENT'});
  assert.equal((await read()).status,'completed');
  assert.equal((await read()).name,null);
  const audit=await db().withSystem(tx=>tx.many('SELECT action,summary_text,actor_name FROM entity_audit_logs WHERE entity_id=$1',[row.id]));
  assert.ok(audit.some(a=>a.action==='erasure_completed'));
  assert.doesNotMatch(JSON.stringify(audit),/Rohan|private.pdf|@/);
  assert.equal(await db().withSystem(tx=>tx.val('SELECT count(*)::int FROM interviews WHERE candidate_id=$1',[id])),0);
});

test('transcript expiry hides evidence before the worker sweeps it',async()=>{
  const iv=seedId('int-4'), tenantId=seedId('org-1');
  const count=()=>db().withTx({tenantId},tx=>tx.val('SELECT count(*)::int FROM interview_transcript_segments WHERE interview_id=$1',[iv]));
  const before=await count();
  assert.ok(before>0);
  await db().withSystem(tx=>tx.query("UPDATE interviews SET actual_started_at=actual_started_at-interval '70 days',actual_ended_at=actual_ended_at-interval '70 days' WHERE id=$1",[iv]));
  assert.equal(await count(),0);
  await db().withSystem(tx=>tx.query("UPDATE interviews SET actual_started_at=actual_started_at+interval '70 days',actual_ended_at=actual_ended_at+interval '70 days' WHERE id=$1",[iv]));
  assert.equal(await count(),before);
});

test('completed interviews, evidence and consent disappear from app views but privacy audit remains',async()=>{
  const admin=await signIn('Isha Rao'), c=await signIn({candidate:'Anika Shah'});
  await db().withSystem(async tx=>{
    const receipt=await tx.val(`SELECT id FROM consent_records WHERE interview_id=$1 AND consent_type='recording_transcription'`,[seedId('int-4')]);
    await tx.query(`INSERT INTO consent_records(tenant_id,subject_type,subject_id,interview_id,consent_type,policy_version,granted,recorded_at)
      SELECT tenant_id,subject_type,subject_id,interview_id,'camera_presence',policy_version,true,recorded_at FROM consent_records WHERE id=$1`,[receipt]);
    await tx.query(`INSERT INTO interview_camera_events(tenant_id,interview_id,receipt_id,state,offset_ms)
      SELECT tenant_id,interview_id,id,'camera_off',7500 FROM consent_records WHERE id=$1`,[receipt]);
  });
  const row=await request(c), path=queue+'/'+row.id;
  const plan=(await admin.get(path)).body;
  assert.ok(plan.interviews>0);
  assert.ok(plan.segments>0);
  assert.equal(plan.cameraEvents,1);
  const [a,b]=await Promise.all([approve(admin,row,plan),approve(admin,row,plan)]);
  assert.deepEqual([a.status,b.status].sort(),[200,409],JSON.stringify([a.body,b.body]));
  await runWorker();
  assert.equal((await admin.get('/api/reports/'+seedId('int-4'))).status,404);
  assert.equal(await db().withSystem(tx=>tx.val('SELECT count(*) FROM interview_camera_events WHERE interview_id=$1',[seedId('int-4')])),0);
  const tenantId=seedId('org-1');
  await db().withTx({tenantId},async tx=>{
    assert.equal(await tx.val('SELECT count(*)::int FROM consent_records WHERE subject_id=$1',[seedId('cand-3')]),0);
    assert.equal(await tx.val('SELECT count(*)::int FROM interview_transcript_segments WHERE interview_id=$1',[seedId('int-4')]),0);
    assert.equal(await tx.val("SELECT count(*)::int FROM entity_audit_logs WHERE entity_id=$1 AND action='erasure_completed'",[row.id]),1);
  });
});

test('an active interview blocks destructive approval and a pending request prevents profile merging',async()=>{
  const admin=await signIn('Isha Rao'), c=await signIn({candidate:'Aarav Kulkarni'});
  const row=await request(c);
  const id=seedId('int-2');
  await db().withSystem(tx=>tx.query("UPDATE interviews SET status='in_progress' WHERE id=$1",[id]));
  const plan=(await admin.get(queue+'/'+row.id)).body;
  assert.equal(plan.live,1);
  assert.equal((await approve(admin,row,plan)).status,409);
  const merge=await admin.post('/api/candidates/'+seedId('cand-2')+'/merge',{duplicateId:seedId('cand-5')});
  assert.equal(merge.status,409);
  assert.match(merge.body.error,/privacy/i);
  assert.equal((await c.get(own)).body.requests[0].status,'pending');
});

test('merged uploads, room recordings and linked dead letters are removed without retaining identity in the receipt',async()=>{
  const c=await signIn({candidate:'Maya Chen'}),admin=await signIn('Isha Rao');
  const id=seedId('cand-1'), tenant=seedId('org-1'), room=seedId('int-1');
  const created=await admin.post('/api/candidates',{name:'Maya Chen',email:'maya.chen+duplicate@example.in',
    jobId:seedId('job-2'),resume:'Same person for the duplicate profile test.'});
  assert.equal(created.status,200,JSON.stringify(created.body));
  const duplicateId=created.body.id;
  const doc=await admin.upload('/api/candidates/'+duplicateId+'/documents?type=resume',
    makePdf(['Maya Chen, enterprise design systems portfolio and accessibility.']),'older.pdf','application/pdf');
  assert.equal(doc.status,200);
  const merged=await admin.post('/api/candidates/'+id+'/merge',{duplicateId});
  assert.equal(merged.status,200,JSON.stringify(merged.body));
  const {putObject,getObject}=await import('../src/services/storage.js');
  const clip=await putObject(tenant+'/interviews/'+room+'/capture/test.webm',Buffer.from('test fixture'),'video/webm');
  const oldDoc=await db().withSystem(async tx=>{
    await tx.query(`INSERT INTO interviewer_notes(tenant_id,interview_id,reviewer_id,content)
      VALUES($1,$2,$3,'{}')`,[tenant,room,seedId('u-avery')]);
    await tx.query(`INSERT INTO room_media_assets(tenant_id,interview_id,asset_type,s3_bucket,s3_key,retention_until)
      VALUES($1,$2,'video_recording',$3,$4,now()+interval '1 day')`,[tenant,room,clip.bucket,clip.key]);
    const job=await tx.one(`INSERT INTO background_jobs(tenant_id,job_type,payload_json,status)
      VALUES($1,'interview_reminder_1h',$2,'dead_letter') RETURNING id`,[tenant,JSON.stringify({interviewId:room})]);
    await tx.query(`INSERT INTO job_dead_letters(original_job_id,tenant_id,job_type,payload_json,error_stack)
      VALUES($1,$2,'interview_reminder_1h','{}','synthetic failure')`,[job.id,tenant]);
    return tx.one('SELECT s3_bucket,s3_key FROM candidate_documents WHERE id=$1',[doc.body.document.id]);
  });
  const row=await request(c);
  const plan=(await admin.get(queue+'/'+row.id)).body;
  assert.equal(plan.profiles,2);
  assert.equal(plan.media,1);
  assert.equal(plan.documents,1);
  assert.equal((await approve(admin,row,plan)).status,200);
  await runWorker();
  assert.equal(await db().withSystem(tx=>tx.val('SELECT count(*) FROM interviewer_notes WHERE interview_id=$1',[room])),0);
  await assert.rejects(getObject(clip.bucket,clip.key),{code:'ENOENT'});
  await assert.rejects(getObject(oldDoc.s3_bucket,oldDoc.s3_key),{code:'ENOENT'});
  await db().withSystem(async tx=>{
    assert.equal(await tx.val('SELECT count(*)::int FROM candidates WHERE id=ANY($1)',[[id,duplicateId]]),0);
    assert.equal(await tx.val("SELECT count(*)::int FROM job_dead_letters WHERE error_stack='synthetic failure'"),0);
    assert.equal(await tx.val('SELECT count(*)::int FROM candidate_merge_logs WHERE primary_candidate_id=$1',[id]),0);
  });
  const receipt=(await admin.get(queue)).body.find(r=>r.id===row.id);
  assert.equal(receipt.status,'completed');
  assert.ok(receipt.history.some(e=>e.summary.includes('Application data and managed files removed')));
  assert.doesNotMatch(JSON.stringify(receipt),/Maya|older.pdf|@/i);
});
