// Question kit review: a recruiter asks for a round's questions to be checked,
// whoever holds the queue task reviews them, and an approval only lasts until
// the questions change.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, signIn, userId, daysAhead, db, seedId, Client } from './helpers.js';

let jordan; // recruiter who asks for reviews
let priya; // another recruiter
let avery; // internal interviewer
let alex; // external expert
let isha; // organization admin
const ids = {};

before(async () => {
  await startTestServer();
  [jordan, priya, avery, alex, isha] = await Promise.all(['Jordan Lee', 'Priya Shah', 'Avery Brooks', 'Alex Morgan', 'Isha Rao'].map((n) => signIn(n)));
  for (const [k, n] of [['jordan', 'Jordan Lee'], ['priya', 'Priya Shah'], ['avery', 'Avery Brooks'], ['alex', 'Alex Morgan'], ['isha', 'Isha Rao']]) ids[k] = await userId(n);
});
after(stopTestServer);

const rows = (sql, params) => db().withTx({ tenantId: seedId('org-1') }, (t) => t.many(sql, params));
const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };

let n = 0;
/** A new one-round job with two questions; its kit starts as a draft. */
async function newJob(roundType = 'Human 1:1 Video') {
  n += 1;
  const job = ok(await jordan.post('/api/jobs', {
    title: `Kit Review Role ${n}`, department: 'Engineering', roundType, description: 'Build and run Node.js services on AWS with PostgreSQL.',
    questions: [{ q: 'How do you design an idempotent API?', sample: 'Idempotency keys and unique constraints.' }, { q: 'Describe an outage you fixed.', sample: 'Detection, mitigation, root cause.' }]
  }));
  return { id: job.id, roundId: job.rounds[0].id, title: job.title };
}
const ask = (job, body = {}, client = jordan) => client.post(`/api/jobs/${job.id}/rounds/${job.roundId}/review`, body);
const kitOf = async (job, i = 0) => ok(await jordan.get(`/api/jobs/${job.id}`)).kits[i];
const review = async (client, id) => ok(await client.get(`/api/kit-reviews/${id}`));
const decide = async (client, id, body) => client.post(`/api/kit-reviews/${id}/decision`, { version: (await jordan.get(`/api/kit-reviews/${id}`)).body.version, ...body });

test('a named reviewer gets the task, approves the kit, and the requester is told', async () => {
  const job = await newJob();
  assert.deepEqual([(await kitOf(job)).status, (await kitOf(job)).review], ['draft', null]);
  const { id } = ok(await ask(job, { reviewerUserId: ids.avery, note: 'Hard enough for a senior?' }));
  const kit = await kitOf(job);
  assert.deepEqual([kit.status, kit.review.reviewer, kit.review.requestedBy], ['in_review', 'Avery Brooks', 'Jordan Lee']);

  const task = ok(await avery.get('/api/queue?filter=Mine')).find((t) => t.kitReviewId === id);
  assert.equal(task.title, 'Review interview questions');
  assert.match(task.history[0], /Hard enough for a senior/);
  const [alert] = await rows('SELECT title FROM alerts WHERE recipient_user_id = $1 AND entity_id = $2', [ids.avery, task.id]);
  assert.match(alert.title, /Review interview questions/);

  // Avery cannot open the job itself, but the review shows what is needed to judge the questions.
  assert.equal((await avery.get(`/api/jobs/${job.id}`)).status, 403);
  const r = await review(avery, id);
  assert.deepEqual([r.mine, r.questions.length, r.requestNote, r.job.title], [true, 2, 'Hard enough for a senior?', job.title]);

  const done = ok(await decide(avery, id, { decision: 'approve', note: 'Good set' }));
  assert.deepEqual([done.open, done.outcome, done.reviewer, done.round.status], [false, 'approved', 'Avery Brooks', 'approved']);
  assert.equal((await kitOf(job)).status, 'approved');
  const [t] = await rows('SELECT status, completed_by FROM work_queue_tasks WHERE id = $1', [task.id]);
  assert.deepEqual([t.status, t.completed_by], ['completed', ids.avery]);
  const told = await rows('SELECT title, detail, severity FROM alerts WHERE recipient_user_id = $1 AND entity_id = $2', [ids.jordan, job.id]);
  assert.equal(told.length, 1);
  assert.match(told[0].title, /Avery Brooks approved/);
  assert.match(told[0].detail, /Good set/);
  assert.equal((await decide(avery, id, { decision: 'approve' })).status, 409, 'a closed review takes no second decision');
});

test('asking for changes needs a note, sends the kit back to draft, and it can be reviewed again', async () => {
  const job = await newJob();
  const { id } = ok(await ask(job, { reviewerUserId: ids.avery }));
  assert.equal((await decide(avery, id, { decision: 'request_changes' })).status, 400);
  assert.equal((await decide(avery, id, { decision: 'request_changes', note: '  ' })).status, 400);
  ok(await decide(avery, id, { decision: 'request_changes', note: 'Q2 is too vague' }));
  const kit = await kitOf(job);
  assert.deepEqual([kit.status, kit.label, kit.changesRequested, kit.review.decisionNote], ['draft', 'Changes requested', true, 'Q2 is too vague']);
  const [told] = await rows('SELECT severity, detail FROM alerts WHERE recipient_user_id = $1 AND entity_id = $2', [ids.jordan, job.id]);
  assert.equal(told.severity, 'warning');
  assert.match(told.detail, /Q2 is too vague/);

  const second = ok(await ask(job, { reviewerUserId: ids.alex }));
  ok(await decide(alex, second.id, { decision: 'approve' }));
  assert.equal((await kitOf(job)).status, 'approved');
});

test('the review follows the queue task: claim, release and hand off', async () => {
  const job = await newJob();
  const { id } = ok(await ask(job));
  assert.equal((await kitOf(job)).status, 'expert_requested');
  const r = await review(avery, id);
  assert.deepEqual([r.mine, r.canClaim, r.reviewer], [false, true, null]);
  assert.equal((await decide(avery, id, { decision: 'approve' })).status, 409, 'claim it first');

  // The person who asked cannot review their own questions.
  const self = await jordan.post(`/api/queue/${r.taskId}/claim`);
  assert.equal(self.status, 409);
  assert.match(self.body.error, /cannot also do it/);
  assert.equal((await kitOf(job)).status, 'expert_requested', 'the refused claim left nothing behind');

  ok(await avery.post(`/api/queue/${r.taskId}/claim`));
  assert.deepEqual([(await kitOf(job)).status, (await kitOf(job)).review.reviewer], ['in_review', 'Avery Brooks']);
  ok(await avery.post(`/api/queue/${r.taskId}/release`));
  assert.equal((await kitOf(job)).status, 'expert_requested');

  ok(await avery.post(`/api/queue/${r.taskId}/claim`));
  const toRequester = await avery.post(`/api/queue/${r.taskId}/handoff`, { toUserId: ids.jordan, note: 'Back to you' });
  assert.equal(toRequester.status, 409);
  ok(await avery.post(`/api/queue/${r.taskId}/handoff`, { toUserId: ids.alex, note: 'You know this area' }));
  assert.equal((await kitOf(job)).review.reviewer, 'Alex Morgan');
  assert.equal((await decide(avery, id, { decision: 'approve' })).status, 403, 'no longer the reviewer');

  // The task cannot be ticked off without a decision.
  const tick = await alex.post(`/api/queue/${r.taskId}/complete`);
  assert.equal(tick.status, 409);
  assert.match(tick.body.error, /approve the questions or ask for changes/);
  ok(await decide(alex, id, { decision: 'approve' }));
});

test('a decision and a release or hand-off at the same moment never reopen a finished review', async () => {
  for (const move of ['release', 'handoff', 'release', 'handoff']) {
    const job = await newJob();
    const { id } = ok(await ask(job, { reviewerUserId: ids.avery }));
    const { taskId, version } = await review(avery, id);
    const [decided, moved] = await Promise.all([
      avery.post(`/api/kit-reviews/${id}/decision`, { decision: 'approve', version }),
      avery.post(`/api/queue/${taskId}/${move}`, move === 'handoff' ? { toUserId: ids.alex, note: 'Over to you' } : {})
    ]);
    const approved = decided.status === 200;
    assert.equal(moved.status, approved ? 409 : 200, `${move}: exactly one goes through`);
    const [task] = await rows('SELECT status FROM work_queue_tasks WHERE id = $1', [taskId]);
    assert.deepEqual([task.status, (await kitOf(job)).status],
      approved ? ['completed', 'approved'] : move === 'handoff' ? ['claimed', 'in_review'] : ['open', 'expert_requested']);
  }
});

test('changing the questions ends an approval, however they change', async () => {
  const job = await newJob();
  const approve = async () => {
    const { id } = ok(await ask(job, { reviewerUserId: ids.avery }));
    ok(await decide(avery, id, { decision: 'approve' }));
    assert.equal((await kitOf(job)).status, 'approved');
  };
  const bank = async () => ok(await jordan.get(`/api/jobs/${job.id}/bank-suggestions`)).questions[0].id;
  const changes = {
    add: () => jordan.post(`/api/jobs/${job.id}/questions`, { q: 'What does a good runbook contain?', sample: 'Symptoms, checks, rollback.' }),
    generate: () => jordan.post(`/api/jobs/${job.id}/questions/generate`, { count: 1 }),
    bank: async () => jordan.post(`/api/jobs/${job.id}/questions/from-bank`, { ids: [await bank()] }),
    remove: async () => jordan.del(`/api/jobs/${job.id}/questions/${(await jordan.get(`/api/jobs/${job.id}`)).body.questions[0].id}`)
  };
  for (const [how, change] of Object.entries(changes)) {
    await approve();
    ok(await change());
    assert.equal((await kitOf(job)).status, 'draft', `${how} reopens the kit`);
  }
  const logged = await rows(`SELECT 1 FROM entity_audit_logs WHERE entity_id = $1 AND action = 'kit_reopened'`, [job.id]);
  assert.equal(logged.length, 4);
});

test('a reviewer never approves questions they have not seen', async () => {
  const job = await newJob();
  const { id } = ok(await ask(job, { reviewerUserId: ids.avery }));
  const seen = await review(avery, id);
  ok(await jordan.post(`/api/jobs/${job.id}/questions`, { q: 'Added while Avery was reading?', sample: 'Yes, it was.' }));
  assert.equal((await kitOf(job)).status, 'in_review', 'editing does not cancel the review');
  const stale = await avery.post(`/api/kit-reviews/${id}/decision`, { decision: 'approve', version: seen.version });
  assert.equal(stale.status, 409);
  assert.match(stale.body.error, /changed while you were reviewing/);

  // Adding and approving at the same moment never leaves an unseen question approved.
  const fresh = await review(avery, id);
  const [added, approved] = await Promise.all([
    jordan.post(`/api/jobs/${job.id}/questions`, { q: 'Added at the same moment?', sample: 'Right then.' }),
    avery.post(`/api/kit-reviews/${id}/decision`, { decision: 'approve', version: fresh.version })
  ]);
  assert.equal(added.status, 200);
  assert.ok([200, 409].includes(approved.status));
  assert.equal((await kitOf(job)).status, approved.status === 200 ? 'draft' : 'in_review');
});

test('the reviewer can add questions, marked as expert contributed', async () => {
  const job = await newJob();
  const { id } = ok(await ask(job, { reviewerUserId: ids.alex }));
  assert.equal((await avery.post(`/api/kit-reviews/${id}/questions`, { q: 'Not my review?', sample: 'No.' })).status, 403);
  assert.equal((await priya.post(`/api/kit-reviews/${id}/questions`, { q: 'Not my review?', sample: 'No.' })).status, 403);
  const r = ok(await alex.post(`/api/kit-reviews/${id}/questions`, { q: 'How would you shard this?', sample: 'By tenant, then time.', type: 'system_design' }));
  const last = r.questions.at(-1);
  assert.deepEqual([r.questions.length, last.origin, last.type], [3, 'expert_contributed', 'system_design']);
  ok(await alex.post(`/api/kit-reviews/${id}/decision`, { decision: 'approve', version: r.version }));
});

test('who can ask, and for what', async () => {
  const job = await newJob('AI Voice + Human 1:1');
  assert.equal((await ask(job, {}, avery)).status, 403);
  assert.equal((await ask(job, { reviewerUserId: ids.jordan })).status, 400, 'not yourself');
  assert.equal((await ask(job, { reviewerUserId: await userId('Sam Iyer') })).status, 400, 'not someone from another organization');
  const second = ok(await jordan.get(`/api/jobs/${job.id}`)).rounds[1];
  const empty = await jordan.post(`/api/jobs/${job.id}/rounds/${second.id}/review`, {});
  assert.equal(empty.status, 400);
  assert.match(empty.body.error, /Add questions/);
  const other = await newJob();
  assert.equal((await jordan.post(`/api/jobs/${job.id}/rounds/${other.roundId}/review`, {})).status, 404, 'a round of another job');

  const both = await Promise.all([ask(job, { reviewerUserId: ids.avery }), ask(job, {}, priya)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], 'one open review per round');
  assert.equal((await rows('SELECT 1 FROM job_kit_reviews WHERE round_id = $1', [job.roundId])).length, 1);
});

test('reviews stay private to the hiring team, the reviewer and the organization', async () => {
  const job = await newJob();
  const { id } = ok(await ask(job, { reviewerUserId: ids.avery }));
  assert.equal((await alex.get(`/api/kit-reviews/${id}`)).status, 403);
  assert.equal((await priya.get(`/api/kit-reviews/${id}`)).status, 200);
  const sam = await signIn('Sam Iyer');
  assert.equal((await sam.get(`/api/kit-reviews/${id}`)).status, 404);
  assert.equal((await sam.post(`/api/kit-reviews/${id}/withdraw`)).status, 404);
  assert.equal((await (await signIn({ candidate: 'Maya Chen' })).get(`/api/kit-reviews/${id}`)).status, 403);
  assert.equal((await new Client().get(`/api/kit-reviews/${id}`)).status, 401);
  const leaked = await db().withTx({ tenantId: seedId('org-2') }, (t) => t.many('SELECT id FROM job_kit_reviews'));
  assert.equal(leaked.length, 0);
});

test('withdrawing closes the task, tells the reviewer and frees the round', async () => {
  const job = await newJob();
  const { id } = ok(await ask(job, { reviewerUserId: ids.avery }));
  const { taskId } = await review(avery, id);
  assert.equal((await avery.post(`/api/kit-reviews/${id}/withdraw`)).status, 403);
  ok(await isha.post(`/api/kit-reviews/${id}/withdraw`));
  assert.deepEqual([(await kitOf(job)).status, (await kitOf(job)).label], ['draft', 'Draft']);
  assert.equal((await rows('SELECT status FROM work_queue_tasks WHERE id = $1', [taskId]))[0].status, 'completed');
  const alerts = await rows('SELECT title FROM alerts WHERE recipient_user_id = $1 AND entity_id = $2 ORDER BY created_at', [ids.avery, taskId]);
  assert.match(alerts.at(-1).title, /no longer needed/);
  assert.equal((await decide(avery, id, { decision: 'approve' })).status, 409);
  ok(await ask(job));
});

test('scheduling warns while a kit is being reviewed or was sent back, and never blocks', async () => {
  const job = await newJob();
  const cand = ok(await jordan.post('/api/candidates', { name: 'Kit Candidate', email: 'kit.candidate@example.in', jobId: job.id, resume: '5 yrs Node.js' }));
  let day = 40;
  const schedule = async () => {
    day += 1;
    const r = ok(await jordan.post('/api/interviews', { candidateId: cand.id, jobId: job.id, roundId: job.roundId, date: daysAhead(day), time: '11:00', interviewerUserId: ids.priya }));
    return r.warnings.filter((w) => /questions/.test(w));
  };
  assert.deepEqual(await schedule(), [], 'teams that do not use reviews are not nagged');
  const { id } = ok(await ask(job, { reviewerUserId: ids.avery }));
  assert.match((await schedule())[0], /still being reviewed/);
  ok(await decide(avery, id, { decision: 'request_changes', note: 'Too easy' }));
  assert.match((await schedule())[0], /asked for changes/);
  const again = ok(await ask(job, { reviewerUserId: ids.avery }));
  ok(await decide(avery, again.id, { decision: 'approve' }));
  assert.deepEqual(await schedule(), []);
});

test('the seeded Product Designer kit is waiting for Avery', async () => {
  const task = ok(await avery.get('/api/queue')).find((t) => t.kitReviewId === seedId('kit-1'));
  assert.equal(task.ownerId, ids.avery);
  assert.equal((await review(avery, seedId('kit-1'))).questions.length, 2);
});
