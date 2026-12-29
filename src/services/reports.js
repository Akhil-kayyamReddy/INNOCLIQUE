// Reports (evidence-linked scorecards + AI reports), the hiring overview and
// downloadable exports. A report is keyed by interview id: it bundles every
// human scorecard, the AI report, anti-spoof signal, transcript and bookmarks.
import { forbidden, notFound, cap, MODE_LABEL, localParts } from '../lib/util.js';
import { timeline } from './jobs.js';
import { ROLES, can } from '../auth.js';
import { interviewDto, IV_SELECT } from './interviews.js';
import { openTaskCount, teamsFor } from './queue.js';

const verdictLabel = (v) => (v ? cap(v) : null);

// Generate plain-text cues. Never interpret transcript content as WebVTT markup.
export function toWebVtt(transcript) {
  const stamp = ms => {
    const pad = (n, width = 2) => String(Math.floor(n)).padStart(width, '0');
    return pad(ms / 3600000) + ':' + pad(ms / 60000 % 60) + ':' + pad(ms / 1000 % 60) + '.' + pad(ms % 1000, 3);
  };
  const safe = value => String(value).replace(/\s+/g, ' ').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const rows = [...transcript].sort((a, b) => a.atMs - b.atMs);
  return 'WEBVTT\n\n' + rows.map(({ atMs, endMs, text, name }, i) => {
    const end = endMs > atMs ? endMs : Math.min(atMs + 4000, rows[i+1]?.atMs ?? Infinity);
    return stamp(atMs) + ' --> ' + stamp(Math.max(atMs + 1, end)) + '\n' + safe(name) + ': ' + safe(text) + '\n\n';
  }).join('');
}

function spoofLabel(s) {
  if (!s) return { label: 'Not captured', status: 'pending' };
  if (s.is_spoof_detected) return { label: s.flag_reason || 'Flagged for review', status: 'flagged', score: s.liveness_score, simulated: s.simulated };
  return { label: `${Math.round(s.liveness_score)}% liveness · No flags${s.simulated ? ' (simulated)' : ''}`, status: 'verified', score: s.liveness_score, simulated: s.simulated };
}

function reportScope(ctx) {
  if (ctx.kind !== 'staff') throw forbidden();
  if (can(ctx, ROLES.HIRING)) return { sql: 'TRUE', params: [] };
  return { sql: 'i.interviewer_user_id = $1', params: [ctx.userId] };
}

export async function listReports(db, ctx, { jobId = null } = {}) {
  const scope = reportScope(ctx);
  const params = [...scope.params];
  let jobFilter = '';
  if (jobId) { params.push(jobId); jobFilter = `AND i.job_id = $${params.length}`; }
  const rows = await db.many(
    `SELECT i.id, i.job_id, i.candidate_id, i.interview_mode, i.actual_ended_at, i.scheduled_start_at, i.timezone,
       c.full_name AS candidate_name, j.title AS job_title, j.benchmark_score,
       sc.avg_score, sc.n_scorecards, sc.verdict, ar.overall_ai_score,
       sp.liveness_score, sp.is_spoof_detected, sp.flag_reason, (sp.raw_signal_json->>'simulated')::boolean AS simulated,
       se.rank_position, se.weighted_total_score
     FROM interviews i
     JOIN candidates c ON c.id = i.candidate_id
     JOIN jobs j ON j.id = i.job_id
     LEFT JOIN LATERAL (
       SELECT ROUND(AVG(s.overall_score))::int AS avg_score, COUNT(*)::int AS n_scorecards,
         (ARRAY_AGG(s.recommendation ORDER BY s.submitted_at DESC))[1] AS verdict
       FROM scorecards s WHERE s.interview_id = i.id) sc ON TRUE
     LEFT JOIN ai_interview_reports ar ON ar.interview_id = i.id
     LEFT JOIN LATERAL (SELECT * FROM anti_spoof_events a WHERE a.interview_id = i.id ORDER BY a.captured_at DESC LIMIT 1) sp ON TRUE
     LEFT JOIN job_scoreboard_entries se ON se.application_id = i.application_id
     WHERE ${scope.sql} ${jobFilter} AND (sc.n_scorecards > 0 OR ar.id IS NOT NULL)
     ORDER BY COALESCE(sc.avg_score, ar.overall_ai_score) DESC NULLS LAST, i.actual_ended_at DESC NULLS LAST`,
    params
  );
  return rows.map((r) => ({
    id: r.id, interviewId: r.id, candidateId: r.candidate_id, candidateName: r.candidate_name, jobId: r.job_id, jobTitle: r.job_title,
    mode: MODE_LABEL[r.interview_mode], score: r.avg_score ?? r.overall_ai_score, scoreSource: r.avg_score != null ? 'human' : 'ai',
    humanScore: r.avg_score, aiScore: r.overall_ai_score, scorecards: r.n_scorecards || 0,
    verdict: verdictLabel(r.verdict) || 'Pending review', benchmark: r.benchmark_score,
    antiSpoof: spoofLabel(r.liveness_score != null ? { liveness_score: r.liveness_score, is_spoof_detected: r.is_spoof_detected, flag_reason: r.flag_reason, simulated: r.simulated } : null),
    jobRank: r.rank_position, weightedScore: r.weighted_total_score,
    date: localParts(r.actual_ended_at || r.scheduled_start_at, r.timezone).date
  }));
}

export async function getReport(db, ctx, interviewId) {
  const scope = reportScope(ctx);
  const iv = await db.one(`${IV_SELECT} WHERE i.id = $${scope.params.length + 1} AND ${scope.sql}`, [...scope.params, interviewId]);
  if (!iv) throw notFound('Report');
  const job = await db.one('SELECT benchmark_score FROM jobs WHERE id = $1', [iv.job_id]);
  const scorecards = await db.many(
    `SELECT s.*, u.full_name AS reviewer_name, m.role AS reviewer_role FROM scorecards s
     LEFT JOIN users u ON u.id = s.reviewer_user_id
     LEFT JOIN LATERAL (SELECT role FROM organization_memberships WHERE user_id = s.reviewer_user_id ORDER BY created_at LIMIT 1) m ON TRUE
     WHERE s.interview_id = $1 ORDER BY s.submitted_at`,
    [interviewId]
  );
  const criteria = scorecards.length
    ? await db.many('SELECT scorecard_id, criterion_name, category, rating_score, evidence_note FROM scorecard_criteria_ratings WHERE scorecard_id = ANY($1) ORDER BY criterion_name', [scorecards.map((s) => s.id)])
    : [];
  const ai = await db.one('SELECT * FROM ai_interview_reports WHERE interview_id = $1', [interviewId]);
  const spoof = await db.one(`SELECT *, (raw_signal_json->>'simulated')::boolean AS simulated FROM anti_spoof_events WHERE interview_id = $1 ORDER BY captured_at DESC LIMIT 1`, [interviewId]);
  const transcript = await db.many('SELECT speaker_role, speaker_name, start_ms, end_ms, transcript_text FROM interview_transcript_segments WHERE interview_id = $1 ORDER BY sequence_no', [interviewId]);
  const bookmarks = await db.many(
    `SELECT b.note, b.timestamp_ms, u.full_name AS by, r.snapshot_media_id FROM interview_bookmarks b
     LEFT JOIN users u ON u.id = b.created_by LEFT JOIN whiteboard_revisions r ON r.id = b.whiteboard_rev_id
     WHERE b.interview_id = $1 ORDER BY b.created_at`,
    [interviewId]
  );
  const consents = await db.many(
    `SELECT DISTINCT ON (consent_type) consent_type, granted, policy_version, recorded_at FROM consent_records
     WHERE interview_id = $1 AND subject_type = 'candidate' ORDER BY consent_type, recorded_at DESC`,
    [interviewId]
  );
  const media = await db.many(`SELECT id, asset_type, created_at, retention_until FROM room_media_assets WHERE interview_id = $1 AND deleted_at IS NULL AND retention_until > NOW() ORDER BY created_at`, [interviewId]);
  const roomFeedback = await db.one('SELECT experience_rating, audio_video_rating, comments FROM candidate_room_feedback WHERE interview_id = $1', [interviewId]);
  const scoreboard = await db.one('SELECT * FROM job_scoreboard_entries WHERE application_id = $1', [iv.application_id]);
  const human = scorecards.length ? Math.round(scorecards.reduce((s, x) => s + x.overall_score, 0) / scorecards.length) : null;
  const latest = scorecards[scorecards.length - 1];
  return {
    id: interviewId,
    interview: interviewDto(iv),
    candidateId: iv.candidate_id, candidateName: iv.candidate_name, jobId: iv.job_id, jobTitle: iv.job_title,
    benchmark: job.benchmark_score,
    score: human ?? ai?.overall_ai_score ?? null,
    verdict: verdictLabel(latest?.recommendation) || 'Pending review',
    strengths: latest?.strengths || (ai ? (ai.strengths_json || []).join('; ') : ''),
    gaps: latest?.areas_to_develop || (ai ? (ai.weaknesses_json || []).join('; ') : ''),
    cameraEvents: await db.many(`SELECT state,offset_ms AS "atMs",observed_at AS "observedAt"
      FROM interview_camera_events WHERE interview_id=$1 ORDER BY id`,[interviewId]),
    motion: await db.val("SELECT motion_check FROM interview_participants WHERE interview_id=$1 AND participant_type='candidate'", [interviewId]),
    antiSpoof: spoofLabel(spoof),
    scorecards: scorecards.map((s) => ({
      id: s.id, reviewer: s.reviewer_name || 'AI', reviewerRole: s.reviewer_role, score: s.overall_score, verdict: verdictLabel(s.recommendation),
      strengths: s.strengths, gaps: s.areas_to_develop, copilotAssisted: s.copilot_assisted, submittedAt: s.submitted_at,
      criteria: criteria.filter((c) => c.scorecard_id === s.id).map((c) => ({ name: c.criterion_name, category: c.category, score: c.rating_score, evidence: c.evidence_note }))
    })),
    aiReport: ai ? {
      score: ai.overall_ai_score, model: ai.model_name, summary: ai.summary_text, strengths: ai.strengths_json, weaknesses: ai.weaknesses_json,
      actions: ai.recommended_actions, skills: ai.skill_scores_json, generatedAt: ai.generated_at
    } : null,
    transcript: transcript.map((t) => ({ role: t.speaker_role, name: t.speaker_name, atMs: t.start_ms, endMs: t.end_ms, text: t.transcript_text })),
    bookmarks: bookmarks.map((b) => ({ note: b.note, atMs: b.timestamp_ms, by: b.by, mediaId: b.snapshot_media_id })),
    consents: consents.map((c) => ({ type: c.consent_type, granted: c.granted, policy: c.policy_version, at: c.recorded_at })),
    media: media.map((m) => ({ id: m.id, type: m.asset_type, at: m.created_at, retentionUntil: m.retention_until })),
    candidateFeedback: roomFeedback ? { experience: roomFeedback.experience_rating, audioVideo: roomFeedback.audio_video_rating, comments: roomFeedback.comments } : null,
    scoreboard: scoreboard ? { weighted: scoreboard.weighted_total_score, rank: scoreboard.rank_position, verdict: verdictLabel(scoreboard.final_verdict), rounds: scoreboard.rounds_completed } : null,
    timeline: await timeline(db, interviewId)
  };
}

const mmss = (ms) => `${String(Math.floor((ms || 0) / 60000)).padStart(2, '0')}:${String(Math.floor((ms || 0) / 1000) % 60).padStart(2, '0')}`;

export function reportToText(r, orgName) {
  const lines = [
    `SENORYX · INTERVIEW EVIDENCE REPORT`,
    `${orgName || ''}`.trim(),
    '='.repeat(60),
    `Candidate:      ${r.candidateName}`,
    `Role:           ${r.jobTitle}`,
    `Format:         ${r.interview.mode} · ${r.interview.date} ${r.interview.time} ${r.interview.tz}`,
    `Interviewer:    ${r.interview.interviewer}`,
    `Overall score:  ${r.score ?? '—'} / 100 (benchmark ${r.benchmark})`,
    `Recommendation: ${r.verdict}`,
    `Camera motion:  ${r.motion || 'Not run'} (browser observation only)`,
    `Anti-spoof:     ${r.antiSpoof.label}`,
    ''
  ];
  if (r.cameraEvents?.length) {
    lines.push('--- In-call camera observations (browser only, unverified)',
      'These signals do not establish identity or misconduct and have no effect on scores.');
    for(const e of r.cameraEvents) lines.push(`  +${Math.floor(e.atMs/1000)}s   ${e.state.replaceAll('_',' ')}`);
    lines.push('');
  }
  for (const s of r.scorecards) {
    lines.push(`--- Scorecard by ${s.reviewer} (${s.score}/100 · ${s.verdict}${s.copilotAssisted ? ' · Copilot-assisted' : ''})`);
    lines.push(`Strengths: ${s.strengths}`);
    if (s.gaps) lines.push(`Areas to develop: ${s.gaps}`);
    for (const c of s.criteria) lines.push(`  • ${c.name} [${c.category}]: ${c.score}${c.evidence ? ` — ${c.evidence}` : ''}`);
    lines.push('');
  }
  if (r.aiReport) {
    lines.push(`--- AI report (${r.aiReport.model}) · ${r.aiReport.score ?? '—'}/100`, r.aiReport.summary);
    if (r.aiReport.strengths?.length) lines.push(`Strengths: ${r.aiReport.strengths.join('; ')}`);
    if (r.aiReport.weaknesses?.length) lines.push(`Weaknesses: ${r.aiReport.weaknesses.join('; ')}`);
    if (r.aiReport.actions?.length) lines.push(`Recommended: ${r.aiReport.actions.join('; ')}`);
    lines.push('AI output is decision support only; the hiring decision is made by people.', '');
  }
  if (r.bookmarks.length) {
    lines.push('--- Bookmarked evidence');
    for (const b of r.bookmarks) lines.push(`  [${mmss(b.atMs)}] ${b.note}`);
    lines.push('');
  }
  lines.push('--- Consent ledger');
  for (const c of r.consents) lines.push(`  ${c.type}: ${c.granted ? 'granted' : 'declined'} (${c.policy}) at ${new Date(c.at).toISOString()}`);
  lines.push('', '--- Transcript');
  for (const t of r.transcript) lines.push(`[${mmss(t.atMs)}] ${t.name || t.role}: ${t.text}`);
  if (!r.transcript.length) lines.push('(no transcript captured)');
  lines.push('', `Generated ${new Date().toISOString()}`);
  return lines.join('\n');
}

/* ------------------------------------------------------------------ overview */
export async function overview(db, ctx) {
  if (ctx.kind !== 'staff') throw forbidden();
  if (ctx.role === 'platform_admin') return platformOverview(db);
  const hiring = can(ctx, ROLES.HIRING);
  const mineSql = hiring ? 'TRUE' : 'i.interviewer_user_id = $1';
  const mineParams = hiring ? [] : [ctx.userId];
  const upcoming = await db.many(
    `${IV_SELECT} WHERE ${mineSql} AND i.status IN ('scheduled','in_progress','reschedule_requested') ORDER BY i.scheduled_start_at LIMIT 8`,
    mineParams
  );
  const counts = await db.one(
    `SELECT (SELECT COUNT(*) FROM jobs WHERE status = 'open')::int AS open_jobs,
            (SELECT COUNT(*) FROM jobs WHERE status <> 'archived')::int AS jobs,
            (SELECT COUNT(*) FROM candidates WHERE deleted_at IS NULL)::int AS candidates,
            (SELECT COUNT(*) FROM interviews i WHERE ${mineSql} AND i.status IN ('scheduled','in_progress','reschedule_requested'))::int AS scheduled,
            (SELECT COUNT(*) FROM interviews i WHERE ${mineSql} AND i.status = 'completed' AND i.interview_mode = 'human_video'
               AND NOT EXISTS (SELECT 1 FROM scorecards s WHERE s.interview_id = i.id))::int AS pending_feedback,
            (SELECT COUNT(*) FROM alerts WHERE read_at IS NULL AND (recipient_user_id IS NULL OR recipient_user_id = $${mineParams.length + 1}))::int AS unread_alerts`,
    [...mineParams, ctx.userId]
  );
  const pipeline = hiring
    ? await db.many(`SELECT stage, COUNT(*)::int AS n FROM applications GROUP BY stage`)
    : [];
  const tasks = await db.many(
    `SELECT t.id, t.title, t.detail, u.full_name AS owner FROM work_queue_tasks t LEFT JOIN users u ON u.id = t.claimed_by_user_id
     WHERE t.status IN ('open','claimed') AND (t.queue_team = ANY($1) OR t.claimed_by_user_id = $2) ORDER BY t.due_at NULLS LAST LIMIT 3`,
    [teamsFor(ctx.role), ctx.userId]
  );
  const credits = hiring ? Number(await db.val('SELECT COALESCE(SUM(delta_credits), 0) FROM credit_ledger')) : null;
  const stageOrder = ['applied', 'shortlisted', 'screening', 'interview', 'reviewed', 'offer', 'hired', 'rejected'];
  return {
    metrics: { ...counts, openTasks: await openTaskCount(db, ctx), creditsRemaining: credits },
    upcoming: upcoming.map(interviewDto),
    pipeline: stageOrder.map((s) => ({ stage: cap(s), count: pipeline.find((p) => p.stage === s)?.n || 0 })).filter((p) => p.count || ['applied', 'shortlisted', 'interview', 'reviewed'].includes(p.stage.toLowerCase())),
    tasks: tasks.map((t) => ({ id: t.id, title: t.title, detail: t.detail, owner: t.owner || '' }))
  };
}

/** Sidebar badge counts (prototype: Jobs, Candidates, Interviews, Work Queue) plus unread alerts. */
export async function navCounts(db, ctx) {
  if (ctx.kind !== 'staff' || ctx.role === 'platform_admin') return {};
  const hiring = can(ctx, ROLES.HIRING);
  const mine = hiring ? 'TRUE' : 'i.interviewer_user_id = $1';
  const audience = hiring ? '(recipient_user_id IS NULL OR recipient_user_id = $1)' : 'recipient_user_id = $1';
  const c = await db.one(
    `SELECT (SELECT COUNT(*) FROM interviews i WHERE ${mine} AND i.status IN ('scheduled','in_progress','reschedule_requested'))::int AS interviews,
            (SELECT COUNT(*) FROM alerts WHERE ${audience} AND read_at IS NULL)::int AS alerts
            ${hiring ? `, (SELECT COUNT(*) FROM jobs WHERE status <> 'archived')::int AS jobs,
                        (SELECT COUNT(*) FROM candidates WHERE deleted_at IS NULL)::int AS candidates` : ''}`,
    [ctx.userId]
  );
  return { ...c, queue: await openTaskCount(db, ctx) };
}

async function platformOverview(db) {
  const orgs = await db.many(
    `SELECT o.id, o.name, o.primary_region, o.status, o.monthly_quota, p.name AS plan,
       (SELECT COALESCE(-SUM(delta_credits), 0) FROM credit_ledger l WHERE l.tenant_id = o.id AND l.delta_credits < 0
          AND l.created_at >= date_trunc('month', NOW()))::int AS month_interviews,
       (SELECT COALESCE(-SUM(delta_credits), 0) FROM credit_ledger l WHERE l.tenant_id = o.id AND l.delta_credits < 0)::int AS total_interviews
     FROM organizations o LEFT JOIN LATERAL (SELECT pl.name FROM subscriptions s JOIN plans pl ON pl.id = s.plan_id WHERE s.tenant_id = o.id ORDER BY s.created_at DESC LIMIT 1) p ON TRUE
     WHERE o.deleted_at IS NULL ORDER BY o.created_at`
  );
  const usedCredits = orgs.reduce((s, o) => s + o.total_interviews, 0);
  return {
    platform: true,
    metrics: { tenants: orgs.filter((o) => o.status === 'active').length, monthInterviews: orgs.reduce((s, o) => s + o.month_interviews, 0), totalInterviews: usedCredits },
    // Interviews are counted from the credit ledger (one credit per interview), as in Plans & Billing.
    orgs: orgs.map((o) => ({ id: o.id, name: o.name, region: `AWS ${o.primary_region}`, plan: o.plan || '—', status: cap(o.status), interviewsUsed: o.total_interviews, monthInterviews: o.month_interviews, quota: o.monthly_quota }))
  };
}

