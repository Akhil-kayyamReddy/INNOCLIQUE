import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, Client, signIn, directory } from './helpers.js';

before(startTestServer);
after(stopTestServer);

test('API routes require a session', async () => {
  const c = new Client();
  const r = await c.get('/api/jobs');
  assert.equal(r.status, 401);
  const me = await c.get('/api/auth/me');
  assert.equal(me.status, 200);
  assert.equal(me.body.authenticated, false);
});

test('email OTP sign-in: wrong code rejected, right code starts a session', async () => {
  const { users } = await directory();
  const jordan = users.find((u) => u.name === 'Jordan Lee');
  const c = new Client();

  const req = await c.post('/api/auth/login/request', { email: jordan.email });
  assert.equal(req.status, 200);
  assert.match(req.body.devCode, /^\d{6}$/, 'dev mode exposes the code so the flow can be tested');

  const wrongCode = req.body.devCode === '000000' ? '111111' : '000000';
  const bad = await c.post('/api/auth/login/verify', { email: jordan.email, code: wrongCode });
  assert.equal(bad.status, 400);
  assert.equal(c.cookies.size, 0);

  const ok = await c.post('/api/auth/login/verify', { email: jordan.email, code: req.body.devCode });
  assert.equal(ok.status, 200);
  const me = await c.get('/api/auth/me');
  assert.equal(me.body.authenticated, true);
  assert.equal(me.body.user.email, jordan.email);
  assert.equal(me.body.role, 'recruiter');

  // A code works once.
  const again = await new Client().post('/api/auth/login/verify', { email: jordan.email, code: req.body.devCode });
  assert.equal(again.status, 400);
});

test('OTP request does not reveal whether an account exists', async () => {
  const r = await new Client().post('/api/auth/login/request', { email: 'nobody@nowhere.example' });
  assert.equal(r.status, 200);
  assert.equal(r.body.devCode, undefined);
  assert.match(r.body.message, /If that email has an account/);
});

test('logout clears the session', async () => {
  const c = await signIn('Jordan Lee');
  assert.equal((await c.get('/api/jobs')).status, 200);
  await c.post('/api/auth/logout');
  assert.equal((await c.get('/api/jobs')).status, 401);
});

test('role-based access control', async () => {
  const interviewer = await signIn('Avery Brooks');
  assert.equal((await interviewer.post('/api/jobs', { title: 'Nope' })).status, 403, 'interviewers cannot create jobs');
  assert.equal((await interviewer.get('/api/settings/ats')).status, 403, 'only admins see API keys');

  const recruiter = await signIn('Jordan Lee');
  assert.equal((await recruiter.get('/api/platform/orgs')).status, 403, 'tenant users cannot reach platform admin');
  assert.equal((await recruiter.post('/api/settings/ats/keys', { name: 'x' })).status, 403, 'recruiters cannot mint API keys');

  const candidate = await signIn({ candidate: 'Maya Chen' });
  assert.equal((await candidate.get('/api/jobs')).status, 403);
  assert.equal((await candidate.get('/api/candidates')).status, 403);
  assert.equal((await candidate.get('/api/reports')).status, 403);
  assert.equal((await candidate.get('/api/me/profile')).status, 200);

  const platform = await signIn('Morgan Hale');
  const orgs = await platform.get('/api/platform/orgs');
  assert.equal(orgs.status, 200);
  assert.ok(orgs.body.length >= 2);
});

test('candidate invite link exchanges a token for a candidate session', async () => {
  const c = new Client();
  const r = await c.get('/join/dev-invite-maya-chen');
  assert.equal(r.status, 302);
  assert.match(r.headers.get('location'), /^\/#\/room\/[0-9a-f-]{36}$/);
  const me = await c.get('/api/auth/me');
  assert.equal(me.body.user.kind, 'candidate');
  assert.equal(me.body.user.name, 'Maya Chen');

  const bad = await new Client().get('/join/not-a-real-token');
  assert.equal(bad.status, 302);
  assert.equal(bad.headers.get('location'), '/#/invite-invalid');
});

test('security headers are set', async () => {
  const r = await new Client().get('/healthz');
  const csp = r.headers.get('content-security-policy');
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
  assert.equal(r.headers.get('x-powered-by'), null);
  assert.ok(r.headers.get('x-request-id'));
});

test('platform default voice: superadmin only, active voices only, one default at a time', async () => {
  const platform = await signIn('Morgan Hale');
  const voices = (await platform.get('/api/platform/voices')).body;
  const byName = (list, n) => list.find((v) => v.name.startsWith(n));
  assert.equal(byName(voices, 'Mira').platformDefault, true, 'seed default is Mira');

  const recruiter = await signIn('Jordan Lee');
  assert.equal((await recruiter.post('/api/platform/voices/default', { id: byName(voices, 'Arjun').id })).status, 403);

  const set = await platform.post('/api/platform/voices/default', { id: byName(voices, 'Arjun').id });
  assert.equal(set.status, 200);
  const after = (await platform.get('/api/platform/voices')).body;
  assert.deepEqual(after.filter((v) => v.platformDefault).map((v) => v.name), [byName(voices, 'Arjun').name]);

  const created = await platform.post('/api/platform/voices', { name: 'Test Voice (off)', provider: 'videosdk-tts', voiceId: 'test-off', locale: 'en-IN' });
  await platform.post('/api/platform/voices', { id: created.body.id, name: 'Test Voice (off)', provider: 'videosdk-tts', voiceId: 'test-off', locale: 'en-IN', active: false });
  const off = await platform.post('/api/platform/voices/default', { id: created.body.id });
  assert.equal(off.status, 400);
  assert.match(off.body.error, /Activate this voice/);

  assert.equal((await platform.post('/api/platform/voices/default', { id: byName(voices, 'Mira').id })).status, 200);
});
