import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, Client, signIn, directory, db, seedId } from './helpers.js';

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

test('five wrong login attempts lock the code until a new one is issued', async () => {
  const { email } = (await directory()).users.find((u) => u.name === 'Jordan Lee');
  const c = new Client();
  const request = async () => (await c.post('/api/auth/login/request', { email })).body.devCode;
  const verify = (code) => c.post('/api/auth/login/verify', { email, code });
  const code = await request();
  for (let i = 0; i < 5; i++) {
    assert.equal((await verify(code === '000000' ? '111111' : '000000')).status, 400);
  }
  assert.equal((await verify(code)).status, 429);
  assert.equal(c.cookies.size, 0);
  assert.equal((await verify(await request())).status, 200);
});

test('consuming a replacement login code never reactivates the earlier one', async () => {
  const { email } = (await directory()).users.find((u) => u.name === 'Avery Brooks');
  const request = async () => (await new Client().post('/api/auth/login/request', { email })).body.devCode;
  const verify = (code) => new Client().post('/api/auth/login/verify', { email, code });
  const first = await request();
  assert.equal((await verify(await request())).status, 200);
  assert.equal((await verify(first)).status, 400);
});

test('a pending login code cannot reactivate a suspended user', async () => {
  const { email } = (await directory()).users.find((u) => u.name === 'Jordan Lee');
  const c = new Client();
  const { devCode } = (await c.post('/api/auth/login/request', { email })).body;
  const setStatus = (status) => db().withSystem((tx) => tx.query('UPDATE users SET status=$1 WHERE email=$2', [status, email]));
  await setStatus('suspended');
  try {
    assert.equal((await c.post('/api/auth/login/verify', { email, code: devCode })).status, 400);
    assert.equal(c.cookies.size, 0);
  } finally {
    await setStatus('active');
  }
});

test('OTP request does not reveal whether an account exists', async () => {
  const r = await new Client().post('/api/auth/login/request', { email: 'nobody@nowhere.example' });
  assert.equal(r.status, 200);
  assert.equal(r.body.devCode, undefined);
  assert.match(r.body.message, /If that email has an account/);
});

test('a consent record alone is not proof of email verification', async () => {
  const c = await signIn({ candidate: 'Maya Chen' });
  await db().withSystem((tx) => tx.query(
    `INSERT INTO consent_records (tenant_id, subject_type, subject_id, consent_type, policy_version, granted)
     VALUES ($1, 'candidate', $2, 'gdpr_privacy', 'test', TRUE)`,
    [seedId('org-1'), seedId('cand-1')]
  ));
  const profile = (await c.get('/api/me/profile')).body;
  assert.ok(profile.consents.some((entry) => entry.type === 'gdpr_privacy'));
  assert.equal(profile.otpVerified, false);
});

test('logout clears the session', async () => {
  const c = await signIn('Jordan Lee');
  assert.equal((await c.get('/api/jobs')).status, 200);
  await c.post('/api/auth/logout');
  assert.equal((await c.get('/api/jobs')).status, 401);
});

test('preview identities open their own workspaces and keep permissions after switching', async () => {
  const c = new Client();
  const { users, candidates } = await directory();
  const preview = async (role, allowed, denied) => {
    const u = users.find(person => person.role === role);
    const identity = role === 'candidate' ? { candidateId: candidates[0].id }
      : { userId: u.id, tenantId: u.tenant_id || undefined };
    assert.equal((await c.post('/api/auth/dev-login', identity)).status, 200);
    const me = (await c.get('/api/auth/me')).body;
    assert.equal(me.role, role);
    assert.equal(me.user.id, identity.userId || identity.candidateId);
    for (const path of allowed) assert.equal((await c.get('/api/' + path)).status, 200, role + ' ' + path);
    for (const path of denied) assert.equal((await c.get('/api/' + path)).status, 403, role + ' ' + path);
  };
  const hiring = ['overview', 'jobs', 'candidates', 'interviews', 'queue', 'reports', 'question-bank', 'alerts', 'history'];
  const assigned = ['interviews', 'availability', 'queue', 'reports', 'alerts'];
  await preview('org_admin', [...hiring, 'settings/ats'], ['platform/orgs']);
  await preview('recruiter', hiring, ['platform/orgs', 'settings/ats']);
  await preview('ai_operator', hiring, ['settings/ats', 'platform/usage']);
  await preview('internal_interviewer', assigned, ['jobs', 'expert/earnings']);
  await preview('external_expert', [...assigned, 'expert/onboarding', 'expert/earnings'], ['jobs', 'settings/ats']);
  await preview('platform_admin', ['platform/orgs', 'platform/plans', 'platform/experts', 'platform/usage', 'platform/jobs', 'question-bank'], ['settings/ats']);
  await preview('candidate', ['interviews', 'me/profile'], ['platform/orgs', 'jobs', 'reports', 'queue']);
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
