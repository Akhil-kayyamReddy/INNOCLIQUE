// Question bank: reusable interview questions with sample answers and rubrics.
// Platform admins curate the "platform standard" set (tenant_id NULL, readable
// by every tenant); each tenant's hiring team keeps its own custom questions.
// Jobs pull from the bank (job_round_questions.source_bank_id) and can save
// their own questions back to it. RLS (shared_read / tenant_write policies on
// question_bank) enforces the same split in the database.
import { z } from 'zod';
import { parse, notFound, forbidden, conflict, cap } from '../lib/util.js';
import { audit } from './events.js';
import { ROLES, can } from '../auth.js';

export const QUESTION_TYPES = ['standard', 'technical', 'behavioral', 'coding', 'system_design', 'custom'];
const DIFFICULTIES = ['easy', 'medium', 'hard'];

const isPlatform = (ctx) => ctx.role === 'platform_admin';
const assertManager = (ctx) => { if (!isPlatform(ctx) && !can(ctx, ROLES.HIRING)) throw forbidden(); };
const assertHiring = (ctx) => { if (!can(ctx, ROLES.HIRING)) throw forbidden(); };

const tags = z.array(z.string().trim().toLowerCase().min(1).max(40)).max(12)
  .transform((a) => [...new Set(a)]);

const FIELDS = {
  question: z.string().trim().min(10, 'Write the question (at least 10 characters).').max(2000),
  sampleAnswer: z.string().trim().min(10, 'Describe what a strong answer covers (at least 10 characters).').max(4000),
  rubric: z.string().trim().max(4000).optional().or(z.literal('')),
  type: z.enum(QUESTION_TYPES),
  difficulty: z.enum(DIFFICULTIES),
  skills: tags,
  minutes: z.coerce.number().int().min(1).max(60)
};
const CreateInput = z.object({
  ...FIELDS, type: FIELDS.type.default('technical'), difficulty: FIELDS.difficulty.default('medium'),
  skills: tags.default([]), minutes: FIELDS.minutes.default(5)
});
// No defaults here: zod applies .default() even inside .partial(), which would
// reset untouched fields on every edit.
const UpdateInput = z.object(FIELDS).partial().extend({ active: z.boolean().optional() });

function dto(r, ctx) {
  const platform = r.scope === 'platform_standard';
  return {
    id: r.id, question: r.question_text, sampleAnswer: r.sample_answer, rubric: r.scoring_rubric || '',
    type: r.question_type, typeLabel: cap(r.question_type.replace(/_/g, ' ')), difficulty: r.difficulty,
    skills: r.skill_tags || [], minutes: r.expected_minutes, active: r.is_active,
    scope: platform ? 'platform' : 'tenant', scopeLabel: platform ? 'Platform standard' : 'Custom',
    // Tenants read platform questions; only platform admins change them (and vice versa).
    editable: platform ? isPlatform(ctx) : !isPlatform(ctx),
    usedIn: Number(r.used_in || 0), author: r.author || null, updatedAt: r.updated_at
  };
}

const SELECT = `
  SELECT b.*, u.full_name AS author,
    (SELECT COUNT(DISTINCT q.job_id) FROM job_round_questions q WHERE q.source_bank_id = b.id) AS used_in
  FROM question_bank b LEFT JOIN users u ON u.id = b.created_by`;

/** Bank questions visible to the caller: platform admins see the standard set; tenants see both. */
export async function listBank(db, ctx, { search = '', type = '', scope = '', includeArchived = false } = {}) {
  assertManager(ctx);
  const where = ['(b.question_text || \' \' || array_to_string(b.skill_tags, \' \')) ILIKE $1'];
  const args = [`%${search}%`];
  if (isPlatform(ctx)) where.push('b.tenant_id IS NULL');
  else if (scope === 'platform') where.push('b.tenant_id IS NULL');
  else if (scope === 'tenant') where.push('b.tenant_id IS NOT NULL');
  if (QUESTION_TYPES.includes(type)) { args.push(type); where.push(`b.question_type = $${args.length}`); }
  if (!includeArchived) where.push('b.is_active');
  const rows = await db.many(
    `${SELECT} WHERE ${where.join(' AND ')}
     ORDER BY b.is_active DESC, (b.tenant_id IS NULL) ${isPlatform(ctx) ? 'DESC' : 'ASC'}, b.updated_at DESC LIMIT 300`, args);
  const counts = await db.one(
    `SELECT COUNT(*) FILTER (WHERE tenant_id IS NULL AND is_active) AS platform,
            COUNT(*) FILTER (WHERE tenant_id IS NOT NULL AND is_active) AS tenant,
            COUNT(*) FILTER (WHERE NOT is_active ${isPlatform(ctx) ? 'AND tenant_id IS NULL' : ''}) AS archived
     FROM question_bank`);
  return {
    questions: rows.map((r) => dto(r, ctx)),
    counts: { platform: Number(counts.platform), tenant: isPlatform(ctx) ? 0 : Number(counts.tenant), archived: Number(counts.archived) },
    types: QUESTION_TYPES.map((t) => ({ value: t, label: cap(t.replace(/_/g, ' ')) })),
    canManagePlatform: isPlatform(ctx)
  };
}

async function loadEditable(db, ctx, id) {
  const r = await db.one('SELECT * FROM question_bank WHERE id = $1', [id]);
  if (!r) throw notFound('Question');
  if (!dto(r, ctx).editable) {
    throw forbidden(r.scope === 'platform_standard'
      ? 'Platform standard questions are read-only for organizations. Add your own custom question instead.'
      : 'Organization questions are managed by that organization.');
  }
  return r;
}

async function assertNoDuplicate(db, ctx, text, exceptId = null) {
  const dup = await db.one(
    `SELECT id FROM question_bank WHERE lower(question_text) = lower($1) AND is_active
       AND ${isPlatform(ctx) ? 'tenant_id IS NULL' : 'tenant_id = $3'} AND ($2::uuid IS NULL OR id <> $2)`,
    isPlatform(ctx) ? [text, exceptId] : [text, exceptId, ctx.tenantId]);
  if (dup) throw conflict('This question is already in the bank.');
}

export async function createBankQuestion(db, ctx, input) {
  assertManager(ctx);
  const d = parse(CreateInput, input);
  await assertNoDuplicate(db, ctx, d.question);
  const platform = isPlatform(ctx);
  const r = await db.one(
    `INSERT INTO question_bank (tenant_id, scope, question_type, difficulty, skill_tags, question_text, sample_answer, scoring_rubric, expected_minutes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [platform ? null : ctx.tenantId, platform ? 'platform_standard' : 'tenant_custom', d.type, d.difficulty, d.skills,
      d.question, d.sampleAnswer, d.rubric || null, d.minutes, ctx.kind === 'staff' ? ctx.userId : null]
  );
  await audit(db, ctx, { entityType: 'question_bank', entityId: r.id, action: 'created', summary: `Added to question bank: ${d.question.slice(0, 90)}` });
  return dto(await db.one(`${SELECT} WHERE b.id = $1`, [r.id]), ctx);
}

export async function updateBankQuestion(db, ctx, id, input) {
  assertManager(ctx);
  const before = await loadEditable(db, ctx, id);
  const d = parse(UpdateInput, input);
  if (d.question) await assertNoDuplicate(db, ctx, d.question, id);
  await db.query(
    `UPDATE question_bank SET question_text = COALESCE($2, question_text), sample_answer = COALESCE($3, sample_answer),
       scoring_rubric = CASE WHEN $4::text IS NULL THEN scoring_rubric ELSE NULLIF($4, '') END,
       question_type = COALESCE($5, question_type), difficulty = COALESCE($6, difficulty), skill_tags = COALESCE($7, skill_tags),
       expected_minutes = COALESCE($8, expected_minutes), is_active = COALESCE($9, is_active), updated_at = NOW()
     WHERE id = $1`,
    [id, d.question, d.sampleAnswer, d.rubric ?? null, d.type, d.difficulty, d.skills, d.minutes, d.active]
  );
  const action = d.active === false ? 'archived' : d.active === true && !before.is_active ? 'restored' : 'updated';
  await audit(db, ctx, {
    entityType: 'question_bank', entityId: id, action,
    summary: `${cap(action)} question bank entry: ${(d.question || before.question_text).slice(0, 90)}`,
    before: { question: before.question_text, active: before.is_active }, after: d
  });
  return dto(await db.one(`${SELECT} WHERE b.id = $1`, [id]), ctx);
}

/** Active bank questions for a job, best skill matches first, excluding ones already in its kit. */
export async function suggestForJob(db, ctx, jobId, { search = '' } = {}) {
  assertHiring(ctx);
  const job = await db.one('SELECT id, title, must_have_skills FROM jobs WHERE id = $1 AND deleted_at IS NULL', [jobId]);
  if (!job) throw notFound('Job');
  const skills = job.must_have_skills || [];
  const rows = await db.many(
    `${SELECT}
     WHERE b.is_active AND (b.question_text || ' ' || array_to_string(b.skill_tags, ' ')) ILIKE $2
       AND NOT EXISTS (SELECT 1 FROM job_round_questions q WHERE q.job_id = $1
                       AND (q.source_bank_id = b.id OR lower(q.question_text) = lower(b.question_text)))
     ORDER BY cardinality(ARRAY(SELECT unnest(b.skill_tags) INTERSECT SELECT unnest($3::text[]))) DESC,
              (b.tenant_id IS NOT NULL) DESC, b.updated_at DESC
     LIMIT 60`,
    [jobId, `%${search}%`, skills]
  );
  return {
    job: { id: job.id, title: job.title, skills },
    questions: rows.map((r) => ({ ...dto(r, ctx), matchedSkills: (r.skill_tags || []).filter((s) => skills.includes(s)) }))
  };
}

export async function addFromBank(db, ctx, jobId, input) {
  assertHiring(ctx);
  const d = parse(z.object({ ids: z.array(z.string().uuid()).min(1, 'Pick at least one question.').max(20), roundId: z.string().uuid().optional() }), input);
  const job = await db.one('SELECT id, title FROM jobs WHERE id = $1 AND deleted_at IS NULL', [jobId]);
  if (!job) throw notFound('Job');
  const round = d.roundId
    ? await db.one('SELECT id, title FROM job_rounds WHERE id = $1 AND job_id = $2', [d.roundId, jobId])
    : await db.one('SELECT id, title FROM job_rounds WHERE job_id = $1 ORDER BY round_order LIMIT 1', [jobId]);
  if (!round) throw notFound('Interview round');
  const picked = await db.many('SELECT * FROM question_bank WHERE id = ANY($1::uuid[]) AND is_active', [d.ids]);
  if (picked.length !== new Set(d.ids).size) throw notFound('Question');
  let added = 0;
  for (const b of picked) {
    const already = await db.val(
      'SELECT 1 FROM job_round_questions WHERE job_id = $1 AND (source_bank_id = $2 OR lower(question_text) = lower($3))', [jobId, b.id, b.question_text]);
    if (already) continue;
    await db.query(
      `INSERT INTO job_round_questions (tenant_id, job_id, round_id, source_bank_id, question_order, question_type, source_origin, question_text, sample_answer, scoring_rubric)
       VALUES ($1,$2,$3,$4,(SELECT COALESCE(MAX(question_order),0)+1 FROM job_round_questions WHERE round_id = $3),$5,'question_bank',$6,$7,$8)`,
      [ctx.tenantId, jobId, round.id, b.id, b.question_type, b.question_text, b.sample_answer, b.scoring_rubric]
    );
    added += 1;
  }
  if (added) {
    await audit(db, ctx, {
      entityType: 'job', entityId: jobId, action: 'question_added',
      summary: `Added ${added} question${added === 1 ? '' : 's'} from the question bank to ${job.title} (${round.title})`, refs: { job_id: jobId }
    });
  }
  return { added, skipped: picked.length - added };
}

/** Saves one of a job's questions to the organization's bank, tagged with the job's must-have skills. */
export async function saveJobQuestionToBank(db, ctx, jobId, questionId) {
  assertHiring(ctx);
  const q = await db.one(
    `SELECT q.*, j.title AS job_title, j.must_have_skills FROM job_round_questions q JOIN jobs j ON j.id = q.job_id WHERE q.id = $1 AND q.job_id = $2`,
    [questionId, jobId]);
  if (!q) throw notFound('Question');
  const created = await createBankQuestion(db, ctx, {
    question: q.question_text,
    sampleAnswer: q.sample_answer && q.sample_answer.length >= 10 ? q.sample_answer : `Strong answers address: ${q.question_text}`,
    rubric: q.scoring_rubric || '', type: q.question_type, skills: (q.must_have_skills || []).slice(0, 6)
  });
  await db.query('UPDATE job_round_questions SET source_bank_id = $2 WHERE id = $1', [questionId, created.id]);
  return dto(await db.one(`${SELECT} WHERE b.id = $1`, [created.id]), ctx);
}
