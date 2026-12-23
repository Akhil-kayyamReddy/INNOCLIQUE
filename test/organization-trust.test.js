import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {startTestServer,stopTestServer,db,seedId,signIn,Client,ALL_CONSENTS,DEVICE} from './helpers.js';

const profile='/api/settings/organization', trust='/api/settings/compliance', summary='/api/organization';
const input=p=>({name:p.name,industry:p.industry||'',website:p.website||'',about:p.about||'',
  billingEmail:p.billingEmail||'',gstin:p.gstin||'',revision:p.revision});
let admin,recruiter,other,candidate,room;
before(async()=>{
  await startTestServer();
  admin=await signIn('Isha Rao');
  recruiter=await signIn('Jordan Lee');
  other=await signIn('Sam Iyer');
  candidate=await signIn({candidate:'Maya Chen'});
  room='/api/interviews/'+seedId('int-1')+'/room';
});
after(stopTestServer);

test('admins edit only their organization, with stale-write protection and no billing values in public views or audit',async()=>{
  assert.equal((await new Client().get(profile)).status,401);
  for (const c of [recruiter,candidate,await signIn('Morgan Hale'),await signIn('Nila Patel'),await signIn('Avery Brooks')]) {
    assert.equal((await c.get(profile)).status,403);
    assert.equal((await c.put(profile,{})).status,403);
    assert.equal((await c.patch(trust,{privacyNotice:'Changed'})).status,403);
  }
  assert.equal((await candidate.get(summary)).status,403);
  const initial=(await admin.get(profile)).body;
  const separate=(await other.get(profile)).body;
  const next={...input(initial),name:'Acme Research',website:'https://acme.example/',industry:'Research',
    billingEmail:'payables@acme.example',gstin:'27abcde1234f1z5',about:'We design sensors.'};
  for(const invalid of [{name:'  '},{tenantId:seedId('org-2')},{region:'unknown'},{website:'javascript:alert(1)'},
    {website:'https://person:password@example.org'},{billingEmail:'invalid'},{gstin:'invalid'},{about:'a'.repeat(601)}]) {
    assert.equal((await admin.put(profile,{...next,...invalid})).status,400);
  }
  const saved=await admin.put(profile,next);
  assert.equal(saved.status,200,JSON.stringify(saved.body));
  assert.equal(saved.body.gstin,'27ABCDE1234F1Z5');
  assert.equal(saved.body.slug,initial.slug);
  assert.equal((await admin.put(profile,next)).status,409);
  assert.deepEqual((await other.get(profile)).body,separate);
  assert.equal((await admin.get('/api/auth/me')).body.tenant.name,next.name);
  const publicInfo=(await recruiter.get(summary)).body;
  assert.equal(publicInfo.policy.name,next.name);
  assert.equal(publicInfo.about,next.about);
  const history=await db().withSystem(tx=>tx.many("SELECT * FROM entity_audit_logs WHERE action='organization_profile_updated'"));
  assert.equal(history.length,1);
  assert.doesNotMatch(JSON.stringify([history,publicInfo,(await candidate.get(room)).body.lobby]),/payables@|27ABCDE1234F1Z5/);
});

test('publishing a notice changes the candidate lobby and privacy page only for the current tenant',async()=>{
  const old=(await admin.get(trust)).body;
  const elsewhere=(await other.get(trust)).body;
  for(const invalid of [{privacyEmail:'bad'},{privacyUrl:'http://example.org'},{privacyNotice:'x'.repeat(1201)},{tenantId:seedId('org-2')}]) {
    assert.equal((await admin.patch(trust,invalid)).status,400);
  }
  const notice={privacyEmail:'privacy@acme.example',privacyUrl:'https://acme.example/privacy',
    privacyNotice:'We use your interview to assess your application.',revision:old.revision,
    recordingDays:41,transcriptDays:43,resumeDays:45,requireAntiSpoof:false};
  const saved=await admin.patch(trust,notice);
  assert.equal(saved.status,200,JSON.stringify(saved.body));
  assert.equal((await admin.patch(trust,notice)).status,409);
  assert.equal((await other.get(trust)).body.privacyEmail,elsewhere.privacyEmail);
  const {lobby}=(await candidate.get(room)).body;
  assert.equal(lobby.organization.policy.privacyNotice,notice.privacyNotice);
  assert.deepEqual(lobby.requiredConsents,['recording_transcription','data_processing_dpdp']);
  const data=(await candidate.get('/api/me/privacy')).body;
  assert.deepEqual(data.organization,lobby.organization);
  assert.equal(data.policy.recordings,41);
  assert.doesNotMatch(JSON.stringify(data),/payables@|27ABCDE1234F1Z5/);
});

test('a changed notice invalidates stale choices and receipts and preserves historical terms',async()=>{
  const code=(await candidate.post(room+'/otp')).body.devCode;
  const consents={...ALL_CONSENTS,ai_face_anti_spoof:false};
  const {policyVersion}=(await candidate.get(room)).body.lobby;
  assert.equal((await candidate.post(room+'/join',{code,consents})).status,409);
  const receipt=await candidate.post(room+'/consent',{consents,policyVersion});
  assert.equal(receipt.status,200,JSON.stringify(receipt.body));
  const consentId=receipt.body.consentId;
  await admin.patch(trust,{privacyNotice:'Updated terms',transcriptDays:55});
  const latest=(await candidate.get(room)).body.lobby.policyVersion;
  assert.notEqual(latest,policyVersion);
  assert.equal((await candidate.post(room+'/consent',{consents,policyVersion})).status,409);
  assert.equal((await candidate.post(room+'/join',{consents,policyVersion:latest,consentId})).status,409);
  const row=await db().withSystem(tx=>tx.one('SELECT policy_snapshot,notice_version FROM consent_records WHERE id=$1',[consentId]));
  assert.equal(row.notice_version,policyVersion);
  assert.equal(row.policy_snapshot.transcripts,43);
  assert.match(row.policy_snapshot.privacyNotice,/assess your application/);
  const newChoices={consents,policyVersion:latest};
  const current=(await candidate.post(room+'/consent',newChoices)).body;
  const joined=await candidate.post(room+'/join',{...newChoices,consentId:current.consentId,device:DEVICE});
  assert.equal(joined.status,200,JSON.stringify(joined.body));
  assert.equal(joined.body.joined,true);
  assert.equal(joined.body.motion,null);
  assert.equal((await admin.patch(trust,{privacyNotice:'',privacyEmail:'',privacyUrl:''})).body.privacyEmail,null);
});
