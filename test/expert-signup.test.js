import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, Client, db, signIn, seedId } from './helpers.js';

before(startTestServer);
after(stopTestServer);

const request = '/api/auth/expert/request', verify = '/api/auth/expert/verify';
const onboarding = '/api/expert/onboarding', step = onboarding+'/step';
const signup = async (client,email) => {
  const r = await client.post(request,{email});
  assert.equal(r.status,200,JSON.stringify(r.body));
  return {email,name:'Demo Expert',code:r.body.devCode};
};

test('signup OTP has an independent purpose, expires, counts attempts, and cannot replace a staff account',async () => {
  const anon = new Client(), email='new.expert@example.org';
  const payload = await signup(anon,email);
  const otp = () => db().withSystem(d=>d.one("SELECT * FROM otp_verifications WHERE target_email=$1 AND purpose='expert_signup' ORDER BY created_at DESC LIMIT 1",[email]));
  assert.equal((await anon.post('/api/auth/login/verify',payload)).status,400);
  assert.equal((await anon.post(verify,{...payload,tenantId:seedId('org-1')})).status,400);
  const wrong = payload.code === '000000' ? '000001' : '000000';
  assert.equal((await anon.post(verify,{...payload,code:wrong})).status,400);
  assert.equal((await otp()).attempts,1);
  assert.equal(await db().withSystem(d=>d.val('SELECT count(*) FROM users WHERE email=$1',[email])),0);
  await db().withSystem(d=>d.query("UPDATE otp_verifications SET expires_at=NOW()-interval '1 hour' WHERE target_email=$1",[email]));
  assert.equal((await anon.post(verify,payload)).status,400);
  const known = await signup(anon,'ISHA.RAO@northstar.example');
  assert.equal((await anon.post(verify,known)).status,409);
  assert.equal((await anon.post(verify,known)).status,400);
  assert.equal((await anon.get('/api/auth/me')).body.authenticated,false);
  assert.equal((await (await signIn('Isha Rao')).get('/api/auth/me')).body.role,'org_admin');
});

test('verified applicant can resume privately, replace rejected evidence and join only by authorized invitation',async () => {
  const client = new Client(), email='applicant@example.org';
  const registration = await signup(client,email);
  const repeat = new Client();
  const results = await Promise.all([client.post(verify,registration),repeat.post(verify,registration)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[201,400]);
  const a = results[0].status === 201 ? client : repeat;
  const me = (await a.get('/api/auth/me')).body;
  assert.equal(me.role,'expert_applicant');
  assert.equal(me.tenant,null);
  assert.deepEqual(me.memberships,[]);
  assert.equal(me.dev,null);
  for (const path of ['jobs','interviews','expert/earnings','platform/experts','team','overview','nav-counts']) {
    assert.equal((await a.get('/api/'+path)).status,403,path);
  }
  assert.equal((await a.post('/api/auth/switch',{platform:true})).status,403);
  const team = await signIn('Isha Rao'), platform = await signIn('Morgan Hale');
  const invite = () => team.post('/api/team/invite',{email,name:'Demo Expert',role:'external_expert'});
  assert.equal((await invite()).status,409);
  const entry = async () => (await platform.get('/api/platform/experts')).body.find(p=>p.email===email);
  const base = '/api/platform/experts/'+(await entry()).id;
  assert.equal((await a.post(step,{headline:'Staff developer',skills:['PostgreSQL'],years:8})).body.step,2);
  const login = async () => {
    await a.post('/api/auth/logout',{});
    const r = await a.post('/api/auth/login/request',{email});
    assert.equal((await a.post('/api/auth/login/verify',{email,code:r.body.devCode})).status,200);
    return (await a.get('/api/auth/me')).body;
  };
  assert.equal((await login()).role,'expert_applicant');
  assert.equal((await a.get(onboarding)).body.profile.headline,'Staff developer');
  const doc = content => ({type:'pan',dataUrl:'data:application/pdf;base64,'+Buffer.from(content).toString('base64')});
  const kyc = {pan:'ABCDE1234F',bankAccount:'12345678901',ifsc:'HDFC0001234'};
  assert.equal((await a.post(step,{...kyc,document:doc('wrong format')})).status,400);
  const document = doc('%PDF-1.4\nsynthetic fixture\n%%EOF');
  assert.equal((await a.post(step,{...kyc,document})).body.step,3);
  const original = base+'/documents/'+(await entry()).kyc[0].id;
  assert.equal((await a.get(original)).status,403);
  assert.equal((await team.get(original)).status,403);
  assert.equal((await platform.post(original,{decision:'verified'})).status,409);
  const download = await platform.get(original);
  assert.equal(download.status,200);
  assert.match(download.headers.get('cache-control'),/no-store/);
  assert.equal(download.body.toString('base64'),document.dataUrl.split(',')[1]);
  assert.equal((await platform.post(original,{decision:'rejected'})).status,200);
  assert.equal((await a.post(step,{})).status,400);
  assert.equal((await a.post(step,{document})).body.step,3);
  assert.equal((await a.post(step,{})).status,400);
  assert.equal((await a.post('/api/availability',{day:1,start:'09:00',end:'10:00'})).status,200);
  assert.equal((await a.post(step,{})).body.step,4);
  const raw = Buffer.alloc(1500);
  raw.writeUInt32BE(0x1a45dfa3); raw.write('webm',12);
  const intro = await a.request('POST','/api/expert/introduction',{raw,headers:{'content-type':'video/webm','X-Recording-Consent':'yes'}});
  assert.equal(intro.body.step,5,JSON.stringify(intro.body));
  const approve = () => platform.post(base+'/review',{decision:'approved'});
  assert.equal((await approve()).status,409);
  const replacement = base+'/documents/'+(await entry()).kyc.find(k=>k.status==='pending').id;
  assert.equal((await platform.get(replacement)).status,200);
  assert.equal((await platform.post(replacement,{decision:'verified'})).status,200);
  assert.equal((await platform.post(replacement,{decision:'rejected'})).status,409);
  assert.equal((await approve()).status,200);
  assert.equal((await a.get('/api/interviews')).status,403);
  assert.equal((await invite()).status,200);
  assert.equal((await login()).role,'external_expert');
  assert.equal((await a.get('/api/interviews')).status,200);
  assert.equal((await platform.post(base+'/review',{decision:'suspended'})).status,200);
  assert.equal((await a.get('/api/interviews')).status,401);
});
