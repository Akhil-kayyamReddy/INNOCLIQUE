import { z } from 'zod';
import { parse, notFound, forbidden, cap, ROUND_PRESETS, ROUND_DEFAULTS, roundSetupLabel, MODE_LABEL, localParts, tzShort } from '../lib/util.js';
import { audit } from './events.js';
import { generateQuestions, extractSkills } from './ai.js';
import { ensureScoreboardConfig } from './scoreboard.js';
import { listJobDocuments } from './documents.js';
import { jobKits, lockRound, kitChanged } from './kitReviews.js';
import { ROLES, can } from '../auth.js';

const assertHiring = (ctx) => { if (!can(ctx, ROLES.HIRING)) throw forbidden(); };

/** Audit timeline for an entity, including events that reference it. */
/** Audit history of one entity, or of several (a candidate and the profiles merged into it). */
export async function timeline(db, id, limit = 60) {
  const ids = (Array.isArray(id) ? id : [id]).map(String);
  const rows = await db.many(
    `SELECT id, entity_type, entity_id, action, summary_text, actor_name, actor_role, source, created_at
     FROM entity_audit_logs
     WHERE entity_id = ANY($1::uuid[]) OR after_json->>'job_id' = ANY($2::text[]) OR after_json->>'candidate_id' = ANY($2::text[]) OR after_json->>'interview_id' = ANY($2::text[])
     ORDER BY created_at DESC LIMIT $3`,
    [ids, ids, limit]
  );
  return rows.map(auditDto);
}

export function auditDto(a) {
  return {
    id: a.id, at: a.created_at, actor: a.actor_name, actorRole: a.actor_role, entityType: a.entity_type, entityId: a.entity_id,
    action: a.action, detail: a.summary_text, source: a.source
  };
}

function jobDto(j) {
  const rounds = (j.rounds || []).sort((a, b) => a.order - b.order);
  return {
    id: j.id, title: j.title, department: j.department, specialty: j.specialty, location: j.location, workMode: j.work_mode,
    status: cap(j.status), benchmark: j.benchmark_score, positions: j.positions_target, description: j.jd_raw_text,
    mustHaveSkills: j.must_have_skills, niceToHaveSkills: j.nice_to_have_skills, urgency: j.urgency,
    rounds, roundType: rounds.length ? roundSetupLabel(rounds.map((r) => ({ interview_mode: r.mode }))) : '—',
    questionCount: Number(j.question_count || 0), candidateCount: Number(j.candidate_count || 0), createdAt: j.created_at,
    labels: j.labels || []
  };
}

const JOB_SELECT = `
  SELECT j.*,
    (SELECT COUNT(*) FROM applications a WHERE a.job_id = j.id) AS candidate_count,
    (SELECT COUNT(*) FROM job_round_questions q WHERE q.job_id = j.id) AS question_count,
    (SELECT COALESCE(json_agg(json_build_object('id', r.id, 'order', r.round_order, 'title', r.title, 'mode', r.interview_mode,
       'modeLabel', CASE r.interview_mode WHEN 'human_video' THEN 'Human 1:1 Video' WHEN 'ai_voice' THEN 'AI Voice' ELSE 'AI Avatar' END,
       'duration', r.duration_minutes, 'passingScore', r.passing_score, 'kitStatus', r.kit_status) ORDER BY r.round_order), '[]')
     FROM job_rounds r WHERE r.job_id = j.id) AS rounds,
    (SELECT COALESCE(json_agg(json_build_object('id', l.id, 'name', l.label_name, 'color', l.color_hex) ORDER BY lower(l.label_name)), '[]')
     FROM job_label_links jl JOIN job_labels l ON l.id = jl.label_id WHERE jl.job_id = j.id) AS labels
  FROM jobs j`;

export async function listJobs(db, ctx, { search = '', label = null } = {}) {
  const labelId = /^[0-9a-f-]{36}$/i.test(label || '') ? label : null;
  const rows = await db.many(
    `${JOB_SELECT} WHERE j.deleted_at IS NULL AND (j.title || ' ' || COALESCE(j.department, '')) ILIKE $1
       AND ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM job_label_links jl WHERE jl.job_id = j.id AND jl.label_id = $2))
     ORDER BY j.created_at DESC`,
    [`%${search}%`, labelId]
  );
  return rows.map(jobDto);
}

export async function getJob(db, ctx, id) {
  const j = await db.one(`${JOB_SELECT} WHERE j.id = $1 AND j.deleted_at IS NULL`, [id]);
  if (!j) throw notFound('Job');
  const job = jobDto(j);
  const questions = await db.many(
    `SELECT q.id, q.round_id, q.question_order, q.question_type, q.source_origin, q.source_bank_id, q.question_text, q.sample_answer, r.title AS round_title, r.round_order
     FROM job_round_questions q JOIN job_rounds r ON r.id = q.round_id WHERE q.job_id = $1 ORDER BY r.round_order, q.question_order, q.created_at`,
    [id]
  );
  job.questions = questions.map((q) => ({
    id: q.id, roundId: q.round_id, roundTitle: q.round_title, q: q.question_text, sample: q.sample_answer, type: q.question_type, origin: q.source_origin,
    inBank: Boolean(q.source_bank_id)
  }));
  const apps = await db.many(
    `SELECT a.id, a.stage, a.ai_match_score, a.ai_match_rationale, a.match_engine, c.id AS candidate_id, c.full_name, c.email,
       (SELECT row_to_json(x) FROM (
          SELECT i.id, i.interview_mode, i.scheduled_start_at, i.timezone, i.status, u.full_name AS interviewer
          FROM interviews i LEFT JOIN users u ON u.id = i.interviewer_user_id
          WHERE i.application_id = a.id ORDER BY (i.status IN ('invited','scheduled','in_progress','reschedule_requested')) DESC, i.created_at DESC LIMIT 1) x) AS interview,
       e.weighted_total_score, e.rank_position, e.anti_spoof_status, e.final_verdict, e.rounds_completed
     FROM applications a JOIN candidates c ON c.id = a.candidate_id
     LEFT JOIN job_scoreboard_entries e ON e.application_id = a.id
     WHERE a.job_id = $1 AND c.deleted_at IS NULL ORDER BY a.created_at DESC`,
    [id]
  );
  job.applications = apps.map((a) => ({
    id: a.id, stage: cap(a.stage), match: a.ai_match_score, matchRationale: a.ai_match_rationale, engine:a.match_engine,
    candidate: { id: a.candidate_id, name: a.full_name, email: a.email },
    interview: a.interview ? {
      id: a.interview.id, mode: MODE_LABEL[a.interview.interview_mode], status: cap(a.interview.status).replace('_', ' '),
      ...localParts(a.interview.scheduled_start_at, a.interview.timezone), tz: tzShort(a.interview.timezone),
      interviewer: a.interview.interviewer || (a.interview.interview_mode==='human_video' ? 'To be confirmed' : `${MODE_LABEL[a.interview.interview_mode]} Agent`)
    } : null,
    scoreboard: { total: a.weighted_total_score, rank: a.rank_position, antiSpoof: a.anti_spoof_status, verdict: a.final_verdict, rounds: a.rounds_completed }
  }));
  job.kits = await jobKits(db, id);
  job.documents = await listJobDocuments(db, id);
  job.timeline = await timeline(db, id);
  return job;
}

export const JobInput = z.object({
  title: z.string().trim().min(2).max(120),
  department: z.string().trim().min(1).max(80).default('Engineering'),
  roundType: z.enum(Object.keys(ROUND_PRESETS)).default('AI Voice + Human 1:1'),
  benchmark: z.coerce.number().int().min(1).max(100).default(75),
  positions: z.coerce.number().int().min(1).max(500).default(1),
  description: z.string().trim().min(10, 'Add a job description (at least a sentence)').max(20000),
  location: z.string().trim().max(80).optional(),
  workMode: z.enum(['onsite', 'hybrid', 'remote']).optional(),
  mustHaveSkills: z.array(z.string().trim().toLowerCase()).optional(),
  questions: z.array(z.object({ q: z.string().trim().min(5), sample: z.string().trim().min(3), type: z.string().optional() })).optional(),
  generateQuestions: z.boolean().default(true)
});

export async function createJob(db, ctx, input) {
  assertHiring(ctx);
  const d = parse(JobInput, input);
  const skills = d.mustHaveSkills?.length ? d.mustHaveSkills : await extractSkills(db, `${d.title} ${d.description}`);
  const job = await db.one(
    `INSERT INTO jobs (tenant_id, title, department, location, work_mode, positions_target, benchmark_score, jd_raw_text, jd_parsed_json,
       must_have_skills, created_by, hiring_manager_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11) RETURNING id`,
    [ctx.tenantId, d.title, d.department, d.location || null, d.workMode || null, d.positions, d.benchmark, d.description,
      JSON.stringify({ skills, source: 'skills_taxonomy' }), skills, ctx.kind === 'staff' ? ctx.userId : null]
  );
  const modes = ROUND_PRESETS[d.roundType];
  const roundIds = [];
  for (const [i, mode] of modes.entries()) {
    const def = ROUND_DEFAULTS[mode];
    const r = await db.one(
      `INSERT INTO job_rounds (tenant_id, job_id, round_order, title, interview_mode, interviewer_pool, duration_minutes, passing_score)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [ctx.tenantId, job.id, i + 1, def.title, mode, def.pool, def.duration, d.benchmark]
    );
    roundIds.push(r.id);
  }
  let questions = d.questions || [];
  let engine = 'manual';
  if (!questions.length && d.generateQuestions) {
    const gen = await generateQuestions({ title: d.title, department: d.department, description: d.description, skills, count: 3, db, tenantId: ctx.tenantId });
    questions = gen.questions;
    engine = gen.engine;
  }
  for (const [i, q] of questions.entries()) {
    await db.query(
      `INSERT INTO job_round_questions (tenant_id, job_id, round_id, question_order, question_type, source_origin, question_text, sample_answer)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [ctx.tenantId, job.id, roundIds[0], i + 1, normalizeType(q.type), d.questions ? 'manual' : 'ai_generated', q.q, q.sample]
    );
  }
  for (const s of skills) {
    await db.query(
      `INSERT INTO entity_skill_links (tenant_id, entity_type, entity_id, skill_id, requirement_level)
       SELECT $1, 'job', $2, id, 'must_have' FROM skills_taxonomy WHERE canonical_name = $3 ON CONFLICT DO NOTHING`,
      [ctx.tenantId, job.id, s]
    );
  }
  await ensureScoreboardConfig(db, ctx.tenantId, job.id);
  await audit(db, ctx, {
    entityType: 'job', entityId: job.id, action: 'created',
    summary: `Created job: ${d.title} (${d.roundType}) with ${questions.length} ${engine === 'manual' ? '' : 'AI '}question(s)`.replace('  ', ' '),
    refs: { job_id: job.id }
  });
  return { ...(await getJob(db, ctx, job.id)), questionEngine: engine };
}

const TYPES = ['standard', 'technical', 'behavioral', 'coding', 'system_design', 'custom'];
const normalizeType = (t) => (TYPES.includes(t) ? t : 'technical');

export async function updateJob(db, ctx, id, input) {
  assertHiring(ctx);
  const d = parse(z.object({
    title: z.string().trim().min(2).optional(), department: z.string().trim().optional(),
    status: z.enum(['draft', 'open', 'paused', 'filled', 'closed']).optional(),
    benchmark: z.coerce.number().int().min(1).max(100).optional(), positions: z.coerce.number().int().min(1).optional(),
    description: z.string().trim().min(10).optional()
  }), input);
  const before = await db.one('SELECT title, department, status, benchmark_score, positions_target FROM jobs WHERE id = $1', [id]);
  if (!before) throw notFound('Job');
  await db.query(
    `UPDATE jobs SET title = COALESCE($2, title), department = COALESCE($3, department), status = COALESCE($4, status),
       benchmark_score = COALESCE($5, benchmark_score), positions_target = COALESCE($6, positions_target), jd_raw_text = COALESCE($7, jd_raw_text),
       version = version + 1 WHERE id = $1`,
    [id, d.title, d.department, d.status, d.benchmark, d.positions, d.description]
  );
  const changes = Object.entries(d).map(([k, v]) => `${k} → ${v}`).join(', ');
  await audit(db, ctx, { entityType: 'job', entityId: id, action: 'updated', summary: `Updated ${before.title}: ${changes}`, before, after: d, refs: { job_id: id } });
  return getJob(db, ctx, id);
}

async function resolveRound(db, jobId, roundId) {
  const r = roundId
    ? await db.one('SELECT id FROM job_rounds WHERE id = $1 AND job_id = $2', [roundId, jobId])
    : await db.one('SELECT id FROM job_rounds WHERE job_id = $1 ORDER BY round_order LIMIT 1', [jobId]);
  if (!r) throw notFound('Interview round');
  return r.id;
}

export async function addQuestion(db, ctx, jobId, input) {
  assertHiring(ctx);
  const d = parse(z.object({ q: z.string().trim().min(5).max(2000), sample: z.string().trim().min(3).max(4000), roundId: z.string().uuid().optional(), type: z.string().optional() }), input);
  const job = await db.one('SELECT title FROM jobs WHERE id = $1', [jobId]);
  if (!job) throw notFound('Job');
  const roundId = await resolveRound(db, jobId, d.roundId);
  const round = await lockRound(db, jobId, roundId);
  await db.query(
    `INSERT INTO job_round_questions (tenant_id, job_id, round_id, question_order, question_type, source_origin, question_text, sample_answer)
     VALUES ($1,$2,$3,(SELECT COALESCE(MAX(question_order),0)+1 FROM job_round_questions WHERE round_id = $3),$4,'manual',$5,$6)`,
    [ctx.tenantId, jobId, roundId, normalizeType(d.type), d.q, d.sample]
  );
  await kitChanged(db, ctx, jobId, round);
  await audit(db, ctx, { entityType: 'job', entityId: jobId, action: 'question_added', summary: `Added custom question to ${job.title}`, refs: { job_id: jobId } });
  return getJob(db, ctx, jobId);
}

export async function generateJobQuestions(db, ctx, jobId, input = {}) {
  assertHiring(ctx);
  const d = parse(z.object({ roundId: z.string().uuid().optional(), count: z.coerce.number().int().min(1).max(5).default(1) }), input);
  const job = await db.one('SELECT * FROM jobs WHERE id = $1', [jobId]);
  if (!job) throw notFound('Job');
  const roundId = await resolveRound(db, jobId, d.roundId);
  const existing = (await db.many('SELECT question_text FROM job_round_questions WHERE job_id = $1', [jobId])).map((r) => r.question_text);
  const gen = await generateQuestions({ title: job.title, department: job.department, description: job.jd_raw_text, skills: job.must_have_skills, count: d.count, existing, db, tenantId: ctx.tenantId });
  const round = await lockRound(db, jobId, roundId); // after generating: that can take seconds
  for (const q of gen.questions) {
    await db.query(
      `INSERT INTO job_round_questions (tenant_id, job_id, round_id, question_order, question_type, source_origin, question_text, sample_answer)
       VALUES ($1,$2,$3,(SELECT COALESCE(MAX(question_order),0)+1 FROM job_round_questions WHERE round_id = $3),$4,'ai_generated',$5,$6)`,
      [ctx.tenantId, jobId, roundId, normalizeType(q.type), q.q, q.sample]
    );
  }
  if (gen.questions.length) await kitChanged(db, ctx, jobId, round);
  await audit(db, ctx, { entityType: 'job', entityId: jobId, action: 'question_generated', summary: `Generated ${gen.questions.length} AI question(s) for ${job.title}`, refs: { job_id: jobId } });
  return { ...(await getJob(db, ctx, jobId)), questionEngine: gen.engine, added: gen.questions.length };
}

export async function deleteQuestion(db, ctx, jobId, questionId) {
  assertHiring(ctx);
  const roundId = await db.val('SELECT round_id FROM job_round_questions WHERE id = $1 AND job_id = $2', [questionId, jobId]);
  if (!roundId) throw notFound('Question');
  const round = await lockRound(db, jobId, roundId);
  const q = await db.one('DELETE FROM job_round_questions WHERE id = $1 AND job_id = $2 RETURNING question_text', [questionId, jobId]);
  if (!q) throw notFound('Question');
  await kitChanged(db, ctx, jobId, round);
  await audit(db, ctx, { entityType: 'job', entityId: jobId, action: 'question_removed', summary: `Removed question: ${q.question_text.slice(0, 80)}`, refs: { job_id: jobId } });
  return getJob(db, ctx, jobId);
}

/** Preview generation for the Create Job modal (nothing is saved). */
export async function previewQuestions(db, ctx, input) {
  assertHiring(ctx);
  const d = parse(z.object({ title: z.string().trim().min(2), department: z.string().optional(), description: z.string().optional() }), input);
  const skills = await extractSkills(db, `${d.title} ${d.description || ''}`);
  const gen = await generateQuestions({ title: d.title, department: d.department, description: d.description, skills, count: 3, db, tenantId: ctx.tenantId });
  return { questions: gen.questions, skills, engine: gen.engine };
}

/** Resolves a job by fuzzy title (used by Copilot and ATS ingestion). */
export async function findJobByTitle(db, query) {
  const low = String(query || '').trim().toLowerCase();
  if (!low) return null;
  const rows = await db.many(`SELECT id, title FROM jobs WHERE deleted_at IS NULL AND status IN ('open','draft','paused') ORDER BY created_at DESC`);
  return rows.find((r) => r.title.toLowerCase() === low) ||
    rows.find((r) => r.title.toLowerCase().includes(low)) ||
    rows.find((r) => low.includes(r.title.toLowerCase())) || null;
}
