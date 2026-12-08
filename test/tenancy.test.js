// Tenant isolation is enforced twice: by the API (every query runs in a
// transaction scoped to the session's tenant) and by PostgreSQL row-level
// security on the innoclique_app role, which cannot bypass RLS.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, signIn, seedId, db } from './helpers.js';

before(startTestServer);
after(stopTestServer);

test('the application role cannot bypass row-level security', async () => {
  const { rows } = await db().pool.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
  assert.deepEqual(rows[0], { rolsuper: false, rolbypassrls: false });
});

test('RLS: no tenant context means no tenant rows', async () => {
  const { rows } = await db().pool.query('SELECT count(*)::int AS n FROM candidates');
  assert.equal(rows[0].n, 0);
});

test('RLS: one tenant cannot read or modify another tenant\'s rows', async () => {
  const northstar = seedId('org-1');
  const meridian = seedId('org-2');
  await db().withTx({ tenantId: meridian }, async (tx) => {
    const seen = await tx.query('SELECT DISTINCT tenant_id FROM candidates');
    assert.deepEqual(seen.rows.map((r) => r.tenant_id), [meridian]);
    const direct = await tx.query('SELECT count(*)::int AS n FROM candidates WHERE tenant_id = $1', [northstar]);
    assert.equal(direct.rows[0].n, 0);
    const upd = await tx.query('UPDATE jobs SET title = $2 WHERE id = $1', [seedId('job-1'), 'Hijacked']);
    assert.equal(upd.rowCount, 0, 'update of another tenant\'s job matches nothing');
  });
  // Inserting a row tagged with another tenant is rejected by the WITH CHECK policy.
  await assert.rejects(
    db().withTx({ tenantId: meridian }, (tx) => tx.query(
      `INSERT INTO candidates (tenant_id, full_name, email) VALUES ($1, 'Planted Row', 'planted@example.in')`, [northstar])),
    (err) => err.code === '42501'
  );
});

test('API: a Meridian admin sees only Meridian data', async () => {
  const sam = await signIn('Sam Iyer');
  const jobs = await sam.get('/api/jobs');
  assert.equal(jobs.status, 200);
  assert.deepEqual(jobs.body.map((j) => j.title), ['Risk Analyst']);

  const cands = await sam.get('/api/candidates');
  assert.deepEqual(cands.body.map((c) => c.name), ['Leela Fernandes']);

  // Direct id access to Northstar records reads as not found (not "forbidden": no existence leak).
  assert.equal((await sam.get(`/api/jobs/${seedId('job-1')}`)).status, 404);
  assert.equal((await sam.get(`/api/candidates/${seedId('cand-1')}`)).status, 404);
  assert.equal((await sam.get(`/api/reports/${seedId('int-4')}`)).status, 404);
  assert.equal((await sam.post(`/api/queue/${seedId('tsk-2')}/claim`)).status, 404);
  const sched = await sam.post('/api/interviews', { candidateId: seedId('cand-1'), date: '2099-01-01', time: '10:00' });
  assert.equal(sched.status, 404);
});

test('API: Northstar users never see Meridian data', async () => {
  const jordan = await signIn('Jordan Lee');
  const cands = await jordan.get('/api/candidates');
  assert.ok(cands.body.length >= 5);
  assert.ok(!cands.body.some((c) => c.name === 'Leela Fernandes'));
  assert.equal((await jordan.get(`/api/jobs/${seedId('m-job-1')}`)).status, 404);
  assert.equal((await jordan.get(`/api/candidates/${seedId('m-cand-1')}`)).status, 404);
});

test('a candidate session only sees their own interviews', async () => {
  const maya = await signIn({ candidate: 'Maya Chen' });
  const list = await maya.get('/api/interviews');
  assert.equal(list.status, 200);
  assert.ok(list.body.length >= 1);
  assert.ok(list.body.every((i) => i.candidateName === 'Maya Chen'));
  const other = await maya.get(`/api/interviews/${seedId('int-2')}`);
  assert.ok([403, 404].includes(other.status), `got ${other.status}`);
  assert.equal((await maya.get(`/api/interviews/${seedId('int-2')}/room`)).status === 200, false);
});
