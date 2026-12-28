// Background worker. Run as its own process (`npm run worker`) in production,
// or inline inside the web process (WORKER_INLINE=true, the dev default).
//
//  - background_jobs: claimed with FOR UPDATE SKIP LOCKED, retried with
//    exponential backoff, moved to job_dead_letters after max_attempts.
//  - outbox_events: published to ATS webhooks (signed, retried, dead-lettered).
//  - sweeps: overdue interviewer feedback, stale job locks, daily DPDP retention.
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { withSystem, withTx, closePools } from './db.js';
import { config } from './config.js';
import { MODE_LABEL } from './lib/util.js';
import { pollFeedback } from './services/emailFeedback.js';
import { dispatchQueuedDelivery, notifyEvent } from './services/notify.js';
import { refreshJobScoreboard } from './services/scoreboard.js';
import { KIT_SCOPE } from './services/interviews.js';
import { generateInterviewReport } from './services/ai.js';
import { audit, createAlert, enqueueJob, emitEvent } from './services/events.js';
import { attemptDelivery, fanOut } from './services/webhooks.js';
import { createTask } from './services/queue.js';
import { cleanupErasure } from './services/privacy.js';
import { processCalls, queueCall } from './services/ivr.js';
import { processReply } from './services/sms.js';
import { deleteObject } from './services/storage.js';

const WORKER_ID = `${os.hostname()}:${process.pid}`;
const FEEDBACK_OVERDUE_MIN = Number(process.env.FEEDBACK_OVERDUE_MINUTES || 120);
const SYSTEM = { name: 'Senoryx Automation', roleLabel: 'Automation', source: 'background_job' };
const log = (...a) => { if (!config.isTest) console.log('[worker]', ...a); };

/* ------------------------------------------------------------------ job handlers */
const handlers = {
  process_sms_reply: processReply,
  async send_notification(db, { deliveryId }) {
    await dispatchQueuedDelivery(db, deliveryId);
  },

  async interview_reminder_1h(db, { interviewId, startAt }) {
    const { loadInterview, inviteLink, sendInvite, fmtStart } = await import('./services/interviews.js');
    const iv = await loadInterview(db, interviewId).catch(() => null);
    if (!iv || iv.status !== 'scheduled' || new Date(iv.scheduled_start_at).toISOString() !== startAt) return 'skipped (interview changed)';
    const joinUrl = await inviteLink(db, iv.tenant_id, iv.id, iv.candidate_id);
    await sendInvite(db, { tenantId: iv.tenant_id }, iv, joinUrl, 'reminder_1h');
    await queueCall(db, iv);
    if (iv.interviewer_user_id) {
      await createAlert(db, iv.tenant_id, {
        recipientUserId: iv.interviewer_user_id, title: 'Interview in 1 hour',
        detail: `${iv.candidate_name} · ${iv.job_title} · ${fmtStart(iv.scheduled_start_at, iv.timezone)}`, entityType: 'interview', entityId: iv.id
      });
    }
  },

  async generate_ai_report(db, { interviewId }) {
    const iv = await db.one(
      `SELECT i.*, c.full_name AS candidate_name, j.title AS job_title FROM interviews i
       JOIN candidates c ON c.id = i.candidate_id JOIN jobs j ON j.id = i.job_id
       WHERE i.id=$1 AND i.status='completed' AND c.erased_at IS NULL AND c.deleted_at IS NULL FOR SHARE OF c`,
      [interviewId]
    );
    if (!iv) return 'skipped (missing)';
    const questions = await db.many(`SELECT question_text, sample_answer FROM job_round_questions WHERE job_id = $1 AND ${KIT_SCOPE} ORDER BY question_order, created_at`, [iv.job_id, iv.round_id]);
    const transcript = await db.many('SELECT speaker_role, speaker_name, transcript_text FROM interview_transcript_segments WHERE interview_id = $1 ORDER BY sequence_no', [interviewId]);
    const skills = (await db.many(`SELECT s.canonical_name FROM entity_skill_links l JOIN skills_taxonomy s ON s.id = l.skill_id WHERE l.entity_type = 'job' AND l.entity_id = $1`, [iv.job_id])).map((s) => s.canonical_name);
    const spoof = await db.one('SELECT liveness_score, is_spoof_detected, flag_reason, raw_signal_json FROM anti_spoof_events WHERE interview_id = $1 ORDER BY captured_at DESC LIMIT 1', [interviewId]);
    const r = await generateInterviewReport({ answeredCount: iv.ai_agent_state_json?.answeredCount, jobTitle: iv.job_title, candidateName: iv.candidate_name, skills, questions, transcript, db, tenantId: iv.tenant_id, interviewId });
    const spoofSummary = spoof
      ? spoof.is_spoof_detected ? `Flagged: ${spoof.flag_reason || 'possible spoofing'}` : `Liveness ${Math.round(spoof.liveness_score)}%, no flags${spoof.raw_signal_json?.simulated ? ' (simulated signal)' : ''}`
      : 'No liveness signal captured';
    await db.query(
      `INSERT INTO ai_interview_reports (tenant_id, interview_id, model_name, overall_ai_score, skill_scores_json, performance_json, summary_text, strengths_json, weaknesses_json, recommended_actions, anti_spoof_summary)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (interview_id) DO UPDATE SET model_name = EXCLUDED.model_name, overall_ai_score = EXCLUDED.overall_ai_score, skill_scores_json = EXCLUDED.skill_scores_json,
         performance_json = EXCLUDED.performance_json, summary_text = EXCLUDED.summary_text, strengths_json = EXCLUDED.strengths_json, weaknesses_json = EXCLUDED.weaknesses_json,
         recommended_actions = EXCLUDED.recommended_actions, anti_spoof_summary = EXCLUDED.anti_spoof_summary, generated_at = NOW()`,
      [iv.tenant_id, interviewId, r.engine === 'claude' ? config.ai.model : 'innoclique-rules-v1', r.overallScore, JSON.stringify(r.skillScores || {}),
        JSON.stringify({ answers: transcript.filter((t) => t.speaker_role === 'candidate').length, questions: questions.length, engine: r.engine }),
        r.summary, JSON.stringify(r.strengths || []), JSON.stringify(r.weaknesses || []), JSON.stringify(r.actions || []), spoofSummary]
    );
    await emitEvent(db,iv.tenant_id,{
      aggregateType:'interview',aggregateId:interviewId,eventName:'report.ready',
      payload:{interview_id:interviewId,candidate_id:iv.candidate_id,job_id:iv.job_id,
        report_url:`${config.baseUrl}/#/reports/${interviewId}`,
        report_api_url:`${config.baseUrl}/api/v1/ats/reports/${interviewId}`}
    });
    await refreshJobScoreboard(db, iv.tenant_id, iv.job_id);
    if (iv.interview_mode !== 'human_video') {
      await db.query(`UPDATE applications SET stage = 'reviewed' WHERE id = $1 AND stage IN ('applied','shortlisted','screening','interview')`, [iv.application_id]);
      await createAlert(db, iv.tenant_id, {
        title: `AI report ready: ${iv.candidate_name}`, detail: `${MODE_LABEL[iv.interview_mode]} · ${iv.job_title} · AI score ${r.overallScore}/100 (${r.engine === 'claude' ? 'Claude' : 'rules engine'})`,
        entityType: 'report', entityId: interviewId
      });
    }
    await audit(db, SYSTEM, {
      tenantId: iv.tenant_id, entityType: 'report', entityId: interviewId, action: 'ai_report_generated',
      summary: `Generated AI interview report for ${iv.candidate_name} (${r.overallScore}/100, ${r.engine === 'claude' ? 'Claude' : 'rules engine'})`,
      refs: { candidate_id: iv.candidate_id, job_id: iv.job_id, interview_id: interviewId }
    });
  },

  async refresh_job_scoreboard(db, { jobId }, job) {
    await refreshJobScoreboard(db, job.tenant_id, jobId);
  },

  async deliver_ats_webhook(db, { deliveryId,replay=0,attempt }, job) {
    const r = await attemptDelivery(db, deliveryId,{replay,attempt});
    if (r.skipped || r.ok) return r.ok ? 'delivered' : 'skipped';
    const d = await db.one('SELECT status, next_retry_at, attempt_count, event_type FROM ats_webhook_deliveries WHERE id = $1', [deliveryId]);
    if (d.status === 'retrying') {
      await enqueueJob(db, { tenantId: job.tenant_id, jobType: 'deliver_ats_webhook', payload: { deliveryId,replay,attempt:d.attempt_count }, runAfter: d.next_retry_at, priority: 5, idempotencyKey: `wh:${deliveryId}:${replay}:${d.attempt_count}` });
      return `retry ${d.attempt_count} scheduled (HTTP ${r.status ?? 'error'})`;
    }
    await createAlert(db, job.tenant_id, { severity: 'warning',
      title: d.event_type.startsWith('ai.call.') ? 'AI post-call webhook failed' : 'ATS webhook delivery failed',
      detail:r.blocked?r.excerpt:`Stopped after ${d.attempt_count} attempts (${r.status?'HTTP '+r.status:'network error'}).`,
      entityType:'ats',entityId:deliveryId });
    return 'dead_letter';
  },

  async dpdp_retention_sweep(db) {
    await db.query("DELETE FROM sms_receipts WHERE received_at < now()-interval '30 days'");
    let files = 0;
    const expiredIntros = await db.many("SELECT id,intro_bucket,intro_key FROM expert_profiles WHERE intro_key IS NOT NULL AND intro_expires_at<=NOW() LIMIT 100 FOR UPDATE SKIP LOCKED");
    for (const row of expiredIntros) {
      try { await deleteObject(row.intro_bucket,row.intro_key); }
      catch (err) { log('intro delete failed',row.id,err.message); continue; }
      await db.query(`UPDATE expert_profiles SET intro_key=NULL, intro_bucket=NULL,
        onboarding_step=CASE WHEN approval_status='in_review' THEN 4 ELSE onboarding_step END WHERE id=$1`,[row.id]);
      files++;
    }
    const media = await db.many(`SELECT id, tenant_id, interview_id, s3_bucket, s3_key FROM room_media_assets WHERE deleted_at IS NULL AND retention_until < NOW() LIMIT 500`);
    for (const m of media) {
      try { await deleteObject(m.s3_bucket, m.s3_key); }
      catch (err) { log('media delete failed', m.id, err.message); continue; }
      await db.query('UPDATE room_media_assets SET deleted_at = NOW() WHERE id = $1', [m.id]);
      files++;
    }
    // A cancelled call may never receive an end time. Discard abandoned drafts
    // and drafts from former assignees, even if the call never completed.
    await db.query(`DELETE FROM interviewer_notes n USING interviews i
      WHERE i.id=n.interview_id AND (i.status NOT IN ('in_progress','completed')
        OR i.interviewer_user_id IS DISTINCT FROM n.reviewer_id)`);
    // Transcripts, notes, bookmarks and whiteboard content follow the tenant's retention window.
    const expired = await db.many(
      `SELECT i.id, i.tenant_id, i.candidate_id, i.job_id FROM interviews i JOIN tenant_settings s ON s.tenant_id = i.tenant_id
       WHERE i.actual_ended_at < NOW() - make_interval(days => coalesce(s.transcript_retention_days,s.retention_days))
         AND EXISTS (SELECT 1 FROM interview_transcript_segments t WHERE t.interview_id = i.id
                     UNION ALL SELECT 1 FROM whiteboard_sessions w WHERE w.interview_id = i.id
                     UNION ALL SELECT 1 FROM interview_bookmarks b WHERE b.interview_id = i.id
                     UNION ALL SELECT 1 FROM interviewer_notes n WHERE n.interview_id = i.id
                     UNION ALL SELECT 1 FROM interview_camera_events c WHERE c.interview_id = i.id) LIMIT 500`
    );
    for (const i of expired) {
      await db.query('DELETE FROM interview_bookmarks WHERE interview_id = $1', [i.id]);
      await db.query('DELETE FROM interviewer_notes WHERE interview_id = $1', [i.id]);
      await db.query('DELETE FROM interview_camera_events WHERE interview_id = $1', [i.id]);
      await db.query('DELETE FROM interview_transcript_segments WHERE interview_id = $1', [i.id]);
      await db.query('DELETE FROM whiteboard_sessions WHERE interview_id = $1', [i.id]);
      await audit(db, SYSTEM, {
        tenantId: i.tenant_id, entityType: 'compliance', entityId: i.id, action: 'retention_purged',
        summary: 'Purged transcript, private notes, camera events, bookmarks and whiteboard after the retention period', refs: { candidate_id: i.candidate_id, job_id: i.job_id, interview_id: i.id }
      });
    }
    // Uploaded resumes and other candidate documents expire with the tenant's retention period.
    const docs = await db.many(
      `SELECT d.id, d.tenant_id, d.candidate_id, d.doc_type, d.file_name, d.s3_bucket, d.s3_key FROM candidate_documents d
       WHERE d.expires_at < NOW() ORDER BY d.expires_at LIMIT 500`);
    for (const d of docs) {
      try { await deleteObject(d.s3_bucket, d.s3_key); }
      catch { log('document delete failed', d.id); continue; }
      await db.query('DELETE FROM candidate_documents WHERE id = $1', [d.id]);
      await audit(db, SYSTEM, {
        tenantId: d.tenant_id, entityType: 'compliance', entityId: d.candidate_id, action: 'retention_purged',
        summary: `Deleted ${d.doc_type.replace('_', ' ')} “${d.file_name}” after the retention period`, refs: { candidate_id: d.candidate_id }
      });
    }
    const otps = await db.query(`DELETE FROM otp_verifications WHERE created_at < NOW() - INTERVAL '2 days'`);
    return `media ${files}, interviews ${expired.length}, documents ${docs.length}, otps ${otps.rowCount}`;
  }
};

/* ------------------------------------------------------------------ job loop */
async function claim(limit) {
  return withSystem((db) => db.many(
    `UPDATE background_jobs SET status = 'running', locked_by = $1, locked_at = NOW(), attempts = attempts + 1
     WHERE id IN (SELECT id FROM background_jobs WHERE status IN ('queued','retrying') AND run_after <= NOW()
                  ORDER BY priority, run_after LIMIT $2 FOR UPDATE SKIP LOCKED)
     RETURNING *`,
    [WORKER_ID, limit]
  ));
}

async function runJob(job) {
  const handler = handlers[job.job_type];
  try {
    if (!handler) throw new Error(`No handler for ${job.job_type}`);
    const ctx = job.tenant_id ? { tenantId: job.tenant_id } : { system: true };
    const note = await withTx(ctx, (db) => handler(db, job.payload_json || {}, job));
    await withSystem((db) => db.query(`UPDATE background_jobs SET status = 'completed', completed_at = NOW(), locked_by = NULL, last_error = $2 WHERE id = $1`, [job.id, note ? String(note).slice(0, 500) : null]));
    log(job.job_type, 'ok', note || '');
  } catch (err) {
    const dead = job.attempts >= job.max_attempts;
    const backoffSec = Math.min(3600, 30 * 2 ** (job.attempts - 1));
    await withSystem(async (db) => {
      const updated = await db.query(
        `UPDATE background_jobs SET status = $2, locked_by = NULL, last_error = $3, run_after = NOW() + make_interval(secs => $4) WHERE id = $1`,
        [job.id, dead ? 'dead_letter' : 'retrying', String(err.stack || err.message).slice(0, 2000), backoffSec]
      );
      if (dead && updated.rowCount) {
        await db.query(`INSERT INTO job_dead_letters (original_job_id, tenant_id, job_type, payload_json, error_stack) VALUES ($1,$2,$3,$4,$5)`,
          [job.id, job.tenant_id, job.job_type, JSON.stringify(job.payload_json), String(err.stack || err.message).slice(0, 4000)]);
        await onDeadLetter(db, job, err);
      }
    }).catch((e) => console.error('[worker] could not record failure', e.message));
    log(job.job_type, dead ? 'DEAD' : 'retrying', err.message);
  }
}

/** Business follow-up when a job gives up (e.g. a bounced invitation becomes a queue task). */
async function onDeadLetter(db, job, err) {
  if (job.job_type !== 'send_notification' || !job.tenant_id) return;
  const d = await db.one(`SELECT * FROM notification_deliveries WHERE id = $1`, [job.payload_json.deliveryId]);
  if (!d || !['candidate_invite', 'booking_invitation', 'reminder_1h'].includes(d.trigger_event) || d.entity_type !== 'interview') return;
  const iv = await db.one(`SELECT i.id, i.job_id, i.candidate_id, c.full_name, j.title FROM interviews i JOIN candidates c ON c.id = i.candidate_id JOIN jobs j ON j.id = i.job_id WHERE i.id = $1`, [d.entity_id]);
  if (!iv) return;
  await createTask(db, job.tenant_id, {
    category: 'failed_invitation', title: 'Retry failed candidate invite', detail: `${iv.full_name} · ${iv.title} · ${d.channel} to ${d.recipient_address} failed: ${err.message}`.slice(0, 500),
    jobId: iv.job_id, candidateId: iv.candidate_id, interviewId: iv.id, dueAt: new Date(Date.now() + 4 * 3600_000), createdNote: `${d.channel} delivery failed`
  });
  await notifyEvent(db, job.tenant_id, 'invite_bounced', {
    users: [{ id: null }], severity: 'warning',
    vars: { subject: `Invitation could not be delivered to ${iv.full_name}`, detail: `${d.channel} to ${d.recipient_address} failed. A retry task is in the Work Queue.`, candidate_name: iv.full_name },
    entityType: 'interview', entityId: iv.id
  });
}

/* ------------------------------------------------------------------ outbox & sweeps */
async function publishOutbox() {
  return withSystem(async (db) => {
    const events = await db.many(`SELECT * FROM outbox_events WHERE published_at IS NULL ORDER BY created_at LIMIT 100 FOR UPDATE SKIP LOCKED`);
    for (const e of events) {
      const ids = await fanOut(db, e);
      for (const id of ids) await enqueueJob(db, { tenantId: e.tenant_id, jobType: 'deliver_ats_webhook', payload: { deliveryId: id,attempt:1 }, priority: 4, idempotencyKey: `wh:${id}:1` });
      await db.query('UPDATE outbox_events SET published_at = NOW() WHERE id = $1', [e.id]);
    }
    return events.length;
  });
}

async function sweepOverdueFeedback() {
  return withSystem(async (db) => {
    const rows = await db.many(
      `SELECT i.id, i.tenant_id, i.job_id, i.candidate_id, i.interviewer_user_id, c.full_name, j.title
       FROM interviews i JOIN candidates c ON c.id = i.candidate_id JOIN jobs j ON j.id = i.job_id
       WHERE i.interview_mode = 'human_video' AND i.interviewer_user_id IS NOT NULL
         AND ((i.status = 'completed' AND COALESCE(i.actual_ended_at, i.scheduled_end_at) < NOW() - make_interval(mins => $1))
           OR (i.status = 'in_progress' AND i.scheduled_end_at < NOW() - make_interval(mins => $1)))
         AND NOT EXISTS (SELECT 1 FROM scorecards s WHERE s.interview_id = i.id AND s.reviewer_user_id = i.interviewer_user_id)
         AND NOT EXISTS (SELECT 1 FROM work_queue_tasks t WHERE t.interview_id = i.id AND t.category = 'overdue_feedback')
       LIMIT 100`,
      [FEEDBACK_OVERDUE_MIN]
    );
    for (const r of rows) {
      await createTask(db, r.tenant_id, {
        category: 'overdue_feedback', title: 'Complete interviewer scorecard', detail: `${r.full_name} · ${r.title}`,
        jobId: r.job_id, candidateId: r.candidate_id, interviewId: r.id, dueAt: new Date(Date.now() + 86400_000), assignTo: r.interviewer_user_id,
        createdNote: `Feedback not submitted within ${FEEDBACK_OVERDUE_MIN} minutes`
      });
      const u = await db.one('SELECT id, email FROM users WHERE id = $1', [r.interviewer_user_id]);
      await notifyEvent(db, r.tenant_id, 'overdue_feedback', {
        users: [{ id: null }, { email: u.email, inApp: false }], severity: 'warning',
        vars: { subject: `${r.full_name} · ${r.title}`, detail: `Interviewer feedback for ${r.full_name} (${r.title}) is overdue.` },
        entityType: 'interview', entityId: r.id, dedupeKey: `overdue:${r.id}`
      });
    }
    // Recover jobs whose worker died mid-run.
    await db.query(`UPDATE background_jobs SET status = 'retrying', locked_by = NULL WHERE status = 'running' AND locked_at < NOW() - INTERVAL '10 minutes'`);
    return rows.length;
  });
}

async function scheduleDaily() {
  const day = new Date().toISOString().slice(0, 10);
  await withSystem((db) => enqueueJob(db, { jobType: 'dpdp_retention_sweep', priority: 9, idempotencyKey: `retention:${day}`, runAfter: new Date(`${day}T20:30:00Z`) }));
}

/** Processes everything that is due now (used by tests and inline mode). */
export async function tick({ limit = 20 } = {}) {
  await cleanupErasure();
  await publishOutbox();
  let n = 0;
  for (let round = 0; round < 5; round++) {
    const jobs = await claim(limit);
    if (!jobs.length) break;
    for (const j of jobs) await runJob(j);
    n += jobs.length;
    await publishOutbox();
  }
  await processCalls();
  return n;
}

let running = false;
let pending = false;
/** Fire-and-forget processing after a request, when the worker runs inline. */
export function runInlineJobs() {
  if (!config.workerInline || config.isTest) return;
  if (running) { pending = true; return; }
  running = true;
  setImmediate(async () => {
    try { do { pending = false; await tick(); } while (pending); } catch (e) { console.error('[worker] inline tick failed', e.message); } finally { running = false; }
  });
}

let timers = [];
export function startWorker({ intervalMs = 3000 } = {}) {
  log(`started (${WORKER_ID}); feedback overdue after ${FEEDBACK_OVERDUE_MIN} min`);
  const safe = (fn) => () => fn().catch((e) => console.error('[worker]', e.message));
  if (process.env.SES_FEEDBACK_QUEUE_URL && !config.isTest && config.email.enabled) {
    timers.push(setInterval(safe(pollFeedback), 15000));
    safe(pollFeedback)();
  }
  timers.push(setInterval(safe(() => tick()), intervalMs));
  timers.push(setInterval(safe(sweepOverdueFeedback), 60_000));
  timers.push(setInterval(safe(scheduleDaily), 3600_000));
  safe(scheduleDaily)();
  safe(sweepOverdueFeedback)();
  safe(() => tick())();
}
export function stopWorker() { timers.forEach(clearInterval); timers = []; }
export { sweepOverdueFeedback, publishOutbox, handlers };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startWorker();
  const stop = async () => { stopWorker(); await closePools(); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
