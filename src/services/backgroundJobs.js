import { z } from 'zod';
import { parse, notFound, forbidden, conflict, badRequest, ROLE_LABEL } from '../lib/util.js';
import { audit } from './events.js';

/*
 * Failed background jobs console (platform admins). The worker retries a job
 * with backoff and, after max_attempts, marks it dead_letter and copies it to
 * job_dead_letters. From here a platform admin can replay it (the original job
 * row goes back to the queue with fresh attempts), dismiss it with a note, or
 * hurry a job that is waiting to retry.
 */

export const JOB_LABEL = {
  process_sms_reply: 'Process SMS reply',
  parse_jd_file: 'Parse JD file',
  generate_ai_questions: 'Generate AI questions',
  bulk_csv_import: 'CSV import',
  send_notification: 'Send notification',
  interview_reminder_1h: '1-hour interview reminder',
  ingest_videosdk_media: 'Ingest recording',
  generate_ai_report: 'Generate AI report',
  refresh_job_scoreboard: 'Refresh job scoreboard',
  index_rag_embedding: 'Index Copilot embedding',
  deliver_ats_webhook: 'Deliver ATS webhook',
  dpdp_retention_sweep: 'DPDP retention sweep'
};

const platformOnly = (ctx) => { if (ctx.role !== 'platform_admin' || !ctx.isSuperadmin) throw forbidden(); };
const firstLine = (s) => String(s || '').split('\n')[0].replace(/^Error: /, '').slice(0, 300);
const PLATFORM_CTX = (ctx) => ({ ...ctx, roleLabel: ROLE_LABEL.platform_admin });

/** What a job was about, in words, without personal data (ids only live in the payload). */
async function describe(db, type, payload) {
  if (type === 'send_notification' && payload.deliveryId) {
    const d = await db.one('SELECT channel, trigger_event, status FROM notification_deliveries WHERE id = $1', [payload.deliveryId]);
    return d ? `${d.channel} · ${d.trigger_event.replace(/_/g, ' ')} (delivery ${d.status})` : 'delivery no longer exists';
  }
  if (payload.interviewId) {
    const i = await db.one('SELECT j.title, i.interview_mode FROM interviews i JOIN jobs j ON j.id = i.job_id WHERE i.id = $1', [payload.interviewId]);
    return i ? `Interview for ${i.title}` : 'interview no longer exists';
  }
  if (payload.jobId) {
    const j = await db.one('SELECT title FROM jobs WHERE id = $1', [payload.jobId]);
    return j ? `Job: ${j.title}` : 'job no longer exists';
  }
  return '';
}

export async function jobsOverview(db, ctx) {
  platformOnly(ctx);
  const counts = await db.one(
    `SELECT COUNT(*) FILTER (WHERE status = 'queued')::int AS queued,
            COUNT(*) FILTER (WHERE status = 'running')::int AS running,
            COUNT(*) FILTER (WHERE status = 'retrying')::int AS retrying,
            COUNT(*) FILTER (WHERE status = 'completed' AND completed_at > NOW() - INTERVAL '24 hours')::int AS completed_24h,
            EXTRACT(EPOCH FROM NOW() - MIN(run_after) FILTER (WHERE status = 'queued' AND run_after <= NOW()))::int AS oldest_queued_sec
     FROM background_jobs`
  );
  const failedOpen = await db.val('SELECT COUNT(*)::int FROM job_dead_letters WHERE replayed_at IS NULL AND dismissed_at IS NULL');
  const byType = await db.many(
    `SELECT job_type,
            COUNT(*) FILTER (WHERE status = 'completed' AND completed_at > NOW() - INTERVAL '24 hours')::int AS completed,
            COUNT(*) FILTER (WHERE status IN ('queued', 'running'))::int AS pending,
            COUNT(*) FILTER (WHERE status = 'retrying')::int AS retrying,
            (SELECT COUNT(*) FROM job_dead_letters d WHERE d.job_type = b.job_type AND d.replayed_at IS NULL AND d.dismissed_at IS NULL)::int AS failed
     FROM background_jobs b GROUP BY job_type ORDER BY job_type`
  );
  const retrying = await db.many(
    `SELECT b.id, b.job_type, b.tenant_id, o.name AS org, b.attempts, b.max_attempts, b.run_after, b.last_error, b.payload_json
     FROM background_jobs b LEFT JOIN organizations o ON o.id = b.tenant_id
     WHERE b.status = 'retrying' ORDER BY b.run_after LIMIT 50`
  );
  return {
    counts: { ...counts, failed: failedOpen },
    byType: byType.filter((t) => t.completed + t.pending + t.retrying + t.failed > 0).map((t) => ({ type: t.job_type, label: JOB_LABEL[t.job_type] || t.job_type, ...t, job_type: undefined })),
    retrying: await Promise.all(retrying.map(async (j) => ({
      id: j.id, type: j.job_type, label: JOB_LABEL[j.job_type] || j.job_type, org: j.org || 'Platform', attempts: j.attempts, maxAttempts: j.max_attempts,
      nextRunAt: j.run_after, error: firstLine(j.last_error), about: await describe(db, j.job_type, j.payload_json || {})
    })))
  };
}

const ListQuery = z.object({
  status: z.enum(['open', 'replayed', 'dismissed', 'all']).default('open'),
  type: z.string().max(60).optional()
});

export async function listFailedJobs(db, ctx, query) {
  platformOnly(ctx);
  const q = parse(ListQuery, query);
  const rows = await db.many(
    `SELECT d.*, o.name AS org, b.status AS job_status, b.attempts, b.max_attempts,
            ru.full_name AS replayed_by_name, du.full_name AS dismissed_by_name
     FROM job_dead_letters d
     LEFT JOIN organizations o ON o.id = d.tenant_id
     LEFT JOIN background_jobs b ON b.id = d.original_job_id
     LEFT JOIN users ru ON ru.id = d.replayed_by
     LEFT JOIN users du ON du.id = d.dismissed_by
     WHERE ($1 = 'all'
            OR ($1 = 'open' AND d.replayed_at IS NULL AND d.dismissed_at IS NULL)
            OR ($1 = 'replayed' AND d.replayed_at IS NOT NULL)
            OR ($1 = 'dismissed' AND d.dismissed_at IS NOT NULL))
       AND ($2::text IS NULL OR d.job_type = $2)
     ORDER BY d.failed_at DESC LIMIT 200`,
    [q.status, q.type || null]
  );
  return Promise.all(rows.map(async (d) => ({
    id: d.id, jobId: d.original_job_id, type: d.job_type, label: JOB_LABEL[d.job_type] || d.job_type, org: d.org || 'Platform',
    error: firstLine(d.error_stack), errorStack: d.error_stack, payload: d.payload_json, failedAt: d.failed_at,
    attempts: d.attempts, maxAttempts: d.max_attempts, jobStatus: d.job_status || 'deleted',
    state: d.replayed_at ? 'replayed' : d.dismissed_at ? 'dismissed' : 'open',
    replayedAt: d.replayed_at, replayedBy: d.replayed_by_name, dismissedAt: d.dismissed_at, dismissedBy: d.dismissed_by_name, note: d.resolution_note,
    about: await describe(db, d.job_type, d.payload_json || {})
  })));
}

const IdsInput = z.object({ ids: z.array(z.string().uuid()).min(1).max(100) });

/** Puts dead-lettered jobs back on the queue. Each id is a job_dead_letters row. */
export async function replayFailedJobs(db, ctx, input) {
  platformOnly(ctx);
  const { ids } = parse(IdsInput, input);
  const rows = await db.many('SELECT * FROM job_dead_letters WHERE id = ANY($1::uuid[]) ORDER BY failed_at FOR UPDATE', [[...new Set(ids)]]);
  if (!rows.length) throw notFound('Failed job');
  const results = [];
  for (const d of rows) {
    if (d.replayed_at || d.dismissed_at) { results.push({ id: d.id, ok: false, reason: d.replayed_at ? 'already replayed' : 'dismissed' }); continue; }
    // A notification that failed is marked failed, and the sender skips anything not queued.
    if (d.job_type === 'send_notification' && d.payload_json?.deliveryId) {
      await db.query(`UPDATE notification_deliveries SET status = 'queued', error_detail = NULL WHERE id = $1 AND status = 'failed'`, [d.payload_json.deliveryId]);
    }
    const reset = await db.query(
      `UPDATE background_jobs SET status = 'queued', attempts = 0, run_after = NOW(), locked_by = NULL, locked_at = NULL, last_error = NULL, completed_at = NULL
       WHERE id = $1 AND status = 'dead_letter'`,
      [d.original_job_id]
    );
    let jobId = d.original_job_id;
    if (!reset.rowCount) {
      // The original row is gone or was already re-run: queue a copy.
      jobId = await db.val(
        `INSERT INTO background_jobs (tenant_id, job_type, payload_json, priority) VALUES ($1, $2, $3, 3) RETURNING id`,
        [d.tenant_id, d.job_type, JSON.stringify(d.payload_json)]
      );
    }
    await db.query('UPDATE job_dead_letters SET replayed_at = NOW(), replayed_by = $2 WHERE id = $1', [d.id, ctx.userId || null]);
    await audit(db, PLATFORM_CTX(ctx), {
      tenantId: d.tenant_id, entityType: 'background_job', entityId: jobId, action: 'job_replayed',
      summary: `Replayed failed background job: ${JOB_LABEL[d.job_type] || d.job_type}`
    });
    results.push({ id: d.id, ok: true, jobId });
  }
  const replayed = results.filter((r) => r.ok).length;
  if (!replayed) throw conflict(rows.length === 1 ? `That job was ${results[0].reason}.` : 'None of those jobs can be replayed.');
  return { replayed, skipped: results.length - replayed, results };
}

const DismissInput = IdsInput.extend({ note: z.string().trim().max(500).optional() });

/** Acknowledges failures that should not run again (e.g. a deleted record). */
export async function dismissFailedJobs(db, ctx, input) {
  platformOnly(ctx);
  const { ids, note } = parse(DismissInput, input);
  const r = await db.many(
    `UPDATE job_dead_letters SET dismissed_at = NOW(), dismissed_by = $2, resolution_note = $3
     WHERE id = ANY($1::uuid[]) AND replayed_at IS NULL AND dismissed_at IS NULL RETURNING id, tenant_id, job_type`,
    [[...new Set(ids)], ctx.userId || null, note || null]
  );
  if (!r.length) throw conflict('Those jobs were already replayed or dismissed.');
  for (const d of r) {
    await audit(db, PLATFORM_CTX(ctx), {
      tenantId: d.tenant_id, entityType: 'background_job', entityId: d.id, action: 'job_dismissed',
      summary: `Dismissed failed background job: ${JOB_LABEL[d.job_type] || d.job_type}${note ? ` (${note})` : ''}`
    });
  }
  return { dismissed: r.length };
}

/** Runs a job that is waiting to retry on the next worker tick. */
export async function runJobNow(db, ctx, id) {
  platformOnly(ctx);
  const r = await db.one(`UPDATE background_jobs SET run_after = NOW() WHERE id = $1 AND status = 'retrying' RETURNING id, job_type`, [id]);
  if (!r) {
    const exists = await db.val('SELECT status FROM background_jobs WHERE id = $1', [id]);
    if (!exists) throw notFound('Job');
    throw badRequest(`Only a job waiting to retry can be run now (this one is ${exists.replace('_', ' ')}).`);
  }
  return { ok: true };
}
