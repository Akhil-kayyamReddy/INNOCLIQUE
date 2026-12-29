import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, signIn, db, seedId } from './helpers.js';

const list = '/api/interviews/schedule-options';
const book = '/api/interviews/quick';
const body = ({applicationId, version}) => ({applicationId, version});
const sql = (text, args=[]) => db().withSystem(tx => tx.many(text,args));
let user;
before(async () => {
  await startTestServer();
  user = await signIn('Jordan Lee');
});
after(stopTestServer);
async function search(query='') {
  const result = await user.get(list + '?' + query);
  assert.equal(result.status,200,JSON.stringify(result.body));
  return result.body;
}

test('options distinguish namesakes and applications, exclude active bookings and enforce scope', async () => {
  const priya = await search('q=Priya');
  assert.equal(priya.length,2);
  assert.notEqual(priya[0].email,priya[1].email);
  assert.deepEqual(await search('q=Maya'),[]);
  assert.deepEqual(await search('q=Anika'),[]);
  const plan = body(priya[0]);
  for (const who of ['Avery Brooks', {candidate:'Maya Chen'}]) {
    const client = await signIn(who);
    assert.equal((await client.get(list)).status,403);
    assert.equal((await client.post(book,plan)).status,403);
  }
  const other = await signIn('Sam Iyer');
  assert.deepEqual((await other.get(list+'?jobId='+seedId('job-2'))).body,[]);
  assert.equal((await other.post(book,plan)).status,404);
  assert.equal((await user.post(book,{...plan, time:'09:30'})).status,400);
  await sql(`INSERT INTO applications(tenant_id,job_id,candidate_id) VALUES($1,$2,$3)`,
    [seedId('org-1'),seedId('job-1'),seedId('cand-6')]);
  const both = await search('view=form&q=Kabir');
  assert.equal(both.length,2);
  assert.equal((await search('view=job&jobId='+seedId('job-1')+'&q=Kabir')).length,1);
});

test('stale, withdrawn, paused and privacy-held applications cannot be quick booked', async () => {
  const [plan] = await search('q=priya.nair%40example.in');
  await sql("UPDATE candidates SET current_location='Pune' WHERE id=$1",[plan.candidateId]);
  assert.equal((await user.post(book,body(plan))).status,409);
  for (const [table,id,field,closed,open] of [
    ['applications',plan.applicationId,'stage','withdrawn','shortlisted'],
    ['jobs',plan.jobId,'status','paused','open']
  ]) {
    await sql(`UPDATE ${table} SET ${field}=$2 WHERE id=$1`,[id,closed]);
    assert.deepEqual(await search('q=priya.nair%40example.in'),[]);
    await sql(`UPDATE ${table} SET ${field}=$2 WHERE id=$1`,[id,open]);
  }
  await sql('INSERT INTO erasure_requests(tenant_id,candidate_id) VALUES($1,$2)',[seedId('org-1'),plan.candidateId]);
  assert.deepEqual(await search('q=priya.nair%40example.in'),[]);
  await sql("UPDATE erasure_requests SET status='withdrawn', reviewed_at=now() WHERE candidate_id=$1",[plan.candidateId]);
});

test('racing AI bookings create one room and one invitation with a local start and deadline',async()=>{
  await sql("UPDATE tenant_settings SET default_timezone='America/New_York' WHERE tenant_id=$1",[seedId('org-1')]);
  const [plan] = await search('q=priya.nair%40example.in');
  assert.equal(plan.roundId,seedId('job-2-r1'));
  assert.equal(plan.time,'11:30');
  const responses = await Promise.all([user.post(book,body(plan)),user.post(book,body(plan))]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,409],JSON.stringify(responses.map(r=>r.body.error)));
  const result = responses.find(r=>r.status===200).body;
  assert.ok(result.channels.includes('email'));
  assert.equal(result.interview.timezone,'America/New_York');
  assert.equal(result.interview.time,plan.time);
  assert.equal(result.interview.date,plan.date);
  assert.equal(result.interview.modeCode,'ai_avatar');
  assert.equal(Date.parse(result.interview.deadline)-Date.parse(result.interview.endAt),48*3600000);
  assert.equal((await sql('SELECT id FROM interviews WHERE application_id=$1',[plan.applicationId])).length,1);
  assert.equal((await sql("SELECT id FROM notification_deliveries WHERE entity_id=$1 AND channel='email' AND trigger_event='candidate_invite'",[result.interview.id])).length,1);
  assert.deepEqual(await search('q=priya.nair%40example.in'),[]);
  await sql("UPDATE interviews SET status='completed' WHERE id=$1",[result.interview.id]);
});

test('human progression respects assignment policy, availability and a single host',async()=>{
  const q='q=priya.nair%40example.in';
  await sql("UPDATE tenant_settings SET default_timezone='Asia/Kolkata',auto_slot_selection=false WHERE tenant_id=$1",[seedId('org-1')]);
  const [manual] = await search(q);
  assert.equal(manual.roundId,seedId('job-2-r2'));
  assert.equal(manual.manual,true);
  assert.equal((await user.post(book,body(manual))).status,409);
  await sql('UPDATE tenant_settings SET auto_slot_selection=true WHERE tenant_id=$1',[seedId('org-1')]);
  const [plan] = await search(q);
  assert.equal(plan.manual,false);
  assert.equal(plan.time,null);
  const host = seedId('u-avery');
  await sql('UPDATE availability_windows SET is_active=false WHERE user_id=$1',[host]);
  const unavailable = await user.post(book,body(plan));
  assert.equal(unavailable.status,409,JSON.stringify(unavailable.body));
  await sql('UPDATE availability_windows SET is_active=true WHERE user_id=$1',[host]);
  const openings = await user.get('/api/interviews/slots?'+new URLSearchParams({
    candidateId:plan.candidateId,date:plan.date,roundId:plan.roundId,duration:plan.duration
  }));
  const first = openings.body.slots[0];
  const booked = await user.post(book,body(plan));
  assert.equal(booked.status,200,JSON.stringify(booked.body));
  const iv=booked.body.interview;
  assert.equal(iv.date,first.date);
  assert.equal(iv.time,first.time);
  assert.equal(iv.interviewerUserId,host);
  assert.equal((await sql("SELECT id FROM interview_participants WHERE interview_id=$1 AND room_role='host'",[iv.id])).length,1);
});

test('a conflicting application stays unbooked and disabled channels are reported accurately', async () => {
  const candidateId = seedId('cand-6');
  const another = await sql('SELECT id FROM applications WHERE candidate_id=$1 AND job_id=$2',[candidateId,seedId('job-1')]);
  if (!another.length) await sql('INSERT INTO applications(tenant_id,job_id,candidate_id) VALUES($1,$2,$3)',
    [seedId('org-1'),seedId('job-1'),candidateId]);
  await sql(`UPDATE notification_rules SET email_enabled=false,sms_enabled=false,whatsapp_enabled=false
    WHERE trigger_event='candidate_invite' AND tenant_id=$1`,[seedId('org-1')]);
  const plans = await search('q=Kabir');
  const voice = plans.find(p=>p.jobId===seedId('job-3'));
  const other = plans.find(p=>p.jobId===seedId('job-1'));
  const created = await user.post(book,body(voice));
  assert.equal(created.status,200,JSON.stringify(created.body));
  assert.deepEqual(created.body.channels,[]);
  assert.equal(created.body.interview.modeCode,'ai_voice');
  const conflict = await user.post(book,body(other));
  assert.equal(conflict.status,409);
  assert.equal((await sql('SELECT id FROM interviews WHERE candidate_id=$1',[candidateId])).length,1);
});
