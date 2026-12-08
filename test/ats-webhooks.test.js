import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startTestServer, stopTestServer, signIn, Client, daysAhead, seedId, runWorker } from './helpers.js';

const DEV_KEY = 'ik_dev_northstar_0123456789abcdef';
const ats = (key = DEV_KEY) => ({ authorization: `Bearer ${key}` });

let webhooks;
let isha;
let jordan;
let jobTitle;

// A local receiver standing in for the customer's ATS.
const received = [];
let receiverStatus = 200;
const receiver = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    received.push({ headers: req.headers, raw });
    res.writeHead(receiverStatus, { 'content-type': 'text/plain' }).end(receiverStatus === 200 ? 'ok' : 'boom');
  });
});

before(async () => {
  await startTestServer();
  webhooks = await import('../src/services/webhooks.js');
  await new Promise((r) => receiver.listen(4011, '127.0.0.1', r));
  [isha, jordan] = await Promise.all([signIn('Isha Rao'), signIn('Jordan Lee')]);
  jobTitle = (await jordan.get('/api/jobs')).body[0].title;
});
after(async () => {
  await new Promise((r) => receiver.close(r));
  await stopTestServer();
});

test('webhook signatures: valid, tampered, stale and wrong-secret cases', () => {
  const body = JSON.stringify({ type: 'interview.scheduled', data: { a: 1 } });
  const header = webhooks.sign('whsec_x', body);
  assert.match(header, /^t=\d+,v1=[0-9a-f]{64}$/);
  assert.equal(webhooks.verifySignature('whsec_x', body, header), true);
  assert.equal(webhooks.verifySignature('whsec_x', body.replace('1', '2'), header), false);
  assert.equal(webhooks.verifySignature('whsec_other', body, header), false);
  const stale = webhooks.sign('whsec_x', body, Math.floor(Date.now() / 1000) - 3600);
  assert.equal(webhooks.verifySignature('whsec_x', body, stale), false);
  assert.equal(webhooks.verifySignature('whsec_x', body, ''), false);
});

test('ATS API rejects missing, unknown and revoked keys', async () => {
  const c = new Client();
  assert.equal((await c.post('/api/v1/ats/candidates', {})).status, 401);
  assert.equal((await c.post('/api/v1/ats/candidates', {}, { headers: ats('ik_live_nope') })).status, 401);

  const made = await isha.post('/api/settings/ats/keys', { name: 'Temp key' });
  assert.equal(made.status, 200);
  assert.match(made.body.key, /^ik_/);
  const body = { name: 'Key Check', email: 'key.check@example.in', job_title: jobTitle };
  assert.equal((await c.post('/api/v1/ats/candidates', body, { headers: ats(made.body.key) })).status, 201);
  assert.equal((await isha.del(`/api/settings/ats/keys/${made.body.id}`)).status, 200);
  assert.equal((await c.post('/api/v1/ats/candidates', body, { headers: ats(made.body.key) })).status, 401);

  // Only a hash is stored: the key is never listed again.
  const listed = JSON.stringify((await isha.get('/api/settings/ats')).body.keys);
  assert.ok(!listed.includes(made.body.key));
});

test('ATS API enforces key scopes', async () => {
  const readOnly = await isha.post('/api/settings/ats/keys', { name: 'Reports only', scopes: ['reports:read'] });
  const r = await new Client().post('/api/v1/ats/candidates', { name: 'X Y', email: 'x.y@example.in', job_title: jobTitle }, { headers: ats(readOnly.body.key) });
  assert.equal(r.status, 403);
  assert.match(r.body.error, /candidates:write/);
});

test('ATS candidate push: created, then recognised as a duplicate', async () => {
  const c = new Client();
  const body = { name: 'Farah Khan', email: 'farah.khan@example.in', job_title: jobTitle, resume_text: '6 yrs backend', external_ref: 'GH-1001' };
  const first = await c.post('/api/v1/ats/candidates', body, { headers: ats() });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.status, 'created');
  assert.ok(first.body.ai_match_score >= 0);
  const second = await c.post('/api/v1/ats/candidates', body, { headers: ats() });
  assert.equal(second.status, 200);
  assert.equal(second.body.status, 'duplicate');
});

test('ATS cannot reach another tenant\'s candidates', async () => {
  const r = await new Client().post('/api/v1/ats/interviews/schedule',
    { candidate_id: seedId('m-cand-1'), date: daysAhead(30), time: '10:00', mode: 'ai_voice' }, { headers: ats() });
  assert.equal(r.status, 404);
});

test('ATS scheduling is idempotent and emits a signed webhook', async () => {
  const hook = await isha.post('/api/settings/ats/webhooks', { url: 'http://127.0.0.1:4011/hooks', events: ['interview.scheduled'] });
  assert.equal(hook.status, 200, JSON.stringify(hook.body));
  assert.match(hook.body.signingSecret, /^whsec_/);

  const cand = await new Client().post('/api/v1/ats/candidates', { name: 'Ira Sen', email: 'ira.sen@example.in', job_title: jobTitle }, { headers: ats() });
  const body = { candidate_id: cand.body.candidate_id, date: daysAhead(31), time: '11:00', mode: 'ai_voice' };
  const headers = { ...ats(), 'idempotency-key': 'greenhouse-evt-42' };
  const a = await new Client().post('/api/v1/ats/interviews/schedule', body, { headers });
  assert.equal(a.status, 201, JSON.stringify(a.body));
  const b = await new Client().post('/api/v1/ats/interviews/schedule', body, { headers });
  assert.equal(b.status, 200);
  assert.equal(b.body.interview.id, a.body.interview.id);
  assert.equal(a.body.interview.mode, 'ai_voice');
  assert.match(a.body.join_url, /\/join\//);

  const got = await new Client().get(`/api/v1/ats/interviews/${a.body.interview.id}`, { headers: ats() });
  assert.equal(got.body.status, 'scheduled');

  received.length = 0;
  await runWorker();
  const mine = received.filter((x) => x.headers['x-innoclique-event'] === 'interview.scheduled');
  assert.equal(mine.length, 1, 'exactly one delivery, despite the retried request');
  const hit = mine[0];
  assert.equal(webhooks.verifySignature(hook.body.signingSecret, hit.raw, hit.headers['x-innoclique-signature']), true);
  const payload = JSON.parse(hit.raw);
  assert.equal(payload.type, 'interview.scheduled');
  assert.equal(payload.data.interview_id, a.body.interview.id);
  assert.ok(hit.headers['x-innoclique-delivery']);
});

test('failed webhook deliveries are retried with backoff', async () => {
  receiverStatus = 500;
  try {
    const cand = await new Client().post('/api/v1/ats/candidates', { name: 'Om Das', email: 'om.das@example.in', job_title: jobTitle }, { headers: ats() });
    const r = await new Client().post('/api/v1/ats/interviews/schedule',
      { candidate_id: cand.body.candidate_id, date: daysAhead(32), time: '12:00', mode: 'ai_voice' }, { headers: ats() });
    assert.equal(r.status, 201);
    received.length = 0;
    await runWorker();
    assert.ok(received.length >= 1, 'delivery was attempted');
    const deliveries = (await isha.get('/api/settings/ats')).body.deliveries;
    const failed = deliveries.find((d) => /retry/i.test(d.status || d.statusCode || ''));
    assert.ok(failed, `a delivery is waiting to retry: ${JSON.stringify(deliveries.slice(0, 3))}`);
  } finally {
    receiverStatus = 200;
  }
});

test('an ATS scheduling conflict returns 409 and lands in the work queue', async () => {
  const cand = await new Client().post('/api/v1/ats/candidates', { name: 'Tara Bose', email: 'tara.bose@example.in', job_title: jobTitle }, { headers: ats() });
  const body = { candidate_id: cand.body.candidate_id, date: daysAhead(33), time: '15:00', mode: 'ai_voice' };
  assert.equal((await new Client().post('/api/v1/ats/interviews/schedule', body, { headers: ats() })).status, 201);
  const clash = await new Client().post('/api/v1/ats/interviews/schedule', { ...body, time: '15:10' }, { headers: ats() });
  assert.equal(clash.status, 409);
  const q = (await jordan.get('/api/queue')).body;
  assert.ok(q.some((t) => t.title === 'Resolve scheduling conflict from ATS' && t.candidateId === cand.body.candidate_id));
});

test('the dev webhook sink receives the seeded webhook with a valid signature', async () => {
  await runWorker();
  const sink = (await new Client().get('/api/dev/webhook-sink')).body;
  assert.ok(sink.length >= 1, 'seeded Northstar webhook delivered to the dev sink');
  assert.ok(sink.every((x) => x.validSignature === true));
});
