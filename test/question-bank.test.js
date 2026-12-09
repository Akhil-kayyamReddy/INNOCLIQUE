// Question bank: platform-standard questions shared read-only with every
// organization, per-organization custom questions, and reuse in job kits.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, signIn, seedId } from './helpers.js';

before(startTestServer);
after(stopTestServer);

const LAMBDA_Q = 'How do you keep cold starts low for latency-sensitive Lambda APIs?';

test('organizations see the platform standard set plus only their own questions', async () => {
  const jordan = await signIn('Jordan Lee');
  const mine = await jordan.get('/api/question-bank');
  assert.equal(mine.status, 200);
  assert.equal(mine.body.counts.platform, 4);
  assert.equal(mine.body.counts.tenant, 1);
  const lambda = mine.body.questions.find((q) => q.question === LAMBDA_Q);
  assert.equal(lambda.scope, 'tenant');
  assert.equal(lambda.editable, true);
  assert.ok(mine.body.questions.filter((q) => q.scope === 'platform').every((q) => q.editable === false));

  const sam = await signIn('Sam Iyer'); // Meridian FinServe
  const theirs = await sam.get('/api/question-bank');
  assert.equal(theirs.body.counts.platform, 4);
  assert.equal(theirs.body.counts.tenant, 0);
  assert.ok(!theirs.body.questions.some((q) => q.question === LAMBDA_Q), 'Northstar questions stay inside Northstar');
  const forged = await sam.patch(`/api/question-bank/${lambda.id}`, { active: false });
  assert.equal(forged.status, 404, 'another tenant\'s question is invisible, not just read-only');

  for (const who of ['Avery Brooks', { candidate: 'Maya Chen' }]) {
    const c = await signIn(who);
    assert.equal((await c.get('/api/question-bank')).status, 403);
  }
});

test('custom questions: create, reject duplicates, edit, archive without losing fields', async () => {
  const jordan = await signIn('Jordan Lee');
  const created = await jordan.post('/api/question-bank', {
    question: 'How would you roll out a breaking API change to 40 ATS integrations?',
    sampleAnswer: 'Versioning, deprecation window, telemetry on old clients, contract tests and staged rollout.',
    type: 'system_design', difficulty: 'hard', skills: ['API Design', 'api design', 'Node.js'], minutes: 8
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.deepEqual(created.body.skills, ['api design', 'node.js'], 'tags are lower-cased and de-duplicated');
  assert.equal(created.body.author, 'Jordan Lee');

  const dup = await jordan.post('/api/question-bank', {
    question: created.body.question.toUpperCase(), sampleAnswer: 'Same question, different case should still be caught.'
  });
  assert.equal(dup.status, 409);

  const platformQ = (await jordan.get('/api/question-bank?scope=platform')).body.questions[0];
  const ro = await jordan.patch(`/api/question-bank/${platformQ.id}`, { difficulty: 'easy' });
  assert.equal(ro.status, 403);
  assert.match(ro.body.error, /read-only/);

  const edited = await jordan.patch(`/api/question-bank/${created.body.id}`, { difficulty: 'medium', rubric: '1 = no plan, 5 = versioned rollout with telemetry' });
  assert.equal(edited.body.difficulty, 'medium');
  assert.equal(edited.body.rubric, '1 = no plan, 5 = versioned rollout with telemetry');

  const archived = await jordan.patch(`/api/question-bank/${created.body.id}`, { active: false });
  assert.equal(archived.body.active, false);
  // Regression: a partial update must not reset fields it did not mention.
  assert.equal(archived.body.type, 'system_design');
  assert.equal(archived.body.minutes, 8);
  assert.deepEqual(archived.body.skills, ['api design', 'node.js']);
  assert.ok(!(await jordan.get('/api/question-bank')).body.questions.some((q) => q.id === created.body.id), 'archived questions are hidden by default');
  assert.ok((await jordan.get('/api/question-bank?archived=1')).body.questions.some((q) => q.id === created.body.id));

  const history = await jordan.get('/api/history?module=Question%20Bank');
  assert.ok(history.body.rows.some((r) => r.action === 'archived'), 'changes are in the audit history');
});

test('platform admins curate the standard set and cannot change organization questions', async () => {
  const morgan = await signIn('Morgan Hale');
  const list = await morgan.get('/api/question-bank');
  assert.equal(list.status, 200);
  assert.equal(list.body.canManagePlatform, true);
  assert.ok(list.body.questions.every((q) => q.scope === 'platform' && q.editable));

  const created = await morgan.post('/api/question-bank', {
    question: 'Describe how you would debug a memory leak in a long-running service.',
    sampleAnswer: 'Reproduce, heap snapshots over time, compare retainers, fix and add a regression check.',
    type: 'technical', skills: ['node.js', 'debugging']
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.scope, 'platform');

  const jordan = await signIn('Jordan Lee');
  const seen = (await jordan.get('/api/question-bank')).body.questions.find((q) => q.id === created.body.id);
  assert.equal(seen.scope, 'platform', 'new standard questions reach every organization');
  assert.equal(seen.editable, false);

  const lambdaId = seedId('qb-ns-1');
  const blocked = await morgan.patch(`/api/question-bank/${lambdaId}`, { active: false });
  assert.equal(blocked.status, 403);
});

test('jobs pull matching questions from the bank and save their own back', async () => {
  const jordan = await signIn('Jordan Lee');
  const jobId = seedId('job-1'); // Senior Full-Stack Engineer: node.js, typescript, aws lambda, react, postgresql
  const sugg = await jordan.get(`/api/jobs/${jobId}/bank-suggestions`);
  assert.equal(sugg.status, 200);
  const top = sugg.body.questions[0];
  assert.equal(top.question, LAMBDA_Q, 'best skill match ranks first');
  assert.deepEqual(top.matchedSkills.sort(), ['aws lambda', 'node.js']);

  const add = await jordan.post(`/api/jobs/${jobId}/questions/from-bank`, { ids: [top.id] });
  assert.deepEqual(add.body, { added: 1, skipped: 0 });
  const job = await jordan.get(`/api/jobs/${jobId}`);
  const inKit = job.body.questions.find((q) => q.q === LAMBDA_Q);
  assert.equal(inKit.origin, 'question_bank');

  const again = await jordan.post(`/api/jobs/${jobId}/questions/from-bank`, { ids: [top.id] });
  assert.deepEqual(again.body, { added: 0, skipped: 1 }, 'a question is never added to the same kit twice');
  const after = await jordan.get(`/api/jobs/${jobId}/bank-suggestions`);
  assert.ok(!after.body.questions.some((q) => q.id === top.id), 'questions already in the kit are not suggested');
  const used = (await jordan.get('/api/question-bank')).body.questions.find((q) => q.id === top.id);
  assert.equal(used.usedIn, 1);

  const own = job.body.questions.find((q) => q.origin !== 'question_bank');
  const saved = await jordan.post(`/api/jobs/${jobId}/questions/${own.id}/save-to-bank`);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.scope, 'tenant');
  assert.deepEqual(saved.body.skills, ['node.js', 'typescript', 'aws lambda', 'react', 'postgresql']);
  assert.equal(saved.body.usedIn, 1, 'the job question is linked to its new bank entry');
  const twice = await jordan.post(`/api/jobs/${jobId}/questions/${own.id}/save-to-bank`);
  assert.equal(twice.status, 409);

  const sam = await signIn('Sam Iyer');
  assert.equal((await sam.post(`/api/jobs/${jobId}/questions/from-bank`, { ids: [top.id] })).status, 404, 'another tenant\'s job is not found');
});
