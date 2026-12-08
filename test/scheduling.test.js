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
