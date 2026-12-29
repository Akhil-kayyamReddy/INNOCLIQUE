import { z } from 'zod';
import { config } from '../config.js';
import {
  parse, notFound, forbidden, conflict, badRequest, cap, MODE_LABEL, toMode, zonedToUtc, localParts, tzShort, randomToken, sha256, VERDICT, encrypt, decrypt
} from '../lib/util.js';
import { audit, createAlert, emitEvent, enqueueJob } from './events.js';
import { notifyEvent } from './notify.js';
import { calendarMail, calendarEvent } from './calendar.js';
import { createRoom } from './videosdk.js';
import { completedCall } from './aiWorkspace.js';
import { draftFeedback as aiDraftFeedback } from './ai.js';
import { createTask, completeTasksFor } from './queue.js';
import { checkManual, matchSlots } from './scheduling.js';
import { kitWarning } from './kitReviews.js';
import { ROLES, can } from '../auth.js';

const ACTIVE = ['scheduled', 'in_progress'];
/** Interview statuses in which the assigned interviewer can still accept or decline. */
const AWAITING_CALL = ['invited', 'scheduled', 'reschedule_requested'];

// The latest assignment is the current one: a decline clears interviews.interviewer_user_id
// but its assignment row (who declined, and why) stays the latest until someone is reassigned.
export const IV_SELECT = `
  SELECT i.*, c.full_name AS candidate_name, c.email AS candidate_email, c.phone_e164 AS candidate_phone,
    j.title AS job_title, r.title AS round_title, u.full_name AS interviewer_name, u.email AS interviewer_email,
    EXISTS (SELECT 1 FROM scorecards s WHERE s.interview_id = i.id) AS has_scorecard,
    EXISTS (SELECT 1 FROM scorecards s WHERE s.interview_id = i.id AND s.reviewer_user_id=app_current_user_id()) AS has_my_scorecard,
    asg.status AS assignment_status, asg.decline_reason AS assignment_decline_reason,
    asg.responded_at AS assignment_responded_at, asg.user_name AS assignment_user_name, asg.interviewer_user_id AS assignment_user_id
  FROM interviews i
  JOIN candidates c ON c.id = i.candidate_id
  JOIN jobs j ON j.id = i.job_id
  LEFT JOIN job_rounds r ON r.id = i.round_id
  LEFT JOIN users u ON u.id = i.interviewer_user_id
  LEFT JOIN LATERAL (
    SELECT a.status, a.decline_reason, a.responded_at, a.interviewer_user_id, au.full_name AS user_name
    FROM interview_assignments a JOIN users au ON au.id = a.interviewer_user_id
    WHERE a.interview_id = i.id
    ORDER BY a.created_at DESC, (a.status IN ('pending','accepted')) DESC LIMIT 1
  ) asg ON TRUE`;

const ASSIGNMENT_LABEL = { pending: 'Awaiting response', accepted: 'Accepted', declined: 'Declined', reassigned: 'Reassigned' };

/**
 * API shape of an interview. Pass the caller's ctx: the interviewer's response
 * (including a decline reason) is internal and only included for staff.
 */
export function interviewDto(i, ctx = null) {
  const { date, time } = localParts(i.scheduled_start_at, i.timezone);
  const human = i.interview_mode === 'human_video';
  return {
    id: i.id, candidateId: i.candidate_id, candidateName: i.candidate_name, jobId: i.job_id, jobTitle: i.job_title,
    applicationId: i.application_id, roundId: i.round_id, roundTitle: i.round_title,
    mode: MODE_LABEL[i.interview_mode], modeCode: i.interview_mode, date, time, tz: tzShort(i.timezone), timezone: i.timezone,
    bookingFrom:i.booking_from, bookingMinutes:i.booking_minutes,
    allowSlotChange: Boolean(i.allow_slot_change && i.interviewer_user_id && human), version: i.version,
    startAt: i.scheduled_start_at, endAt: i.scheduled_end_at, deadline: i.completion_deadline_at,
    interviewer: i.interviewer_name || (human ? 'Interviewer to be confirmed' : `${MODE_LABEL[i.interview_mode]} Agent`), interviewerUserId: i.interviewer_user_id,
    status: statusLabel(i.status), statusCode: i.status,
    provider: String(i.provider_room_id || '').startsWith('local-') ? 'Local dev room' : i.media_provider === 'videosdk' ? 'VideoSDK' : cap(i.media_provider),
    hasScorecard: Boolean(i.has_scorecard), startedAt: i.actual_started_at, endedAt: i.actual_ended_at, durationSeconds: i.duration_seconds,
    ...(ctx?.kind === 'staff' ? { hasMyScorecard: Boolean(i.has_my_scorecard) } : {}),
    ...(ctx?.kind === 'staff' && human ? {
      needsInterviewer: !i.booking_from && !i.interviewer_user_id && AWAITING_CALL.includes(i.status),
      assignment: i.assignment_status ? {
        status: i.assignment_status, label: ASSIGNMENT_LABEL[i.assignment_status], interviewerUserId: i.assignment_user_id, interviewerName: i.assignment_user_name,
        respondedAt: i.assignment_responded_at, declineReason: i.assignment_decline_reason
      } : null
    } : {})
  };
}
const statusLabel = (s) => ({ reschedule_requested: 'Reschedule requested', in_progress: 'In progress', no_show: 'No show' }[s] || cap(s));
export const fmtStart = (d, tz) => `${new Intl.DateTimeFormat('en-IN', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).format(d)} ${tzShort(tz)}`;

export async function loadInterview(db, id) {
  const iv = await db.one(`${IV_SELECT} WHERE i.id = $1`, [id]);
  if (!iv) throw notFound('Interview');
  return iv;
}

/** Who may see / act on an interview. */
export function canAccessInterview(ctx, iv) {
  if (ctx.kind === 'candidate') return iv.candidate_id === ctx.candidateId;
  if (can(ctx, ROLES.HIRING)) return true;
  return iv.interviewer_user_id === ctx.userId;
}

export async function listInterviews(db, ctx, { status = 'All' } = {}) {
  const where = [];
  const params = [];
  if (ctx.kind === 'candidate') { params.push(ctx.candidateId); where.push(`i.candidate_id = $${params.length}`); }
  else if (!can(ctx, ROLES.HIRING)) { params.push(ctx.userId); where.push(`i.interviewer_user_id = $${params.length}`); }
  if (status === 'Scheduled') where.push(`i.status IN ('invited','scheduled','in_progress','reschedule_requested')`);
  else if (status === 'Completed') where.push(`i.status = 'completed'`);
  else if (status === 'Cancelled') where.push(`i.status IN ('cancelled','no_show','failed')`);
  const rows = await db.many(
    `${IV_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY (i.status='invited' AND i.booking_from IS NOT NULL) DESC,
       (i.status IN ('scheduled','in_progress','reschedule_requested')) DESC, i.scheduled_start_at ASC`,
    params
  );
  return rows.map((r) => interviewDto(r, ctx));
}

const deadlineField = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d$/).optional();
function deadlineFor(mode, end, tz, value, previous) {
  if (mode === 'human_video') {
    if (value) throw badRequest('A completion deadline applies only to AI rounds.');
    return null;
  }
  const offset = previous?.completion_deadline_at ? new Date(previous.completion_deadline_at) - new Date(previous.scheduled_end_at) : 2 * 86400000;
  const when = value ? zonedToUtc(...value.split('T'), tz) : new Date(end.getTime() + Math.max(0, offset));
  const local = localParts(when, tz);
  if (value && value !== local.date + 'T' + local.time) throw badRequest('Invalid local deadline.');
  if (when < end) throw badRequest('The completion deadline cannot be before the end of the interview.');
  return when;
}

const ScheduleInput = z.object({
  candidateChooses:z.boolean().default(false),
  matchedSlot:z.boolean().default(false),
  allowSlotChange: z.boolean().default(false),
  candidateId: z.string().uuid(),
  jobId: z.string().uuid().optional(),
  applicationId: z.string().uuid().optional(),
  roundId: z.string().uuid().optional(),
  mode: z.string().optional(),
  date: z.iso.date(),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (24h)').optional(),
  deadline: deadlineField,
  durationMinutes: z.coerce.number().int().min(10).max(90).optional(),
  interviewerUserId: z.string().uuid().optional().nullable(),
  interviewerName: z.string().optional(),
  timezone: z.string().optional(),
  idempotencyKey: z.string().max(120).optional()
});

async function findOverlap(db, { start, end, candidateId, interviewerUserId, excludeId = null }) {
  return db.one(
    `SELECT i.id, c.full_name, u.full_name AS interviewer, i.scheduled_start_at, i.timezone,
       (i.candidate_id = $3) AS is_candidate
     FROM interviews i JOIN candidates c ON c.id = i.candidate_id LEFT JOIN users u ON u.id = i.interviewer_user_id
     WHERE i.status IN ('scheduled','in_progress') AND i.scheduled_start_at IS NOT NULL
       AND tstzrange(i.scheduled_start_at, i.scheduled_end_at, '[)') && tstzrange($1, $2, '[)')
       AND (i.candidate_id = $3 OR ($4::uuid IS NOT NULL AND i.interviewer_user_id = $4))
       AND ($5::uuid IS NULL OR i.id <> $5)
     LIMIT 1`,
    [start, end, candidateId, interviewerUserId || null, excludeId]
  );
}

function overlapMessage(o) {
  const when = localParts(o.scheduled_start_at, o.timezone);
  return o.is_candidate
    ? `${o.full_name} already has an interview at ${when.time} ${tzShort(o.timezone)} on ${when.date} that overlaps this slot.`
    : `${o.interviewer} is already interviewing ${o.full_name} at ${when.time} ${tzShort(o.timezone)} on ${when.date}.`;
}

export const suggestSlots = matchSlots;

async function availabilityWarning(db, ctx, userId, start, end) {
  if (!userId) return null;
  await checkManual(db,ctx,userId,start,end);
  const windows=await db.many('SELECT * FROM availability_windows WHERE user_id=$1 AND is_active',[userId]);
  if (windows.length && !windows.some(w=>{
    const a=localParts(start,w.timezone), b=localParts(end,w.timezone);
    return a.date===b.date && new Date(a.date).getUTCDay()===w.day_of_week &&
      a.time>=w.start_time.slice(0,5) && b.time<=w.end_time.slice(0,5);
  })) return "Outside the interviewer's weekly availability.";
  return null;
}

async function resolveInterviewer(db, ctx, d, mode) {
  if (mode !== 'human_video') return null;
  if (d.interviewerUserId) {
    const m = await db.one(`SELECT u.id, u.full_name, u.email FROM users u JOIN organization_memberships m ON m.user_id = u.id
      WHERE u.id = $1 AND m.tenant_id=$2 AND m.status = 'active' AND u.status='active' AND u.deleted_at IS NULL`, [d.interviewerUserId,ctx.tenantId]);
    if (!m) throw badRequest('Interviewer is not an active member of this organization.');
    return m;
  }
  const byName = d.interviewerName?.trim();
  const rows = await db.many(
    `SELECT u.id, u.full_name, u.email, m.role FROM users u JOIN organization_memberships m ON m.user_id = u.id
     WHERE m.status = 'active' ORDER BY CASE m.role WHEN 'internal_interviewer' THEN 1 WHEN 'external_expert' THEN 2 ELSE 3 END, u.full_name`
  );
  const hit = byName
    ? rows.find((r) => r.full_name.toLowerCase() === byName.toLowerCase()) || rows.find((r) => r.full_name.toLowerCase().includes(byName.toLowerCase().split(' ')[0]))
    : rows.find((r) => r.role === 'internal_interviewer') || rows[0];
  if (!hit) throw badRequest(byName ? `No team member named "${byName}".` : 'Add an interviewer to your team first.');
  return hit;
}

/** Returns the candidate's join link, creating (or, with rotate, replacing) the invite token. */
export async function inviteLink(db, tenantId, interviewId, candidateId, { rotate = false } = {}) {
  const existing = await db.one(`SELECT id, invite_token_enc FROM interview_participants WHERE interview_id = $1 AND participant_type = 'candidate'`, [interviewId]);
  if (existing?.invite_token_enc && !rotate) return `${config.baseUrl}/join/${decrypt(existing.invite_token_enc)}`;
  const token = randomToken(24);
  if (existing) {
    await db.query('UPDATE interview_participants SET invite_token_hash = $2, invite_token_enc = $3 WHERE id = $1', [existing.id, sha256(token), encrypt(token)]);
  } else {
    await db.query(
      `INSERT INTO interview_participants (tenant_id, interview_id, participant_type, candidate_id, room_role, can_end_for_all, invite_token_hash, invite_token_enc)
       VALUES ($1,$2,'candidate',$3,'candidate',FALSE,$4,$5)`,
      [tenantId, interviewId, candidateId, sha256(token), encrypt(token)]
    );
  }
  return `${config.baseUrl}/join/${token}`;
}

export async function sendInvite(db, ctx, iv, joinUrl, trigger = 'candidate_invite') {
  if (iv.booking_from) {
    return notifyEvent(db,ctx.tenantId,'booking_invitation',{
      candidate:{email:iv.candidate_email},entityType:'interview',entityId:iv.id,
      vars:{subject:'Choose your interview time · '+iv.job_title,
        detail:`Choose a time for your ${iv.booking_minutes}-minute ${iv.job_title} interview during the seven days starting ${iv.booking_from} (${iv.timezone}). Open this private link and select Choose a time. No time is reserved until you confirm.`,
        join_url:joinUrl}
    });
  }
  const org = await db.val('SELECT name FROM organizations WHERE id = $1', [ctx.tenantId]);
  return notifyEvent(db, ctx.tenantId, trigger, {
    calendar: calendarEvent(iv, iv.candidate_email),
    startAt: iv.scheduled_start_at,
    candidate: { email: iv.candidate_email, phone_e164: iv.candidate_phone },
    vars: {
      subject: 'Interview invitation · ' + iv.job_title,
      detail: 'Interview for ' + iv.job_title + ' at ' + fmtStart(iv.scheduled_start_at, iv.timezone),
      deadline: iv.completion_deadline_at ? 'Complete by ' + fmtStart(iv.completion_deadline_at, iv.timezone) : '',
      candidate_name: iv.candidate_name, job_title: iv.job_title, org_name: org, interview_mode: MODE_LABEL[iv.interview_mode],
      start_local: fmtStart(iv.scheduled_start_at, iv.timezone), join_url: joinUrl
    },
    entityType: 'interview', entityId: iv.id
  });
}

async function scheduleReminder(db, iv) {
  const at = new Date(new Date(iv.scheduled_start_at).getTime() - 3600_000);
  if (at.getTime() < Date.now()) return;
  await enqueueJob(db, {
    tenantId: iv.tenant_id, jobType: 'interview_reminder_1h', runAfter: at, priority: 3,
    payload: { interviewId: iv.id, startAt: new Date(iv.scheduled_start_at).toISOString() },
    idempotencyKey: `reminder:${iv.id}:${new Date(iv.scheduled_start_at).toISOString()}`
  });
}

/** Assigns an interviewer. Someone who books themselves has already agreed, so theirs starts accepted. */
async function assign(db, ctx, interviewId, userId) {
  const self = ctx.kind === 'staff' && userId === ctx.userId;
  await db.query(
    `INSERT INTO interview_assignments (tenant_id, interview_id, interviewer_user_id, status, responded_at) VALUES ($1,$2,$3,$4,$5)`,
    [ctx.tenantId, interviewId, userId, self ? 'accepted' : 'pending', self ? new Date() : null]
  );
}

async function alertAssigned(db, tenantId, userId, iv, title = 'New interview assigned') {
  await createAlert(db, tenantId, {
    recipientUserId: userId, title,
    detail: `${iv.candidate_name} · ${iv.job_title} · ${fmtStart(iv.scheduled_start_at, iv.timezone)}. Accept or decline it under Assigned Interviews.`,
    entityType: 'interview', entityId: iv.id
  });
}

/** Row lock so a reschedule and the interviewer's accept/decline of the same interview happen one after the other. */
async function lockInterview(db, id) {
  if (!(await db.one('SELECT id FROM interviews WHERE id = $1 FOR UPDATE', [id]))) throw notFound('Interview');
}

export async function scheduleInterview(db, ctx, input) {
  if (!can(ctx, ROLES.HIRING) && ctx.kind !== 'ats') throw forbidden();
  const d = parse(ScheduleInput, input);
  if (d.idempotencyKey) {
    const prev = await db.one('SELECT id FROM interviews WHERE idempotency_key = $1', [d.idempotencyKey]);
    if (prev) return { interview: interviewDto(await loadInterview(db, prev.id), ctx), idempotent: true, warnings: [] };
  }
  const cand = await db.one('SELECT id, full_name FROM candidates WHERE id = $1 AND deleted_at IS NULL', [d.candidateId]);
  if (!cand) throw notFound('Candidate');
  const app = await db.one(
    `SELECT a.* FROM applications a WHERE a.candidate_id = $1
       AND ($2::uuid IS NULL OR a.id = $2) AND ($3::uuid IS NULL OR a.job_id = $3)
     ORDER BY a.updated_at DESC LIMIT 1`,
    [cand.id, d.applicationId || null, d.jobId || null]
  );
  if (!app) throw badRequest(`${cand.full_name} has no application${d.jobId ? ' for that job' : ''}. Add them to a job first.`);

  let mode = d.mode ? toMode(d.mode) : null;
  if (d.mode && !mode) throw badRequest('mode must be one of: Human 1:1 Video, AI Voice, AI Avatar.');
  const round = d.roundId
    ? await db.one('SELECT * FROM job_rounds WHERE id = $1 AND job_id = $2', [d.roundId, app.job_id])
    : await db.one(
      `SELECT * FROM job_rounds WHERE job_id = $1 ORDER BY ($2::text IS NOT NULL AND interview_mode = $2) DESC,
         (id = $3) DESC, round_order LIMIT 1`, [app.job_id, mode, app.current_round_id]);
  if (d.roundId && !round) throw badRequest('Choose a round for this job.');
  mode = mode || round?.interview_mode || 'human_video';
  const tz = d.timezone || (await db.val('SELECT default_timezone FROM tenant_settings WHERE tenant_id = $1', [ctx.tenantId])) || 'Asia/Kolkata';
  try { new Intl.DateTimeFormat('en',{timeZone:tz}); } catch { throw badRequest('Choose a valid time zone.'); }
  const duration = d.durationMinutes || round?.duration_minutes || (mode === 'human_video' ? 60 : 30);
  if (d.candidateChooses) {
    if (mode!=='human_video' || round?.interview_mode!=='human_video' || ctx.kind!=='staff' || d.interviewerName || d.deadline) {
      throw badRequest('Self-scheduling requires a human interview round.');
    }
    const matches=await matchSlots(db,ctx,{date:d.date,duration,candidateId:cand.id,roundId:round.id,interviewerUserId:d.interviewerUserId||undefined},{zone:tz});
    if (!matches.slots.length) throw conflict('No openings during this week. Choose another start date.');
    await db.query('SELECT id FROM applications WHERE id=$1 FOR UPDATE',[app.id]);
    if (await db.val(`SELECT 1 FROM interviews WHERE application_id=$1 AND round_id=$2
      AND status IN ('invited','scheduled','reschedule_requested','in_progress')`,[app.id,round.id])) {
      throw conflict('An interview or invitation is already open for this round.');
    }
    const id=await db.val(`INSERT INTO interviews(tenant_id,application_id,job_id,round_id,candidate_id,interview_mode,timezone,status,
      booking_from,booking_minutes,booking_host_id,created_by,idempotency_key)
      VALUES($1,$2,$3,$4,$5,'human_video',$6,'invited',$7,$8,$9,$10,$11) RETURNING id`,
      [ctx.tenantId,app.id,app.job_id,round.id,cand.id,tz,d.date,duration,d.interviewerUserId||null,ctx.userId,d.idempotencyKey||null]);
    const joinUrl=await inviteLink(db,ctx.tenantId,id,cand.id);
    const iv=await loadInterview(db,id);
    const deliveries=await sendInvite(db,ctx,iv,joinUrl);
    await audit(db,ctx,{entityType:'interview',entityId:id,action:'booking_invited',
      summary:`Invited ${cand.full_name} to choose a time for ${iv.job_title}`,refs:{candidate_id:cand.id,job_id:app.job_id,interview_id:id}});
    return {interview:interviewDto(iv,ctx),joinUrl,channels:deliveries.map(d=>d.channel),warnings:[]};
  }
  if (!d.time) throw badRequest('Choose a time.');
  const start = zonedToUtc(d.date, d.time, tz);
  const local=localParts(start,tz);
  if (local.date!==d.date || local.time!==d.time) throw badRequest('This local time does not exist.');
  if (start.getTime() < Date.now() - 5 * 60_000) throw badRequest('Choose a time in the future.');
  const end = new Date(start.getTime() + duration * 60_000);
  const automatic=mode==='human_video' && (d.matchedSlot || (!d.interviewerUserId && !d.interviewerName?.trim()));
  if (automatic) {
    const matches=await matchSlots(db,ctx,{date:d.date,duration,candidateId:cand.id,roundId:round?.interview_mode==='human_video'?round.id:undefined,
      interviewerUserId:d.interviewerUserId||undefined},{zone:tz,at:start});
    if (!matches.slots.length) throw conflict('No interviewer is available for this time. Search for a new opening.');
    d.interviewerUserId=matches.slots[0].interviewerUserId;
  }
  const interviewer = await resolveInterviewer(db, ctx, d, mode);

  const overlap = await findOverlap(db, { start, end, candidateId: cand.id, interviewerUserId: interviewer?.id });
  if (overlap) throw conflict(overlapMessage(overlap), { candidateId: cand.id, jobId: app.job_id, startAt: start.toISOString() });
  const warnings = [];
  const avail = !automatic && await availabilityWarning(db,ctx,interviewer?.id, start, end);
  if (avail) warnings.push(avail);
  const kit = await kitWarning(db, round);
  if (kit) warnings.push(kit);

  // Serialize with invitation creation for this application, including manual bookings.
  if (round && mode==='human_video') {
    await db.query('SELECT id FROM applications WHERE id=$1 FOR UPDATE',[app.id]);
    if (await db.val(`SELECT 1 FROM interviews WHERE application_id=$1 AND round_id=$2
      AND status='invited' AND booking_from IS NOT NULL`,[app.id,round.id])) {
      throw conflict('Cancel the open scheduling invitation before booking manually.');
    }
  }

  const media = (await db.val('SELECT default_media_provider FROM tenant_settings WHERE tenant_id = $1', [ctx.tenantId])) || 'videosdk';
  const created = await db.one(
    `INSERT INTO interviews (tenant_id, application_id, job_id, round_id, candidate_id, interviewer_user_id, interview_mode, media_provider,
       scheduled_start_at, scheduled_end_at, completion_deadline_at, timezone, status, idempotency_key, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'scheduled',$13,$14) RETURNING id`,
    [ctx.tenantId, app.id, app.job_id, round?.id || null, cand.id, interviewer?.id || null, mode, media, start, end,
      deadlineFor(mode, end, tz, d.deadline), tz, d.idempotencyKey || null, ctx.kind === 'staff' ? ctx.userId : null]
  );
  return finishBooking(db,ctx,created,{cand,app,round,mode,start,end,tz,interviewer,warnings,allowSlotChange:d.allowSlotChange});
}

async function finishBooking(db,ctx,created,{cand,app,round,mode,start,end,tz,interviewer,warnings=[],allowSlotChange=false}) {
  const roomId = await createRoom(created.id);
  await db.query('UPDATE interviews SET provider_room_id = $2, allow_slot_change=$3 WHERE id = $1',
    [created.id, roomId, mode === 'human_video' && allowSlotChange]);

  const joinUrl = await inviteLink(db, ctx.tenantId, created.id, cand.id);
  if (interviewer) {
    await db.query(
      `INSERT INTO interview_participants (tenant_id, interview_id, participant_type, user_id, room_role, can_end_for_all) VALUES ($1,$2,'interviewer',$3,'host',TRUE)`,
      [ctx.tenantId, created.id, interviewer.id]
    );
    await assign(db, ctx, created.id, interviewer.id);
  } else {
    await db.query(
      `INSERT INTO interview_participants (tenant_id, interview_id, participant_type, room_role, can_end_for_all) VALUES ($1,$2,'ai_agent','ai_agent',TRUE)`,
      [ctx.tenantId, created.id]
    );
  }
  await db.query(
    `UPDATE applications SET stage = CASE WHEN stage IN ('applied','shortlisted','screening') THEN 'interview' ELSE stage END,
       current_round_id = COALESCE($2, current_round_id) WHERE id = $1`,
    [app.id, round?.id || null]
  );

  const iv = await loadInterview(db, created.id);
  const deliveries = await sendInvite(db, ctx, iv, joinUrl);
  if (interviewer) await calendarMail(db, iv, interviewer.email);
  await scheduleReminder(db, iv);
  if (interviewer && interviewer.id !== ctx.userId) await alertAssigned(db, ctx.tenantId, interviewer.id, iv);
  await emitEvent(db, ctx.tenantId, {
    aggregateType: 'interview', aggregateId: iv.id, eventName: 'interview.scheduled',
    payload: { interview_id: iv.id, candidate_id: cand.id, job_id: app.job_id, mode, start_at: start.toISOString(), end_at: end.toISOString(), interviewer: interviewer?.full_name || null }
  });
  await audit(db, ctx, {
    entityType: 'interview', entityId: iv.id, action: 'scheduled',
    summary: `Scheduled ${MODE_LABEL[mode]} for ${cand.full_name} (${iv.job_title}) on ${fmtStart(start, tz)}${interviewer ? ` with ${interviewer.full_name}` : ''}`,
    refs: { candidate_id: cand.id, job_id: app.job_id, interview_id: iv.id }
  });
  return { interview: interviewDto(iv, ctx), joinUrl, warnings, channels: deliveries.map(d => d.channel) };
}

async function candidateMatches(db, ctx, id) {
  const iv = await loadInterview(db,id);
  if (ctx.kind !== 'candidate' || ctx.candidateId !== iv.candidate_id) throw forbidden();
  const initial=iv.booking_from && iv.status==='invited';
  if (iv.interview_mode!=='human_video' || (!initial && (!iv.allow_slot_change || !iv.interviewer_user_id ||
      !['scheduled','invited'].includes(iv.status) || +new Date(iv.scheduled_start_at) <= Date.now()))) {
    throw conflict('This interview is not available for self-scheduling.');
  }
  const date = iv.booking_from || localParts(iv.scheduled_start_at, iv.timezone).date;
  const duration = iv.booking_minutes || Math.round((new Date(iv.scheduled_end_at) - new Date(iv.scheduled_start_at))/60000);
  const result = await matchSlots(db,ctx,{date,duration,candidateId:iv.candidate_id,roundId:initial?iv.round_id:undefined,
    interviewerUserId:iv.booking_host_id||iv.interviewer_user_id||undefined},{zone:iv.timezone});
  return {iv,slots:result.slots};
}

export async function candidateSlots(db,ctx,id) {
  const {iv,slots}=await candidateMatches(db,ctx,id);
  return {slots:slots.map(({date,time})=>({date,time})),version:iv.version,timezone:iv.timezone,initial:Boolean(iv.booking_from)};
}

export async function selectCandidateSlot(db,ctx,id,input) {
  const selection = parse(z.object({date:z.string().date(),time:z.string().regex(/^\d\d:\d\d$/),version:z.number().int()}).strict(),input);
  await lockInterview(db,id);
  const {iv,slots} = await candidateMatches(db,ctx,id);
  const slot=slots.find(s=>s.date===selection.date && s.time===selection.time);
  if (selection.version !== iv.version || !slot) {
    throw conflict('This time is no longer available. Refresh and choose another slot.');
  }
  if (iv.booking_from) {
    const start=zonedToUtc(slot.date,slot.time,iv.timezone);
    const end=new Date(+start+iv.booking_minutes*60000);
    const interviewer=await resolveInterviewer(db,ctx,slot,'human_video');
    await db.query(`UPDATE interviews SET scheduled_start_at=$2,scheduled_end_at=$3,interviewer_user_id=$4,
      status='scheduled',booking_from=NULL,booking_host_id=NULL,booking_minutes=NULL,version=version+1 WHERE id=$1`,
      [id,start,end,interviewer.id]);
    await finishBooking(db,ctx,{id},{cand:{id:iv.candidate_id,full_name:iv.candidate_name},app:{id:iv.application_id,job_id:iv.job_id},
      round:{id:iv.round_id},mode:'human_video',start,end,tz:iv.timezone,interviewer});
    return {ok:true};
  }
  await moveBooking(db,ctx,id,{date:selection.date,time:selection.time,reason:'Candidate selected an available time'});
  return {ok:true};
}

export async function rescheduleInterview(db, ctx, id, input) {
  if (!can(ctx, ROLES.HIRING)) throw forbidden();
  return moveBooking(db,ctx,id,input);
}
async function moveBooking(db, ctx, id, input) {
  const d = parse(z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), time: z.string().regex(/^\d{2}:\d{2}$/),
    deadline: deadlineField,
    interviewerUserId: z.string().uuid().optional(), reason: z.string().max(500).optional()
  }), input);
  await lockInterview(db, id);
  const iv = await loadInterview(db, id);
  if (!AWAITING_CALL.includes(iv.status)) throw conflict('Only pending interviews can be moved.');
  if (iv.booking_from) throw conflict('Cancel the open scheduling invitation before booking manually.');
  const human = iv.interview_mode === 'human_video';
  const newInterviewer = human && d.interviewerUserId && d.interviewerUserId !== iv.interviewer_user_id
    ? await resolveInterviewer(db, ctx, { interviewerUserId: d.interviewerUserId }, 'human_video')
    : null;
  const interviewerId = newInterviewer?.id || iv.interviewer_user_id;
  if (human && !interviewerId) {
    throw badRequest(`Choose an interviewer: ${iv.assignment_status === 'declined' ? `${iv.assignment_user_name} declined this interview` : 'nobody is assigned to this interview'}.`);
  }
  const start = zonedToUtc(d.date, d.time, iv.timezone);
  if (start.getTime() < Date.now() - 5 * 60_000) throw badRequest('Choose a time in the future.');
  const end = new Date(start.getTime() + (new Date(iv.scheduled_end_at) - new Date(iv.scheduled_start_at)));
  const deadline = deadlineFor(iv.interview_mode, end, iv.timezone, d.deadline, iv);
  const moved = start.getTime() !== new Date(iv.scheduled_start_at).getTime();
  if (human && ctx.kind!=='candidate' && (moved || newInterviewer)) await checkManual(db,ctx,interviewerId,start,end);
  const overlap = await findOverlap(db, { start, end, candidateId: iv.candidate_id, interviewerUserId: interviewerId, excludeId: id });
  if (overlap) throw conflict(overlapMessage(overlap));
  await db.query(
    `UPDATE interviews SET scheduled_start_at=$2, scheduled_end_at=$3, interviewer_user_id=$4, status='scheduled', version=version+1,
       completion_deadline_at = $5, allow_slot_change = allow_slot_change AND NOT $6 WHERE id=$1`,
    [id, start, end, interviewerId, deadline, ctx.kind === 'candidate']
  );
  if (newInterviewer) {
    await db.query(`UPDATE interview_participants SET user_id = $2 WHERE interview_id = $1 AND room_role = 'host'`, [id, newInterviewer.id]);
    await db.query(`UPDATE interview_assignments SET status = 'reassigned' WHERE interview_id = $1 AND status IN ('pending','accepted')`, [id]);
    await assign(db, ctx, id, newInterviewer.id);
  } else if (human && moved && interviewerId !== ctx.userId) {
    // They agreed to the old time, not this one: ask them again.
    await db.query(
      `UPDATE interview_assignments SET status = 'pending', responded_at = NULL WHERE interview_id = $1 AND interviewer_user_id = $2 AND status = 'accepted'`,
      [id, interviewerId]
    );
  }
  await db.query(
    `INSERT INTO interview_reschedule_logs (tenant_id, interview_id, requested_by_role, requested_by_id, old_start_at, new_start_at, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [ctx.tenantId, id, ctx.kind === 'candidate' ? 'candidate' : ctx.role === 'org_admin' ? 'org_admin' : 'recruiter', ctx.candidateId || ctx.userId, iv.scheduled_start_at, start, d.reason || null]
  );
  const updated = await loadInterview(db, id);
  const joinUrl = await inviteLink(db, ctx.tenantId, id, iv.candidate_id);
  // Only swapping the interviewer changes nothing for the candidate, so they get no new invite.
  if (moved || iv.status !== 'scheduled' || +deadline !== +new Date(iv.completion_deadline_at)) await sendInvite(db, ctx, updated, joinUrl);
  if (newInterviewer) await calendarMail(db, { ...iv, version: updated.version }, iv.interviewer_email, true);
  if (moved || newInterviewer) await calendarMail(db, updated, updated.interviewer_email);
  await scheduleReminder(db, updated);
  await completeTasksFor(db, ctx, {
    interviewId: id, categories: moved ? ['scheduling_conflict','reminder_followup','sms_followup'] : ['scheduling_conflict'], note: newInterviewer ? `${newInterviewer.full_name} assigned` : 'Resolved by rescheduling'
  });
  if (interviewerId && interviewerId !== ctx.userId && (newInterviewer || moved)) {
    await alertAssigned(db, ctx.tenantId, interviewerId, updated, newInterviewer ? 'New interview assigned' : 'Interview time changed');
  }
  await emitEvent(db, ctx.tenantId, { aggregateType: 'interview', aggregateId: id, eventName: 'interview.rescheduled', payload: { interview_id: id, start_at: start.toISOString() } });
  await audit(db, ctx, {
    entityType: 'interview', entityId: id, action: 'rescheduled',
    summary: `Rescheduled ${iv.candidate_name}'s ${MODE_LABEL[iv.interview_mode]} to ${fmtStart(start, iv.timezone)}${newInterviewer ? ` with ${newInterviewer.full_name}` : ''}`,
    refs: { candidate_id: iv.candidate_id, job_id: iv.job_id, interview_id: id }
  });
  return { interview: interviewDto(updated, ctx), joinUrl };
}

export async function requestReschedule(db, ctx, id, input = {}) {
  const d = parse(z.object({ reason: z.string().max(500).optional(), preferred: z.string().max(200).optional() }), input);
  const iv = await loadInterview(db, id);
  if (!canAccessInterview(ctx, iv)) throw forbidden();
  if (iv.booking_from || !['scheduled', 'invited'].includes(iv.status)) throw conflict('Only scheduled interviews can be rescheduled.');
  await db.query(`UPDATE interviews SET status = 'reschedule_requested' WHERE id = $1`, [id]);
  await db.query(
    `INSERT INTO interview_reschedule_logs (tenant_id, interview_id, requested_by_role, requested_by_id, old_start_at, reason) VALUES ($1,$2,$3,$4,$5,$6)`,
    [ctx.tenantId, id, ctx.kind === 'candidate' ? 'candidate' : 'interviewer', ctx.candidateId || ctx.userId, iv.scheduled_start_at,
      [d.reason, d.preferred && `Preferred: ${d.preferred}`].filter(Boolean).join(' · ') || null]
  );
  const when = localParts(iv.scheduled_start_at, iv.timezone);
  await createTask(db, ctx.tenantId, {
    category: 'scheduling_conflict', title: 'Candidate requested new time',
    detail: `${iv.candidate_name} · ${iv.job_title} (was ${when.date} ${when.time} ${tzShort(iv.timezone)})${d.preferred ? ` · prefers ${d.preferred}` : ''}`,
    jobId: iv.job_id, candidateId: iv.candidate_id, interviewId: id, dueAt: new Date(Date.now() + 86400_000),
    createdNote: `Requested by ${ctx.name}${d.reason ? `: ${d.reason}` : ''}`
  });
  await createAlert(db, ctx.tenantId, {
    severity: 'warning', title: 'Reschedule requested', detail: `${iv.candidate_name} asked for a new time for ${iv.job_title}.`, entityType: 'interview', entityId: id
  });
  await audit(db, ctx, {
    entityType: 'interview', entityId: id, action: 'reschedule_requested', summary: `${ctx.name} requested a new interview time${d.reason ? `: ${d.reason}` : ''}`,
    refs: { candidate_id: iv.candidate_id, job_id: iv.job_id, interview_id: id }
  });
  return { ok: true };
}

/** The interview and the caller's open (pending or accepted) assignment on it, locked. */
async function openAssignment(db, ctx, id) {
  if (ctx.kind !== 'staff') throw forbidden();
  await lockInterview(db, id);
  const iv = await loadInterview(db, id);
  if (iv.interviewer_user_id !== ctx.userId) {
    if (iv.assignment_status === 'declined' && iv.assignment_user_id === ctx.userId) {
      throw conflict('You already declined this interview. Ask the hiring team if you want it back.');
    }
    throw forbidden('Only the assigned interviewer can accept or decline this interview.');
  }
  if (!AWAITING_CALL.includes(iv.status)) throw conflict(`This interview is already ${statusLabel(iv.status).toLowerCase()}.`);
  const assignment = await db.one(
    `SELECT id, status FROM interview_assignments WHERE interview_id = $1 AND interviewer_user_id = $2 AND status IN ('pending','accepted')
     ORDER BY created_at DESC LIMIT 1`,
    [id, ctx.userId]
  );
  if (!assignment) throw conflict('You have no open assignment on this interview.');
  return { iv, assignment };
}

/** The assigned interviewer confirms they will take the interview. Accepting twice is a no-op. */
export async function acceptAssignment(db, ctx, id) {
  const { iv, assignment } = await openAssignment(db, ctx, id);
  if (assignment.status === 'pending') {
    await db.query(`UPDATE interview_assignments SET status = 'accepted', responded_at = NOW() WHERE id = $1`, [assignment.id]);
    await audit(db, ctx, {
      entityType: 'interview', entityId: id, action: 'interviewer_accepted',
      summary: `${ctx.name} accepted ${iv.candidate_name}'s ${MODE_LABEL[iv.interview_mode]} on ${fmtStart(iv.scheduled_start_at, iv.timezone)}`,
      refs: { candidate_id: iv.candidate_id, job_id: iv.job_id, interview_id: id }
    });
  }
  return { interview: interviewDto(await loadInterview(db, id), ctx) };
}

const DeclineInput = z.object({ reason: z.string().trim().min(3, 'Tell the hiring team why you can\'t take this interview.').max(500) });

/**
 * The assigned interviewer turns the interview down. They come off it (their slot
 * frees up and they lose access), and the hiring team gets a task to assign someone
 * else. The interview keeps its time; the candidate is not told.
 */
export async function declineAssignment(db, ctx, id, input = {}) {
  const { reason } = parse(DeclineInput, input);
  const { iv, assignment } = await openAssignment(db, ctx, id);
  await db.query(`UPDATE interview_assignments SET status = 'declined', decline_reason = $2, responded_at = NOW() WHERE id = $1`, [assignment.id, reason]);
  await calendarMail(db, { ...iv, version: iv.version + 1 }, iv.interviewer_email, true);
  await db.query(`UPDATE interviews SET interviewer_user_id = NULL, version = version + 1 WHERE id = $1`, [id]);
  await db.query(`UPDATE interview_participants SET user_id = NULL WHERE interview_id = $1 AND room_role = 'host' AND user_id = $2`, [id, ctx.userId]);

  const when = fmtStart(iv.scheduled_start_at, iv.timezone);
  const start = new Date(iv.scheduled_start_at).getTime();
  await createTask(db, ctx.tenantId, {
    category: 'scheduling_conflict', title: 'Find a new interviewer',
    detail: `${iv.candidate_name} · ${iv.job_title} · ${when}. ${ctx.name} declined: ${reason}`,
    jobId: iv.job_id, candidateId: iv.candidate_id, interviewId: id,
    // A day to sort it out, but no later than an hour before the call.
    dueAt: new Date(Math.max(Date.now(), Math.min(Date.now() + 86400_000, start - 3600_000))),
    createdNote: `${ctx.name} declined the interview: ${reason}`
  });
  // Whoever booked it (or the job's owner, for ATS bookings) hears about it; otherwise the whole hiring team.
  const owner = await db.one('SELECT id, email FROM users WHERE id = COALESCE($1::uuid, (SELECT created_by FROM jobs WHERE id = $2))', [iv.created_by, iv.job_id]);
  await notifyEvent(db, ctx.tenantId, 'scheduling_conflict', {
    users: [owner && owner.id !== ctx.userId ? owner : { id: null }],
    vars: {
      subject: `${ctx.name} declined ${iv.candidate_name}'s interview`,
      detail: `${iv.job_title} · ${when}. Reason: ${reason}. Assign another interviewer from the Interviews page.`
    },
    severity: 'warning', entityType: 'interview', entityId: id
  });
  await audit(db, ctx, {
    entityType: 'interview', entityId: id, action: 'interviewer_declined',
    summary: `${ctx.name} declined ${iv.candidate_name}'s ${MODE_LABEL[iv.interview_mode]} on ${when}: ${reason}`,
    refs: { candidate_id: iv.candidate_id, job_id: iv.job_id, interview_id: id }
  });
  return { ok: true };
}

export async function cancelInterview(db, ctx, id, input = {}) {
  if (!can(ctx, ROLES.HIRING)) throw forbidden();
  const { reason } = parse(z.object({ reason: z.string().max(500).optional() }), input);
  await lockInterview(db, id);
  const iv = await loadInterview(db, id);
  if (['completed', 'cancelled'].includes(iv.status)) throw conflict(`This interview is already ${iv.status}.`);
  const row = await db.one("UPDATE interviews SET status='cancelled', version=version+1 WHERE id=$1 AND status NOT IN ('cancelled','completed') RETURNING version", [id]);
  if (!row) throw conflict('This interview has already ended.');
  iv.version = row.version;
  if (!iv.booking_from) {
    await calendarMail(db, iv, iv.candidate_email, true);
    await calendarMail(db, iv, iv.interviewer_email, true);
  }
  await completeTasksFor(db, ctx, { interviewId: id, categories: ['scheduling_conflict','reminder_followup','sms_followup','failed_invitation'], note: 'Interview cancelled' });
  await emitEvent(db, ctx.tenantId, { aggregateType: 'interview', aggregateId: id, eventName: 'interview.cancelled', payload: { interview_id: id, reason: reason || null } });
  await audit(db, ctx, {
    entityType: 'interview', entityId: id, action: 'cancelled', summary: `Cancelled ${iv.candidate_name}'s ${MODE_LABEL[iv.interview_mode]}${reason ? `: ${reason}` : ''}`,
    refs: { candidate_id: iv.candidate_id, job_id: iv.job_id, interview_id: id }
  });
  return { ok: true };
}

export async function resendInvite(db, ctx, id, input = {}) {
  if (!can(ctx, ROLES.HIRING)) throw forbidden();
  const { rotate } = parse(z.object({ rotate: z.boolean().optional() }), input);
  const iv = await loadInterview(db, id);
  if (['completed', 'cancelled'].includes(iv.status)) throw conflict(`This interview is already ${iv.status}.`);
  const joinUrl = await inviteLink(db, ctx.tenantId, id, iv.candidate_id, { rotate });
  const deliveries = await sendInvite(db, ctx, iv, joinUrl);
  await completeTasksFor(db, ctx, { interviewId: id, categories: ['failed_invitation'], note: 'Invitation re-sent' });
  await audit(db, ctx, {
    entityType: 'comms', entityId: iv.candidate_id, action: 'sent', summary: `Re-sent ${MODE_LABEL[iv.interview_mode]} invitation to ${iv.candidate_name} (${deliveries.length} channel(s))`,
    refs: { candidate_id: iv.candidate_id, interview_id: id }
  });
  return { joinUrl, channels: deliveries.map((x) => x.channel) };
}

/**
 * Marks an interview completed (idempotent): records duration, debits one credit,
 * publishes interview.completed and queues the AI report + scoreboard refresh.
 */
export async function completeInterview(db, ctx, id, endedByRole = 'host') {
  const done = await db.one(
    `UPDATE interviews SET status = 'completed', actual_started_at = COALESCE(actual_started_at, scheduled_start_at),
       actual_ended_at = NOW(), ended_by_role = $2,
       duration_seconds = GREATEST(0, EXTRACT(EPOCH FROM NOW() - COALESCE(actual_started_at, scheduled_start_at)))::int
     WHERE id = $1 AND status NOT IN ('completed','cancelled') RETURNING *`,
    [id, endedByRole]
  );
  if (!done) return false;
  await completedCall(db, done);
  await db.query(`UPDATE interview_participants SET left_at = COALESCE(left_at, NOW()) WHERE interview_id = $1 AND joined_at IS NOT NULL`, [id]);
  const charged = await db.val(`SELECT 1 FROM credit_ledger WHERE reference_type = 'interview' AND reference_id = $1`, [id]);
  if (!charged) {
    await db.query(
      `INSERT INTO credit_ledger (tenant_id, credit_type, delta_credits, reason, reference_type, reference_id) VALUES ($1,$2,-1,$3,'interview',$4)`,
      [done.tenant_id, done.interview_mode, `${MODE_LABEL[done.interview_mode]} interview completed`, id]
    );
  }
  await emitEvent(db, done.tenant_id, {
    aggregateType: 'interview', aggregateId: id, eventName: 'interview.completed',
    payload: { interview_id: id, candidate_id: done.candidate_id, job_id: done.job_id, mode: done.interview_mode, duration_seconds: done.duration_seconds, report_url: `${config.baseUrl}/#/reports/${id}` }
  });
  await enqueueJob(db, { tenantId: done.tenant_id, jobType: 'generate_ai_report', payload: { interviewId: id }, priority: 4, idempotencyKey: `report:${id}` });
  await enqueueJob(db, { tenantId: done.tenant_id, jobType: 'refresh_job_scoreboard', payload: { jobId: done.job_id }, priority: 6 });
  return true;
}

// Fetch the reviewer's own submission and its ratings in a single snapshot.
// Keep PostgreSQL's microsecond precision for optimistic concurrency checks.
export async function scorecardForm(db, ctx, interviewId) {
  const iv = await loadInterview(db, interviewId);
  if (ctx.kind !== 'staff' || !canAccessInterview(ctx, iv)) throw forbidden();
  const skills = await db.val('SELECT must_have_skills FROM jobs WHERE id=$1', [iv.job_id]);
  const mine = await db.one(
    `SELECT overall_score AS score, initcap(recommendation) AS verdict, strengths,
       coalesce(areas_to_develop,'') AS gaps, copilot_assisted AS "copilotAssisted",
       coalesce(copilot_prompt_text,'') AS "copilotPrompt", extract(epoch FROM submitted_at)::text AS version,
       coalesce((SELECT json_agg(json_build_object('name',c.criterion_name,'category',c.category,
         'score',c.rating_score,'evidence',coalesce(c.evidence_note,'')) ORDER BY c.criterion_name)
         FROM scorecard_criteria_ratings c WHERE c.scorecard_id=s.id),'[]') AS criteria
     FROM scorecards s WHERE interview_id=$1 AND reviewer_user_id=$2`, [interviewId, ctx.userId]);
  return { skills: skills || [], mine: mine || null };
}

const Rating = z.object({
  name: z.string().trim().min(1).max(120),
  category: z.enum(['technical', 'communication', 'problem_solving', 'behavioral', 'role_fit']),
  score: z.union([z.number(), z.string().trim().regex(/^\d+(\.\d{1,2})?$/).transform(Number)])
    .pipe(z.number().min(0).max(100).multipleOf(0.01)),
  evidence: z.string().trim().max(2000).optional()
});

const ScorecardInput = z.object({
  version: z.string().max(40).nullable().optional(),
  notesRevision: z.number().int().nonnegative().optional().default(0),
  score: z.coerce.number().int().min(0).max(100),
  verdict: z.enum(['Advance', 'Hold', 'Decline']),
  strengths: z.string().trim().min(3, 'Add at least one strength or piece of evidence').max(5000),
  gaps: z.string().trim().max(5000).optional().default(''),
  criteria: z.array(Rating).max(30).refine(rows =>
    new Set(rows.map(c => c.name.toLowerCase().replace(/\s+/g, ' '))).size === rows.length,
    'Rate each skill only once.').optional(),
  copilotAssisted: z.boolean().optional().default(false),
  copilotPrompt: z.string().max(2000).optional()
});

export async function submitScorecard(db, ctx, interviewId, input) {
  if (ctx.kind !== 'staff') throw forbidden('Only interviewers and the hiring team can submit scorecards.');
  const d = parse(ScorecardInput, input);
  await lockInterview(db, interviewId);
  const iv = await loadInterview(db, interviewId);
  if (!canAccessInterview(ctx, iv)) throw forbidden('Only the assigned interviewer or the hiring team can score this interview.');
  if (d.version !== undefined) {
    const current = await db.val(`SELECT extract(epoch FROM submitted_at)::text FROM scorecards
      WHERE interview_id=$1 AND reviewer_user_id=$2`, [interviewId, ctx.userId]);
    if ((current ?? null) !== d.version) throw conflict('Your scorecard changed in another tab. Copy your edits and reload to review the latest version.');
  }
  if (iv.status === 'cancelled') throw conflict('This interview was cancelled.');
  if (iv.status !== 'completed') await completeInterview(db, ctx, interviewId, 'host');
  const notesRevision = await db.val('SELECT revision FROM interviewer_notes WHERE interview_id=$1 AND reviewer_id=$2 FOR UPDATE', [interviewId, ctx.userId]);
  if (notesRevision && notesRevision !== d.notesRevision) throw conflict('Review the latest private notes before submitting.');
  if (notesRevision) await db.query('DELETE FROM interviewer_notes WHERE interview_id=$1 AND reviewer_id=$2', [interviewId, ctx.userId]);

  const sc = await db.one(
    `INSERT INTO scorecards (tenant_id, interview_id, application_id, job_id, candidate_id, reviewer_user_id, overall_score, recommendation,
       strengths, areas_to_develop, copilot_assisted, copilot_prompt_text, human_reviewed_by, human_reviewed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$6,NOW())
     ON CONFLICT (interview_id, reviewer_user_id) DO UPDATE SET overall_score = EXCLUDED.overall_score, recommendation = EXCLUDED.recommendation,
       strengths = EXCLUDED.strengths, areas_to_develop = EXCLUDED.areas_to_develop, copilot_assisted = EXCLUDED.copilot_assisted,
       copilot_prompt_text = EXCLUDED.copilot_prompt_text, submitted_at = clock_timestamp()
     RETURNING id, (xmax = 0) AS inserted`,
    [ctx.tenantId, interviewId, iv.application_id, iv.job_id, iv.candidate_id, ctx.userId, d.score, VERDICT[d.verdict],
      d.strengths, d.gaps || null, d.copilotAssisted, d.copilotPrompt || null]
  );
  // Older API callers can omit criteria to keep them. An empty list clears them.
  if (d.criteria !== undefined) {
    await db.query('DELETE FROM scorecard_criteria_ratings WHERE scorecard_id = $1', [sc.id]);
    for (const c of d.criteria) {
      await db.query(
        `INSERT INTO scorecard_criteria_ratings (tenant_id, scorecard_id, criterion_name, category, rating_score, evidence_note) VALUES ($1,$2,$3,$4,$5,$6)`,
        [ctx.tenantId, sc.id, c.name, c.category, c.score, c.evidence || null]
      );
    }
  }
  await db.query(`UPDATE applications SET stage = 'reviewed' WHERE id = $1 AND stage IN ('applied','shortlisted','screening','interview')`, [iv.application_id]);
  await completeTasksFor(db, ctx, { interviewId, categories: ['overdue_feedback'], note: 'Scorecard submitted' });

  // External experts are paid per completed, scored interview.
  if (ctx.role === 'external_expert' && sc.inserted) {
    const exp = await db.one('SELECT id, payout_rate_inr FROM expert_profiles WHERE user_id = $1', [ctx.userId]);
    if (exp) {
      const tds = Math.round(exp.payout_rate_inr * 0.1 * 100) / 100;
      // Each interview generates a stable reference even when two scorecards commit concurrently.
      await db.query(
        `INSERT INTO expert_payouts (expert_id, interview_id, invoice_number, amount_inr, tds_inr, net_payable_inr, description)
         VALUES ($1,$2,$3,$4,$5,$6,(SELECT title || ' panel' FROM jobs WHERE id = $7))
         ON CONFLICT (invoice_number) DO NOTHING`,
        [exp.id, interviewId, `INV-${interviewId}`, exp.payout_rate_inr, tds, exp.payout_rate_inr - tds, iv.job_id]
      );
    }
  }
  await enqueueJob(db, { tenantId: ctx.tenantId, jobType: 'refresh_job_scoreboard', payload: { jobId: iv.job_id }, priority: 6 });
  await emitEvent(db, ctx.tenantId, {
    aggregateType: 'scorecard', aggregateId: sc.id, eventName: 'scorecard.submitted',
    payload: { scorecard_id: sc.id, interview_id: interviewId, candidate_id: iv.candidate_id, job_id: iv.job_id, overall_score: d.score, recommendation: VERDICT[d.verdict], report_url: `${config.baseUrl}/#/reports/${interviewId}` }
  });
  const recruiter = await db.one('SELECT u.id, u.email FROM jobs j JOIN users u ON u.id = j.created_by WHERE j.id = $1', [iv.job_id]);
  await notifyEvent(db, ctx.tenantId, 'scorecard_ready', {
    users: [recruiter && recruiter.id !== ctx.userId ? recruiter : { id: null }],
    vars: { subject: `Scorecard ready: ${iv.candidate_name} · ${iv.job_title}`, detail: `${ctx.name} scored ${iv.candidate_name} ${d.score}/100 (${d.verdict}).`, candidate_name: iv.candidate_name, job_title: iv.job_title },
    entityType: 'report', entityId: interviewId
  });
  await audit(db, ctx, {
    entityType: 'report', entityId: interviewId, action: 'scorecard_submitted',
    summary: `Submitted post-interview feedback for ${iv.candidate_name} (${d.score}/100 · ${d.verdict})${d.copilotAssisted ? ' with Copilot assist' : ''}`,
    refs: { candidate_id: iv.candidate_id, job_id: iv.job_id, interview_id: interviewId }
  });
  return { scorecardId: sc.id };
}

/**
 * Question kit for an interview: its round's questions, or, when the round has none of its own
 * (e.g. a human follow-up round), every question on the job, as the prototype shows them. Params: $1 job, $2 round.
 */
export const KIT_SCOPE = `($2::uuid IS NULL OR round_id = $2 OR NOT EXISTS (SELECT 1 FROM job_round_questions k WHERE k.round_id = $2))`;

export async function draftFeedback(db, ctx, interviewId, input = {}) {
  const { note } = parse(z.object({ note: z.string().max(2000).optional() }), input);
  const iv = await loadInterview(db, interviewId);
  if (ctx.kind !== 'staff' || !canAccessInterview(ctx, iv)) throw forbidden();
  const questions = await db.many(`SELECT question_text, sample_answer FROM job_round_questions WHERE job_id = $1 AND ${KIT_SCOPE} ORDER BY question_order, created_at`, [iv.job_id, iv.round_id]);
  const transcript = await db.many('SELECT speaker_role, speaker_name, transcript_text FROM interview_transcript_segments WHERE interview_id = $1 ORDER BY sequence_no', [interviewId]);
  const bookmarks = await db.many('SELECT note FROM interview_bookmarks WHERE interview_id = $1 ORDER BY created_at', [interviewId]);
  return aiDraftFeedback({
    candidateName: iv.candidate_name, jobTitle: iv.job_title, mode: MODE_LABEL[iv.interview_mode], questions, transcript, bookmarks, note,
    db, tenantId: ctx.tenantId, interviewId
  });
}
