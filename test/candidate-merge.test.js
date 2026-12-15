// Duplicate candidates: detection, merge (applications, interviews, files, consents) and "not a duplicate".
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, signIn, seedId, Client, db } from './helpers.js';
import { makePdf } from './fixtures.js';

before(startTestServer);
after(stopTestServer);

const addCandidate = async (client, body) => {
  const r = await client.post('/api/candidates', { resume: '', ...body });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.id;
};

test('finds the seeded duplicate and suggests keeping the profile further along', async () => {
  const jordan = await signIn('Jordan Lee');
  const r = await jordan.get('/api/candidates/duplicates');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.length, 1);
  const [pair] = r.body;
  assert.deepEqual(pair.candidates.map((c) => c.email), ['priya.nair@example.in', 'priya.nair+jobs@example.in']);
  assert.equal(pair.suggestedPrimaryId, seedId('cand-5'), 'shortlisted beats applied');
  assert.deepEqual(pair.reasons, ['Email', 'Name']);
  assert.equal(pair.confidence, 'high');
  assert.equal(pair.candidates[1].phone, '+91 98***-12345', 'phones stay masked');

  const profile = await jordan.get(`/api/candidates/${seedId('cand-5')}`);
  assert.equal(profile.body.duplicates.length, 1);
  assert.equal((await jordan.get(`/api/candidates/${seedId('cand-1')}`)).body.duplicates.length, 0);

  assert.equal((await (await signIn('Avery Brooks')).get('/api/candidates/duplicates')).status, 403);
  assert.deepEqual((await (await signIn('Sam Iyer')).get('/api/candidates/duplicates')).body, [], 'other organizations see nothing');
});

test('merging the same job keeps the stronger application and fills blanks', async () => {
  const jordan = await signIn('Jordan Lee');
  const keep = seedId('cand-5');
  const dup = seedId('cand-7');
  await db().withTx({ tenantId: seedId('org-1') }, (t) =>
    t.query('UPDATE candidates SET otp_verified = TRUE WHERE id = $1', [dup]));
  assert.equal((await jordan.post(`/api/candidates/${keep}/merge`, { duplicateId: keep })).status, 400);

  const r = await jordan.post(`/api/candidates/${keep}/merge`, { duplicateId: dup });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.movedApplications, 0);
  assert.equal(r.body.combinedApplications, 1);
  assert.deepEqual(r.body.filled, ['phone']);

  const c = (await jordan.get(`/api/candidates/${keep}`)).body;
  assert.equal(c.otpVerified, false, 'verification belongs to the original email address');
  assert.deepEqual(c.applications.map((a) => [a.jobTitle, a.stage]), [['Product Designer', 'Shortlisted']]);
  assert.equal(c.phone, '+91 98***-12345');
  assert.deepEqual(c.mergedProfiles.map((m) => [m.email, m.mergedBy]), [['priya.nair+jobs@example.in', 'Jordan Lee']]);
  assert.ok(c.timeline.some((t) => t.action === 'merged' && t.detail.startsWith('Merged duplicate profile “Priya Nair” (priya.nair+jobs@example.in)')));
  assert.deepEqual(c.duplicates, []);

  const gone = await jordan.get(`/api/candidates/${dup}`);
  assert.equal(gone.status, 404);
  assert.equal(gone.body.mergedInto, keep, 'old links can follow the merge');
  assert.ok(!(await jordan.get('/api/candidates')).body.some((x) => x.id === dup));
  assert.equal((await jordan.post(`/api/candidates/${keep}/merge`, { duplicateId: dup })).status, 404, 'already merged');

  const log = await db().withTx({ tenantId: seedId('org-1') }, (t) =>
    t.one('SELECT merged_snapshot_json AS s FROM candidate_merge_logs WHERE merged_candidate_id = $1', [dup]));
  assert.equal(log.s.candidate.email, 'priya.nair+jobs@example.in');
  assert.equal(log.s.applications.length, 1);
  assert.equal(log.s.combined[0].keptStage, 'shortlisted');
});

test('merging moves applications, interviews and files onto the kept profile', async () => {
  const jordan = await signIn('Jordan Lee');
  const keep = seedId('cand-4'); // Rohan Verma: interview on job-1, no files
  const dup = await addCandidate(jordan, { name: 'Verma Rohan', email: 'rohan.verma.dev@example.in', jobId: seedId('job-3') });
  const pair = (await jordan.get(`/api/candidates/${keep}`)).body.duplicates[0];
  assert.deepEqual(pair?.reasons, ['Name']);
  assert.equal(pair.confidence, 'possible');

  const up = await jordan.upload(`/api/candidates/${dup}/documents?type=resume`, makePdf(['Rohan Verma', 'React, Next.js, SQL']), 'rohan.pdf', 'application/pdf');
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const sched = await jordan.post('/api/interviews', { candidateId: dup, jobId: seedId('job-3'), date: '2099-02-01', time: '10:00' });
  assert.equal(sched.status, 200, JSON.stringify(sched.body));

  const r = await jordan.post(`/api/candidates/${keep}/merge`, { duplicateId: dup });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.movedApplications, r.body.movedInterviews, r.body.movedDocuments], [1, 1, 1]);

  const c = (await jordan.get(`/api/candidates/${keep}`)).body;
  assert.deepEqual(c.applications.map((a) => a.jobTitle).sort(), ['Data Analyst', 'Senior Full-Stack Engineer']);
  assert.ok(c.interviews.some((i) => i.id === sched.body.interview.id));
  assert.equal(c.documents.length, 1);
  assert.equal(c.documents[0].primary, true, 'the only resume becomes the primary one');
  assert.ok(c.timeline.some((t) => t.entityId === dup && /rohan\.pdf/.test(t.detail)), 'history of the merged profile is kept');
  const download = await jordan.get(`/api/candidates/${keep}/documents/${c.documents[0].id}`);
  assert.equal(download.status, 200);
});

test('profiles with interviews at the same time cannot be merged until one moves', async () => {
  const jordan = await signIn('Jordan Lee');
  const keep = seedId('cand-6'); // Kabir Mehta
  const dup = await addCandidate(jordan, { name: 'Kabir Mehta', email: 'kabir.m+2@example.in', jobId: seedId('job-1') });
  for (const [cid, job] of [[keep, 'job-3'], [dup, 'job-1']]) {
    const s = await jordan.post('/api/interviews', { candidateId: cid, jobId: seedId(job), date: '2099-03-01', time: '10:00' });
    assert.equal(s.status, 200, JSON.stringify(s.body));
  }
  const r = await jordan.post(`/api/candidates/${keep}/merge`, { duplicateId: dup });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /same time/);
  assert.equal((await jordan.get(`/api/candidates/${dup}`)).status, 200, 'nothing changed');
});

test('consents recorded under a merged profile still count', async () => {
  const jordan = await signIn('Jordan Lee');
  const old = seedId('cand-3'); // Anika Shah: completed interview with recorded consents
  const keep = await addCandidate(jordan, { name: 'Anika Shah', email: 'anika.shah+new@example.in', jobId: seedId('job-1') });
  const r = await jordan.post(`/api/candidates/${keep}/merge`, { duplicateId: old });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.movedInterviews, 1);

  const report = await jordan.get(`/api/reports/${seedId('int-4')}`);
  assert.equal(report.status, 200);
  assert.ok(report.body.consents.length >= 3);

  const candidate = new Client();
  assert.equal((await candidate.post('/api/auth/dev-login', { candidateId: keep })).status, 200);
  const me = await candidate.get('/api/me/profile');
  assert.equal(me.status, 200, JSON.stringify(me.body));
  assert.deepEqual(me.body.consents.map((x) => x.type).sort(), ['ai_face_anti_spoof', 'data_processing_dpdp', 'recording_transcription']);
});

test('"not the same person" hides a pair; only recruiters and admins can merge or dismiss', async () => {
  const jordan = await signIn('Jordan Lee');
  const maya = seedId('cand-1');
  const other = await addCandidate(jordan, { name: 'Chen Maya', email: 'mchen.design@example.in', jobId: seedId('job-2') });
  const pairFor = async () => (await jordan.get('/api/candidates/duplicates')).body.find((p) => p.candidates.some((c) => c.id === other));
  assert.ok(await pairFor());

  const avery = await signIn('Avery Brooks');
  assert.equal((await avery.post('/api/candidates/duplicates/dismiss', { candidateIds: [maya, other] })).status, 403);
  assert.equal((await avery.post(`/api/candidates/${maya}/merge`, { duplicateId: other })).status, 403);

  const r = await jordan.post('/api/candidates/duplicates/dismiss', { candidateIds: [other, maya] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await pairFor(), undefined);
  assert.equal((await jordan.post('/api/candidates/duplicates/dismiss', { candidateIds: [maya, other] })).status, 200, 'dismissing twice is fine');
  const history = await jordan.get('/api/history?module=Candidate');
  assert.ok(history.body.rows.some((h) => h.detail === 'Marked “Maya Chen” and “Chen Maya” as different people' || h.detail === 'Marked “Chen Maya” and “Maya Chen” as different people'));
});

test('a very common name is not suggested; two of them are', async () => {
  const jordan = await signIn('Jordan Lee');
  const ids = [];
  for (let i = 1; i <= 6; i += 1) ids.push(await addCandidate(jordan, { name: 'Rahul Sharma', email: `rahul.sharma.${i}@example.in`, jobId: seedId('job-1') }));
  const involving = (pairs) => pairs.filter((p) => p.candidates.some((c) => ids.includes(c.id)));
  assert.deepEqual(involving((await jordan.get('/api/candidates/duplicates')).body), [], 'six people with one name are not one person');

  const merged = await jordan.post(`/api/candidates/${ids[0]}/merge`, { duplicateId: ids[1] });
  assert.equal(merged.status, 200, 'a manual merge still works');
  const pairs = involving((await jordan.get('/api/candidates/duplicates')).body);
  assert.equal(pairs.length, 10, 'five left: every pair is suggested again');
});

test('merges cannot reach another organization', async () => {
  const sam = await signIn('Sam Iyer');
  const theirs = seedId('m-cand-1');
  assert.equal((await sam.post(`/api/candidates/${theirs}/merge`, { duplicateId: seedId('cand-1') })).status, 404);
  assert.equal((await sam.post(`/api/candidates/${seedId('cand-1')}/merge`, { duplicateId: theirs })).status, 404);
  assert.equal((await sam.post('/api/candidates/duplicates/dismiss', { candidateIds: [theirs, seedId('cand-1')] })).status, 404);
  const jordan = await signIn('Jordan Lee');
  assert.equal((await jordan.get(`/api/candidates/${seedId('cand-1')}`)).status, 200, 'the Northstar candidate is untouched');
});
