import { z } from 'zod';
import { parse, notFound, forbidden, conflict, badRequest, cap, STAGES, MODE_LABEL, localParts, tzShort, maskPhone } from '../lib/util.js';
import { audit } from './events.js';
import { matchCandidate } from './ai.js';
import { listCandidateDocuments } from './documents.js';
import { timeline, auditDto } from './jobs.js';
import { findDuplicates, mergeHistory, mergedIds, mergedNotFound } from './merge.js';
import { ROLES, can } from '../auth.js';

const assertHiring = (ctx) => { if (!can(ctx, ROLES.HIRING)) throw forbidden(); };
const normPhone = (p) => {
  if (!p) return null;
  const digits = String(p).replace(/[^\d+]/g, '');
  if (/^\+\d{8,15}$/.test(digits)) return digits;
  if (/^\d{10}$/.test(digits)) return `+91${digits}`; // Indian mobile without country code
  return null;
};

const DirectoryQuery = z.object({
  q: z.string().trim().max(200).default(''),
  page: z.coerce.number().int().positive().optional(),
  pageSize: z.coerce.number().int().refine(n => [5,10,25,50].includes(n), 'Choose 5, 10, 25 or 50 rows.').optional()
});
const interviewOrder = 'coalesce(i.scheduled_start_at, i.created_at) DESC, i.created_at DESC, i.id';

export async function listCandidates(db, ctx, input = {}) {
  assertHiring(ctx);
  const { q, page, pageSize } = parse(DirectoryQuery, input);
  const paged = page !== undefined || pageSize !== undefined;
  const size = pageSize ?? 10;
  const filter = `c.deleted_at IS NULL AND c.erased_at IS NULL AND ($1::text='' OR
    strpos(lower(c.full_name || ' ' || c.email::text), lower($1)) > 0 OR EXISTS (
      SELECT 1 FROM applications a JOIN jobs j ON j.id=a.job_id
      WHERE a.candidate_id=c.id AND strpos(lower(j.title), lower($1)) > 0))`;
  const total = paged ? await db.val(`SELECT count(*) FROM candidates c WHERE ${filter}`, [q]) : null;
  const current = Math.min(page ?? 1, Math.max(1, Math.ceil(total / size)));
  const rows = await db.many(
    `WITH directory AS (
       SELECT c.* FROM candidates c WHERE ${filter}
       ORDER BY c.created_at DESC, c.full_name, c.id ${paged ? 'LIMIT $2 OFFSET $3' : ''}
     )
     SELECT c.id, c.full_name, c.email, c.phone_e164, c.resume_summary, c.created_at,
       c.current_location, c.total_experience_yrs, extract(epoch FROM c.updated_at)::text AS version,
       ${paged ? 'last_iv.*,' : ''}
       a.id AS application_id, a.stage, a.ai_match_score, a.match_engine, j.id AS job_id, j.title AS job_title,
       (SELECT COUNT(*) FROM applications x WHERE x.candidate_id = c.id) AS application_count
     FROM directory c
     ${paged ? `LEFT JOIN LATERAL (
       SELECT i.interview_mode, i.status, i.scheduled_start_at, i.timezone, i.completion_deadline_at, count(*) OVER () AS interview_count
       FROM interviews i WHERE i.candidate_id=c.id ORDER BY ${interviewOrder} LIMIT 1
     ) last_iv ON TRUE` : ''}
     LEFT JOIN LATERAL (SELECT * FROM applications a WHERE a.candidate_id = c.id ORDER BY a.updated_at DESC, a.id LIMIT 1) a ON TRUE
     LEFT JOIN jobs j ON j.id = a.job_id
     ORDER BY c.created_at DESC, c.full_name, c.id`,
    paged ? [q, size, (current - 1) * size] : [q]
  );
  const items = rows.map((c) => ({
    id: c.id, name: c.full_name, email: c.email, phone: c.phone_e164, resume: c.resume_summary,
    ...(paged ? {
      version: c.version, location: c.current_location, experienceYears: c.total_experience_yrs,
      interviewCount: c.interview_count || 0,
      latestInterview: c.status ? interviewSummary(c) : null
    } : {}),
    applicationId: c.application_id, jobId: c.job_id, jobTitle: c.job_title, stage: cap(c.stage) || 'Applied',
    match: c.ai_match_score, engine:c.match_engine, applicationCount: Number(c.application_count), createdAt: c.created_at
  }));
  return paged ? { items, total, page: current, pageSize: size } : items;
}

const EditCandidate = z.object({
  version: z.string().min(1).max(40),
  name: z.string().trim().min(2).max(120).optional(),
  email: z.string().trim().toLowerCase().email().max(254).optional(),
  phone: z.string().trim().max(32).regex(/^[+()\d .-]*$/).nullable().optional(),
  location: z.string().trim().max(80).nullable().optional(),
  experienceYears: z.number().min(0).max(100).multipleOf(0.1).nullable().optional()
}).strict();

export async function editCandidate(db, ctx, id, input) {
  assertHiring(ctx);
  const d = parse(EditCandidate, input);
  const c = await db.one(`SELECT *, extract(epoch FROM updated_at)::text AS version FROM candidates
    WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL AND erased_at IS NULL FOR UPDATE`, [id, ctx.tenantId]);
  if (!c) throw await mergedNotFound(db, id);
  if (c.version !== d.version) throw conflict('This profile has changed. Reload the list before editing again.');
  if (await db.val(`SELECT 1 FROM erasure_requests WHERE candidate_id=$1 AND status IN ('pending','processing','retry')`, [id])) {
    throw conflict('Resolve the privacy request before editing this profile.');
  }
  const interviews = await db.many('SELECT id,status FROM interviews WHERE candidate_id=$1 ORDER BY id FOR UPDATE', [id]);
  if (interviews.some(i => i.status === 'in_progress')) throw conflict('Wait for the active interview to end before editing.');
  const previous = { name: c.full_name, email: c.email, phone: c.phone_e164, location: c.current_location, experienceYears: c.total_experience_yrs };
  const next = { ...previous, ...d };
  if (d.phone !== undefined) {
    next.phone = normPhone(d.phone);
    if (d.phone && !next.phone) throw badRequest('Enter a ten-digit Indian number or include the international calling code.');
  }
  if (d.location === '') next.location = null;
  const fields = Object.keys(previous).filter(k => previous[k] !== next[k]);
  if (!fields.length) return { changed: [], needsInvite: false };
  const emailChanged = fields.includes('email');
  await db.query(`UPDATE candidates SET full_name=$2, email=$3, phone_e164=$4, current_location=$5,
    total_experience_yrs=$6, otp_verified=CASE WHEN $7 THEN false ELSE otp_verified END,
    access_revision=access_revision + CASE WHEN $7 THEN 1 ELSE 0 END WHERE id=$1`,
    [id, next.name, next.email, next.phone, next.location, next.experienceYears, emailChanged]);
  const rooms = interviews.map(i => i.id);
  if (emailChanged) {
    await db.query(`UPDATE interview_participants SET invite_token_hash=NULL, invite_token_enc=NULL, room_session_hash=NULL
      WHERE interview_id=ANY($1::uuid[]) AND participant_type='candidate'`, [rooms]);
    await db.query(`DELETE FROM otp_verifications WHERE privacy_candidate_id=$1 OR
      (interview_id=ANY($2::uuid[]) AND purpose='candidate_room_join')`, [id, rooms]);
  }
  if (emailChanged || fields.includes('phone')) {
    // Old email links may also be embedded in candidate SMS and WhatsApp invitations.
    await db.query(`UPDATE notification_deliveries SET status='skipped', error_detail='Candidate contact changed'
      WHERE status='queued' AND ((entity_type='interview' AND entity_id=ANY($1::uuid[]))
        OR (entity_type='candidate' AND entity_id=$2))
      AND (lower(recipient_address)=lower($3::text) OR recipient_address=$4 OR recipient_address='whatsapp:' || $4)`,
      [rooms, id, emailChanged ? c.email : null, c.phone_e164]);
  }
  await audit(db, ctx, { entityType: 'candidate', entityId: id, action: 'updated',
    summary: 'Updated candidate profile fields · ' + fields.join(', '), after: { fields }, refs: { candidate_id: id } });
  return { changed: fields, needsInvite: emailChanged && interviews.some(i => ['invited','scheduled','reschedule_requested'].includes(i.status)) };
}

/** Latest candidate, interview and comms events across all roles (prototype "Recent Candidate Pipeline Timeline"). */
export async function recentTimeline(db, ctx, limit = 6) {
  assertHiring(ctx);
  const rows = await db.many(
    `SELECT id, entity_type, entity_id, action, summary_text, actor_name, actor_role, source, created_at FROM entity_audit_logs
     WHERE entity_type IN ('candidate', 'interview', 'comms') ORDER BY created_at DESC LIMIT $1`,
    [limit]
  );
  return rows.map(auditDto);
}

function interviewSummary(i) {
  return {
    mode: MODE_LABEL[i.interview_mode], status: cap(i.status).replaceAll('_', ' '),
    ...localParts(i.scheduled_start_at, i.timezone), tz: tzShort(i.timezone),
    deadline: i.completion_deadline_at ? localParts(i.completion_deadline_at, i.timezone) : null
  };
}

async function roundsFor(db, id) {
  const rows = await db.many(
    `SELECT i.id, i.interview_mode, i.scheduled_start_at, i.completion_deadline_at, i.timezone, i.status,
       i.job_id, j.title AS job_title, u.full_name AS interviewer, r.title AS round_title,
       EXISTS (SELECT 1 FROM scorecards s WHERE s.interview_id = i.id) AS has_scorecard
     FROM interviews i JOIN jobs j ON j.id = i.job_id LEFT JOIN users u ON u.id = i.interviewer_user_id
     LEFT JOIN job_rounds r ON r.id=i.round_id
     WHERE i.candidate_id = $1 ORDER BY ${interviewOrder}`,
    [id]
  );
  return rows.map(i => ({
    ...interviewSummary(i), id: i.id, jobId: i.job_id, jobTitle: i.job_title, round: i.round_title,
    interviewer: i.interviewer || (i.interview_mode==='human_video' ? 'To be confirmed' : `${MODE_LABEL[i.interview_mode]} Agent`), hasScorecard: i.has_scorecard
  }));
}

export async function interviewHistory(db, ctx, id) {
  assertHiring(ctx);
  const name = await db.val('SELECT full_name FROM candidates WHERE id=$1 AND deleted_at IS NULL AND erased_at IS NULL', [id]);
  if (!name) throw await mergedNotFound(db, id);
  return { name, interviews: await roundsFor(db, id) };
}

export async function getCandidate(db, ctx, id) {
  const isSelf = ctx.kind === 'candidate' && ctx.candidateId === id;
  if (!isSelf) assertHiring(ctx);
  const c = await db.one('SELECT * FROM candidates WHERE id = $1 AND deleted_at IS NULL AND erased_at IS NULL', [id]);
  if (!c) throw await mergedNotFound(db, id);
  const applications = await db.many(
    `SELECT a.id, a.stage, a.ai_match_score, a.ai_match_rationale, a.match_engine, a.source, a.acquisition_source, a.created_at, j.id AS job_id, j.title AS job_title
     FROM applications a JOIN jobs j ON j.id = a.job_id WHERE a.candidate_id = $1 ORDER BY a.updated_at DESC`,
    [id]
  );
  const interviews = await roundsFor(db, id);
  const scorecards = isSelf ? [] : await db.many(
    `SELECT s.id, s.interview_id, s.overall_score, s.recommendation, s.submitted_at, j.title AS job_title,
       (SELECT CASE WHEN bool_or(e.is_spoof_detected) THEN 'Flagged' WHEN COUNT(*) > 0 THEN 'Verified (' || ROUND(MAX(e.liveness_score)) || '% liveness)' ELSE 'Not captured' END
        FROM anti_spoof_events e WHERE e.interview_id = s.interview_id) AS anti_spoof
     FROM scorecards s JOIN jobs j ON j.id = s.job_id WHERE s.candidate_id = $1 ORDER BY s.submitted_at DESC`,
    [id]
  );
  const primary = applications[0];
  return {
    id: c.id, name: c.full_name, email: c.email, phone: isSelf ? c.phone_e164 : maskPhone(c.phone_e164), location: c.current_location,
    experienceYears: c.total_experience_yrs, resume: c.resume_summary, otpVerified: c.otp_verified, source: c.ats_source,
    jobId: primary?.job_id, jobTitle: primary?.job_title, stage: cap(primary?.stage), match: primary?.ai_match_score,
    applications: applications.map((a) => ({ id: a.id, jobId: a.job_id, jobTitle: a.job_title, stage: cap(a.stage), match: a.ai_match_score,
      rationale: a.ai_match_rationale, engine:a.match_engine, source: a.source, acquisitionSource: isSelf ? undefined : a.acquisition_source })),
    interviews,
    scorecards: scorecards.map((s) => ({ id: s.id, interviewId: s.interview_id, score: s.overall_score, verdict: cap(s.recommendation), jobTitle: s.job_title, antiSpoof: s.anti_spoof, at: s.submitted_at })),
    documents: isSelf ? [] : await listCandidateDocuments(db, id),
    duplicates: isSelf ? [] : await findDuplicates(db, ctx, { candidateId: id }),
    mergedProfiles: isSelf ? [] : await mergeHistory(db, id),
    timeline: isSelf ? [] : await timeline(db, [id, ...(await mergedIds(db, id))])
  };
}

export const acquisitionSource = z.enum(['referral','job_board','careers_site','outreach','agency','campus','other']).optional();

export const CandidateInput = z.object({
  name: z.string().trim().min(2).max(120),
  email: z.string().trim().toLowerCase().email(),
  phone: z.string().trim().optional().nullable(),
  jobId: z.string().uuid(),
  resume: z.string().trim().max(5000).default(''),
  location: z.string().trim().max(80).optional(),
  stage: z.enum(STAGES).default('shortlisted'),
  source: z.enum(['manual', 'csv_import', 'ats_api', 'copilot']).default('manual'),
  acquisitionSource,
  atsSource: z.string().max(60).optional(),
  externalRef: z.string().max(120).optional()
});

/**
 * Adds a candidate to a job. Candidates are unique per tenant by email/phone/ATS ref:
 * an existing record is reused (and its application created if missing).
 */
export async function addCandidate(db, ctx, input, { quiet = false } = {}) {
  if (ctx.kind !== 'ats' && !(ctx.kind === 'system')) assertHiring(ctx);
  const d = parse(CandidateInput, input);
  const phone = normPhone(d.phone);
  const job = await db.one('SELECT id, title, must_have_skills, nice_to_have_skills FROM jobs WHERE id = $1 AND deleted_at IS NULL', [d.jobId]);
  if (!job) throw notFound('Job');

  let cand = await db.one(
    `SELECT * FROM candidates WHERE deleted_at IS NULL AND (email = $1 OR ($2::text IS NOT NULL AND phone_e164 = $2)
       OR ($3::text IS NOT NULL AND ats_source = $4 AND external_ats_ref = $3)) ORDER BY (email = $1) DESC LIMIT 1`,
    [d.email, phone, d.externalRef || null, d.atsSource || null]
  );
  let reused = Boolean(cand);
  if (!cand) {
    cand = await db.one(
      `INSERT INTO candidates (tenant_id, full_name, email, phone_e164, ats_source, external_ats_ref, current_location, resume_summary,
         parsed_profile_json, total_experience_yrs, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [ctx.tenantId, d.name, d.email, phone, d.atsSource || d.source, d.externalRef || null, d.location || null, d.resume || null,
        JSON.stringify({ summary: d.resume }), Number((d.resume.match(/(\d{1,2})\s*\+?\s*(?:yrs|years)/i) || [])[1]) || null,
        ctx.kind === 'staff' ? ctx.userId : null]
    );
  } else if (d.resume && !cand.resume_summary) {
    await db.query('UPDATE candidates SET resume_summary = $2 WHERE id = $1', [cand.id, d.resume]);
  }

  const existingApp = await db.one('SELECT id, stage FROM applications WHERE job_id = $1 AND candidate_id = $2', [job.id, cand.id]);
  if (existingApp) {
    if (quiet) return { candidate: cand, applicationId: existingApp.id, reused: true, duplicate: true };
    throw conflict(`${cand.full_name} is already in the ${job.title} pipeline (${existingApp.stage}).`);
  }
  const m = await matchCandidate(db, { mustHave: job.must_have_skills, niceToHave: job.nice_to_have_skills, resumeText: d.resume || cand.resume_summary || '', jobTitle: job.title });
  const app = await db.one(
    `INSERT INTO applications (tenant_id, job_id, candidate_id, stage, ai_match_score, ai_match_rationale, source, acquisition_source, current_round_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,(SELECT id FROM job_rounds WHERE job_id = $2 ORDER BY round_order LIMIT 1)) RETURNING id`,
    [ctx.tenantId, job.id, cand.id, d.stage, m.score, m.rationale, d.source, d.acquisitionSource ?? null]
  );
  if (!quiet) {
    await audit(db, ctx, {
      entityType: 'candidate', entityId: cand.id, action: reused ? 'application_added' : 'created',
      summary: `${reused ? 'Added existing candidate' : 'Added candidate'} ${cand.full_name} to ${job.title} (${m.score}% AI match)`,
      refs: { candidate_id: cand.id, job_id: job.id }
    });
  }
  return { candidate: cand, applicationId: app.id, reused, match: m.score, rationale: m.rationale, jobTitle: job.title };
}

/** Bulk import: one candidate per line as "Name, email[, phone]". Header rows are skipped. */
export async function importCandidates(db, ctx, input) {
  assertHiring(ctx);
  const d = parse(z.object({ jobId: z.string().uuid(), csv: z.string().min(3).max(500_000), fileName: z.string().optional(), acquisitionSource }), input);
  const job = await db.one('SELECT id, title FROM jobs WHERE id = $1', [d.jobId]);
  if (!job) throw notFound('Job');
  const lines = d.csv.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length > 2000) throw conflict('Import at most 2,000 rows at a time.');
  const batch = await db.one(
    `INSERT INTO candidate_import_batches (tenant_id, job_id, file_name, total_rows, status, uploaded_by) VALUES ($1,$2,$3,$4,'processing',$5) RETURNING id`,
    [ctx.tenantId, job.id, d.fileName || 'pasted.csv', lines.length, ctx.userId]
  );
  const counts = { created: 0, reused: 0, duplicate_skipped: 0, invalid_row: 0 };
  const rows = [];
  for (const [i, line] of lines.entries()) {
    const cells = line.split(',').map((s) => s.trim().replace(/^"|"$/g, ''));
    const [name, email, phone] = cells;
    let outcome = 'invalid_row';
    let candidateId = null;
    let error = null;
    if (i === 0 && /^name$/i.test(name || '')) continue; // header row
    if (!name || !email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      error = 'Expected "Name, email[, phone]"';
    } else {
      // Savepoint so one bad row doesn't abort the whole import transaction.
      await db.query('SAVEPOINT import_row');
      try {
        const r = await addCandidate(db, ctx, { name, email, phone, jobId: job.id, stage: 'applied', source: 'csv_import',
          acquisitionSource: d.acquisitionSource, resume: cells.slice(3).join(', ') }, { quiet: true });
        await db.query('RELEASE SAVEPOINT import_row');
        candidateId = r.candidate.id;
        outcome = r.duplicate ? 'duplicate_skipped' : r.reused ? 'reused' : 'created';
      } catch (e) {
        await db.query('ROLLBACK TO SAVEPOINT import_row');
        error = e.message;
      }
    }
    counts[outcome]++;
    rows.push({ row: i + 1, name, email, outcome, error });
    await db.query(
      `INSERT INTO candidate_import_rows (tenant_id, batch_id, row_number, raw_payload_json, outcome, candidate_id, error_message) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [ctx.tenantId, batch.id, i + 1, JSON.stringify({ line }), outcome, candidateId, error]
    );
  }
  await db.query(
    `UPDATE candidate_import_batches SET created_count=$2, reused_count=$3, skipped_count=$4, status='completed', completed_at=NOW() WHERE id=$1`,
    [batch.id, counts.created, counts.reused, counts.duplicate_skipped + counts.invalid_row]
  );
  await audit(db, ctx, {
    entityType: 'candidate', entityId: batch.id, action: 'bulk_imported',
    summary: `Bulk imported ${counts.created} new and ${counts.reused} existing candidate(s) into ${job.title} (${counts.duplicate_skipped} duplicate, ${counts.invalid_row} invalid)`,
    refs: { job_id: job.id }
  });
  return { batchId: batch.id, ...counts, rows };
}

export async function setSource(db, ctx, applicationId, input) {
  if (!can(ctx, ['org_admin','recruiter'])) throw forbidden();
  const id = parse(z.string().uuid(), applicationId);
  const {acquisitionSource:next} = parse(z.object({acquisitionSource:acquisitionSource.unwrap().nullable()}).strict(), input);
  const a = await db.one(`SELECT a.acquisition_source,a.candidate_id,a.job_id FROM applications a
    JOIN candidates c ON c.id=a.candidate_id AND c.tenant_id=a.tenant_id
    JOIN jobs j ON j.id=a.job_id AND j.tenant_id=a.tenant_id
    WHERE a.id=$1 AND a.tenant_id=$2 AND c.deleted_at IS NULL AND c.erased_at IS NULL AND j.deleted_at IS NULL
    FOR UPDATE OF a`,[id,ctx.tenantId]);
  if (!a) throw notFound('Application');
  if (next !== a.acquisition_source) {
    await db.query('UPDATE applications SET acquisition_source=$2 WHERE id=$1',[id,next]);
    await audit(db,ctx,{entityType:'candidate',entityId:a.candidate_id,action:'recruiting_source_changed',
      summary:'Updated recruiting source',refs:{candidate_id:a.candidate_id,job_id:a.job_id,application_id:id},
      before:{acquisitionSource:a.acquisition_source},after:{acquisitionSource:next}});
  }
  return {acquisitionSource:next};
}

export async function setStage(db, ctx, applicationId, input) {
  assertHiring(ctx);
  const { stage } = parse(z.object({ stage: z.enum(STAGES) }), input);
  const a = await db.one(
    `UPDATE applications a SET stage = $2 FROM candidates c, jobs j
     WHERE a.id = $1 AND c.id = a.candidate_id AND j.id = a.job_id RETURNING a.candidate_id, a.job_id, c.full_name, j.title`,
    [applicationId, stage]
  );
  if (!a) throw notFound('Application');
  await audit(db, ctx, {
    entityType: 'candidate', entityId: a.candidate_id, action: 'stage_changed', summary: `Moved ${a.full_name} to ${cap(stage)} for ${a.title}`,
    refs: { candidate_id: a.candidate_id, job_id: a.job_id }
  });
  await db.query(`UPDATE job_scoreboard_entries SET final_verdict = 'hired' WHERE application_id = $1 AND $2 = 'hired'`, [applicationId, stage]);
  return { ok: true, stage: cap(stage) };
}

/** Fuzzy lookup by name/first name/email within the tenant (Copilot). */
export async function findCandidate(db, text) {
  const low = String(text || '').toLowerCase();
  const rows = await db.many(`SELECT id, full_name, email FROM candidates WHERE deleted_at IS NULL ORDER BY created_at DESC`);
  return rows.find((c) => low.includes(c.full_name.toLowerCase())) ||
    rows.find((c) => low.includes(c.email.toLowerCase())) ||
    rows.find((c) => new RegExp(`\\b${c.full_name.split(' ')[0].toLowerCase()}\\b`).test(low)) || null;
}
