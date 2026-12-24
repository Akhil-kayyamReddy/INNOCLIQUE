import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, signIn, seedId, db } from './helpers.js';
import { makePdf, makeDocx } from './fixtures.js';

let recruiter, admin, other, viewer, job, base;
const ok = r => { assert.equal(r.status,200,JSON.stringify(r.body)); return r.body; };
const pdf = makePdf(['Mira Nair','mira@example.org','6 years React, Node.js, PostgreSQL and AWS']);
const fresh = {name:'Mira Nair',email:'mira@example.org',candidateId:null,primaryId:null};
const count = email => db().withSystem(d=>d.val('SELECT count(*) FROM candidates WHERE email=$1',[email]));
const save = (data,raw=pdf,client=recruiter,url=base) => client.request('POST',url+'/import',{
  raw,headers:{'content-type':'application/octet-stream','x-file-name':'profile.txt',
    'x-resume-profile':encodeURIComponent(JSON.stringify(data))}
});

before(async()=>{
  await startTestServer();
  [recruiter,admin,other,viewer]=await Promise.all(['Jordan Lee','Isha Rao','Sam Iyer','Avery Brooks'].map(n=>signIn(n)));
  job=ok(await recruiter.post('/api/jobs',{title:'Platform Developer',department:'Engineering',roundType:'Human 1:1 Video',
    description:'Build React applications using PostgreSQL and AWS services.',generateQuestions:false}));
  base='/api/jobs/'+job.id+'/resumes';
});
after(stopTestServer);

test('previews PDF, Word and ambiguous contacts without saving an application',async()=>{
  const p=ok(await recruiter.upload(base+'/preview',pdf,'test.pdf'));
  assert.equal(p.name,fresh.name);
  assert.equal(p.email,fresh.email);
  assert.equal(p.existing,null);
  assert.ok(p.match>0 && p.rationale);
  const word=makeDocx(['Résumé','Name: Amélie Roy','Email: AMELIE@example.org','PostgreSQL']);
  const w=ok(await recruiter.upload(base+'/preview',word,'cv.docx'));
  assert.equal(w.name,'Amélie Roy');
  assert.equal(w.email,'amelie@example.org');
  const noisy=ok(await recruiter.upload(base+'/preview',Buffer.from('SSS\n\nMira Nair\nmira@example.org'),'scan.txt'));
  assert.equal(noisy.name,'Mira Nair');
  const ambiguous=ok(await admin.upload(base+'/preview',Buffer.from('Nia Ray\nnia@example.org\nref@example.org'),'cv.txt'));
  assert.equal(ambiguous.multipleEmails,true);
  assert.equal(ambiguous.email,'');
  assert.equal(await count(fresh.email),0);
  assert.deepEqual(ok(await recruiter.get('/api/jobs/'+job.id)).applications,[]);
});

test('an empty job accepts a new applicant, stores one original and computes the real match',async()=>{
  const r=ok(await save({...fresh,acquisitionSource:'campus'}));
  assert.equal(r.action,'created');
  const person=ok(await recruiter.get('/api/candidates/'+r.candidateId));
  assert.equal(person.name,fresh.name);
  assert.equal(person.documents.length,1);
  assert.ok(person.documents[0].primary && person.documents[0].expiresAt);
  assert.equal(person.applications[0].stage,'Applied');
  assert.equal(person.applications[0].acquisitionSource,'campus');
  assert.equal(person.applications[0].match,r.match);
  assert.match(r.rationale,/Matched/i);
  assert.deepEqual(ok(await recruiter.get('/api/candidates/'+r.candidateId+'/documents/'+r.documentId)),pdf);
  assert.equal((await save(fresh)).status,409);
  assert.equal(await count(fresh.email),1);
});

test('reusing a profile needs explicit confirmation and concurrent updates respect the latest primary',async()=>{
  const email='maya.chen@example.in';
  const {existing}=ok(await recruiter.post(base+'/lookup',{email}));
  assert.equal(existing.id,seedId('cand-1'));
  assert.equal(existing.inJob,false);
  assert.equal((await save({...fresh,email})).status,409);
  const confirmed={email,candidateId:existing.id,name:'Other Name',primaryId:existing.primaryId};
  const first=ok(await save(confirmed,makeDocx(['Maya Chen',email,'Product Design']),admin));
  assert.equal(first.action,'linked');
  const person=ok(await recruiter.get('/api/candidates/'+existing.id));
  assert.equal(person.name,'Maya Chen');
  assert.equal(person.applications.length,2);
  const next={...confirmed,primaryId:first.documentId};
  const attempts=await Promise.all([save(next),save(next)]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409]);
  const updated=ok(await recruiter.get('/api/candidates/'+existing.id));
  assert.equal(updated.applications.length,2);
  assert.equal(updated.documents.filter(d=>d.primary).length,1);
  assert.equal(updated.applications.find(a=>a.jobId===seedId('job-2')).stage,'Interview');
});

test('invalid and unreadable documents leave no candidate or application',async()=>{
  const email='rollback@example.org';
  for (const file of [Buffer.from([0,1,2]),Buffer.from('   \n')]) {
    assert.equal((await save({...fresh,email},file)).status,400);
    assert.equal(await count(email),0);
  }
  assert.equal((await save({...fresh,email:'invalid'})).status,400);
  assert.equal((await save({...fresh,email,stage:'hired'})).status,400);
  assert.equal((await recruiter.upload(base+'/import',pdf,'test.pdf')).status,400);
});

test('only hiring staff in the organization may preview, look up or import',async()=>{
  for(const [user,status] of [[other,404],[viewer,403],[await signIn({candidate:'Maya Chen'}),403]]) {
    assert.equal((await user.upload(base+'/preview',pdf,'test.pdf')).status,status);
    assert.equal((await user.post(base+'/lookup',{email:fresh.email})).status,status);
    assert.equal((await save(fresh,pdf,user)).status,status);
  }
  const hit=ok(await recruiter.post(base+'/lookup',{email:'leela.f@example.in'}));
  assert.equal(hit.existing,null);
  assert.equal((await save({...fresh,email:'leela.f@example.in',candidateId:seedId('m-cand-1')})).status,409);
});

test('a scan can be attached to an existing application without changing its stage, source or score',async()=>{
  const email='rohan.v@example.in';
  const url='/api/jobs/'+seedId('job-1')+'/resumes';
  const scan=makePdf([]);
  const p=ok(await recruiter.upload(url+'/preview',scan,'scan.pdf'));
  assert.equal(p.match,null);
  assert.equal(p.noText,true);
  const {existing}=ok(await recruiter.post(url+'/lookup',{email}));
  assert.equal(existing.inJob,true);
  const application=async()=>ok(await recruiter.get('/api/candidates/'+existing.id)).applications.find(a=>a.jobId===seedId('job-1'));
  const before=await application();
  const r=ok(await save({email,name:existing.name,candidateId:existing.id,primaryId:existing.primaryId,acquisitionSource:'agency'},scan,recruiter,url));
  assert.equal(r.action,'updated');
  assert.equal(r.noText,true);
  assert.deepEqual(await application(),before);
});
