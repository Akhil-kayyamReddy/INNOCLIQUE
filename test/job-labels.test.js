// Job labels: tenant-scoped tags on jobs, used to filter the jobs list.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, signIn, seedId } from './helpers.js';

before(startTestServer);
after(stopTestServer);

test('labels are per organization and carry job counts', async () => {
  const jordan = await signIn('Jordan Lee');
  const list = await jordan.get('/api/job-labels');
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.labels.map((l) => [l.name, l.jobs]), [['Remote-friendly', 2], ['Urgent', 1]]);
  const job1 = await jordan.get(`/api/jobs/${seedId('job-1')}`);
  assert.deepEqual(job1.body.labels.map((l) => l.name), ['Remote-friendly', 'Urgent']);

  const sam = await signIn('Sam Iyer');
  assert.deepEqual((await sam.get('/api/job-labels')).body.labels, []);
  const avery = await signIn('Avery Brooks');
  assert.equal((await avery.get('/api/job-labels')).status, 403);
});

test('create, reject duplicates and bad colours, tag a job and filter by label', async () => {
  const jordan = await signIn('Jordan Lee');
  const created = await jordan.post('/api/job-labels', { name: 'Campus 2027', color: '#7c3aed' });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.color, '#7C3AED');
  assert.equal((await jordan.post('/api/job-labels', { name: 'campus 2027' })).status, 409, 'names are case-insensitive');
  assert.equal((await jordan.post('/api/job-labels', { name: 'Bad', color: 'red' })).status, 400);
  assert.equal((await jordan.post('/api/job-labels', { name: '<b>x</b>' })).status, 400);

  const job2 = seedId('job-2');
  const set = await jordan.put(`/api/jobs/${job2}/labels`, { labelIds: [created.body.id, created.body.id] });
  assert.deepEqual(set.body.labels.map((l) => l.name), ['Campus 2027'], 'duplicates in the request collapse');
  const filtered = await jordan.get(`/api/jobs?label=${created.body.id}`);
  assert.deepEqual(filtered.body.map((j) => j.title), ['Product Designer']);
  const all = await jordan.get('/api/jobs');
  assert.equal(all.body.length, 3, 'no label filter lists every job');

  const history = await jordan.get('/api/history?module=Job');
  assert.ok(history.body.rows.some((r) => r.detail === 'Labels on Product Designer: Campus 2027'));

  const tooMany = await jordan.put(`/api/jobs/${job2}/labels`, { labelIds: Array.from({ length: 11 }, () => crypto.randomUUID()) });
  assert.equal(tooMany.status, 400);
});

test('labels cannot cross tenants', async () => {
  const sam = await signIn('Sam Iyer');
  const urgent = seedId('label-urgent');
  const onTheirJob = await sam.put(`/api/jobs/${seedId('m-job-1')}/labels`, { labelIds: [urgent] });
  assert.equal(onTheirJob.status, 404, 'a Northstar label is not visible to Meridian');
  const ownLabel = await sam.post('/api/job-labels', { name: 'Urgent' });
  assert.equal(ownLabel.status, 200, 'the same name is fine in another organization');
  const onNorthstarJob = await sam.put(`/api/jobs/${seedId('job-1')}/labels`, { labelIds: [ownLabel.body.id] });
  assert.equal(onNorthstarJob.status, 404);
  assert.equal((await sam.patch(`/api/job-labels/${urgent}`, { name: 'Hijacked' })).status, 404);
  assert.equal((await sam.del(`/api/job-labels/${urgent}`)).status, 404);
});

test('renaming updates every job; deleting removes it from jobs but keeps the jobs', async () => {
  const jordan = await signIn('Jordan Lee');
  const remote = seedId('label-remote');
  const renamed = await jordan.patch(`/api/job-labels/${remote}`, { name: 'Remote OK', color: '#16a34a' });
  assert.deepEqual([renamed.body.name, renamed.body.color], ['Remote OK', '#16A34A']);
  assert.ok((await jordan.get(`/api/jobs/${seedId('job-3')}`)).body.labels.some((l) => l.name === 'Remote OK'));
  assert.equal((await jordan.patch(`/api/job-labels/${remote}`, { name: 'urgent' })).status, 409);

  assert.equal((await jordan.del(`/api/job-labels/${remote}`)).status, 200);
  const job3 = await jordan.get(`/api/jobs/${seedId('job-3')}`);
  assert.equal(job3.status, 200);
  assert.deepEqual(job3.body.labels, []);
  assert.equal((await jordan.del(`/api/job-labels/${remote}`)).status, 404);
});
