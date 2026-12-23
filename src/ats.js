// Public ATS / HRIS integration API (/api/v1/ats). Authenticated with tenant
// API keys: "Authorization: Bearer ik_live_…". Keys are stored as SHA-256
// hashes; each request runs in the key's tenant context (RLS applies).
import express from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { withSystem, withTx } from './db.js';
import { config } from './config.js';
import { HttpError, parse, sha256, notFound } from './lib/util.js';
import { addCandidate, acquisitionSource } from './services/candidates.js';
import { scheduleInterview, loadInterview, interviewDto } from './services/interviews.js';
import { getReport } from './services/reports.js';
import { findJobByTitle } from './services/jobs.js';
import { createTask } from './services/queue.js';
import { verifySignature } from './services/webhooks.js';
import { emitEvent } from './services/events.js';
import { runInlineJobs } from './worker.js';

export const ats = express.Router();

ats.use(rateLimit({ windowMs: 60_000, limit: config.isTest ? 10_000 : 300, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Rate limit exceeded' } }));

ats.use(async (req, _res, next) => {
  const h = req.get('authorization') || '';
  const key = h.startsWith('Bearer ') ? h.slice(7).trim() : req.get('x-api-key');
  if (!key || !key.startsWith('ik_')) return next(new HttpError(401, 'Missing API key. Send "Authorization: Bearer <key>".'));
  const k = await withSystem(async (db) => {
    const row = await db.one(
      `SELECT k.id, k.tenant_id, k.name, k.scopes, o.name AS org_name, o.status FROM ats_api_keys k JOIN organizations o ON o.id = k.tenant_id
       WHERE k.key_hash = $1 AND k.revoked_at IS NULL`,
      [sha256(key)]
    );
    if (row) await db.query('UPDATE ats_api_keys SET last_used_at = NOW() WHERE id = $1', [row.id]);
    return row;
  });
  if (!k) return next(new HttpError(401, 'Invalid or revoked API key.'));
  if (k.status !== 'active') return next(new HttpError(403, 'Organization is not active.'));
  req.ctx = {
    kind: 'ats', tenantId: k.tenant_id, tenantName: k.org_name, apiKeyId: k.id, scopes: k.scopes, role: 'ats',
    name: `ATS API (${k.name})`, roleLabel: 'ATS Integration', source: 'ats_api', requestId: req.requestId, ip: req.ip
  };
  next();
});

const scope = (s) => (req, _res, next) => (req.ctx.scopes.includes(s) ? next() : next(new HttpError(403, `API key lacks the ${s} scope.`)));

ats.post('/candidates', scope('candidates:write'), async (req, res) => {
  const d = parse(z.object({
    acquisition_source: acquisitionSource,
    name: z.string(), email: z.string(), phone: z.string().optional(), job_id: z.string().uuid().optional(), job_title: z.string().optional(),
    resume_text: z.string().max(20000).optional(), location: z.string().optional(), ats_source: z.string().max(60).default('ats'), external_ref: z.string().max(120).optional()
  }), req.body);
  const out = await withTx(req.ctx, async (db) => {
    const job = d.job_id ? { id: d.job_id } : await findJobByTitle(db, d.job_title);
    if (!job) throw notFound('Job (send job_id or an exact job_title)');
    const r = await addCandidate(db, req.ctx, {
      name: d.name, email: d.email, phone: d.phone, jobId: job.id, resume: d.resume_text || '', location: d.location,
      source: 'ats_api', atsSource: d.ats_source, externalRef: d.external_ref, acquisitionSource: d.acquisition_source
    }, { quiet: false }).catch((err) => {
      if (err.status === 409) return { duplicate: true, message: err.message };
      throw err;
    });
    if (r.duplicate) return { status: 'duplicate', message: r.message };
    await emitEvent(db, req.ctx.tenantId, {
      aggregateType: 'candidate', aggregateId: r.candidate.id, eventName: 'candidate.created',
      payload: { candidate_id: r.candidate.id, application_id: r.applicationId, job_id: job.id, ai_match_score: r.match, external_ref: d.external_ref || null }
    });
    return { status: r.reused ? 'linked_existing' : 'created', candidate_id: r.candidate.id, application_id: r.applicationId, ai_match_score: r.match };
  });
  res.status(out.status === 'created' ? 201 : 200).json(out);
  runInlineJobs();
});

ats.post('/interviews/schedule', scope('interviews:write'), async (req, res) => {
  const d = parse(z.object({
    candidate_id: z.string().uuid(), job_id: z.string().uuid().optional(), mode: z.enum(['human_video', 'ai_voice', 'ai_avatar']).optional(),
    date: z.string(), time: z.string(), timezone: z.string().optional(), duration_minutes: z.number().int().optional(), interviewer_user_id: z.string().uuid().optional()
  }), req.body);
  const idem = req.get('idempotency-key') || undefined;
  try {
    const out = await withTx(req.ctx, (db) => scheduleInterview(db, req.ctx, {
      candidateId: d.candidate_id, jobId: d.job_id, mode: d.mode, date: d.date, time: d.time, timezone: d.timezone,
      durationMinutes: d.duration_minutes, interviewerUserId: d.interviewer_user_id, idempotencyKey: idem
    }));
    res.status(out.idempotent ? 200 : 201).json({ interview: toAts(out.interview), join_url: out.joinUrl, warnings: out.warnings });
    runInlineJobs();
  } catch (err) {
    if (err.status === 409 && err.candidateId) {
      // Conflicts from the ATS land in the shared work queue for a recruiter to resolve.
      await withTx(req.ctx, (db) => createTask(db, req.ctx.tenantId, {
        category: 'scheduling_conflict', title: 'Resolve scheduling conflict from ATS', detail: err.message,
        candidateId: err.candidateId, jobId: err.jobId, dueAt: new Date(err.startAt)
      }));
    }
    throw err;
  }
});

const toAts = (i) => ({
  id: i.id, candidate_id: i.candidateId, job_id: i.jobId, mode: i.modeCode, status: i.statusCode, start_at: i.startAt, end_at: i.endAt,
  timezone: i.timezone, interviewer: i.interviewer, provider: i.provider
});

ats.get('/interviews/:id', scope('interviews:read'), async (req, res) => {
  res.json(await withTx(req.ctx, async (db) => toAts(interviewDto(await loadInterview(db, req.params.id)))));
});

ats.get('/reports/:interviewId', scope('reports:read'), async (req, res) => {
  const r = await withTx(req.ctx, (db) => getReport(db, { ...req.ctx, kind: 'staff', role: 'recruiter' }, req.params.interviewId));
  res.json({
    interview_id: r.id, candidate_id: r.candidateId, job_id: r.jobId, mode: r.interview.modeCode, score: r.score, recommendation: r.verdict.toLowerCase(),
    anti_spoof: r.antiSpoof, scorecards: r.scorecards.map((s) => ({ reviewer: s.reviewer, score: s.score, recommendation: s.verdict?.toLowerCase(), strengths: s.strengths, areas_to_develop: s.gaps })),
    ai_report: r.aiReport, report_url: `${config.baseUrl}/#/reports/${r.id}`
  });
});

/* ------------------------------------------------------------------ dev webhook receiver */
// Lets you watch signed webhook deliveries locally (the seed points Northstar's webhook here).
export const devSink = express.Router();
const received = [];
devSink.post('/webhook-sink', express.text({ type: '*/*', limit: '1mb' }), (req, res) => {
  const secret = process.env.DEV_WEBHOOK_SECRET || 'whsec_dev_northstar';
  const valid = verifySignature(secret, req.body, req.get('x-innoclique-signature'));
  received.unshift({ at: new Date().toISOString(), event: req.get('x-innoclique-event'), validSignature: valid, body: safeJson(req.body) });
  received.length = Math.min(received.length, 50);
  if (!config.isTest) console.log(`[webhook-sink] ${req.get('x-innoclique-event')} signature ${valid ? 'valid' : 'INVALID'}`);
  res.status(valid ? 200 : 401).json({ received: true, validSignature: valid });
});
devSink.get('/webhook-sink', (_req, res) => res.json(received));
const safeJson = (s) => { try { return JSON.parse(s); } catch { return s; } };

