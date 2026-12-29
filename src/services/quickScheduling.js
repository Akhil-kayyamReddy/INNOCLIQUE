import { z } from 'zod';
import { parse, forbidden, conflict, notFound, MODE_LABEL, localParts, sha256 } from '../lib/util.js';
import { can, ROLES } from '../auth.js';
import { matchSlots, preferences } from './scheduling.js';
import { scheduleInterview } from './interviews.js';

const filters = z.object({
  jobId: z.string().uuid().optional(),
  q: z.string().trim().max(150).default(''),
  view: z.enum(['shortlist','form','job']).default('shortlist')
});
const booking = z.object({
  applicationId: z.string().uuid(),
  version: z.string().length(64)
}).strict();

function tomorrow(timezone) {
  const day = new Date(localParts(new Date(), timezone).date + 'T00:00:00Z');
  day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10);
}

// A row represents an application, not a candidate's most recently edited job.
// The full form also supports manually selecting an earlier round or a retake.
async function choices(db, ctx, {jobId, q = '', view, applicationId}) {
  const {enabled, timezone} = await preferences(db, ctx);
  const date = tomorrow(timezone);
  const rows = await db.many(
    `SELECT a.id, a.job_id, a.candidate_id, a.stage, a.updated_at::text AS revision,
       c.full_name, c.email, c.updated_at::text AS profile_revision, j.title AS job_title,
       r.id AS round_id, r.title AS round_title, r.interview_mode, r.duration_minutes,
       r.interviewer_pool, r.kit_status
     FROM applications a
     JOIN candidates c ON c.id=a.candidate_id
     JOIN jobs j ON j.id=a.job_id
     LEFT JOIN job_rounds current_round ON current_round.id=a.current_round_id
     LEFT JOIN LATERAL (
       SELECT jr.* FROM job_rounds jr WHERE jr.job_id=j.id
         AND jr.round_order >= coalesce(current_round.round_order, 0)
         AND jr.round_order > coalesce((
           SELECT max(done.round_order) FROM interviews i JOIN job_rounds done ON done.id=i.round_id
           WHERE i.application_id=a.id AND i.status='completed'
         ), -1)
       ORDER BY jr.round_order, jr.id LIMIT 1
     ) r ON TRUE
     WHERE a.tenant_id=$1 AND c.deleted_at IS NULL AND c.erased_at IS NULL
       AND j.deleted_at IS NULL AND j.status='open' AND a.stage NOT IN ('hired','rejected','withdrawn','offer')
       AND ($2::uuid IS NULL OR j.id=$2) AND ($3::uuid IS NULL OR a.id=$3)
       AND ($4::text='' OR strpos(lower(c.full_name || ' ' || c.email::text || ' ' || j.title), lower($4))>0)
       AND NOT EXISTS (SELECT 1 FROM erasure_requests e WHERE e.candidate_id=c.id AND e.status IN ('pending','processing','retry'))
       AND NOT EXISTS (SELECT 1 FROM interviews i WHERE i.application_id=a.id
         AND i.status IN ('invited','scheduled','reschedule_requested','in_progress'))
       ${view === 'form' ? '' : 'AND r.id IS NOT NULL'}
     ORDER BY (a.stage='shortlisted') DESC, a.updated_at DESC, a.id
     ${view === 'shortlist' ? 'LIMIT 4' : ''}`,
    [ctx.tenantId, jobId || null, applicationId || null, q]);
  return rows.map(row => {
    const human = row.interview_mode === 'human_video';
    const manual = human && !enabled;
    return {
      applicationId: row.id, jobId: row.job_id, jobTitle: row.job_title,
      candidateId: row.candidate_id, name: row.full_name, email: row.email,
      roundId: row.round_id, round: row.round_title, mode: MODE_LABEL[row.interview_mode],
      duration: row.duration_minutes, date, timezone, time: human ? null : '11:30',
      underReview: ['expert_requested','in_review'].includes(row.kit_status),
      manual, version: sha256(JSON.stringify([row, date, timezone, enabled]))
    };
  });
}

export async function scheduleOptions(db, ctx, query) {
  if (!can(ctx, ROLES.HIRING)) throw forbidden();
  const options = parse(filters, query);
  if (options.view === 'job' && !options.jobId) throw notFound('Job');
  return choices(db, ctx, options);
}

export async function quickSchedule(db, ctx, input) {
  if (!can(ctx, ROLES.HIRING)) throw forbidden();
  const {applicationId, version} = parse(booking, input);
  // Re-read eligibility after waiting on concurrent edits or a second click.
  const found = await db.val(`SELECT a.id FROM applications a JOIN candidates c ON c.id=a.candidate_id
    JOIN jobs j ON j.id=a.job_id WHERE a.id=$1 AND a.tenant_id=$2 FOR UPDATE OF c,a FOR SHARE OF j`,
    [applicationId, ctx.tenantId]);
  if (!found) throw notFound('Application');
  const [plan] = await choices(db, ctx, {applicationId});
  if (!plan || version !== plan.version) throw conflict('This application or its schedule changed. Refresh to review the current round.');
  if (plan.manual) throw conflict('Use Customize to review this round and choose an interviewer.');
  const {candidateId, jobId, roundId, date, timezone, time, duration} = plan;
  const request = {applicationId, candidateId, jobId, roundId, date, timezone, time};
  if (!time) {
    const {slots} = await matchSlots(db, ctx, {candidateId, roundId, date, duration}, {zone:timezone});
    if (!slots.length) throw conflict('No opening in the next seven days. Use Customize to select another week.');
    const slot = slots[0];
    Object.assign(request, {date:slot.date, time:slot.time, interviewerUserId:slot.interviewerUserId, matchedSlot:true});
  }
  return scheduleInterview(db, ctx, request);
}
