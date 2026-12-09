// Failed background jobs console: overview, replay, dismiss, run now, and who can see it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, signIn, seedId, db, runWorker } from './helpers.js';

before(startTestServer);
after(stopTestServer);

const sys = (fn) => db().withSystem(fn);
const failedFor = (list, jobKey) => list.find((d) => d.jobId === seedId(jobKey));

test('platform admins see queue health, failed jobs and jobs waiting to retry', async () => {
  const morgan = await signIn('Morgan Hale');
  const o = await morgan.get('/api/platform/jobs');
  assert.equal(o.status, 200, JSON.stringify(o.body));
  assert.equal(o.body.counts.failed, 2);
  assert.equal(o.body.counts.retrying, 1);
  assert.ok(o.body.counts.completed_24h >= 4);
  assert.deepEqual(o.body.retrying.map((r) => [r.label, r.about, r.attempts]), [['Refresh job scoreboard', 'Job: Senior Full-Stack Engineer', 2]]);
  assert.ok(o.body.byType.some((t) => t.type === 'send_notification' && t.failed === 1));

  const failed = await morgan.get('/api/platform/jobs/failed');
  assert.equal(failed.body.length, 2);
  const mail = failedFor(failed.body, 'bgj-1');
  assert.equal(mail.label, 'Send notification');
  assert.equal(mail.error, 'connect ETIMEDOUT 52.95.4.10:587');
  assert.equal(mail.about, 'email · reminder 1h (delivery failed)');
  assert.match(mail.org, /Northstar/);
  assert.equal(mail.state, 'open');
  assert.deepEqual((await morgan.get('/api/platform/jobs/failed?type=refresh_job_scoreboard')).body.map((d) => d.jobId), [seedId('bgj-2')]);
  assert.equal((await morgan.get('/api/platform/jobs/failed?status=nope')).status, 400);
});

test('tenants cannot see the console or read dead letters at all', async () => {
  for (const who of ['Isha Rao', 'Jordan Lee', 'Sam Iyer']) {
    const c = await signIn(who);
    assert.equal((await c.get('/api/platform/jobs')).status, 403, who);
    assert.equal((await c.get('/api/platform/jobs/failed')).status, 403, who);
    assert.equal((await c.post('/api/platform/jobs/failed/replay', { ids: [seedId('bgj-1')] })).status, 403, who);
  }
  const rows = await db().withTx({ tenantId: seedId('org-1') }, (t) => t.many('SELECT id FROM job_dead_letters'));
  assert.deepEqual(rows, [], 'row-level security hides dead letters from tenant sessions');
});

test('replaying a failed notification re-sends it once', async () => {
  const morgan = await signIn('Morgan Hale');
  const mail = failedFor((await morgan.get('/api/platform/jobs/failed')).body, 'bgj-1');
  const r = await morgan.post('/api/platform/jobs/failed/replay', { ids: [mail.id] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.replayed, r.body.results[0].jobId], [1, seedId('bgj-1')], 'the original job goes back on the queue');

  const queued = await sys((t) => t.one('SELECT status, attempts FROM background_jobs WHERE id = $1', [seedId('bgj-1')]));
  assert.deepEqual(queued, { status: 'queued', attempts: 0 });
  await runWorker();
  const after = await sys((t) => t.one(
    `SELECT b.status, d.status AS delivery FROM background_jobs b, notification_deliveries d WHERE b.id = $1 AND d.id = $2`,
    [seedId('bgj-1'), seedId('dlv-failed')]));
  assert.deepEqual(after, { status: 'completed', delivery: 'sent' });

  assert.equal((await morgan.post('/api/platform/jobs/failed/replay', { ids: [mail.id] })).status, 409, 'only once');
  const replayed = (await morgan.get('/api/platform/jobs/failed?status=replayed')).body;
  assert.deepEqual(replayed.map((d) => [d.id, d.replayedBy, d.jobStatus]), [[mail.id, 'Morgan Hale', 'completed']]);
  assert.equal((await morgan.get('/api/platform/jobs')).body.counts.failed, 1);

  const isha = await signIn('Isha Rao');
  const history = await isha.get('/api/history?module=Background Jobs');
  assert.ok(history.body.rows.some((h) => h.detail === 'Replayed failed background job: Send notification' && h.actor === 'Morgan Hale'));
});

test('a job the worker gives up on lands in the console and can be dismissed', async () => {
  await sys((t) => t.query(
    `INSERT INTO background_jobs (tenant_id, job_type, payload_json, max_attempts) VALUES ($1, 'index_rag_embedding', '{}', 1)`, [seedId('org-2')]));
  await runWorker();
  const morgan = await signIn('Morgan Hale');
  const rag = (await morgan.get('/api/platform/jobs/failed?type=index_rag_embedding')).body;
  assert.equal(rag.length, 1);
  assert.equal(rag[0].error, 'No handler for index_rag_embedding');
  assert.match(rag[0].org, /Meridian/);

  const d = await morgan.post('/api/platform/jobs/failed/dismiss', { ids: [rag[0].id], note: 'Embeddings are not enabled yet' });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  const dismissed = (await morgan.get('/api/platform/jobs/failed?status=dismissed')).body[0];
  assert.deepEqual([dismissed.state, dismissed.dismissedBy, dismissed.note], ['dismissed', 'Morgan Hale', 'Embeddings are not enabled yet']);
  assert.equal((await morgan.post('/api/platform/jobs/failed/replay', { ids: [rag[0].id] })).status, 409, 'dismissed jobs stay dismissed');
  assert.equal((await morgan.post('/api/platform/jobs/failed/dismiss', { ids: [rag[0].id] })).status, 409);
});

test('a replay whose original job row is gone queues a copy', async () => {
  const morgan = await signIn('Morgan Hale');
  const board = failedFor((await morgan.get('/api/platform/jobs/failed')).body, 'bgj-2');
  await sys((t) => t.query('DELETE FROM background_jobs WHERE id = $1', [seedId('bgj-2')]));
  assert.equal(failedFor((await morgan.get('/api/platform/jobs/failed')).body, 'bgj-2').jobStatus, 'deleted');

  const r = await morgan.post('/api/platform/jobs/failed/replay', { ids: [board.id] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const copy = r.body.results[0].jobId;
  assert.notEqual(copy, seedId('bgj-2'));
  await runWorker();
  assert.equal(await sys((t) => t.val('SELECT status FROM background_jobs WHERE id = $1', [copy])), 'completed');
});

test('"run now" hurries a job waiting to retry, and only that', async () => {
  const morgan = await signIn('Morgan Hale');
  const id = seedId('bgj-3');
  assert.equal((await morgan.post(`/api/platform/jobs/${id}/run-now`)).status, 200);
  await runWorker();
  assert.equal(await sys((t) => t.val('SELECT status FROM background_jobs WHERE id = $1', [id])), 'completed');
  const again = await morgan.post(`/api/platform/jobs/${id}/run-now`);
  assert.equal(again.status, 400);
  assert.match(again.body.error, /completed/);
  assert.equal((await morgan.post(`/api/platform/jobs/${crypto.randomUUID()}/run-now`)).status, 404);
  assert.equal((await morgan.get('/api/platform/jobs')).body.counts.retrying, 0);
});
