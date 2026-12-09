import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, signIn, userId, db } from './helpers.js';

let tenantId;
let taskNo = 0;
/** Puts a fresh open task in the recruiters' queue. */
async function freshTask() {
  const { createTask } = await import('../src/services/queue.js');
  taskNo += 1;
  const t = await db().withTx({ tenantId }, (tx) => createTask(tx, tenantId, { category: 'scheduling_conflict', title: `Test task ${taskNo}`, detail: 'From the test suite' }));
  return (await jordan.get('/api/queue')).body.find((x) => x.id === t.id);
}

let jordan;
let priya;

before(async () => {
  await startTestServer();
  [jordan, priya] = await Promise.all([signIn('Jordan Lee'), signIn('Priya Shah')]);
  tenantId = (await jordan.get('/api/auth/me')).body.tenant.id;
});
after(stopTestServer);

test('work queue: concurrent claims — exactly one recruiter wins', async () => {
  const task = await freshTask();
  const [a, b] = await Promise.all([jordan.post(`/api/queue/${task.id}/claim`), priya.post(`/api/queue/${task.id}/claim`)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const loser = a.status === 409 ? a : b;
  assert.match(loser.body.error, /Already claimed by (Jordan Lee|Priya Shah)/);
});

test('work queue: only the owner (or an admin) can hand off or complete', async () => {
  const task = await freshTask();
  assert.ok(task, 'reschedule request created a queue task');
  assert.equal((await jordan.post(`/api/queue/${task.id}/claim`)).status, 200);

  const notOwner = await priya.post(`/api/queue/${task.id}/complete`, { note: 'sneaky' });
  assert.equal(notOwner.status, 403);

  const handoff = await jordan.post(`/api/queue/${task.id}/handoff`, { toUserId: await userId('Priya Shah'), note: 'Over to you' });
  assert.equal(handoff.status, 200);
  assert.equal(handoff.body.to, 'Priya Shah');

  // Priya got an alert about it, and now owns the task.
  const alerts = (await priya.get('/api/alerts')).body.alerts;
  assert.ok(alerts.some((x) => x.title.startsWith('Task handed to you')));
  assert.equal((await jordan.post(`/api/queue/${task.id}/complete`)).status, 403);
  assert.equal((await priya.post(`/api/queue/${task.id}/complete`, { note: 'Done' })).status, 200);

  const done = (await priya.get('/api/queue?filter=All')).body.find((t) => t.id === task.id);
  assert.equal(done.done, true);
  const trail = done.history.map((h) => (typeof h === 'string' ? h : JSON.stringify(h))).join(' | ');
  assert.match(trail, /claimed/i);
  assert.match(trail, /hand|Priya/i);
  assert.match(trail, /complet/i);
  assert.equal((await jordan.post(`/api/queue/${task.id}/claim`)).status, 409, 'completed tasks cannot be re-claimed');
});

test('a candidate asking for a new time creates a queue task and an alert', async () => {
  const maya = await signIn({ candidate: 'Maya Chen' });
  const iv = (await maya.get('/api/interviews')).body.find((i) => i.statusCode === 'scheduled');
  const r = await maya.post(`/api/interviews/${iv.id}/request-reschedule`, { reason: 'Exam clash', preferred: 'Any evening next week' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const q = (await jordan.get('/api/queue')).body.filter((t) => t.interviewId === iv.id && !t.done);
  assert.equal(q.length, 1);
  assert.equal((await jordan.get(`/api/interviews/${iv.id}`)).body.statusCode, 'reschedule_requested');
  assert.ok((await jordan.get('/api/alerts')).body.alerts.some((a) => a.title === 'Reschedule requested'));
});

test('handoff requires a note', async () => {
  const task = await freshTask();
  assert.equal((await jordan.post(`/api/queue/${task.id}/claim`)).status, 200);
  const r = await jordan.post(`/api/queue/${task.id}/handoff`, { toTeam: 'shared', note: '' });
  assert.equal(r.status, 400);
});

test('CSV import: creates, de-duplicates and reports invalid rows', async () => {
  const job = (await jordan.get('/api/jobs')).body[0];
  const existing = (await jordan.get('/api/candidates')).body.find((c) => c.applicationCount === 1 && c.jobId !== job.id);
  const applied = (await jordan.get('/api/candidates')).body.find((c) => c.jobId === job.id);
  const csv = [
    'name,email,phone,resume',
    'Asha Iyer,asha.iyer@example.in,+919800000001,6 yrs Python and Django',
    'Asha Iyer,ASHA.IYER@example.in,,same person again in the file',
    `${existing.name},${existing.email},,already in the talent pool (other job)`,
    `${applied.name},${applied.email},,already applied to this job`,
    'Bad Row,not-an-email,,x',
    'Vikram Rao,vikram.rao@example.in,,4 yrs Go'
  ].join('\n');
  const r = await jordan.post('/api/candidates/import', { jobId: job.id, csv, fileName: 'batch.csv' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.rows.map((x) => x.outcome), ['created', 'duplicate_skipped', 'reused', 'duplicate_skipped', 'invalid_row', 'created']);
  assert.deepEqual([r.body.created, r.body.reused, r.body.duplicate_skipped, r.body.invalid_row], [2, 1, 2, 1]);
  assert.match(r.body.rows[4].error, /email/i);

  // Importing the same file again creates nobody new.
  const again = await jordan.post('/api/candidates/import', { jobId: job.id, csv, fileName: 'batch.csv' });
  assert.equal(again.body.created, 0);

  const names = (await jordan.get('/api/candidates')).body.map((c) => c.name);
  assert.equal(names.filter((n) => n === 'Asha Iyer').length, 1);
});

test('adding a candidate scores the resume against the job', async () => {
  const job = (await jordan.get('/api/jobs')).body[0];
  const r = await jordan.post('/api/candidates', { name: 'Meera Nair', email: 'meera.nair@example.in', jobId: job.id, resume: job.mustHaveSkills?.join(', ') || 'experience' });
  assert.equal(r.status, 200);
  assert.ok(r.body.match >= 0 && r.body.match <= 100);
  const dup = await jordan.post('/api/candidates', { name: 'Meera Nair', email: 'meera.nair@example.in', jobId: job.id });
  assert.ok(dup.status === 409 || dup.body.reused === true, 'same email in the same job is not duplicated');
});

test('audit history records who did what', async () => {
  const h = (await jordan.get('/api/history')).body;
  assert.ok(h.rows.some((r) => /claimed/i.test(r.action || r.detail || r.summary || '')));
  const csv = await jordan.get('/api/history.csv');
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
});

test('sidebar nav counts match the lists they badge, scoped by role', async () => {
  const counts = (await jordan.get('/api/nav-counts')).body;
  const jobs = (await jordan.get('/api/jobs')).body;
  const cands = (await jordan.get('/api/candidates')).body;
  const queue = (await jordan.get('/api/queue?filter=Open')).body;
  assert.equal(counts.jobs, (jobs.jobs || jobs).length);
  assert.equal(counts.candidates, (cands.candidates || cands).length);
  assert.equal(counts.queue, queue.length);
  assert.ok(queue.some((t) => t.title === 'Complete interviewer scorecard'), 'recruiters see the shared interviewer scorecard task');

  const avery = await signIn('Avery Brooks');
  const mine = (await avery.get('/api/nav-counts')).body;
  assert.equal(mine.jobs, undefined, 'interviewers get no hiring counts');
  const assigned = (await avery.get('/api/interviews')).body;
  const list = assigned.interviews || assigned;
  assert.equal(mine.interviews, list.filter((i) => ['scheduled', 'in_progress', 'reschedule_requested'].includes(i.statusCode)).length);
  assert.ok(mine.interviews >= 1, 'Avery has an assigned interview');
});
