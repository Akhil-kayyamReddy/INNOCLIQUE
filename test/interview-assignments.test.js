// Interviewers accept or decline the interviews they are assigned; a decline
// takes them off the interview and asks the hiring team to assign someone else.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, signIn, userId, daysAhead, db, seedId, Client } from './helpers.js';

let jordan; // recruiter who books the interviews
let averyC; // internal interviewer
let priyaC; // second recruiter, used as a replacement interviewer
let avery;
let priya;
let jordanId;
let tenant;
let job;

before(async () => {
  await startTestServer();
  [jordan, averyC, priyaC] = await Promise.all([signIn('Jordan Lee'), signIn('Avery Brooks'), signIn('Priya Shah')]);
  [avery, priya, jordanId] = await Promise.all([userId('Avery Brooks'), userId('Priya Shah'), userId('Jordan Lee')]);
  tenant = seedId('org-1');
  const jobs = (await jordan.get('/api/jobs')).body;
  job = jobs.find((j) => j.rounds.some((r) => r.mode === 'human_video' || r.modeLabel === 'Human 1:1 Video'));
  assert.ok(job, 'seed has a job with a human video round');
  job.humanRound = job.rounds.find((r) => r.mode === 'human_video' || r.modeLabel === 'Human 1:1 Video');
});
after(stopTestServer);

/** Reads as the tenant (row-level security applies). */
const rows = (sql, params) => db().withTx({ tenantId: tenant }, (t) => t.many(sql, params));

let n = 0;
/** A fresh candidate booked with `interviewer`, by default on a day of its own so bookings never overlap. */
async function book(interviewer = avery, { slot } = {}) {
  n += 1;
  const cand = await jordan.post('/api/candidates', {
    name: `Assignment Candidate ${n}`, email: `assignment.candidate.${n}@example.in`, jobId: job.id, resume: '5 yrs Node.js, PostgreSQL, AWS'
  });
  assert.equal(cand.status, 200, JSON.stringify(cand.body));
  slot = slot || { date: daysAhead(30 + n), time: '11:00' };
  const r = await jordan.post('/api/interviews', { candidateId: cand.body.id, jobId: job.id, roundId: job.humanRound.id, ...slot, interviewerUserId: interviewer });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { iv: r.body.interview, joinUrl: r.body.joinUrl, slot, candidateId: cand.body.id, email: `assignment.candidate.${n}@example.in` };
}

const invitesTo = async (email) => (await rows(
  `SELECT id FROM notification_deliveries WHERE trigger_event = 'candidate_invite' AND channel = 'email' AND recipient_address = $1`, [email])).length;

test('a new assignment waits for the interviewer; booking yourself counts as accepted', async () => {
  const { iv } = await book();
  assert.equal(iv.assignment.status, 'pending');
  assert.equal(iv.assignment.interviewerName, 'Avery Brooks');
  assert.equal(iv.needsInterviewer, false);

  const mine = (await averyC.get('/api/interviews')).body.find((i) => i.id === iv.id);
  assert.equal(mine.assignment.status, 'pending');
  const [alert] = await rows('SELECT title, detail FROM alerts WHERE recipient_user_id = $1 AND entity_id = $2', [avery, iv.id]);
  assert.equal(alert.title, 'New interview assigned');
  assert.match(alert.detail, /Accept or decline/);

  const self = await book(jordanId);
  assert.equal(self.iv.assignment.status, 'accepted');
  assert.ok(self.iv.assignment.respondedAt);
});

test('the seeded interview is waiting for Avery', async () => {
  const seeded = (await averyC.get('/api/interviews')).body.find((i) => i.id === seedId('int-1'));
  assert.equal(seeded.assignment.status, 'pending');
});

test('the assigned interviewer accepts, and accepting again changes nothing', async () => {
  const { iv } = await book();
  const r = await averyC.post(`/api/interviews/${iv.id}/accept`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.interview.assignment.status, 'accepted');
  assert.ok(r.body.interview.assignment.respondedAt);

  const again = await averyC.post(`/api/interviews/${iv.id}/accept`);
  assert.equal(again.status, 200);
  assert.equal(again.body.interview.assignment.respondedAt, r.body.interview.assignment.respondedAt);
  const logged = await rows(`SELECT 1 FROM entity_audit_logs WHERE entity_id = $1 AND action = 'interviewer_accepted'`, [iv.id]);
  assert.equal(logged.length, 1);
});

test('only the assigned interviewer can accept or decline', async () => {
  const { iv, joinUrl } = await book();
  assert.equal((await priyaC.post(`/api/interviews/${iv.id}/accept`)).status, 403);
  assert.equal((await jordan.post(`/api/interviews/${iv.id}/decline`, { reason: 'Not my interview' })).status, 403);

  const candidate = new Client();
  await candidate.get(new URL(joinUrl).pathname);
  assert.equal((await candidate.post(`/api/interviews/${iv.id}/accept`)).status, 403);

  const otherTenant = await signIn('Sam Iyer');
  assert.equal((await otherTenant.post(`/api/interviews/${iv.id}/decline`, { reason: 'Not my organization' })).status, 404);

  const [a] = await rows('SELECT status FROM interview_assignments WHERE interview_id = $1', [iv.id]);
  assert.equal(a.status, 'pending');
});

test('declining needs a reason, takes the interviewer off and asks the hiring team to reassign', async () => {
  const { iv, slot, email } = await book();
  assert.equal((await averyC.post(`/api/interviews/${iv.id}/decline`, {})).status, 400);
  assert.equal((await averyC.post(`/api/interviews/${iv.id}/decline`, { reason: ' x ' })).status, 400);

  const r = await averyC.post(`/api/interviews/${iv.id}/decline`, { reason: 'On leave that week' });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // The hiring team sees who declined and why; the interview keeps its time.
  const seen = (await jordan.get(`/api/interviews/${iv.id}`)).body;
  assert.equal(seen.interviewerUserId, null);
  assert.equal(seen.interviewer, 'Interviewer to be confirmed');
  assert.equal(seen.needsInterviewer, true);
  assert.equal(seen.statusCode, 'scheduled');
  assert.deepEqual([seen.assignment.status, seen.assignment.interviewerName, seen.assignment.declineReason], ['declined', 'Avery Brooks', 'On leave that week']);

  // Avery is off it entirely.
  assert.equal((await averyC.get('/api/interviews')).body.some((i) => i.id === iv.id), false);
  assert.equal((await averyC.get(`/api/interviews/${iv.id}`)).status, 403);
  const back = await averyC.post(`/api/interviews/${iv.id}/accept`);
  assert.equal(back.status, 409);
  assert.match(back.body.error, /already declined/);

  // A task for the recruiters, an alert and an email for whoever booked it.
  const tasks = await rows('SELECT title, status, queue_team, detail FROM work_queue_tasks WHERE interview_id = $1', [iv.id]);
  assert.equal(tasks.length, 1);
  assert.deepEqual([tasks[0].title, tasks[0].status, tasks[0].queue_team], ['Find a new interviewer', 'open', 'recruiter']);
  assert.match(tasks[0].detail, /Avery Brooks declined: On leave that week/);
  const [alert] = await rows('SELECT title, severity FROM alerts WHERE recipient_user_id = $1 AND entity_id = $2', [jordanId, iv.id]);
  assert.match(alert.title, /Avery Brooks declined/);
  assert.equal(alert.severity, 'warning');
  const [jordanEmail] = await rows('SELECT email FROM users WHERE id = $1', [jordanId]);
  const mails = await rows(`SELECT recipient_address, body FROM notification_deliveries WHERE trigger_event = 'scheduling_conflict' AND entity_id = $1`, [iv.id]);
  assert.deepEqual(mails.map((m) => m.recipient_address), [jordanEmail.email]);
  assert.match(mails[0].body, /On leave that week/);
  const [logged] = await rows(`SELECT summary_text FROM entity_audit_logs WHERE entity_id = $1 AND action = 'interviewer_declined'`, [iv.id]);
  assert.match(logged.summary_text, /On leave that week/);

  // The candidate is not told, and Avery's slot is free again.
  assert.equal(await invitesTo(email), 1);
  const other = await book(avery, { slot });
  assert.equal(other.iv.interviewerUserId, avery);
});

test('the candidate never sees who declined or why', async () => {
  const { iv, joinUrl } = await book();
  assert.equal((await averyC.post(`/api/interviews/${iv.id}/decline`, { reason: 'Conflict with a board review' })).status, 200);
  const candidate = new Client();
  await candidate.get(new URL(joinUrl).pathname);
  const list = await candidate.get('/api/interviews');
  const one = await candidate.get(`/api/interviews/${iv.id}`);
  for (const body of [list.body.find((i) => i.id === iv.id), one.body]) {
    assert.equal(body.interviewer, 'Interviewer to be confirmed');
    assert.equal('assignment' in body, false);
    assert.equal('needsInterviewer' in body, false);
  }
  assert.doesNotMatch(JSON.stringify([list.body, one.body]), /board review|Avery/);
});

test('reassigning after a decline asks the new interviewer and closes the task, without re-inviting the candidate', async () => {
  const { iv, slot, email } = await book();
  assert.equal((await averyC.post(`/api/interviews/${iv.id}/decline`, { reason: 'Travelling' })).status, 200);

  const noOne = await jordan.post(`/api/interviews/${iv.id}/reschedule`, slot);
  assert.equal(noOne.status, 400);
  assert.match(noOne.body.error, /Choose an interviewer: Avery Brooks declined/);
  const outsider = await jordan.post(`/api/interviews/${iv.id}/reschedule`, { ...slot, interviewerUserId: await userId('Sam Iyer') });
  assert.equal(outsider.status, 400);
  assert.match(outsider.body.error, /not an active member/);

  const r = await jordan.post(`/api/interviews/${iv.id}/reschedule`, { ...slot, interviewerUserId: priya });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.interview.interviewerUserId, priya);
  assert.equal(r.body.interview.needsInterviewer, false);
  assert.deepEqual([r.body.interview.assignment.status, r.body.interview.assignment.interviewerName], ['pending', 'Priya Shah']);

  const [task] = await rows('SELECT status FROM work_queue_tasks WHERE interview_id = $1', [iv.id]);
  assert.equal(task.status, 'completed');
  const [alert] = await rows('SELECT title FROM alerts WHERE recipient_user_id = $1 AND entity_id = $2', [priya, iv.id]);
  assert.equal(alert.title, 'New interview assigned');
  assert.equal(await invitesTo(email), 1, 'same time, so no new invite for the candidate');
  const history = await rows('SELECT status FROM interview_assignments WHERE interview_id = $1 ORDER BY created_at', [iv.id]);
  assert.deepEqual(history.map((h) => h.status), ['declined', 'pending']);

  const accepted = await priyaC.post(`/api/interviews/${iv.id}/accept`);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.interview.assignment.status, 'accepted');
});

test('moving the time asks the interviewer to accept again', async () => {
  const { iv, email } = await book();
  assert.equal((await averyC.post(`/api/interviews/${iv.id}/accept`)).status, 200);
  const r = await jordan.post(`/api/interviews/${iv.id}/reschedule`, { date: daysAhead(90), time: '15:00' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.interview.assignment.status, 'pending');
  const alerts = await rows('SELECT title FROM alerts WHERE recipient_user_id = $1 AND entity_id = $2 ORDER BY created_at', [avery, iv.id]);
  assert.deepEqual(alerts.map((a) => a.title), ['New interview assigned', 'Interview time changed']);
  assert.equal(await invitesTo(email), 2, 'the candidate hears about the new time');

  // Someone who moves their own interview has nobody to ask.
  const self = await book(jordanId);
  const moved = await jordan.post(`/api/interviews/${self.iv.id}/reschedule`, { date: daysAhead(91), time: '15:00' });
  assert.equal(moved.body.interview.assignment.status, 'accepted');
});

test('no responses once an interview is cancelled; cancelling closes the reassignment task', async () => {
  const { iv } = await book();
  assert.equal((await jordan.post(`/api/interviews/${iv.id}/cancel`, {})).status, 200);
  assert.equal((await averyC.post(`/api/interviews/${iv.id}/accept`)).status, 409);
  assert.equal((await averyC.post(`/api/interviews/${iv.id}/decline`, { reason: 'Too late now' })).status, 409);

  const declined = await book();
  assert.equal((await averyC.post(`/api/interviews/${declined.iv.id}/decline`, { reason: 'Unwell' })).status, 200);
  assert.equal((await jordan.post(`/api/interviews/${declined.iv.id}/cancel`, {})).status, 200);
  const [task] = await rows('SELECT status FROM work_queue_tasks WHERE interview_id = $1', [declined.iv.id]);
  assert.equal(task.status, 'completed');
});

test('two declines at the same moment: exactly one goes through', async () => {
  const { iv } = await book();
  const results = await Promise.all([
    averyC.post(`/api/interviews/${iv.id}/decline`, { reason: 'First click' }),
    averyC.post(`/api/interviews/${iv.id}/decline`, { reason: 'Second click' })
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await rows(`SELECT 1 FROM interview_assignments WHERE interview_id = $1 AND status = 'declined'`, [iv.id])).length, 1);
  assert.equal((await rows('SELECT 1 FROM work_queue_tasks WHERE interview_id = $1', [iv.id])).length, 1);
});
