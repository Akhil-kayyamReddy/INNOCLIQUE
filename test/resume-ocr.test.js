import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {startTestServer,stopTestServer,signIn,seedId,db} from './helpers.js';
import {scanFixture} from './scan-fixtures.js';
import {makePdf} from './fixtures.js';

const ok=r=>{assert.equal(r.status,200,JSON.stringify(r.body));return r.body;};
const header=['Mira Nair','mira.demo@example.org'];
let jordan,other,viewer,url,config;
before(async()=>{
  await startTestServer();
  ({config}=await import('../src/config.js'));
  jordan=await signIn('Jordan Lee');
  other=await signIn('Sam Iyer');
  viewer=await signIn('Avery Brooks');
  url='/api/jobs/'+seedId('job-1')+'/resumes';
});
after(stopTestServer);

const save=(bytes,data,base=url)=>jordan.request('POST',base+'/import',{
  raw:bytes,headers:{'content-type':'application/octet-stream','x-file-name':'resume.pdf',
    'x-resume-profile':encodeURIComponent(JSON.stringify({candidateId:null,primaryId:null,...data}))}
});

test('real OCR reads image-only PDFs, mixes page types, requires review and retains original bytes',async()=>{
  const scan=scanFixture([...header,'6 years building React and TypeScript applications'],'pdf',true);
  const p=ok(await jordan.upload(url+'/preview',scan,'resume.pdf'));
  assert.equal(p.email,header[1]);
  assert.equal(p.ocrPages,1);
  assert.match(p.ocrPreview,/React/);
  assert.match(p.ocrPreview,/PostgreSQL/);
  assert.equal(p.engine,'rules');
  const data={name:header[0],email:header[1]};
  assert.equal((await save(scan,data)).status,400);
  const saved=ok(await save(scan,{...data,scanReviewed:true}));
  assert.equal(saved.match,p.match);
  const candidate='/api/candidates/'+saved.candidateId;
  const doc=candidate+'/documents/'+saved.documentId;
  assert.deepEqual(ok(await jordan.get(doc)),scan);
  const profile=ok(await jordan.get(candidate));
  assert.equal(profile.documents[0].ocrPages,1);
  assert.equal(profile.applications[0].engine,'rules');
  const expires=profile.documents[0].expiresAt;
  assert.equal((await viewer.post(doc+'/rematch')).status,403);
  assert.equal((await other.post(doc+'/rematch')).status,404);
  assert.equal(ok(await jordan.post(doc+'/rematch')).ocrPages,1);
  assert.equal(ok(await jordan.get(candidate)).documents[0].expiresAt,expires);
  ok(await jordan.upload(candidate+'/documents',makePdf(['React engineer']),'new.pdf'));
  assert.equal((await jordan.post(doc+'/rematch')).status,409);
});

test('PNG and JPEG scans work for résumés only, with image and access limits',async()=>{
  for (const kind of ['png','jpeg']) {
    const image=scanFixture([...header,'PostgreSQL and React experience'],kind);
    assert.equal(ok(await jordan.upload(url+'/preview',image,'scan.'+kind)).ocrPages,1);
    const route='/api/candidates/'+seedId('cand-4')+'/documents';
    assert.equal((await jordan.upload(route+'?type=id_proof',image,'scan.'+kind)).status,400);
    assert.equal((await other.upload(url+'/preview',image,'scan.'+kind)).status,404);
    if (kind==='png') {
      image.writeUInt32BE(999999,16);
      assert.equal((await jordan.upload(url+'/preview',image,'huge.png')).status,400);
    }
  }
  assert.equal(ok(await jordan.upload(url+'/preview',makePdf(header),'native.pdf')).ocrPages,0);
});

test('Claude evidence improves skill coverage, logs usage, redacts contacts and cannot set the score or stage',async t=>{
  const job=ok(await jordan.post('/api/jobs',{title:'Developer',description:'Create reliable serverless systems.',
    mustHaveSkills:['serverless deployment'],generateQuestions:false}));
  const base='/api/jobs/'+job.id+'/resumes';
  const file=makePdf(['Robin Lane','robin@example.org','+1 202 555 0131','Built and deployed AWS Lambda functions']);
  const preview=()=>jordan.upload(base+'/preview',file,'robin.pdf');
  const initial=ok(await preview());
  assert.equal(initial.engine,'rules');
  config.ai.apiKey='test-key';
  config.ai.resumeMatching=true;
  t.after(()=>{config.ai.apiKey='';config.ai.resumeMatching=false;});
  const original=globalThis.fetch;
  const calls=[];
  let answer=null;
  t.mock.method(globalThis,'fetch',async(target,options)=>{
    if (String(target).startsWith('http://127.0.0.1:')) return original(target,options);
    calls.push(JSON.parse(options.body));
    if (!answer) return Response.json({error:{message:'unavailable'}},{status:503});
    return Response.json({stop_reason:'end_turn',usage:{input_tokens:10,output_tokens:8},
      content:[{type:'text',text:JSON.stringify(answer)}]});
  });
  for (const bad of [null,{matches:[{index:0,quote:'Invented skill'}]},{matches:[{index:7,quote:'AWS Lambda'}]},{score:100,matches:[]}]) {
    answer=bad;
    const fallback=ok(await preview());
    assert.equal(fallback.engine,'fallback');
    assert.equal(fallback.match,initial.match);
  }
  answer={matches:[{index:0,quote:'deployed AWS Lambda functions'}]};
  const p=ok(await preview());
  assert.equal(p.engine,'claude');
  assert.deepEqual(p.evidence,[{skill:'serverless deployment',quote:'deployed AWS Lambda functions'}]);
  assert.deepEqual(ok(await preview()).evidence,p.evidence);
  assert.ok(p.match>initial.match);
  assert.match(p.rationale,/serverless deployment/i);
  assert.equal(calls.length,5);
  assert.doesNotMatch(calls[0].messages[0].content,/robin|example\.org|555|0131/i);
  assert.equal(calls[0].output_config.format.type,'json_schema');
  const result=ok(await save(file,{name:'Robin Lane',email:'robin@example.org'},base));
  assert.equal(calls.length,5,'reuse the validated preview');
  assert.equal(result.engine,'claude');
  const path='/api/candidates/'+result.candidateId;
  const profile=ok(await jordan.get(path));
  assert.equal(profile.applications[0].stage,'Applied');
  assert.equal(profile.applications[0].match,p.match);
  assert.equal(profile.applications[0].engine,'claude');
  const count=await db().withSystem(q=>q.val("SELECT count(*) FROM ai_provider_usage_logs WHERE tenant_id=$1 AND provider_name='Anthropic' AND usage_unit='input_token' AND quantity=10",[seedId('org-1')]));
  assert.ok(count>=4);
  config.ai.resumeMatching=false;
  assert.equal(ok(await preview()).engine,'rules');
  assert.equal(calls.length,5);
});
