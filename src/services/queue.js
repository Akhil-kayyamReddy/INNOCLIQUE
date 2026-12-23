// Shared interview work queue. Claims are atomic: a single conditional UPDATE
// (status='open' AND claimed_by IS NULL) means two people clicking "Claim" at
// the same moment cannot both win — the loser gets a 409 naming the winner.
import { z } from 'zod';
import { parse, notFound, forbidden, conflict, badRequest, QUEUE_CATEGORY_LABEL, localParts, tzShort } from '../lib/util.js';
import { audit, createAlert } from './events.js';
import { ROLES, can } from '../auth.js';

const TEAM_FOR = {
  sms_followup: 'recruiter',
  reminder_followup: 'recruiter',
  scheduling_conflict: 'recruiter', failed_invitation: 'recruiter', overdue_feedback: 'interviewer',
  question_review: 'recruiter', availability_request: 'interviewer', access_review: 'org_admin'
};
const TEAMS_FOR_ROLE = {
  org_admin: ['recruiter', 'interviewer', 'org_admin', 'shared'],
  recruiter: ['recruiter', 'interviewer', 'shared'], // recruiters chase overdue interviewer scorecards (prototype shared queue)
  ai_operator: ['recruiter', 'interviewer', 'shared'],
  internal_interviewer: ['interviewer', 'shared'],
  external_expert: ['interviewer', 'shared']
};

/** Queue teams whose tasks a role sees (claimed-by-me tasks are always visible). */
export const teamsFor = (role) => TEAMS_FOR_ROLE[role] || ['shared'];

async function logEvent(db, tenantId, taskId, eventType, { actor = null, from = null, to = null, toTeam = null, note = null } = {}) {
  await db.query(
    `INSERT INTO work_queue_events (tenant_id, task_id, event_type, actor_user_id, from_user_id, to_user_id, to_team, note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [tenantId, taskId, eventType, actor, from, to, toTeam, note]
  );
}

/** Creates a task (used by services, the worker and the API). */
export async function createTask(db, tenantId, { category, title, detail = null, jobId = null, candidateId = null, interviewId = null, dueAt = null, team = null, assignTo = null, createdNote = null }) {
  if (interviewId) {
    const dup = await db.one(`SELECT id FROM work_queue_tasks WHERE interview_id = $1 AND category = $2 AND status IN ('open','claimed')`, [interviewId, category]);
    if (dup) return dup;
  }
  const t = await db.one(
    `INSERT INTO work_queue_tasks (tenant_id, queue_team, category, title, detail, job_id, candidate_id, interview_id, due_at, status, claimed_by_user_id, claimed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, CASE WHEN $11::uuid IS NULL THEN NULL ELSE NOW() END) RETURNING id`,
    [tenantId, team || TEAM_FOR[category] || 'shared', category, title, detail, jobId, candidateId, interviewId, dueAt, assignTo ? 'claimed' : 'open', assignTo]
  );
  await logEvent(db, tenantId, t.id, 'created', { note: createdNote || detail });
  if (assignTo) {
    await logEvent(db, tenantId, t.id, 'handed_off', { to: assignTo, note: 'Assigned automatically' });
    await createAlert(db, tenantId, { recipientUserId: assignTo, title: `New task: ${title}`, detail: detail || '', entityType: 'work_queue', entityId: t.id });
  }
  return t;
}

/** Auto-completes open/claimed tasks tied to an interview when the underlying work is done. */
export async function completeTasksFor(db, ctx, { interviewId, categories, note }) {
  const rows = await db.many(
    `UPDATE work_queue_tasks SET status = 'completed', completed_at = NOW(), completed_by = $3, version = version + 1
     WHERE interview_id = $1 AND category = ANY($2) AND status IN ('open','claimed') RETURNING id`,
    [interviewId, categories, ctx.kind === 'staff' ? ctx.userId : null]
  );
  for (const r of rows) await logEvent(db, ctx.tenantId, r.id, 'completed', { actor: ctx.userId || null, note });
  return rows.length;
}

/** Completes one open/claimed task because the work it stands for is done. */
export async function finishTask(db, ctx, taskId, note) {
  const t = await db.one(
    `UPDATE work_queue_tasks SET status = 'completed', completed_at = NOW(), completed_by = $2, version = version + 1
     WHERE id = $1 AND status IN ('open','claimed') RETURNING id`, [taskId, ctx.userId]);
  if (t) await logEvent(db, ctx.tenantId, t.id, 'completed', { actor: ctx.userId, note });
}

const openKitReview = (db, task) => (task.category === 'question_review'
  ? db.one('SELECT id, round_id, requested_by FROM job_kit_reviews WHERE task_id = $1 AND outcome IS NULL', [task.id])
  : null);

/**
 * Whoever holds a question_review task is the reviewer, so the round's kit status
 * follows claims, releases and hand-offs. Nobody reviews a kit they submitted.
 */
async function followKitReview(db, task, holderId) {
  const k = await openKitReview(db, task);
  if (!k) return;
  if (holderId && holderId === k.requested_by) throw conflict('Whoever asked for a question review cannot also do it. Choose someone else.');
  await db.query('UPDATE job_rounds SET kit_status = $2 WHERE id = $1', [k.round_id, holderId ? 'in_review' : 'expert_requested']);
}

function taskDto(t, events, tz) {
  const due = t.due_at ? localParts(t.due_at, tz) : null;
  return {
    id: t.id, title: t.title, detail: t.detail, category: QUEUE_CATEGORY_LABEL[t.category] || t.category, categoryCode: t.category,
    team: t.queue_team, status: t.status, done: t.status === 'completed' || t.status === 'cancelled',
    owner: t.owner_name || '', ownerId: t.claimed_by_user_id, claimedAt: t.claimed_at, version: t.version,
    due: due ? `${due.date}${t.due_at && due.time !== '00:00' ? ` ${due.time} ${tzShort(tz)}` : ''}` : '—', dueAt: t.due_at,
    overdue: Boolean(t.due_at && new Date(t.due_at) < new Date() && t.status !== 'completed'),
    jobId: t.job_id, candidateId: t.candidate_id, interviewId: t.interview_id, kitReviewId: t.kit_review_id || null, completedAt: t.completed_at,
    history: events.map((e) => eventText(e))
  };
}

function eventText(e) {
  switch (e.event_type) {
    case 'created': return e.note || 'Task created';
    case 'claimed': return `Claimed by ${e.actor_name}`;
    case 'released': return `Released back to queue by ${e.actor_name}`;
    case 'handed_off': return e.actor_name ? `${e.actor_name} → ${e.to_name || e.to_team}${e.note ? `: ${e.note}` : ''}` : `Assigned to ${e.to_name || e.to_team}`;
    case 'completed': return `Completed${e.actor_name ? ` by ${e.actor_name}` : ''}${e.note ? ` — ${e.note}` : ''}`;
    case 'reopened': return `Reopened${e.actor_name ? ` by ${e.actor_name}` : ''}`;
    default: return e.event_type;
  }
}

export async function listTasks(db, ctx, { filter = 'Open' } = {}) {
  if (ctx.kind !== 'staff') throw forbidden();
  const teams = TEAMS_FOR_ROLE[ctx.role] || ['shared'];
  const where = ['(t.queue_team = ANY($1) OR t.claimed_by_user_id = $2)'];
  if (filter === 'Open') where.push(`t.status IN ('open','claimed')`);
  else if (filter === 'Mine') where.push(`t.status = 'claimed' AND t.claimed_by_user_id = $2`);
  else if (filter === 'Completed') where.push(`t.status IN ('completed','cancelled')`);
  const tasks = await db.many(
    `SELECT t.*, u.full_name AS owner_name, (SELECT k.id FROM job_kit_reviews k WHERE k.task_id = t.id LIMIT 1) AS kit_review_id
     FROM work_queue_tasks t LEFT JOIN users u ON u.id = t.claimed_by_user_id
     WHERE ${where.join(' AND ')}
     ORDER BY (t.status IN ('open','claimed')) DESC, t.due_at NULLS LAST, t.created_at DESC LIMIT 200`,
    [teams, ctx.userId]
  );
  if (!tasks.length) return [];
  const events = await db.many(
    `SELECT e.*, a.full_name AS actor_name, tu.full_name AS to_name FROM work_queue_events e
     LEFT JOIN users a ON a.id = e.actor_user_id LEFT JOIN users tu ON tu.id = e.to_user_id
     WHERE e.task_id = ANY($1) ORDER BY e.created_at`,
    [tasks.map((t) => t.id)]
  );
  const tz = (await db.val('SELECT default_timezone FROM tenant_settings WHERE tenant_id = $1', [ctx.tenantId])) || 'Asia/Kolkata';
  return tasks.map((t) => taskDto(t, events.filter((e) => e.task_id === t.id), tz));
}

async function loadTask(db, id) {
  const t = await db.one('SELECT t.*, u.full_name AS owner_name FROM work_queue_tasks t LEFT JOIN users u ON u.id = t.claimed_by_user_id WHERE t.id = $1', [id]);
  if (!t) throw notFound('Task');
  return t;
}

const taskRefs = (t) => ({ task_id: t.id, ...(t.candidate_id && { candidate_id: t.candidate_id }), ...(t.job_id && { job_id: t.job_id }), ...(t.interview_id && { interview_id: t.interview_id }) });

export async function claimTask(db, ctx, id) {
  if (ctx.kind !== 'staff') throw forbidden();
  const won = await db.one(
    `UPDATE work_queue_tasks SET status = 'claimed', claimed_by_user_id = $2, claimed_at = NOW(), version = version + 1
     WHERE id = $1 AND status = 'open' AND claimed_by_user_id IS NULL RETURNING *`,
    [id, ctx.userId]
  );
  if (!won) {
    const t = await loadTask(db, id);
    if (t.claimed_by_user_id === ctx.userId) return { ok: true, already: true };
    throw conflict(t.status === 'completed' ? 'This task is already completed.' : `Already claimed by ${t.owner_name || 'someone else'}.`, { owner: t.owner_name });
  }
  await followKitReview(db, won, ctx.userId);
  await logEvent(db, ctx.tenantId, id, 'claimed', { actor: ctx.userId, to: ctx.userId });
  await audit(db, ctx, { entityType: 'work_queue', entityId: id, action: 'claimed', summary: `${ctx.name} claimed "${won.title}"`, refs: taskRefs(won) });
  return { ok: true };
}

async function requireOwner(db, ctx, id) {
  // Locked first, so a release or hand-off cannot reopen a task that is being completed.
  await db.query('SELECT 1 FROM work_queue_tasks WHERE id = $1 FOR UPDATE', [id]);
  const t = await loadTask(db, id);
  if (t.status !== 'claimed') throw conflict(t.status === 'completed' ? 'This task is already completed.' : 'Claim this task first.');
  if (t.claimed_by_user_id !== ctx.userId && !can(ctx, ROLES.ADMIN)) throw forbidden(`Only ${t.owner_name} (or an admin) can do that.`);
  return t;
}

export async function releaseTask(db, ctx, id) {
  const t = await requireOwner(db, ctx, id);
  await db.query(`UPDATE work_queue_tasks SET status = 'open', claimed_by_user_id = NULL, claimed_at = NULL, version = version + 1 WHERE id = $1`, [id]);
  await followKitReview(db, t, null);
  await logEvent(db, ctx.tenantId, id, 'released', { actor: ctx.userId, from: t.claimed_by_user_id });
  await audit(db, ctx, { entityType: 'work_queue', entityId: id, action: 'released', summary: `${ctx.name} released "${t.title}"`, refs: taskRefs(t) });
  return { ok: true };
}

export async function completeTask(db, ctx, id, input = {}) {
  const { note } = parse(z.object({ note: z.string().max(1000).optional() }), input);
  const t = await requireOwner(db, ctx, id);
  if (await openKitReview(db, t)) throw conflict('Open the review and approve the questions or ask for changes. That completes this task.');
  await db.query(`UPDATE work_queue_tasks SET status = 'completed', completed_at = NOW(), completed_by = $2, version = version + 1 WHERE id = $1`, [id, ctx.userId]);
  await logEvent(db, ctx.tenantId, id, 'completed', { actor: ctx.userId, note });
  await audit(db, ctx, { entityType: 'work_queue', entityId: id, action: 'completed', summary: `${ctx.name} completed "${t.title}"`, refs: taskRefs(t) });
  return { ok: true };
}

export async function handoffTask(db, ctx, id, input) {
  const d = parse(z.object({
    toUserId: z.string().uuid().optional(), toName: z.string().optional(), toTeam: z.enum(['recruiter', 'interviewer', 'org_admin', 'shared']).optional(),
    note: z.string().trim().min(1, 'Add a handoff note').max(1000)
  }), input);
  const t = await requireOwner(db, ctx, id);
  let to = null;
  if (d.toUserId || d.toName) {
    const members = await db.many(`SELECT DISTINCT u.id, u.full_name FROM users u JOIN organization_memberships m ON m.user_id = u.id WHERE m.status = 'active'`);
    to = d.toUserId ? members.find((m) => m.id === d.toUserId) : members.find((m) => m.full_name.toLowerCase().includes(d.toName.toLowerCase()));
    if (!to) throw badRequest('That person is not an active member of this organization.');
    if (to.id === t.claimed_by_user_id) throw badRequest('This task is already theirs.');
    await db.query(`UPDATE work_queue_tasks SET claimed_by_user_id = $2, claimed_at = NOW(), version = version + 1 WHERE id = $1`, [id, to.id]);
    await createAlert(db, ctx.tenantId, { recipientUserId: to.id, title: `Task handed to you: ${t.title}`, detail: `${ctx.name}: ${d.note}`, entityType: 'work_queue', entityId: id });
  } else if (d.toTeam) {
    await db.query(`UPDATE work_queue_tasks SET status = 'open', claimed_by_user_id = NULL, claimed_at = NULL, queue_team = $2, version = version + 1 WHERE id = $1`, [id, d.toTeam]);
  } else throw badRequest('Choose a person or team to hand off to.');
  await followKitReview(db, t, to?.id || null);
  await logEvent(db, ctx.tenantId, id, 'handed_off', { actor: ctx.userId, from: t.claimed_by_user_id, to: to?.id, toTeam: d.toTeam, note: d.note });
  await audit(db, ctx, {
    entityType: 'work_queue', entityId: id, action: 'handed_off', summary: `Handed off "${t.title}" to ${to?.full_name || `${d.toTeam} team`}: ${d.note}`, refs: taskRefs(t)
  });
  return { ok: true, to: to?.full_name || d.toTeam };
}

/** Lightweight lookup used by Copilot: first open task, or mine. */
export async function findTask(db, ctx, { mine = false, text = '' } = {}) {
  const rows = await db.many(
    `SELECT t.*, u.full_name AS owner_name FROM work_queue_tasks t LEFT JOIN users u ON u.id = t.claimed_by_user_id
     WHERE ${mine ? `t.status = 'claimed' AND t.claimed_by_user_id = $1` : `t.status = 'open' AND $1::uuid IS NOT NULL`}
     ORDER BY t.due_at NULLS LAST, t.created_at`,
    [ctx.userId]
  );
  const q = text.toLowerCase();
  return rows.find((r) => q && (r.title.toLowerCase().includes(q) || (r.detail || '').toLowerCase().includes(q))) || rows[0] || null;
}

export async function openTaskCount(db, ctx) {
  const teams = TEAMS_FOR_ROLE[ctx.role] || ['shared'];
  return Number(await db.val(`SELECT COUNT(*) FROM work_queue_tasks WHERE status IN ('open','claimed') AND (queue_team = ANY($1) OR claimed_by_user_id = $2)`, [teams, ctx.userId]));
}
