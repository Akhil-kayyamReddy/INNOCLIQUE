import { z } from 'zod';
import { parse, notFound, forbidden, badRequest, conflict, cap, maskPhone, HttpError } from '../lib/util.js';
import { audit } from './events.js';
import { ROLES, can } from '../auth.js';

/*
 * Duplicate candidates. Email and phone are unique per tenant, so true
 * duplicates differ slightly: a +tag or dots in a Gmail address, the same
 * mobile number with a different country prefix, or the same name typed in a
 * different order or case. Merging moves everything onto the profile you keep,
 * snapshots the other into candidate_merge_logs and soft-deletes it. The audit
 * log and consent ledger are append-only, so their rows keep the old id; the
 * timeline and consent lookups follow the merge history instead.
 */

const MERGE_ROLES = ['org_admin', 'recruiter'];
const assertHiring = (ctx) => { if (!can(ctx, ROLES.HIRING)) throw forbidden(); };
const assertMerge = (ctx) => { if (!can(ctx, MERGE_ROLES)) throw forbidden('Only organization admins and recruiters can merge candidates.'); };

const STAGE_RANK = { withdrawn: 0, rejected: 0, applied: 1, shortlisted: 2, screening: 3, interview: 4, reviewed: 5, offer: 6, hired: 7 };
const REASON_LABEL = { email: 'Email', phone: 'Phone', name: 'Name' };

// Normalised match keys, computed in SQL so the self-join stays a hash join.
//  email: lower-case, +tag removed, dots ignored for Gmail
//  phone: last 10 digits
//  name:  words sorted, punctuation dropped (only names of 2+ words are compared)
// A key shared by more than MAX_CLUSTER profiles is ignored: forty "Rahul Sharma"s
// are not one person, and pairing them all would grow with the square of the count.
const MAX_CLUSTER = 5;
const PAIRS_SQL = `
  WITH c AS (
    SELECT id, lower(email::text) AS em, phone_e164, full_name
    FROM candidates WHERE deleted_at IS NULL AND erased_at IS NULL
  ), k AS (
    SELECT id,
      CASE WHEN split_part(em, '@', 2) IN ('gmail.com', 'googlemail.com')
        THEN replace(split_part(split_part(em, '@', 1), '+', 1), '.', '') || '@gmail.com'
        ELSE split_part(split_part(em, '@', 1), '+', 1) || '@' || split_part(em, '@', 2) END AS email_key,
      CASE WHEN length(regexp_replace(coalesce(phone_e164, ''), '[^0-9]', '', 'g')) >= 10
        THEN right(regexp_replace(phone_e164, '[^0-9]', '', 'g'), 10) END AS phone_key,
      (SELECT string_agg(t, ' ' ORDER BY t) FROM regexp_split_to_table(lower(regexp_replace(full_name, '[^[:alpha:][:space:]]', ' ', 'g')), '[[:space:]]+') t WHERE t <> '') AS name_key
    FROM c
  ), groups AS (
    -- Grouping instead of self-joins: linear work whatever the planner guesses about the CTE.
    SELECT 'email' AS kind, array_agg(id ORDER BY id) AS ids FROM k GROUP BY email_key HAVING count(*) BETWEEN 2 AND ${MAX_CLUSTER}
    UNION ALL
    SELECT 'phone', array_agg(id ORDER BY id) FROM k WHERE phone_key IS NOT NULL GROUP BY phone_key HAVING count(*) BETWEEN 2 AND ${MAX_CLUSTER}
    UNION ALL
    SELECT 'name', array_agg(id ORDER BY id) FROM k WHERE name_key LIKE '% %' GROUP BY name_key HAVING count(*) BETWEEN 2 AND ${MAX_CLUSTER}
  ), pairs AS (
    -- ids are sorted inside each group, so a_id < b_id, the order dismissals are stored in.
    SELECT x.a AS a_id, y.b AS b_id,
      bool_or(g.kind = 'email') AS same_email, bool_or(g.kind = 'phone') AS same_phone, bool_or(g.kind = 'name') AS same_name
    FROM groups g
    CROSS JOIN LATERAL unnest(g.ids) WITH ORDINALITY x(a, i)
    CROSS JOIN LATERAL unnest(g.ids) WITH ORDINALITY y(b, j)
    WHERE x.i < y.j AND ($1::uuid IS NULL OR $1 IN (x.a, y.b))
    GROUP BY x.a, y.b
  )
  SELECT p.* FROM pairs p
  WHERE NOT EXISTS (SELECT 1 FROM candidate_duplicate_dismissals d WHERE d.candidate_a_id = p.a_id AND d.candidate_b_id = p.b_id)
  LIMIT 200`;

const SUMMARY_SQL = `
  SELECT c.id, c.full_name, c.email, c.phone_e164, c.current_location, c.ats_source, c.created_at,
    COALESCE((SELECT json_agg(json_build_object('jobTitle', j.title, 'stage', a.stage) ORDER BY a.updated_at DESC)
              FROM applications a JOIN jobs j ON j.id = a.job_id WHERE a.candidate_id = c.id), '[]'::json) AS applications,
    (SELECT COUNT(*) FROM interviews i WHERE i.candidate_id = c.id)::int AS interviews,
    (SELECT COUNT(*) FROM candidate_documents d WHERE d.candidate_id = c.id)::int AS documents
  FROM candidates c WHERE c.id = ANY($1::uuid[])`;

const summaryDto = (r) => ({
  id: r.id, name: r.full_name, email: r.email, phone: maskPhone(r.phone_e164), location: r.current_location,
  source: r.ats_source, createdAt: r.created_at, interviewCount: r.interviews, documentCount: r.documents,
  applications: r.applications.map((a) => ({ jobTitle: a.jobTitle, stage: cap(a.stage) })),
  bestStage: Math.max(-1, ...r.applications.map((a) => STAGE_RANK[a.stage] ?? 0))
});

/** Which of two profiles to keep by default: the one with more history, then the older one. */
function keepFirst(a, b) {
  return (b.interviewCount - a.interviewCount) || (b.applications.length - a.applications.length)
    || (b.bestStage - a.bestStage) || (new Date(a.createdAt) - new Date(b.createdAt));
}

/** Likely duplicate pairs in the tenant, or only those involving one candidate. */
export async function findDuplicates(db, ctx, { candidateId = null } = {}) {
  assertHiring(ctx);
  const pairs = await db.many(PAIRS_SQL, [candidateId]);
  if (!pairs.length) return [];
  const ids = [...new Set(pairs.flatMap((p) => [p.a_id, p.b_id]))];
  const people = new Map((await db.many(SUMMARY_SQL, [ids])).map((r) => [r.id, summaryDto(r)]));
  return pairs.map((p) => {
    const both = [people.get(p.a_id), people.get(p.b_id)].sort(keepFirst);
    const reasons = ['email', 'phone', 'name'].filter((r) => p[`same_${r}`]);
    return {
      candidates: both.map(({ bestStage, ...c }) => c),
      suggestedPrimaryId: both[0].id,
      reasons: reasons.map((r) => REASON_LABEL[r]),
      confidence: p.same_email || p.same_phone ? 'high' : 'possible'
    };
  }).sort((x, y) => (x.confidence === y.confidence ? 0 : x.confidence === 'high' ? -1 : 1)
    || new Date(y.candidates[1].createdAt) - new Date(x.candidates[1].createdAt));
}

/** Ids of every profile merged into this one, including merges into those (oldest chains first). */
export async function mergedIds(db, id) {
  const rows = await db.many(
    `WITH RECURSIVE m AS (
       SELECT merged_candidate_id AS id, 1 AS depth FROM candidate_merge_logs WHERE primary_candidate_id = $1
       UNION ALL
       SELECT l.merged_candidate_id, m.depth + 1 FROM candidate_merge_logs l JOIN m ON l.primary_candidate_id = m.id WHERE m.depth < 20
     ) SELECT DISTINCT id FROM m`,
    [id]
  );
  return rows.map((r) => r.id);
}

/** The active profile a merged id now lives in, or null. */
export async function mergedInto(db, id) {
  return db.val(
    `WITH RECURSIVE up AS (
       SELECT primary_candidate_id AS id, 1 AS depth FROM candidate_merge_logs WHERE merged_candidate_id = $1
       UNION ALL
       SELECT l.primary_candidate_id, up.depth + 1 FROM candidate_merge_logs l JOIN up ON l.merged_candidate_id = up.id WHERE up.depth < 20
     ) SELECT up.id FROM up JOIN candidates c ON c.id = up.id AND c.deleted_at IS NULL LIMIT 1`,
    [id]
  );
}

/** 404 for a merged profile carries the profile it moved to, so old links can redirect. */
export async function mergedNotFound(db, id) {
  const into = await mergedInto(db, id);
  return into ? new HttpError(404, 'This profile was merged into another candidate.', { mergedInto: into }) : notFound('Candidate');
}

/** Profiles merged into this one, newest first. */
export async function mergeHistory(db, id) {
  const ids = await mergedIds(db, id);
  if (!ids.length) return [];
  const rows = await db.many(
    `SELECT l.merged_candidate_id, l.merged_at, l.merged_snapshot_json->'candidate' AS c, u.full_name AS merged_by
     FROM candidate_merge_logs l LEFT JOIN users u ON u.id = l.merged_by
     WHERE l.merged_candidate_id = ANY($1::uuid[]) ORDER BY l.merged_at DESC`,
    [ids]
  );
  return rows.map((r) => ({ id: r.merged_candidate_id, name: r.c?.full_name, email: r.c?.email, mergedAt: r.merged_at, mergedBy: r.merged_by || 'System' }));
}

const MergeInput = z.object({ duplicateId: z.string().uuid() });

const FILL = [
  ['phone_e164', 'phone'],
  ['current_location', 'location'],
  ['total_experience_yrs', 'experience'],
  ['resume_summary', 'resume summary']
];
const blank = (v) => v === null || v === undefined || String(v).trim() === '';

// Tables whose candidate_id simply follows the merge (applications are handled first).
const CANDIDATE_TABLES = [
  'applications', 'interviews', 'scorecards', 'job_scoreboard_entries', 'anti_spoof_events', 'candidate_room_feedback',
  'interview_participants', 'work_queue_tasks', 'candidate_import_rows', 'candidate_documents'
];

/**
 * Merges `duplicateId` into `primaryId` (the profile that stays). Where both
 * applied to the same job, the application further along the pipeline is kept
 * and the other one's interviews and scorecards move onto it.
 */
export async function mergeCandidates(db, ctx, primaryId, input) {
  assertMerge(ctx);
  const { duplicateId } = parse(MergeInput, input);
  if (primaryId === duplicateId) throw badRequest('Pick two different candidates to merge.');
  const rows = await db.many(
    'SELECT * FROM candidates WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL AND erased_at IS NULL ORDER BY id FOR UPDATE',
    [[primaryId, duplicateId]]
  );
  if (await db.val("SELECT 1 FROM erasure_requests WHERE candidate_id=ANY($1::uuid[]) AND status='pending'", [[primaryId, duplicateId]])) {
    throw conflict('Resolve the pending privacy request before merging profiles.');
  }
  const p = rows.find((r) => r.id === primaryId);
  const d = rows.find((r) => r.id === duplicateId);
  if (!p) throw await mergedNotFound(db, primaryId);
  if (!d) throw notFound('Candidate to merge');
  const clash = await db.one(
    `SELECT 1 FROM interviews a JOIN interviews b
       ON tstzrange(a.scheduled_start_at, a.scheduled_end_at, '[)') && tstzrange(b.scheduled_start_at, b.scheduled_end_at, '[)')
     WHERE a.candidate_id = $1 AND b.candidate_id = $2 AND a.status IN ('scheduled', 'in_progress') AND b.status IN ('scheduled', 'in_progress')
       AND a.scheduled_start_at IS NOT NULL AND b.scheduled_start_at IS NOT NULL LIMIT 1`,
    [p.id, d.id]
  );
  if (clash) throw conflict('Both profiles have an interview booked at the same time. Cancel or reschedule one of them, then merge.');

  const dupApps = await db.many('SELECT * FROM applications WHERE candidate_id = $1 ORDER BY created_at', [d.id]);
  const dupDocs = await db.many('SELECT id, doc_type, file_name, mime_type, file_size_bytes, is_primary, created_at FROM candidate_documents WHERE candidate_id = $1', [d.id]);
  const dupInterviews = (await db.many('SELECT id FROM interviews WHERE candidate_id = $1', [d.id])).map((r) => r.id);
  const mine = new Map((await db.many('SELECT id, job_id, stage, ai_match_score FROM applications WHERE candidate_id = $1', [p.id])).map((a) => [a.job_id, a]));

  // 1. Same job on both profiles: keep the stronger application.
  const combined = [];
  for (const theirs of dupApps) {
    const own = mine.get(theirs.job_id);
    if (!own) continue;
    const ownWins = (STAGE_RANK[own.stage] - STAGE_RANK[theirs.stage]) || ((Number(own.ai_match_score) || 0) - (Number(theirs.ai_match_score) || 0));
    const [keep, drop] = ownWins >= 0 ? [own, theirs] : [theirs, own];
    await db.query('UPDATE interviews SET application_id = $1 WHERE application_id = $2', [keep.id, drop.id]);
    await db.query('UPDATE scorecards SET application_id = $1 WHERE application_id = $2', [keep.id, drop.id]);
    await db.query(
      `UPDATE job_scoreboard_entries SET application_id = $1 WHERE application_id = $2
       AND NOT EXISTS (SELECT 1 FROM job_scoreboard_entries WHERE application_id = $1)`, [keep.id, drop.id]);
    await db.query('DELETE FROM applications WHERE id = $1', [drop.id]);
    combined.push({ jobId: theirs.job_id, keptApplicationId: keep.id, keptStage: keep.stage, droppedApplicationId: drop.id, droppedStage: drop.stage });
  }

  // 2. Soft-delete the duplicate first: it frees its email/phone/ATS ref for the unique indexes.
  await db.query('UPDATE candidates SET deleted_at = NOW() WHERE id = $1', [d.id]);

  // 3. Everything else follows the candidate. Dismissals of the old profile no longer apply.
  await db.query('DELETE FROM candidate_duplicate_dismissals WHERE candidate_a_id = $1 OR candidate_b_id = $1', [d.id]);
  for (const t of CANDIDATE_TABLES) await db.query(`UPDATE ${t} SET candidate_id = $1 WHERE candidate_id = $2`, [p.id, d.id]);

  // 4. One primary resume: the kept profile's own wins; otherwise the newest moved one.
  await db.query(
    `UPDATE candidate_documents SET is_primary = (id = (
       SELECT id FROM candidate_documents WHERE candidate_id = $1 AND doc_type = 'resume'
       ORDER BY (id <> ALL($2::uuid[])) DESC, is_primary DESC, created_at DESC LIMIT 1))
     WHERE candidate_id = $1 AND doc_type = 'resume'`,
    [p.id, dupDocs.map((x) => x.id)]
  );

  // 5. Fill blanks on the kept profile from the duplicate.
  const filled = FILL.filter(([col]) => blank(p[col]) && !blank(d[col]));
  const takeAts = blank(p.external_ats_ref) && !blank(d.external_ats_ref);
  await db.query(
    `UPDATE candidates SET phone_e164 = $2, current_location = $3, total_experience_yrs = $4, resume_summary = $5,
       ats_source = $6, external_ats_ref = $7, otp_verified = otp_verified OR $8, parsed_profile_json = $9::jsonb || parsed_profile_json
     WHERE id = $1`,
    [
      p.id,
      ...FILL.map(([col]) => (filled.some(([c]) => c === col) ? d[col] : p[col])),
      takeAts ? d.ats_source : p.ats_source, takeAts ? d.external_ats_ref : p.external_ats_ref,
      d.otp_verified && d.email.toLowerCase() === p.email.toLowerCase(), JSON.stringify(d.parsed_profile_json || {})
    ]
  );

  const moved = dupApps.length - combined.length;
  await db.query(
    `INSERT INTO candidate_merge_logs (tenant_id, primary_candidate_id, merged_candidate_id, merged_snapshot_json, merged_by)
     VALUES ($1,$2,$3,$4,$5)`,
    [p.tenant_id, p.id, d.id, JSON.stringify({ candidate: d, applications: dupApps, documents: dupDocs, interviews: dupInterviews, combined, filled: filled.map(([c]) => c) }), ctx.userId || null]
  );

  const parts = [
    `${moved} application${moved === 1 ? '' : 's'} moved`,
    combined.length && `${combined.length} same-job application${combined.length === 1 ? '' : 's'} combined`,
    dupInterviews.length && `${dupInterviews.length} interview${dupInterviews.length === 1 ? '' : 's'} moved`,
    dupDocs.length && `${dupDocs.length} file${dupDocs.length === 1 ? '' : 's'} moved`,
    filled.length && `filled ${filled.map(([, l]) => l).join(', ')}`
  ].filter(Boolean);
  const summary = `Merged duplicate profile “${d.full_name}” (${d.email}) into ${p.full_name}: ${parts.join(', ')}`;
  await audit(db, ctx, {
    entityType: 'candidate', entityId: p.id, action: 'merged', summary,
    refs: { candidate_id: p.id, merged_candidate_id: d.id },
    before: { merged_candidate: { id: d.id, name: d.full_name, email: d.email } }
  });
  return {
    id: p.id, name: p.full_name, mergedId: d.id, mergedName: d.full_name,
    movedApplications: moved, combinedApplications: combined.length, movedInterviews: dupInterviews.length,
    movedDocuments: dupDocs.length, filled: filled.map(([, l]) => l), summary
  };
}

const DismissInput = z.object({ candidateIds: z.array(z.string().uuid()).length(2) });

/** "Not the same person": stop suggesting this pair. */
export async function dismissDuplicate(db, ctx, input) {
  assertMerge(ctx);
  const [a, b] = parse(DismissInput, input).candidateIds.map((x) => x.toLowerCase()).sort();
  if (a === b) throw badRequest('Pick two different candidates.');
  const rows = await db.many('SELECT id, full_name FROM candidates WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL ORDER BY id', [[a, b]]);
  if (rows.length < 2) throw notFound('Candidate');
  await db.query(
    `INSERT INTO candidate_duplicate_dismissals (tenant_id, candidate_a_id, candidate_b_id, dismissed_by)
     VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id, candidate_a_id, candidate_b_id) DO NOTHING`,
    [ctx.tenantId, a, b, ctx.userId || null]
  );
  await audit(db, ctx, {
    entityType: 'candidate', entityId: a, action: 'duplicate_dismissed',
    summary: `Marked “${rows[0].full_name}” and “${rows[1].full_name}” as different people`,
    refs: { candidate_id: a, other_candidate_id: b }
  });
  return { ok: true };
}
