import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, signIn, db, seedId, DEVICE, userId } from './helpers.js';

before(startTestServer);
after(stopTestServer);

test('the assigned interviewer alone can autosave evidence and review it before submission', async () => {
  const host = await signIn('Avery Brooks'), recruiter = await signIn('Jordan Lee');
  const candidate = await signIn({ candidate: 'Maya Chen' }), other = await signIn('Sam Iyer');
  const id = seedId('int-1'), base = '/api/interviews/' + id;
  const room = base + '/room', path = room + '/notes';
  const blank = { revision: 0, strengths: '', gaps: '', evidence: [] };
  assert.equal((await host.put(path, blank)).status, 409);
  assert.equal((await host.post(room + '/join', { device: DEVICE })).status, 200);
  const live = (await host.get(room)).body;
  assert.match((await host.get(path)).headers.get('cache-control'), /no-store/);
  assert.deepEqual(live.privateNotes, blank);
  const [question] = live.questions;
  const note = { id: question.id, text: 'Private observation <script>' };
  const draft = { ...blank, strengths: 'Clear descriptions', gaps: 'Check scope', evidence: [note] };
  for (const who of [candidate, recruiter, other]) {
    assert.ok([403,404].includes((await who.put(path, draft)).status));
    assert.ok([403,404].includes((await who.get(path)).status));
  }
  for (const evidence of [[{ ...note, id }], [note, note], [{...note, text: 'x'.repeat(2001)}]]) {
    assert.equal((await host.put(path, { ...draft, evidence })).status, 400);
  }
  const results = await Promise.all([host.put(path, draft), host.put(path, draft)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200,409]);
  const saved = (await host.get(path)).body;
  assert.deepEqual(saved, { ...draft, revision: 1, evidence: [{...note, prompt: question.q}] });
  assert.deepEqual((await host.get(room)).body.privateNotes, saved);
  for (const who of [candidate, recruiter]) {
    const view = (await who.get(room)).body;
    assert.equal(view.privateNotes, undefined);
    assert.ok(!JSON.stringify(view).includes(note.text));
  }
  const count = ctx => db().withTx(ctx, tx => tx.val('SELECT count(*) FROM interviewer_notes'));
  const tenantId = seedId('org-1');
  assert.equal(await count({tenantId, userId: await userId('Jordan Lee')}), 0);
  assert.equal(await count({tenantId, userId: await userId('Avery Brooks')}), 1);
  assert.deepEqual((await host.put(path, { ...draft, revision: 1 })).body, { revision: 2 });
  assert.equal((await host.post(room + '/end')).status, 200);
  assert.equal((await host.put(path, { ...blank, revision: 2 })).status, 409);
  const sc = { score: 82, verdict: 'Advance', strengths: 'Reviewed evidence' };
  assert.equal((await recruiter.post(base + '/scorecard', sc)).status, 200);
  assert.equal((await host.get(path)).body.revision, 2);
  assert.equal((await host.post(base + '/scorecard', {...sc, notesRevision: 1})).status, 409);
  assert.equal((await host.post(base + '/scorecard', {...sc, notesRevision: 2})).status, 200);
  assert.deepEqual((await host.get(path)).body, blank);
  assert.equal(await count({system:true}), 0);
  const report = await recruiter.get('/api/reports/' + id);
  assert.equal(report.status, 200);
  assert.ok(!JSON.stringify(report.body).includes(note.text));
});

test('unsent notes expire with the transcript and are purged even without transcript segments', async () => {
  const id = seedId('int-1'), path = '/api/interviews/' + id + '/room/notes';
  const host = await signIn('Avery Brooks');
  await db().withSystem(async tx => {
    await tx.query(`UPDATE interviews SET actual_started_at=now()-interval '501 days',
      actual_ended_at=now()-interval '500 days',status='completed' WHERE id=$1`, [id]);
    await tx.query(`INSERT INTO interviewer_notes(tenant_id,interview_id,reviewer_id,content)
      SELECT tenant_id,id,interviewer_user_id,'{"strengths":"Expired"}' FROM interviews WHERE id=$1`, [id]);
  });
  assert.equal((await host.get(path)).body.revision, 0);
  const { handlers } = await import('../src/worker.js');
  await db().withSystem(tx => handlers.dpdp_retention_sweep(tx));
  assert.equal(await db().withSystem(tx => tx.val('SELECT count(*) FROM interviewer_notes')), 0);
});

test('an external expert gets a separate draft and cancelled calls leave no orphan notes', async () => {
  const id = seedId('int-1'), expertId = await userId('Alex Morgan');
  const path = '/api/interviews/' + id + '/room/notes';
  const expert = await signIn('Alex Morgan'), former = await signIn('Avery Brooks');
  await db().withSystem(async tx => {
    await tx.query(`INSERT INTO interviewer_notes(tenant_id,interview_id,reviewer_id,content)
      VALUES ($1,$2,$3,'{"strengths":"Former interviewer"}')`, [seedId('org-1'), id, seedId('u-avery')]);
    await tx.query(`UPDATE interviews SET interviewer_user_id=$2, status='in_progress',
      actual_started_at=now(),actual_ended_at=NULL WHERE id=$1`, [id, expertId]);
    await tx.query(`UPDATE interview_participants SET user_id=$2, joined_at=now(), left_at=NULL
      WHERE interview_id=$1 AND room_role='host'`, [id, expertId]);
  });
  assert.equal((await former.get(path)).status, 403);
  const initial = (await expert.get(path)).body;
  assert.equal(initial.revision, 0);
  assert.equal((await expert.put(path, {...initial, strengths:'Expert observation'})).status, 200);
  const { handlers } = await import('../src/worker.js');
  const sweep = () => db().withSystem(tx => handlers.dpdp_retention_sweep(tx));
  await sweep();
  const reviewers = () => db().withSystem(tx => tx.many('SELECT reviewer_id FROM interviewer_notes'));
  assert.deepEqual(await reviewers(), [{ reviewer_id: expertId }]);
  await db().withSystem(tx => tx.query("UPDATE interviews SET status='cancelled' WHERE id=$1", [id]));
  await sweep();
  assert.deepEqual(await reviewers(), []);
});
