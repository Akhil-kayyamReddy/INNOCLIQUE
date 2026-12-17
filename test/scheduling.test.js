import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, signIn, userId, daysAhead, db, runWorker, Client } from './helpers.js';

let jordan;
let job;
let avery;
let priya;

before(async () => {
  await startTestServer();
  jordan = await signIn('Jordan Lee');
  avery = await userId('Avery Brooks');
  priya = await userId('Priya Shah');
  const jobs = (await jordan.get('/api/jobs')).body;
  job = jobs.find((j) => j.rounds.some((r) => r.mode === 'human_video' || r.modeLabel === 'Human 1:1 Video'));
  assert.ok(job, 'seed has a job with a human video round');
  job.humanRound = job.rounds.find((r) => r.mode === 'human_video' || r.modeLabel === 'Human 1:1 Video');
});
after(stopTestServer);

let n = 0;
async function newCandidate() {
  n += 1;
  const r = await jordan.post('/api/candidates', {
    name: `Test Candidate ${n}`, email: `test.candidate.${n}@example.in`, jobId: job.id, resume: '5 yrs Node.js, PostgreSQL, AWS'
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

const schedule = (candidateId, date, time, interviewerUserId = avery, client = jordan) =>
  client.post('/api/interviews', { candidateId, jobId: job.id, roundId: job.humanRound.id, date, time, interviewerUserId });

test('schedules an interview and returns a working invite link', async () => {
  const c = await newCandidate();
  const r = await schedule(c.id, daysAhead(20), '11:00');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.interview.statusCode, 'scheduled');
  assert.equal(r.body.interview.interviewerUserId, avery);
  assert.match(r.body.joinUrl, /\/join\/[A-Za-z0-9_-]{20,}$/);

  // The invite link signs the candidate in and lands on that interview's room.
  const cand = new Client();
  const hop = await cand.get(new URL(r.body.joinUrl).pathname);
  assert.equal(hop.headers.get('location'), `/#/room/${r.body.interview.id}`);
  const room = await cand.get(`/api/interviews/${r.body.interview.id}/room`);
  assert.equal(room.status, 200);
  assert.equal(room.body.me.role, 'candidate');
  assert.equal(room.body.lobby.needsOtp, true);
});

test('rejects double-booking an interviewer (409)', async () => {
  const a = await newCandidate();
  const b = await newCandidate();
  assert.equal((await schedule(a.id, daysAhead(21), '11:00')).status, 200);
  const clash = await schedule(b.id, daysAhead(21), '11:30');
  assert.equal(clash.status, 409);
  assert.match(clash.body.error, /interviewer|Avery/i);
  // Back-to-back is fine: ranges are half-open.
  const dur = job.humanRound.duration || 60;
  const hh = String(11 + Math.floor(dur / 60)).padStart(2, '0');
  const mm = String(dur % 60).padStart(2, '0');
  assert.equal((await schedule(b.id, daysAhead(21), `${hh}:${mm}`)).status, 200);
});

test('rejects double-booking a candidate with a different interviewer (409)', async () => {
  const c = await newCandidate();
  assert.equal((await schedule(c.id, daysAhead(22), '15:00')).status, 200);
  const clash = await schedule(c.id, daysAhead(22), '15:15', priya);
  assert.equal(clash.status, 409);
});

test('concurrent bookings of the same slot: exactly one wins', async () => {
  const a = await newCandidate();
  const b = await newCandidate();
  const results = await Promise.all([schedule(a.id, daysAhead(23), '10:00'), schedule(b.id, daysAhead(23), '10:00')]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
});

test('the database itself refuses overlapping slots (exclusion constraint)', async () => {
  const a = await newCandidate();
  const b = await newCandidate();
  const first = (await schedule(a.id, daysAhead(24), '09:00')).body.interview;
  const second = (await schedule(b.id, daysAhead(24), '14:00')).body.interview;
  await assert.rejects(
    db().withTx({ tenantId: (await jordan.get('/api/auth/me')).body.tenant.id }, (tx) => tx.query(
      `UPDATE interviews SET scheduled_start_at = $2, scheduled_end_at = $3 WHERE id = $1`,
      [second.id, first.startAt, first.endAt])),
    (err) => err.code === '23P01' && err.constraint === 'excl_interviewer_overlap'
  );
});

test('reschedule moves the slot; cancel frees it and kills the invite link', async () => {
  const c = await newCandidate();
  const made = (await schedule(c.id, daysAhead(25), '12:00')).body;
  const id = made.interview.id;

  const moved = await jordan.post(`/api/interviews/${id}/reschedule`, { date: daysAhead(26), time: '16:30', reason: 'Panel moved' });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const after1 = (await jordan.get(`/api/interviews/${id}`)).body;
  assert.equal(after1.date, daysAhead(26));
  assert.equal(after1.time, '16:30');

  const cancelled = await jordan.post(`/api/interviews/${id}/cancel`, { reason: 'Role on hold' });
  assert.equal(cancelled.status, 200);
  assert.equal((await jordan.get(`/api/interviews/${id}`)).body.statusCode, 'cancelled');

  // The cancelled slot no longer blocks the interviewer.
  const other = await newCandidate();
  assert.equal((await schedule(other.id, daysAhead(26), '16:30')).status, 200);

  // And the candidate's link stops working.
  const hop = await new Client().get(new URL(made.joinUrl).pathname);
  assert.equal(hop.headers.get('location'), '/#/invite-invalid');
});

test('scheduling in the past is rejected', async () => {
  const c = await newCandidate();
  const r = await schedule(c.id, '2020-01-01', '10:00');
  assert.equal(r.status, 400);
});

test('scheduling queues invitation notifications for the worker', async () => {
  const c = await newCandidate();
  assert.equal((await schedule(c.id, daysAhead(27), '10:00')).status, 200);
  await runWorker();
  const log = (await jordan.get('/api/notifications/deliveries')).body;
  assert.ok(log.some((d) => d.to && /test\.candidate/.test(d.to)), 'a delivery to the new candidate was recorded');
});

test('suggests weekly openings, removes a booked slot and distributes private calendar revisions', async () => {
  const c = await newCandidate();
  const url = '/api/interviews/slots?candidateId=' + c.id + '&interviewerUserId=' + avery + '&duration=' + job.humanRound.duration + '&date=' + daysAhead(61);
  const suggested = await jordan.get(url);
  assert.equal(suggested.status, 200, JSON.stringify(suggested.body));
  const [slot] = suggested.body.slots;
  assert.ok(slot);
  const booked = await schedule(c.id, slot.date, slot.time);
  assert.equal(booked.status, 200);
  assert.ok(!(await jordan.get(url)).body.slots.some(s => s.date === slot.date && s.time === slot.time));
  const id = booked.body.interview.id;
  const api = '/api/interviews/' + id;
  const guest = new Client();
  await guest.get(new URL(booked.body.joinUrl).pathname);
  assert.equal((await guest.get(url)).status,403);
  const event = await guest.get(api + '/calendar.ics');
  assert.equal(event.status,200);
  assert.match(event.body,/METHOD:REQUEST/);
  assert.match(event.body,/SEQUENCE:1\r\n/);
  assert.ok(event.body.includes('UID:' + id + '@'));
  assert.ok(!event.body.includes('/join/'));
  assert.equal((await (await signIn('Sam Iyer')).get(api + '/calendar.ics')).status,404);
  assert.equal((await jordan.post(api+'/reschedule',{date:daysAhead(74),time:'11:00'})).status,200);
  assert.match((await guest.get(api+'/calendar.ics')).body,/SEQUENCE:2\r\n/);
  assert.equal((await jordan.post(api+'/cancel',{})).status,200);
  assert.match((await guest.get(api + '/calendar.ics')).body,/METHOD:CANCEL/);
  const messages = await db().withSystem(d => d.many('SELECT calendar_ics FROM notification_deliveries WHERE entity_id=$1 AND calendar_ics IS NOT NULL',[id]));
  assert.equal(messages.length,6);
  assert.equal(messages.filter(m => m.calendar_ics.includes('METHOD:CANCEL')).length,2);
});

test('AI deadline validation, change without moving and timezone round trip',async () => {
  const c = await newCandidate();
  const day = daysAhead(82);
  const data = { candidateId:c.id, jobId:job.id, mode:'AI Avatar', date:day,time:'11:00' };
  assert.equal((await jordan.post('/api/interviews',{...data, deadline:day+'T10:55'})).status,400);
  const created = await jordan.post('/api/interviews',{...data,deadline:day+'T16:30'});
  assert.equal(created.status,200, JSON.stringify(created.body));
  assert.equal(created.body.interview.deadline,day+'T11:00:00.000Z');
  const changed = await jordan.post('/api/interviews/'+created.body.interview.id+'/reschedule',{date:day,time:'11:00',deadline:day+'T17:30'});
  assert.equal(changed.body.interview.deadline,day+'T12:00:00.000Z');
});

test('SES receipts match the recipient, create one failure task and ignore duplicate and late notifications', async () => {
  const { applyFeedback } = await import('../src/services/emailFeedback.js');
  const c = await newCandidate();
  const { body: { interview: { id } } } = await schedule(c.id,daysAhead(90),'11:30');
  const row = await db().withSystem(d => d.one(`UPDATE notification_deliveries SET status='sent',
    provider='aws_ses', provider_message_id='ses-local-fixture' WHERE entity_id=$1
      AND trigger_event='candidate_invite' AND channel='email' RETURNING *`,[id]));
  const mail = {messageId:'ses-local-fixture'};
  const address = {emailAddress:row.recipient_address};
  const apply = payload => db().withSystem(d => applyFeedback(d, {mail, ...payload}));
  const delivery = {eventType:'Delivery',delivery:{recipients:[row.recipient_address]}};
  const bounce = {notificationType:'Bounce',bounce:{bouncedRecipients:[address]}};
  assert.equal(await apply({eventType:'Delivery',delivery:{recipients:['unrelated@example.org']}}),'unmatched');
  assert.equal(await apply(delivery),'processed');
  await apply(bounce);
  await apply(bounce);
  await apply(delivery);
  const status = () => db().withSystem(d => d.one('SELECT status,error_detail FROM notification_deliveries WHERE id=$1',[row.id]));
  assert.equal((await status()).status,'bounced');
  await apply({notificationType:'Complaint',complaint:{complainedRecipients:[address]}});
  await apply(bounce);
  assert.equal((await status()).error_detail,'SES complaint');
  const tasks = await db().withSystem(d => d.many("SELECT id FROM work_queue_tasks WHERE interview_id=$1 AND category='failed_invitation'",[id]));
  assert.equal(tasks.length,1);
});

test('a candidate can book one offered replacement, cannot reassign a host or replay a selection',async () => {
  const c = await newCandidate();
  const r = await jordan.post('/api/interviews',{candidateId:c.id,jobId:job.id,roundId:job.humanRound.id,
    interviewerUserId:avery,date:daysAhead(112),time:'11:30',allowSlotChange:true});
  assert.equal(r.status,200);
  const guest = new Client();
  await guest.get(new URL(r.body.joinUrl).pathname);
  const url = '/api/interviews/'+r.body.interview.id+'/available-times';
  assert.equal((await jordan.get(url)).status,403);
  assert.equal((await (await signIn({candidate:'Maya Chen'})).get(url)).status,403);
  const setCalendar = status => db().withSystem(d => d.query(
    "UPDATE calendar_connections SET status=$1 WHERE user_id=$2 AND provider='google'",[status,avery]));
  try {
    await setCalendar('expired');
    const unavailable = await guest.get(url);
    assert.equal(unavailable.status,409);
    assert.match(unavailable.body.error,/calendar is unavailable/);
  } finally {
    await setCalendar('disconnected');
  }
  const offer = await guest.get(url);
  assert.equal(offer.status,200,JSON.stringify(offer.body));
  const {slots,version} = offer.body;
  assert.ok(slots.length);
  const choice = {...slots[0],version};
  assert.equal((await guest.post(url,{...choice,interviewerUserId:priya})).status,400);
  assert.equal((await guest.post(url,{...choice,time:'00:01'})).status,409);
  const responses = await Promise.all([guest.post(url,choice),guest.post(url,choice)]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,409],JSON.stringify(responses.map(r=>r.body)));
  assert.equal((await guest.get(url)).status,409);
  const updated = (await jordan.get('/api/interviews/'+r.body.interview.id)).body;
  assert.equal(updated.time,choice.time);
  assert.equal(updated.interviewerUserId,avery);
});
