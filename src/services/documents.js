// Candidate documents (resumes, portfolios, ID proof) and job-description
// files. Files go to object storage (S3 with SSE-KMS, or ./storage in dev);
// the database keeps metadata plus the extracted text. Uploading a resume
// re-scores the candidate's applications against each job's skills. Candidate
// documents expire after the organization's retention period and are removed
// by the daily DPDP retention sweep (worker.js).
import crypto from 'node:crypto';
import { z } from 'zod';
import { parse, notFound, forbidden, badRequest, HttpError, conflict } from '../lib/util.js';
import { imageKind, readResume } from '../lib/resumeOcr.js';
import { assistResume } from './resumeMatch.js';
import { audit } from './events.js';
import { ROLES, can } from '../auth.js';
import { putObject, getObject, deleteObject } from './storage.js';
import { MAX_UPLOAD_BYTES, KINDS, sniff, extractText, guessTitle } from '../lib/extract.js';
import { matchCandidate, extractSkills } from './ai.js';

const assertHiring = (ctx) => { if (!can(ctx, ROLES.HIRING)) throw forbidden(); };
export const DOC_TYPES = { resume: 'Resume', portfolio: 'Portfolio', id_proof: 'ID proof', other: 'Other' };
const PREVIEW_CHARS = 4000;

/** Validates an upload and returns { kind, fileName, text }. */
export async function readUpload(file, resume=false) {
  if (!file?.buffer?.length) throw badRequest('Choose a file to upload.');
  if (file.buffer.length > MAX_UPLOAD_BYTES) throw badRequest('Files can be up to 5 MB.');
  const fileName = String(file.fileName || 'document').replace(/[\\/\u0000-\u001f]/g, '_').slice(-120) || 'document';
  const kind = sniff(file.buffer, fileName) || (resume && imageKind(file.buffer));
  if (!kind) throw badRequest('Upload a PDF, Word (.docx) or plain-text (.txt) file.' + (resume ? ' JPEG and PNG scans also work.' : ''));
  try {
    const content = resume ? await readResume(file.buffer,kind) : {text:await extractText(file.buffer,kind)};
    return {kind,fileName,...content};
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw badRequest('We could not read that file. Check the document and try again.');
  }
}

const storageName = (name) => name.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(-80);

function candidateDocDto(d) {
  return {
    id: d.id, type: d.doc_type, typeLabel: DOC_TYPES[d.doc_type] || d.doc_type, fileName: d.file_name, mime: d.mime_type,
    size: Number(d.file_size_bytes), primary: d.is_primary, uploadedAt: d.created_at, uploadedBy: d.uploader || null,
    expiresAt: d.expires_at, textChars: d.extracted_text ? d.extracted_text.length : 0,
    textPreview: d.extracted_text ? d.extracted_text.slice(0, PREVIEW_CHARS) : '', ocrPages:d.ocr_pages
  };
}

const CAND_DOC_SELECT = `SELECT d.*, u.full_name AS uploader FROM candidate_documents d LEFT JOIN users u ON u.id = d.uploaded_by`;

export async function listCandidateDocuments(db, candidateId) {
  return (await db.many(`${CAND_DOC_SELECT} WHERE d.candidate_id = $1 AND (d.expires_at IS NULL OR d.expires_at > NOW()) ORDER BY d.created_at DESC`, [candidateId])).map(candidateDocDto);
}

/** Re-scores every application of the candidate using the resume text; returns what changed. */
async function rescore(db, ctx, cand, text) {
  const resumeText = `${cand.resume_summary || ''}\n${text}`;
  const apps = await db.many(
    `SELECT a.id, a.ai_match_score, j.title, j.must_have_skills, j.nice_to_have_skills
     FROM applications a JOIN jobs j ON j.id = a.job_id WHERE a.candidate_id = $1 AND j.deleted_at IS NULL`, [cand.id]);
  const assistance = await assistResume(db,ctx,text,cand.full_name,apps);
  const out = [];
  for (const a of apps) {
    const m = await matchCandidate(db, { mustHave: a.must_have_skills || [], niceToHave: a.nice_to_have_skills || [], resumeText, jobTitle: a.title, assistance });
    await db.query('UPDATE applications SET ai_match_score = $2, ai_match_rationale = $3, match_engine=$4, updated_at = NOW() WHERE id = $1', [a.id, m.score, m.rationale,m.engine]);
    out.push({ applicationId: a.id, jobTitle: a.title, before: a.ai_match_score, after: m.score, rationale: m.rationale, engine:m.engine });
  }
  return out;
}

export async function uploadCandidateDocument(db, ctx, candidateId, file, { docType = 'resume', requireText = false, scanReviewed } = {}) {
  assertHiring(ctx);
  const type = parse(z.enum(Object.keys(DOC_TYPES)), docType);
  const cand = await db.one('SELECT id, full_name, resume_summary FROM candidates WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [candidateId]);
  if (!cand) throw notFound('Candidate');
  const { kind, fileName, text, ocrPages } = await readUpload(file,type==='resume');
  if (ocrPages && scanReviewed===false) throw badRequest('Check the recognized text and confirm the scanned résumé.');
  if (requireText && !text) throw badRequest('No readable text was found. Upload a clearer scan or a searchable document.');
  const id = crypto.randomUUID();
  const obj = await putObject(`tenants/${ctx.tenantId}/candidates/${candidateId}/${id}-${storageName(fileName)}`, file.buffer, KINDS[kind].mime);
  return removeOnFailure(obj, async () => {
    const retention = Number(await db.val('SELECT COALESCE(resume_retention_days,retention_days) FROM tenant_settings WHERE tenant_id = $1', [ctx.tenantId])) || 180;
    if (type === 'resume') await db.query(`UPDATE candidate_documents SET is_primary = false WHERE candidate_id = $1 AND doc_type = 'resume'`, [candidateId]);
    await db.query(
      `INSERT INTO candidate_documents (id, tenant_id, candidate_id, doc_type, file_name, mime_type, file_size_bytes, s3_bucket, s3_key, extracted_text,
         is_primary, expires_at, uploaded_by, ocr_pages)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, NOW() + make_interval(days => $12), $13, $14)`,
      [id, ctx.tenantId, candidateId, type, fileName, KINDS[kind].mime, obj.size, obj.bucket, obj.key, text || null,
        type === 'resume', retention, ctx.kind === 'staff' ? ctx.userId : null,ocrPages ?? null]
    );
    // A resume with readable text updates the match score for every job the candidate is in.
    const rescored = type === 'resume' && text ? await rescore(db,ctx,cand,text) : [];
    await audit(db, ctx, {
      entityType: 'candidate', entityId: candidateId, action: 'document_uploaded',
      summary: `Uploaded ${DOC_TYPES[type].toLowerCase()} for ${cand.full_name}: ${fileName}${rescored.length ? ` · match re-scored (${rescored.map((r) => `${r.jobTitle} ${r.before ?? '—'}→${r.after}%`).join(', ')})` : ''}`,
      refs: { candidate_id: candidateId }
    });
    const doc = candidateDocDto((await db.one(`${CAND_DOC_SELECT} WHERE d.id = $1`, [id])));
    return { document: doc, rescored, noText: !text };
  });
}

/** Runs the database part of an upload; if it fails the stored file is deleted so nothing is orphaned. */
async function removeOnFailure(obj, fn) {
  try {
    return await fn();
  } catch (err) {
    await deleteObject(obj.bucket, obj.key).catch(() => {});
    throw err;
  }
}

async function loadCandidateDoc(db, ctx, candidateId, docId) {
  assertHiring(ctx);
  const d = await db.one(`${CAND_DOC_SELECT} WHERE d.id = $1 AND d.candidate_id = $2 AND (d.expires_at IS NULL OR d.expires_at > NOW())`, [docId, candidateId]);
  if (!d) throw notFound('Document');
  return d;
}

export async function rematchResume(db,ctx,candidateId,docId) {
  assertHiring(ctx);
  const cand=await db.one(`SELECT id,full_name,resume_summary FROM candidates
    WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL AND erased_at IS NULL FOR UPDATE`,[candidateId,ctx.tenantId]);
  if (!cand) throw notFound('Candidate');
  const doc=await db.one(`SELECT * FROM candidate_documents WHERE id=$1 AND candidate_id=$2
    AND doc_type='resume' AND (expires_at IS NULL OR expires_at>now()) FOR UPDATE`,[docId,candidateId]);
  if (!doc) throw notFound('Résumé');
  if (!doc.is_primary) throw conflict('Only the current primary résumé can be rechecked.');
  const buffer=await getObject(doc.s3_bucket,doc.s3_key);
  const {text,ocrPages}=await readUpload({buffer,fileName:doc.file_name},true);
  if (!text) throw badRequest('No readable text found. Existing scores are unchanged.');
  const rescored=await rescore(db,ctx,cand,text);
  await db.query('UPDATE candidate_documents SET extracted_text=$2,ocr_pages=$3 WHERE id=$1',[docId,text,ocrPages]);
  await audit(db,ctx,{entityType:'candidate',entityId:candidateId,action:'resume_rematched',
    summary:`Rechecked primary résumé · ${rescored.length} applications · ${ocrPages} OCR pages · ${rescored[0]?.engine || 'no score'}`,
    refs:{candidate_id:candidateId}});
  return {rescored,ocrPages};
}

export async function downloadCandidateDocument(db, ctx, candidateId, docId) {
  const d = await loadCandidateDoc(db, ctx, candidateId, docId);
  const body = await getObject(d.s3_bucket, d.s3_key);
  // Personal data leaving the platform is part of the audit trail.
  await audit(db, ctx, { entityType: 'candidate', entityId: candidateId, action: 'document_downloaded', summary: `Downloaded ${DOC_TYPES[d.doc_type].toLowerCase()}: ${d.file_name}`, refs: { candidate_id: candidateId } });
  return { body, fileName: d.file_name, mime: d.mime_type };
}

export async function deleteCandidateDocument(db, ctx, candidateId, docId) {
  const d = await loadCandidateDoc(db, ctx, candidateId, docId);
  await db.query('DELETE FROM candidate_documents WHERE id = $1', [docId]);
  if (d.is_primary) {
    await db.query(
      `UPDATE candidate_documents SET is_primary = true WHERE id = (
         SELECT id FROM candidate_documents WHERE candidate_id = $1 AND doc_type = 'resume' ORDER BY created_at DESC LIMIT 1)`, [candidateId]);
  }
  await deleteObject(d.s3_bucket, d.s3_key);
  await audit(db, ctx, { entityType: 'candidate', entityId: candidateId, action: 'document_deleted', summary: `Deleted ${DOC_TYPES[d.doc_type].toLowerCase()}: ${d.file_name}`, refs: { candidate_id: candidateId } });
  return { ok: true };
}

/* ------------------------------------------------------------------ job descriptions */
function jobDocDto(d) {
  return {
    id: d.id, fileName: d.file_name, mime: d.mime_type, size: Number(d.file_size_bytes), status: d.parse_status,
    uploadedAt: d.created_at, uploadedBy: d.uploader || null, textChars: d.extracted_text ? d.extracted_text.length : 0
  };
}

export async function listJobDocuments(db, jobId) {
  return (await db.many(
    `SELECT d.*, u.full_name AS uploader FROM job_documents d LEFT JOIN users u ON u.id = d.uploaded_by WHERE d.job_id = $1 ORDER BY d.created_at DESC`, [jobId]))
    .map(jobDocDto);
}

/** Reads a JD file for the Create Job form; nothing is stored. */
export async function parseJobDescription(db, ctx, file) {
  assertHiring(ctx);
  const { fileName, text } = await readUpload(file);
  if (!text) throw badRequest('No text found in that file (is it a scanned image?). Paste the description instead.');
  return { fileName, title: guessTitle(text), description: text.slice(0, 20000), skills: await extractSkills(db, text) };
}

export async function uploadJobDocument(db, ctx, jobId, file) {
  assertHiring(ctx);
  const job = await db.one('SELECT id, title FROM jobs WHERE id = $1 AND deleted_at IS NULL', [jobId]);
  if (!job) throw notFound('Job');
  const { kind, fileName, text } = await readUpload(file);
  const id = crypto.randomUUID();
  const obj = await putObject(`tenants/${ctx.tenantId}/jobs/${jobId}/${id}-${storageName(fileName)}`, file.buffer, KINDS[kind].mime);
  return removeOnFailure(obj, async () => {
    await db.query(
      `INSERT INTO job_documents (id, tenant_id, job_id, file_name, mime_type, file_size_bytes, s3_bucket, s3_key, kms_key_id, parse_status, extracted_text, uploaded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [id, ctx.tenantId, jobId, fileName, KINDS[kind].mime, obj.size, obj.bucket, obj.key, obj.kmsKeyId, text ? 'completed' : 'failed', text || null,
        ctx.kind === 'staff' ? ctx.userId : null]
    );
    await audit(db, ctx, { entityType: 'job', entityId: jobId, action: 'document_uploaded', summary: `Attached job description file to ${job.title}: ${fileName}`, refs: { job_id: jobId } });
    return (await listJobDocuments(db, jobId)).find((d) => d.id === id);
  });
}

async function loadJobDoc(db, ctx, jobId, docId) {
  assertHiring(ctx);
  const d = await db.one('SELECT * FROM job_documents WHERE id = $1 AND job_id = $2', [docId, jobId]);
  if (!d) throw notFound('Document');
  return d;
}

export async function downloadJobDocument(db, ctx, jobId, docId) {
  const d = await loadJobDoc(db, ctx, jobId, docId);
  return { body: await getObject(d.s3_bucket, d.s3_key), fileName: d.file_name, mime: d.mime_type };
}

export async function deleteJobDocument(db, ctx, jobId, docId) {
  const d = await loadJobDoc(db, ctx, jobId, docId);
  await db.query('DELETE FROM job_documents WHERE id = $1', [docId]);
  await deleteObject(d.s3_bucket, d.s3_key);
  await audit(db, ctx, { entityType: 'job', entityId: jobId, action: 'document_deleted', summary: `Removed job description file: ${d.file_name}`, refs: { job_id: jobId } });
  return { ok: true };
}
