import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, signIn, db, seedId, Client } from './helpers.js';

before(startTestServer);
after(stopTestServer);
const list = '/api/candidates';
const path = () => list + '/' + seedId('cand-1');
const current = async user => (await user.get(list+'?page=1&q=Maya')).body.items[0];
const system = fn => db().withSystem(fn);

test('stable pages, literal search, role lookup, latest round and tenant isolation', async () => {
  const user = await signIn('Jordan Lee');
  assert.ok(Array.isArray((await user.get(list)).body));
  await system(tx => tx.query(`INSERT INTO candidates (tenant_id,full_name,email)
    SELECT $1, 'Page sample', 'sample'||x||'@example.test' FROM generate_series(1,12) x`,[seedId('org-1')]));
  const first = (await user.get(list+'?q=page%20sample&page=1')).body;
  const last = (await user.get(list+'?q=page%20sample&page=99')).body;
  assert.equal(first.total,12);
  assert.equal(first.items.length,10);
  assert.equal(last.page,2);
  assert.equal(last.items.length,2);
  assert.equal(new Set([...first.items,...last.items].map(c=>c.id)).size,12);
  assert.equal((await user.get(list+'?pageSize=500')).status,400);
  assert.equal((await user.get(list+'?q=%25&page=1')).body.total,0);
  const designers = (await user.get(list+'?pageSize=25&q=product%20designer')).body;
  const maya = designers.items.find(c=>c.id===seedId('cand-1'));
  assert.equal(maya.interviewCount,1);
  assert.equal(maya.latestInterview.status,'Scheduled');
  assert.equal((await user.get(path())).body.interviews[0].round,'Human 1:1 Design Review');
  const history = await user.get(path()+'/interviews');
  assert.equal(history.body.interviews[0].status,maya.latestInterview.status);
  assert.deepEqual(Object.keys(history.body).sort(),['interviews','name']);
  assert.equal((await (await signIn('Sam Iyer')).get(list+'?q=page%20sample&page=1')).body.total,0);
});

test('restricted edits, duplicate contacts, concurrent writes and audit minimization', async () => {
  const user = await signIn('Jordan Lee');
  const {version} = await current(user);
  for (const who of ['Sam Iyer','Avery Brooks',{candidate:'Maya Chen'}]) {
    assert.ok([403,404].includes((await (await signIn(who)).get(path()+'/interviews')).status));
    assert.ok([403,404].includes((await (await signIn(who)).patch(path(),{version,name:'Other'})).status));
  }
  for (const input of [{phone:'123'},{email:'invalid'},{experienceYears:-1},{name:' '},{otp_verified:true},{jobId:seedId('job-2')}]) {
    assert.equal((await user.patch(path(),{version,...input})).status,400);
  }
  for (const input of [{email:'AARAV.K@example.in'},{phone:'9811141209'}]) {
    assert.equal((await user.patch(path(),{version,...input})).status,409);
  }
  const edit = {version,location:'New locality',experienceYears:0,phone:'98765 12345'};
  const results = await Promise.all([user.patch(path(),edit),user.patch(path(),edit)]);
  assert.deepEqual(results.map(a=>a.status).sort(),[200,409]);
  const saved = await current(user);
  assert.equal(saved.location,edit.location);
  assert.equal(saved.experienceYears,0);
  assert.equal(saved.phone,'+919876512345');
  const audit = await system(tx=>tx.one(`SELECT summary_text,after_json FROM entity_audit_logs
    WHERE entity_id=$1 AND action='updated' ORDER BY created_at DESC LIMIT 1`,[seedId('cand-1')]));
  assert.ok(audit.after_json.fields.includes('phone'));
  assert.doesNotMatch(JSON.stringify(audit),/98765|New locality/);
  assert.equal((await user.patch(path(),{version:saved.version,phone:null,location:'',experienceYears:null})).status,200);
  assert.equal((await current(user)).phone,null);
});

test('pending privacy requests and live calls block edits', async () => {
  const admin = await signIn('Isha Rao'), id = seedId('cand-1');
  const {version} = await current(admin);
  const save = () => admin.patch(path(),{version,name:'Maya Chen update'});
  await system(tx=>tx.query('INSERT INTO erasure_requests(tenant_id,candidate_id) VALUES($1,$2)',[seedId('org-1'),id]));
  assert.equal((await save()).status,409);
  await system(async tx=>{
    await tx.query("UPDATE erasure_requests SET status='withdrawn',reviewed_at=now() WHERE candidate_id=$1",[id]);
    await tx.query("UPDATE interviews SET status='in_progress' WHERE candidate_id=$1",[id]);
  });
  assert.equal((await save()).status,409);
  await system(tx=>tx.query("UPDATE interviews SET status='scheduled' WHERE candidate_id=$1",[id]));
});

test('email correction revokes sessions, links and codes and suppresses stale deliveries', async () => {
  const user = await signIn('Jordan Lee'), old = new Client();
  const room = '/api/interviews/' + seedId('int-1') + '/room';
  await old.get('/join/dev-invite-maya-chen');
  assert.equal((await old.get(room)).status,200);
  assert.equal((await old.post(room+'/otp')).status,200);
  const delivery = await system(async tx=>{
    await tx.query('UPDATE candidates SET otp_verified=true WHERE id=$1',[seedId('cand-1')]);
    return tx.val(`INSERT INTO notification_deliveries(tenant_id,trigger_event,channel,provider,recipient_address,entity_type,entity_id)
      VALUES($1,'invitation','email','aws_ses','maya.chen@example.in','interview',$2) RETURNING id`,[seedId('org-1'),seedId('int-1')]);
  });
  const {version} = await current(user);
  const result = await user.patch(path(),{version,email:'Maya.Corrected@example.test'});
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.equal(result.body.needsInvite,true);
  assert.equal((await old.get(room)).status,401);
  assert.equal((await new Client().post('/api/auth/invite/dev-invite-maya-chen')).status,404);
  assert.equal((await user.get(path())).body.otpVerified,false);
  assert.equal((await current(user)).email,'maya.corrected@example.test');
  await system(async tx=>{
    assert.equal(await tx.val('SELECT count(*) FROM otp_verifications WHERE interview_id=$1',[seedId('int-1')]),0);
    assert.equal(await tx.val('SELECT status FROM notification_deliveries WHERE id=$1',[delivery]),'skipped');
  });
  assert.equal((await user.post('/api/interviews/'+seedId('int-1')+'/resend-invite')).status,200);
  const {decrypt} = await import('../src/lib/util.js');
  const fresh = await system(tx=>tx.val("SELECT invite_token_enc FROM interview_participants WHERE interview_id=$1 AND participant_type='candidate'",[seedId('int-1')]));
  const next = new Client();
  await next.get('/join/'+decrypt(fresh));
  assert.equal((await next.get(room)).status,200);
});
