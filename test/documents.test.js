// Resume and job-description uploads: type detection from content, text
// extraction (PDF, Word, text), match re-scoring, downloads, tenant isolation
// and the retention sweep.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, signIn, seedId, db } from './helpers.js';
import { makePdf, makeDocx } from './fixtures.js';

before(startTestServer);
after(stopTestServer);

const ROHAN = () => seedId('cand-4'); // Senior Full-Stack Engineer applicant; summary mentions React, Next.js, AWS Serverless
const RESUME_PDF = makePdf([
  'Rohan Verma - Senior Engineer', '6 yrs Node.js, TypeScript, AWS Lambda, PostgreSQL and React',
  'Led a serverless payments API (p99 under 120 ms).'
]);

test('a PDF resume is stored, its text extracted, and the match re-scored', async () => {
  const jordan = await signIn('Jordan Lee');
  const before = (await jordan.get(`/api/candidates/${ROHAN()}`)).body.applications[0].match;
  const up = await jordan.upload(`/api/candidates/${ROHAN()}/documents?type=resume`, RESUME_PDF, 'Rohan Verma CV.pdf', 'application/pdf');
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.document.fileName, 'Rohan Verma CV.pdf');
  assert.equal(up.body.document.mime, 'application/pdf');
  assert.equal(up.body.document.primary, true);
  assert.equal(up.body.document.uploadedBy, 'Jordan Lee');
  assert.match(up.body.document.textPreview, /AWS Lambda, PostgreSQL/);
  const days = (new Date(up.body.document.expiresAt) - Date.now()) / 86400000;
  assert.ok(days > 89 && days <= 90, `kept for the tenant's 90-day retention period (got ${days.toFixed(2)})`);

  const [r] = up.body.rescored;
  assert.equal(r.jobTitle, 'Senior Full-Stack Engineer');
  assert.equal(r.before, before);
  assert.ok(r.after > r.before, `match improves once the resume evidences every must-have skill (${r.before} → ${r.after})`);
  assert.match(r.rationale, /Matched 5\/5 must-have skills/);

  const profile = await jordan.get(`/api/candidates/${ROHAN()}`);
  assert.equal(profile.body.applications[0].match, r.after);
  assert.equal(profile.body.documents.length, 1);
  assert.ok(profile.body.timeline.some((t) => /Uploaded resume for Rohan Verma: Rohan Verma CV\.pdf · match re-scored/.test(t.detail)));
});

test('a newer Word resume becomes primary; downloads return the original bytes and are audited', async () => {
  const jordan = await signIn('Jordan Lee');
  const docx = makeDocx(['Rohan Verma', 'Node.js · TypeScript · AWS Lambda · PostgreSQL · React · DynamoDB']);
  const up = await jordan.upload(`/api/candidates/${ROHAN()}/documents?type=resume`, docx, 'rohan-2026.docx');
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.match(up.body.document.mime, /wordprocessingml/);
  assert.match(up.body.document.textPreview, /DynamoDB/);
  const docs = (await jordan.get(`/api/candidates/${ROHAN()}`)).body.documents;
  assert.deepEqual(docs.map((d) => [d.fileName, d.primary]), [['rohan-2026.docx', true], ['Rohan Verma CV.pdf', false]]);

  const pdf = docs[1];
  const dl = await jordan.get(`/api/candidates/${ROHAN()}/documents/${pdf.id}`);
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get('content-type'), 'application/pdf');
  assert.match(dl.headers.get('content-disposition'), /^attachment;.*Rohan Verma CV\.pdf/);
  assert.match(dl.headers.get('cache-control'), /no-store/);
  assert.ok(Buffer.compare(dl.body, RESUME_PDF) === 0, 'download is byte-for-byte the upload');
  const history = await jordan.get('/api/history?module=Candidate');
  assert.ok(history.body.rows.some((h) => h.detail === 'Downloaded resume: Rohan Verma CV.pdf'));

  const portfolio = await jordan.upload(`/api/candidates/${ROHAN()}/documents?type=portfolio`, Buffer.from('Case studies: payments, onboarding.'), 'portfolio.txt', 'text/plain');
  assert.equal(portfolio.body.document.primary, false, 'only resumes are primary');
  assert.deepEqual(portfolio.body.rescored, [], 'non-resume documents do not change the match');
});

test('uploads are checked by content and size, not by name', async () => {
  const jordan = await signIn('Jordan Lee');
  const url = `/api/candidates/${ROHAN()}/documents`;
  const fake = await jordan.upload(url, Buffer.from('MZ\x90\x00 not really a pdf'), 'resume.pdf', 'application/pdf');
  assert.equal(fake.status, 400);
  assert.match(fake.body.error, /PDF, Word \(\.docx\) or plain-text/);
  assert.equal((await jordan.upload(url, Buffer.alloc(0), 'empty.pdf')).status, 400);
  const broken = await jordan.upload(url, Buffer.from('%PDF-1.4\nnot a real document'), 'broken.pdf');
  assert.equal(broken.status, 400);
  assert.match(broken.body.error, /could not read that file/);
  const big = await jordan.upload(url, Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(5 * 1024 * 1024)]), 'huge.pdf');
  assert.equal(big.status, 413);
  assert.equal((await jordan.upload(`${url}?type=passport`, RESUME_PDF, 'x.pdf')).status, 400);
});

test('documents stay inside the organization and the hiring team', async () => {
  const jordan = await signIn('Jordan Lee');
  const doc = (await jordan.get(`/api/candidates/${ROHAN()}`)).body.documents[0];
  const sam = await signIn('Sam Iyer');
  assert.equal((await sam.upload(`/api/candidates/${ROHAN()}/documents`, RESUME_PDF, 'x.pdf')).status, 404);
  assert.equal((await sam.get(`/api/candidates/${ROHAN()}/documents/${doc.id}`)).status, 404);
  assert.equal((await sam.del(`/api/candidates/${ROHAN()}/documents/${doc.id}`)).status, 404);
  const avery = await signIn('Avery Brooks');
  assert.equal((await avery.get(`/api/candidates/${ROHAN()}/documents/${doc.id}`)).status, 403);
  const rohan = await signIn({ candidate: 'Rohan Verma' });
  assert.equal((await rohan.get(`/api/candidates/${ROHAN()}/documents/${doc.id}`)).status, 403);
});

test('deleting the primary resume promotes the next one and removes the file', async () => {
  const jordan = await signIn('Jordan Lee');
  const [primary] = (await jordan.get(`/api/candidates/${ROHAN()}`)).body.documents.filter((d) => d.primary);
  assert.equal((await jordan.del(`/api/candidates/${ROHAN()}/documents/${primary.id}`)).status, 200);
  const docs = (await jordan.get(`/api/candidates/${ROHAN()}`)).body.documents;
  assert.deepEqual(docs.filter((d) => d.type === 'resume').map((d) => [d.fileName, d.primary]), [['Rohan Verma CV.pdf', true]]);
  assert.equal((await jordan.get(`/api/candidates/${ROHAN()}/documents/${primary.id}`)).status, 404);
});

test('the retention sweep deletes expired documents and records it', async () => {
  const jordan = await signIn('Jordan Lee');
  const doc = (await jordan.get(`/api/candidates/${ROHAN()}`)).body.documents.find((d) => d.fileName === 'portfolio.txt');
  await db().withTx({ tenantId: seedId('org-1') }, (tx) => tx.query(`UPDATE candidate_documents SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [doc.id]));
  const { handlers } = await import('../src/worker.js');
  const out = await db().withSystem((tx) => handlers.dpdp_retention_sweep(tx));
  assert.match(out, /documents 1/);
  const left = (await jordan.get(`/api/candidates/${ROHAN()}`)).body.documents.map((d) => d.fileName);
  assert.ok(!left.includes('portfolio.txt'));
  const history = await jordan.get('/api/history?module=Compliance');
  assert.ok(history.body.rows.some((h) => h.detail === 'Deleted portfolio “portfolio.txt” after the retention period'));
});

test('a job description file pre-fills Create Job and can be attached to the job', async () => {
  const jordan = await signIn('Jordan Lee');
  const jd = makeDocx(['Senior DevOps Engineer', 'You will run our AWS platform with Node.js services.', 'Must have: AWS, Node.js, PostgreSQL.']);
  const parsed = await jordan.upload('/api/jobs/parse-jd', jd, 'devops-jd.docx');
  assert.equal(parsed.status, 200, JSON.stringify(parsed.body));
  assert.equal(parsed.body.title, 'Senior DevOps Engineer');
  assert.match(parsed.body.description, /run our AWS platform/);
  for (const s of ['aws', 'node.js', 'postgresql']) assert.ok(parsed.body.skills.includes(s), `found skill ${s}`);

  const job = await jordan.post('/api/jobs', { title: parsed.body.title, department: 'Engineering', description: parsed.body.description, roundType: 'AI Voice' });
  assert.equal(job.status, 200);
  const att = await jordan.upload(`/api/jobs/${job.body.id}/documents`, jd, 'devops-jd.docx');
  assert.equal(att.status, 200, JSON.stringify(att.body));
  assert.equal(att.body.status, 'completed');
  assert.ok(att.body.textChars > 50);
  const detail = await jordan.get(`/api/jobs/${job.body.id}`);
  assert.deepEqual(detail.body.documents.map((d) => d.fileName), ['devops-jd.docx']);
  const dl = await jordan.get(`/api/jobs/${job.body.id}/documents/${att.body.id}`);
  assert.ok(Buffer.compare(dl.body, jd) === 0);
  assert.equal((await jordan.del(`/api/jobs/${job.body.id}/documents/${att.body.id}`)).status, 200);
  assert.deepEqual((await jordan.get(`/api/jobs/${job.body.id}`)).body.documents, []);

  const image = await jordan.upload('/api/jobs/parse-jd', makePdf([]), 'scan.pdf');
  assert.equal(image.status, 400);
  assert.match(image.body.error, /No text found/);
});
