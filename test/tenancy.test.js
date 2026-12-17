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

test('an expert downloads invoices for their own payouts only', async () => {
  const alex = await signIn('Alex Morgan');
  const earnings = await alex.get('/api/expert/earnings');
  assert.equal(earnings.status, 200);
  const paid = earnings.body.payouts.find((p) => p.invoice === 'INV-2048');
  assert.equal(paid.title, 'Senior Full-Stack Panel');
  const inv = await alex.get('/api/expert/earnings/INV-2048/invoice.txt');
  assert.equal(inv.status, 200);
  assert.match(inv.headers.get('content-disposition'), /attachment; filename="?innoclique-inv-2048\.txt"?/);
  assert.match(inv.body, /Invoice:\s+INV-2048/);
  assert.match(inv.body, /Net payable:\s+INR 2,160\.00/);
  assert.match(inv.body, /PAN:\s+X{6}234F/);
  assert.ok(!inv.body.includes('ABCDE1234F'), 'full PAN is never printed');
  assert.equal((await alex.get('/api/expert/earnings/INV-9999/invoice.txt')).status, 404);
  const jordan = await signIn('Jordan Lee');
  assert.equal((await jordan.get('/api/expert/earnings/INV-2048/invoice.txt')).status, 403);
});

test('expert introduction cannot be skipped, submitted without consent or viewed by tenant staff', async () => {
  const expert = await signIn('Alex Morgan'), admin = await signIn('Morgan Hale');
  const recruiter = await signIn('Jordan Lee');
  const step = '/api/expert/onboarding/step', profile = '/api/platform/experts/'+seedId('exp-alex');
  assert.equal((await expert.post(step,{})).body.step,4);
  assert.equal((await expert.post(step,{})).status,400);
  const raw = Buffer.alloc(1300);
  raw.writeUInt32BE(0x1a45dfa3);
  raw.write('webm',12);
  const headers = {'content-type':'video/webm'};
  const send = bytes => expert.request('POST','/api/expert/introduction',{raw:bytes, headers});
  assert.equal((await send(raw)).status,400);
  headers['X-Recording-Consent']='yes';
  assert.equal((await send(Buffer.alloc(1300))).status,400);
  assert.equal((await send(raw)).body.step,5);
  assert.equal((await recruiter.get(profile+'/introduction')).status,403);
  assert.equal((await admin.get(profile+'/introduction')).status,200);
  assert.equal((await admin.get('/api/platform/experts')).body.find(e => e.id === seedId('exp-alex')).hasIntroduction,true);
  await db().withSystem(d => d.query("UPDATE expert_profiles SET intro_expires_at=NOW()-interval '1 hour' WHERE id=$1",[seedId('exp-alex')]));
  assert.equal((await admin.get(profile+'/introduction')).status,404);
  assert.equal((await admin.post(profile+'/review',{decision:'approved'})).status,409);
});
