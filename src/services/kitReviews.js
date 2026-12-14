// Question kit review: a recruiter asks a colleague (or the interviewers' queue)
// to check a round's questions before interviews use them. The reviewer is
// whoever holds the linked "question_review" work-queue task (see
// followKitReview in queue.js, which keeps job_rounds.kit_status in step).
//   draft -> expert_requested (nobody has it) <-> in_review (someone holds it)
//         -> approved, or back to draft with a note
// Nothing is blocked while a kit is unapproved; scheduling only warns.
import { z } from 'zod';
import { parse, notFound, forbidden, conflict, badRequest } from '../lib/util.js';
import { audit, createAlert } from './events.js';
import { createTask, finishTask, teamsFor } from './queue.js';
import { ROLES, can } from '../auth.js';

export const QUESTION_TYPES = ['standard', 'technical', 'behavioral', 'coding', 'system_design', 'custom'];
const OUTCOME_LABEL = { approved: 'Approved', changes_requested: 'Changes requested', withdrawn: 'Withdrawn' };
const STATUS_LABEL = { draft: 'Draft', expert_requested: 'Review requested', in_review: 'In review', approved: 'Approved' };

const REVIEW_SELECT = `
  SELECT k.*, r.title AS round_title, r.kit_status, r.interview_mode, r.duration_minutes, j.title AS job_title, j.jd_raw_text, j.must_have_skills,
    t.claimed_by_user_id AS holder_id, t.queue_team, t.due_at, h.full_name AS holder_name, rq.full_name AS requester_name, d.full_name AS decider_name
  FROM job_kit_reviews k
  JOIN job_rounds r ON r.id = k.round_id
  JOIN jobs j ON j.id = k.job_id
  LEFT JOIN work_queue_tasks t ON t.id = k.task_id
  LEFT JOIN users h ON h.id = t.claimed_by_user_id
  LEFT JOIN users rq ON rq.id = k.requested_by
  LEFT JOIN users d ON d.id = k.decided_by`;

const reviewDto = (k) => ({
  id: k.id, taskId: k.task_id, open: !k.outcome, outcome: k.outcome, outcomeLabel: OUTCOME_LABEL[k.outcome] || null,
  reviewer: k.outcome ? k.decider_name : k.holder_name, requestedBy: k.requester_name, requestNote: k.request_note, requestedAt: k.requested_at,
  decisionNote: k.decision_note, decidedAt: k.decided_at, dueAt: k.due_at
});

/**
 * Locks a round so its questions and its approval cannot change at the same
 * moment. Take it before writing to job_round_questions, then call kitChanged.
 */
export async function lockRound(db, jobId, roundId) {
  const r = await db.one('SELECT id, title, kit_status FROM job_rounds WHERE id = $1 AND job_id = $2 FOR UPDATE', [roundId, jobId]);
  if (!r) throw notFound('Interview round');
  return r;
}

/** An approval covers the questions as they were approved, so changing them puts the kit back to draft. */
export async function kitChanged(db, ctx, jobId, round) {
  if (round.kit_status !== 'approved') return;
  await db.query(`UPDATE job_rounds SET kit_status = 'draft' WHERE id = $1`, [round.id]);
  await audit(db, ctx, {
    entityType: 'job', entityId: jobId, action: 'kit_reopened',
    summary: `${round.title} questions changed after approval, so the kit is back to draft`, refs: { job_id: jobId }
  });
}

/** Changes whenever any of the round's questions do; the reviewer sends it back with their decision. */
const kitVersion = (db, roundId) => db.val(
  `SELECT md5(COALESCE(string_agg(json_build_array(id, question_text, sample_answer, scoring_rubric, question_type)::text, ',' ORDER BY question_order, created_at, id), ''))
   FROM job_round_questions WHERE round_id = $1`, [roundId]);

/** Every round of a job with its kit status and latest review, for the job page. */
export async function jobKits(db, jobId) {
  const rounds = await db.many(
    `SELECT r.id, r.title, r.kit_status, (SELECT COUNT(*) FROM job_round_questions q WHERE q.round_id = r.id)::int AS questions
     FROM job_rounds r WHERE r.job_id = $1 ORDER BY r.round_order`, [jobId]);
  const latest = await db.many(
    `SELECT * FROM (SELECT DISTINCT ON (x.round_id) x.* FROM (${REVIEW_SELECT} WHERE k.job_id = $1) x
     ORDER BY x.round_id, (x.outcome IS NULL) DESC, x.requested_at DESC) y`, [jobId]);
  return rounds.map((r) => {
    const k = latest.find((x) => x.round_id === r.id);
    const sentBack = r.kit_status === 'draft' && k?.outcome === 'changes_requested';
    return {
      roundId: r.id, roundTitle: r.title, questionCount: r.questions, status: r.kit_status,
      label: sentBack ? 'Changes requested' : STATUS_LABEL[r.kit_status], changesRequested: sentBack, review: k ? reviewDto(k) : null
    };
  });
}

/** Warning for the scheduler when a round's questions are not settled yet, or null. */
export async function kitWarning(db, round) {
  if (!round) return null;
  if (['expert_requested', 'in_review'].includes(round.kit_status)) return `The ${round.title} questions are still being reviewed.`;
  if (round.kit_status !== 'draft') return null;
  const last = await db.val('SELECT outcome FROM job_kit_reviews WHERE round_id = $1 ORDER BY requested_at DESC LIMIT 1', [round.id]);
  return last === 'changes_requested' ? `A reviewer asked for changes to the ${round.title} questions.` : null;
}

export async function requestReview(db, ctx, jobId, roundId, input = {}) {
  if (!can(ctx, ROLES.HIRING)) throw forbidden();
  const d = parse(z.object({ reviewerUserId: z.string().uuid().optional(), note: z.string().trim().max(1000).optional() }), input);
  const job = await db.one('SELECT id, title FROM jobs WHERE id = $1 AND deleted_at IS NULL', [jobId]);
  if (!job) throw notFound('Job');
  const round = await lockRound(db, jobId, roundId);
  if (['expert_requested', 'in_review'].includes(round.kit_status)) throw conflict('These questions are already being reviewed.');
  if (round.kit_status === 'approved') throw conflict('These questions are already approved.');
  const count = Number(await db.val('SELECT COUNT(*) FROM job_round_questions WHERE round_id = $1', [roundId]));
  if (!count) throw badRequest('Add questions to this round before asking for a review.');
  let reviewer = null;
  if (d.reviewerUserId) {
    if (d.reviewerUserId === ctx.userId) throw badRequest('Choose someone other than yourself to review these questions.');
    reviewer = await db.one(
      `SELECT u.id, u.full_name FROM users u JOIN organization_memberships m ON m.user_id = u.id WHERE u.id = $1 AND m.status = 'active'`, [d.reviewerUserId]);
    if (!reviewer) throw badRequest('That person is not an active member of this organization.');
  }
  const task = await createTask(db, ctx.tenantId, {
    category: 'question_review', team: 'interviewer', title: 'Review interview questions',
    detail: `${job.title} · ${round.title} · ${count} question${count === 1 ? '' : 's'}`,
    jobId, dueAt: new Date(Date.now() + 2 * 86400_000), assignTo: reviewer?.id || null,
    createdNote: `Requested by ${ctx.name}${d.note ? `: ${d.note}` : ''}`
  });
  const k = await db.one(
    `INSERT INTO job_kit_reviews (tenant_id, job_id, round_id, task_id, requested_by, request_note) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [ctx.tenantId, jobId, roundId, task.id, ctx.userId, d.note || null]
  );
  await db.query('UPDATE job_rounds SET kit_status = $2 WHERE id = $1', [roundId, reviewer ? 'in_review' : 'expert_requested']);
  await audit(db, ctx, {
    entityType: 'job', entityId: jobId, action: 'kit_review_requested',
    summary: `Asked ${reviewer?.full_name || 'the interviewers'} to review the ${round.title} questions for ${job.title}`, refs: { job_id: jobId }
  });
  return { id: k.id };
}

async function loadReview(db, ctx, id) {
  const k = await db.one(`${REVIEW_SELECT} WHERE k.id = $1`, [id]);
  if (!k) throw notFound('Review');
  // Interviewers have no access to jobs, so they only see kits they hold (or held to the end), or could pick up from their queue.
  const visible = can(ctx, ROLES.HIRING) || (ctx.kind === 'staff' &&
    (k.holder_id ? k.holder_id === ctx.userId : !k.outcome && teamsFor(ctx.role).includes(k.queue_team)));
  if (!visible) throw forbidden('This review belongs to someone else.');
  return k;
}

export async function getReview(db, ctx, id) {
  const k = await loadReview(db, ctx, id);
  const questions = await db.many(
    `SELECT id, question_text, sample_answer, scoring_rubric, question_type, source_origin FROM job_round_questions
     WHERE round_id = $1 ORDER BY question_order, created_at, id`, [k.round_id]);
  return {
    ...reviewDto(k),
    job: { id: k.job_id, title: k.job_title, description: k.jd_raw_text, skills: k.must_have_skills || [] },
    round: { id: k.round_id, title: k.round_title, modeCode: k.interview_mode, duration: k.duration_minutes, status: k.kit_status, statusLabel: STATUS_LABEL[k.kit_status] },
    questions: questions.map((q) => ({ id: q.id, q: q.question_text, sample: q.sample_answer, rubric: q.scoring_rubric, type: q.question_type, origin: q.source_origin })),
    version: await kitVersion(db, k.round_id),
    mine: !k.outcome && k.holder_id === ctx.userId,
    canClaim: !k.outcome && !k.holder_id && k.requested_by !== ctx.userId,
    canWithdraw: !k.outcome && can(ctx, ROLES.HIRING)
  };
}

/** The open review with its task and round locked (in that order), so a hand-off or an edit cannot slip in between. */
async function lockOpenReview(db, ctx, id) {
  const row = await db.one('SELECT task_id, job_id, round_id FROM job_kit_reviews WHERE id = $1 FOR UPDATE', [id]);
  if (!row) throw notFound('Review');
  await db.query('SELECT 1 FROM work_queue_tasks WHERE id = $1 FOR UPDATE', [row.task_id]);
  await lockRound(db, row.job_id, row.round_id);
  const k = await loadReview(db, ctx, id);
  if (k.outcome) throw conflict(`This review is already closed (${OUTCOME_LABEL[k.outcome].toLowerCase()}).`);
  return k;
}

function assertHolder(ctx, k) {
  if (k.holder_id === ctx.userId) return;
  throw k.holder_id ? forbidden(`${k.holder_name} is reviewing these questions.`) : conflict('Claim this review first.');
}

/** The reviewer adds a question of their own to the kit. */
export async function addReviewerQuestion(db, ctx, id, input) {
  const d = parse(z.object({
    q: z.string().trim().min(5).max(2000), sample: z.string().trim().min(3).max(4000), type: z.enum(QUESTION_TYPES).default('technical')
  }), input);
  const k = await lockOpenReview(db, ctx, id);
  assertHolder(ctx, k);
  await db.query(
    `INSERT INTO job_round_questions (tenant_id, job_id, round_id, question_order, question_type, source_origin, question_text, sample_answer)
     VALUES ($1,$2,$3,(SELECT COALESCE(MAX(question_order),0)+1 FROM job_round_questions WHERE round_id = $3),$4,'expert_contributed',$5,$6)`,
    [ctx.tenantId, k.job_id, k.round_id, d.type, d.q, d.sample]
  );
  await audit(db, ctx, {
    entityType: 'job', entityId: k.job_id, action: 'question_added',
    summary: `${ctx.name} added a question to ${k.job_title} (${k.round_title}) while reviewing`, refs: { job_id: k.job_id }
  });
  return getReview(db, ctx, id);
}

const DecisionInput = z.object({
  decision: z.enum(['approve', 'request_changes']), note: z.string().trim().max(2000).optional(), version: z.string().min(1)
}).refine((d) => d.decision === 'approve' || (d.note || '').length >= 3, { message: 'Say what needs to change.', path: ['note'] });

/** Closes a review: round status, queue task, and the review row. */
async function close(db, ctx, k, outcome, note, taskNote) {
  await db.query('UPDATE job_kit_reviews SET outcome = $2, decided_by = $3, decision_note = $4, decided_at = NOW() WHERE id = $1', [k.id, outcome, ctx.userId, note || null]);
  await db.query('UPDATE job_rounds SET kit_status = $2 WHERE id = $1', [k.round_id, outcome === 'approved' ? 'approved' : 'draft']);
  await finishTask(db, ctx, k.task_id, taskNote);
}

export async function decideReview(db, ctx, id, input) {
  const d = parse(DecisionInput, input);
  const k = await lockOpenReview(db, ctx, id);
  assertHolder(ctx, k);
  if (d.version !== await kitVersion(db, k.round_id)) throw conflict('The questions changed while you were reviewing. Reload to see the latest version.');
  const approved = d.decision === 'approve';
  if (approved && !(await db.val('SELECT 1 FROM job_round_questions WHERE round_id = $1 LIMIT 1', [k.round_id]))) {
    throw badRequest('There are no questions left to approve.');
  }
  const verb = approved ? 'approved' : 'asked for changes to';
  await close(db, ctx, k, approved ? 'approved' : 'changes_requested', d.note, `${approved ? 'Approved' : 'Changes requested'}${d.note ? `: ${d.note}` : ''}`);
  await createAlert(db, ctx.tenantId, {
    recipientUserId: k.requested_by, severity: approved ? 'info' : 'warning',
    title: `${ctx.name} ${verb} your interview questions`, detail: `${k.job_title} · ${k.round_title}${d.note ? `: ${d.note}` : ''}`, entityType: 'job', entityId: k.job_id
  });
  await audit(db, ctx, {
    entityType: 'job', entityId: k.job_id, action: approved ? 'kit_approved' : 'kit_changes_requested',
    summary: `${ctx.name} ${verb} the ${k.round_title} questions for ${k.job_title}${d.note ? `: ${d.note}` : ''}`, refs: { job_id: k.job_id }
  });
  return getReview(db, ctx, id);
}

export async function withdrawReview(db, ctx, id) {
  if (!can(ctx, ROLES.HIRING)) throw forbidden();
  const k = await lockOpenReview(db, ctx, id);
  await close(db, ctx, k, 'withdrawn', null, 'Request withdrawn');
  if (k.holder_id && k.holder_id !== ctx.userId) {
    await createAlert(db, ctx.tenantId, {
      recipientUserId: k.holder_id, title: 'Question review no longer needed', detail: `${k.job_title} · ${k.round_title}. ${ctx.name} withdrew the request.`, entityType: 'work_queue', entityId: k.task_id
    });
  }
  await audit(db, ctx, {
    entityType: 'job', entityId: k.job_id, action: 'kit_review_withdrawn', summary: `Withdrew the review of the ${k.round_title} questions for ${k.job_title}`, refs: { job_id: k.job_id }
  });
  return { ok: true };
}
