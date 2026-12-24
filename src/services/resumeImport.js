// Each file has an independent preview and confirmation. Reading a preview
// never writes candidate data, document storage, or application scores.
import { z } from 'zod';
import { parse, badRequest, notFound, forbidden, conflict } from '../lib/util.js';
import { can, ROLES } from '../auth.js';
import { addCandidate, acquisitionSource } from './candidates.js';
import { readUpload, uploadCandidateDocument } from './documents.js';
import { matchCandidate } from './ai.js';
import { assistResume } from './resumeMatch.js';
import { audit } from './events.js';

const emailField = z.string().trim().max(254).toLowerCase().email();
const profile = z.object({
  email: emailField,
  name: z.string().trim().min(2).max(120).regex(/^[^\p{Cc}]+$/u),
  candidateId: z.string().uuid().nullable(),
  primaryId: z.string().uuid().nullable(),
  scanReviewed: z.boolean().default(false),
  acquisitionSource
}).strict();

async function getJob(db, ctx, id) {
  if (!can(ctx, ROLES.HIRING)) throw forbidden();
  const job = await db.one(`SELECT id, title, must_have_skills, nice_to_have_skills FROM jobs
    WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL`, [parse(z.string().uuid(),id),ctx.tenantId]);
  if (!job) throw notFound('Job');
  return job;
}

async function findProfile(db, ctx, jobId, email, lock = false) {
  const person = await db.one(`SELECT id, full_name AS name, email FROM candidates
    WHERE tenant_id=$1 AND email=$2 AND deleted_at IS NULL AND erased_at IS NULL
    ${lock ? 'FOR UPDATE' : ''}`, [ctx.tenantId,email]);
  if (!person) return null;
  // Read the primary document after acquiring the candidate lock so a waiting
  // request sees a concurrent upload, even under READ COMMITTED.
  const primaryId = await db.val(`SELECT id FROM candidate_documents WHERE candidate_id=$1
    AND doc_type='resume' AND is_primary AND (expires_at IS NULL OR expires_at>now())
    ORDER BY created_at DESC LIMIT 1`, [person.id]);
  const inJob = await db.val('SELECT EXISTS(SELECT 1 FROM applications WHERE candidate_id=$1 AND job_id=$2)', [person.id,jobId]);
  return { ...person, primaryId:primaryId ?? null, inJob };
}

export async function lookup(db, ctx, jobId, input) {
  const job = await getJob(db,ctx,jobId);
  const {email} = parse(z.object({email:emailField}),input);
  return {existing:await findProfile(db,ctx,job.id,email)};
}

// Suggestions only. Never silently pick between a candidate and a reference.
function contact(text) {
  const emails = new Set();
  for (const token of text.match(/(?<![a-z0-9._%+-])[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,63}\b/ig) || []) {
    const parsed = emailField.safeParse(token);
    if (parsed.success) emails.add(parsed.data);
    if (emails.size > 1) break;
  }
  const email = emails.size === 1 ? [...emails][0] : '';
  let name = '';
  for (const raw of text.split('\n',10).filter(s=>s.trim()).slice(0,4)) {
    const line = raw.slice(0,400).trim().replace(/^(?:full )?name\s*[:\-]\s*/i,'')
      .split(/\s+(?:[-–—]|e-?mail\b|phone\b|mobile\b)|[|•·,]|\S+@\S+/i)[0].trim();
    // OCR can turn a decorative rule above the name into repeated characters.
    if (/^(.)\1{2,}$/u.test(line) || /^[^\p{L}\p{N}]+$/u.test(line)) continue;
    if (/^(?:curriculum vitae|resume|résumé|cv|profile|summary|contact|experience|skills|education|references|professional summary)(?:$|[\s:])/i.test(line)) continue;
    if (/^[\p{L}\p{M}.'’\-]+(?: [\p{L}\p{M}.'’\-]+){1,4}$/u.test(line) && line.length <= 120) name = line;
    if (line) break;
  }
  return {name,email,multipleEmails:emails.size > 1};
}

export async function preview(db, ctx, jobId, file) {
  const job = await getJob(db,ctx,jobId);
  const {text,ocrPages} = await readUpload(file,true);
  const fields = contact(text);
  const existing = fields.email ? await findProfile(db,ctx,job.id,fields.email) : null;
  const assistance = await assistResume(db,ctx,text,fields.name,[job]);
  const score = text && await matchCandidate(db, {assistance,mustHave:job.must_have_skills || [],
    niceToHave:job.nice_to_have_skills || [], resumeText:text, jobTitle:job.title});
  return {...fields,existing,noText:!text,ocrPages,ocrPreview:ocrPages ? text.slice(0,4000) : '',
    engine:score?.engine || null,evidence:assistance.evidence || [],
    match:score ? score.score : null,rationale:score ? score.rationale : ''};
}

export async function importResume(db, ctx, jobId, file, header) {
  const job = await getJob(db,ctx,jobId);
  let input;
  try { input = JSON.parse(decodeURIComponent(header || '')); }
  catch { throw badRequest('Review the candidate details before importing.'); }
  const d = parse(profile,input);
  const person = await findProfile(db,ctx,job.id,d.email,true);
  if ((person?.id ?? null) !== d.candidateId || (person?.primaryId ?? null) !== d.primaryId) {
    throw conflict('The profile or primary résumé changed. Review the candidate again.');
  }
  const result = await addCandidate(db,ctx,{
    jobId:job.id, name:person?.name ?? d.name, email:d.email, stage:'applied',
    acquisitionSource:d.acquisitionSource, atsSource:'resume_import'
  },{quiet:true});
  // A different transaction might have created this email since the lookup.
  if (result.reused && result.candidate.id !== d.candidateId) throw conflict('This email already exists. Review the matching profile.');
  const action = result.duplicate ? 'updated' : result.reused ? 'linked' : 'created';
  const id = result.candidate.id;
  await audit(db,ctx,{entityType:'candidate',entityId:id,action:'resume_imported',
    summary:`Résumé import for ${job.title} · ${action === 'updated' ? 'Existing application' : action === 'linked' ? 'Added existing candidate' : 'New candidate'}`,
    refs:{candidate_id:id,job_id:job.id}});
  // Use the normal storage, retention and scoring path. A rejected document
  // rolls back any newly created profile and application in this transaction.
  const doc = await uploadCandidateDocument(db,ctx,id,file,{requireText:!result.duplicate,scanReviewed:d.scanReviewed});
  const score = doc.rescored.find(r=>r.applicationId===result.applicationId);
  return {action,candidateId:id,applicationId:result.applicationId,documentId:doc.document.id,
    match:score?.after ?? null,rationale:score?.rationale || '',engine:score?.engine || null,
    ocrPages:doc.document.ocrPages,noText:doc.noText};
}
