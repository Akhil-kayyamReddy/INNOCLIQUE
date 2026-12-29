// REST API for the web app. Every handler runs in one tenant-scoped
// transaction (withTx) so RLS applies and partial writes roll back.
import express from 'express';
import { withTx } from './db.js';
import { HttpError, forbidden, notFound } from './lib/util.js';
import { ROLES, allow, requireAuth, checkOtpAttempt } from './auth.js';
import * as jobs from './services/jobs.js';
import * as candidates from './services/candidates.js';
import * as resumes from './services/resumeImport.js';
import * as privacy from './services/privacy.js';
import * as ivr from './services/ivr.js';
import * as sms from './services/sms.js';
import * as aiWorkspace from './services/aiWorkspace.js';
import * as merge from './services/merge.js';
import * as bgJobs from './services/backgroundJobs.js';
import { audit } from './services/events.js';
import { calendarEvent } from './services/calendar.js';
import { preferences as schedulingPreferences } from './services/scheduling.js';
import { scheduleOptions, quickSchedule } from './services/quickScheduling.js';
import * as interviews from './services/interviews.js';
import * as room from './services/room.js';
import * as queue from './services/queue.js';
import * as reports from './services/reports.js';
import { hiringAnalytics } from './services/hiringAnalytics.js';
import * as billing from './services/billing.js';
import * as settings from './services/settings.js';
import * as organization from './services/organization.js';
import * as experts from './services/experts.js';
import * as platform from './services/platform.js';
import * as sales from './services/sales.js';
import * as bank from './services/questionBank.js';
import * as labels from './services/labels.js';
import * as kits from './services/kitReviews.js';
import * as docs from './services/documents.js';
import { MAX_UPLOAD_BYTES } from './lib/extract.js';
import { runCopilot } from './services/copilot.js';
import { subscribe } from './services/realtime.js';
import { getObject } from './services/storage.js';
import { runInlineJobs } from './worker.js';
import { hasLocalSpeech, renderSpeech } from './services/localSpeech.js';

export const api = express.Router();

/** Wraps a service call in a tenant transaction and sends its result as JSON. */
const tx = (fn) => async (req, res) => {
  const out = await withTx(req.ctx, (db) => fn(db, req.ctx, req, res));
  if (!res.headersSent) res.json(out ?? { ok: true });
  runInlineJobs();
};

// File uploads arrive as the raw request body (any content type), with the
// original name URI-encoded in X-File-Name. The services check the real type.
const upload = express.raw({ type: () => true, limit: MAX_UPLOAD_BYTES });
const fileOf = (req) => {
  let fileName = 'document';
  try { fileName = decodeURIComponent(req.get('x-file-name') || '') || fileName; } catch { /* keep default */ }
  return { buffer: Buffer.isBuffer(req.body) ? req.body : null, fileName };
};
// attachment() infers a type from the filename. Prefer the validated content.
const sendFile = (res, f) => res.attachment(f.fileName).type(f.mime).set('Cache-Control', 'private, no-store').send(f.body);

const STAFF = allow(ROLES.STAFF);
const HIRING = allow(ROLES.HIRING);
const ADMIN = allow(ROLES.ADMIN);
const PLATFORM = allow(ROLES.PLATFORM);
const TENANT_STAFF = allow(ROLES.STAFF); // tenant members only (platform admins use /platform)

api.use(requireAuth);

// Public applicants have only this small set of self-service routes.
const AVAILABILITY = allow(ROLES.STAFF, 'expert_applicant');
const ONBOARDING = allow('external_expert', 'expert_applicant');
api.get('/availability', AVAILABILITY, tx((db, ctx, req) => experts.getAvailability(db, ctx, req.query.userId || null)));
api.post('/availability', AVAILABILITY, tx((db, ctx, req) => experts.addWindow(db, ctx, req.body)));
api.delete('/availability/:id', AVAILABILITY, tx((db, ctx, req) => experts.removeWindow(db, ctx, req.params.id)));
api.post('/expert/introduction', ONBOARDING, express.raw({type:'video/webm',limit:'15mb'}),
  tx((db,ctx,req) => experts.submitIntroduction(db,ctx,req.body,req.get('X-Recording-Consent'))));
api.get('/expert/onboarding', ONBOARDING, tx((db, ctx) => experts.getOnboarding(db, ctx)));
api.post('/expert/onboarding/step', ONBOARDING, tx((db, ctx, req) => experts.completeStep(db, ctx, req.body)));
api.use((req, _res, next) => req.ctx.kind === 'applicant' ? next(forbidden()) : next());

const AI_WORKSPACE = allow('org_admin','ai_operator');
api.get('/ai-workspace', AI_WORKSPACE, tx(aiWorkspace.workspace));
api.put('/ai-workspace/preferences', AI_WORKSPACE, tx((db,ctx,req)=>aiWorkspace.configure(db,ctx,req.body)));
api.put('/ai-workspace/key', AI_WORKSPACE, tx((db,ctx,req)=>aiWorkspace.setKey(db,ctx,req.body)));
api.post('/ai-workspace/webhook', AI_WORKSPACE, (req,res,next)=>{ res.set('Cache-Control','no-store'); next(); },
  tx((db,ctx,req)=>aiWorkspace.callbackAction(db,ctx,req.body)));

// The local preview can use Windows speech services without a provider account.
api.post('/speech/:mode', allow('candidate', 'ai_operator'),
  (req, res, next) => hasLocalSpeech(req) ? next() : next(notFound('Route')),
  express.raw({ type: 'application/octet-stream', limit: 16000 * 2 * 61 }),
  renderSpeech);

/* ------------------------------------------------------------------ overview */
api.get('/overview', allow([...ROLES.STAFF, ...ROLES.PLATFORM]), tx((db, ctx) => reports.overview(db, ctx)));
api.get('/hiring-analytics', allow('org_admin', 'recruiter'), tx((db, ctx, req) => hiringAnalytics(db, ctx, req.query)));
api.get('/nav-counts', allow([...ROLES.STAFF, ...ROLES.PLATFORM]), tx((db, ctx) => reports.navCounts(db, ctx)));

/* ------------------------------------------------------------------ jobs */
api.get('/jobs', HIRING, tx((db, ctx, req) => jobs.listJobs(db, ctx, { search: req.query.q || '', label: req.query.label || null })));
api.get('/job-labels', HIRING, tx((db, ctx) => labels.listLabels(db, ctx)));
api.post('/job-labels', HIRING, tx((db, ctx, req) => labels.createLabel(db, ctx, req.body)));
api.patch('/job-labels/:id', HIRING, tx((db, ctx, req) => labels.updateLabel(db, ctx, req.params.id, req.body)));
api.delete('/job-labels/:id', HIRING, tx((db, ctx, req) => labels.deleteLabel(db, ctx, req.params.id)));
api.post('/jobs', HIRING, tx((db, ctx, req) => jobs.createJob(db, ctx, req.body)));
api.post('/jobs/parse-jd', HIRING, upload, tx((db, ctx, req) => docs.parseJobDescription(db, ctx, fileOf(req))));
api.post('/jobs/preview-questions', HIRING, tx((db, ctx, req) => jobs.previewQuestions(db, ctx, req.body)));
api.get('/jobs/:id', HIRING, tx((db, ctx, req) => jobs.getJob(db, ctx, req.params.id)));
api.post('/jobs/:id/resumes/preview', HIRING, upload, tx((db, ctx, req) =>
  resumes.preview(db, ctx, req.params.id, fileOf(req))));
api.post('/jobs/:id/resumes/lookup', HIRING, tx((db, ctx, req) =>
  resumes.lookup(db, ctx, req.params.id, req.body)));
api.post('/jobs/:id/resumes/import', HIRING, upload, tx((db, ctx, req) =>
  resumes.importResume(db, ctx, req.params.id, fileOf(req), req.get('x-resume-profile'))));
api.patch('/jobs/:id', HIRING, tx((db, ctx, req) => jobs.updateJob(db, ctx, req.params.id, req.body)));
api.post('/jobs/:id/documents', HIRING, upload, tx((db, ctx, req) => docs.uploadJobDocument(db, ctx, req.params.id, fileOf(req))));
api.get('/jobs/:id/documents/:docId', HIRING, tx(async (db, ctx, req, res) => sendFile(res, await docs.downloadJobDocument(db, ctx, req.params.id, req.params.docId))));
api.delete('/jobs/:id/documents/:docId', HIRING, tx((db, ctx, req) => docs.deleteJobDocument(db, ctx, req.params.id, req.params.docId)));
api.put('/jobs/:id/labels', HIRING, tx((db, ctx, req) => labels.setJobLabels(db, ctx, req.params.id, req.body)));
api.post('/jobs/:id/questions', HIRING, tx((db, ctx, req) => jobs.addQuestion(db, ctx, req.params.id, req.body)));
api.post('/jobs/:id/questions/generate', HIRING, tx((db, ctx, req) => jobs.generateJobQuestions(db, ctx, req.params.id, req.body)));
api.delete('/jobs/:id/questions/:qid', HIRING, tx((db, ctx, req) => jobs.deleteQuestion(db, ctx, req.params.id, req.params.qid)));
api.get('/jobs/:id/bank-suggestions', HIRING, tx((db, ctx, req) => bank.suggestForJob(db, ctx, req.params.id, { search: req.query.q || '' })));
api.post('/jobs/:id/questions/from-bank', HIRING, tx((db, ctx, req) => bank.addFromBank(db, ctx, req.params.id, req.body)));
api.post('/jobs/:id/questions/:qid/save-to-bank', HIRING, tx((db, ctx, req) => bank.saveJobQuestionToBank(db, ctx, req.params.id, req.params.qid)));

/* ------------------------------------------------------------------ question kit review */
api.post('/jobs/:id/rounds/:roundId/review', HIRING, tx((db, ctx, req) => kits.requestReview(db, ctx, req.params.id, req.params.roundId, req.body)));
api.get('/kit-reviews/:id', STAFF, tx((db, ctx, req) => kits.getReview(db, ctx, req.params.id)));
api.post('/kit-reviews/:id/questions', STAFF, tx((db, ctx, req) => kits.addReviewerQuestion(db, ctx, req.params.id, req.body)));
api.post('/kit-reviews/:id/decision', STAFF, tx((db, ctx, req) => kits.decideReview(db, ctx, req.params.id, req.body)));
api.post('/kit-reviews/:id/withdraw', HIRING, tx((db, ctx, req) => kits.withdrawReview(db, ctx, req.params.id)));

/* ------------------------------------------------------------------ question bank */
const BANK = allow([...ROLES.HIRING, ...ROLES.PLATFORM]);
api.get('/question-bank', BANK, tx((db, ctx, req) => bank.listBank(db, ctx, {
  search: req.query.q || '', type: req.query.type || '', scope: req.query.scope || '', includeArchived: req.query.archived === '1'
})));
api.post('/question-bank', BANK, tx((db, ctx, req) => bank.createBankQuestion(db, ctx, req.body)));
api.patch('/question-bank/:id', BANK, tx((db, ctx, req) => bank.updateBankQuestion(db, ctx, req.params.id, req.body)));

/* ------------------------------------------------------------------ candidates */
api.get('/candidates', HIRING, tx((db, ctx, req, res) => {
  res.set('Cache-Control', 'private, no-store');
  return candidates.listCandidates(db, ctx, req.query);
}));
api.post('/candidates', HIRING, tx((db, ctx, req) => candidates.addCandidate(db, ctx, req.body).then((r) => ({
  id: r.candidate.id, name: r.candidate.full_name, applicationId: r.applicationId, match: r.match, reused: r.reused, jobTitle: r.jobTitle
}))));
api.post('/candidates/import', HIRING, tx((db, ctx, req) => candidates.importCandidates(db, ctx, req.body)));
api.get('/candidates/timeline', HIRING, tx((db, ctx) => candidates.recentTimeline(db, ctx)));
api.get('/candidates/duplicates', HIRING, tx((db, ctx) => merge.findDuplicates(db, ctx)));
api.post('/candidates/duplicates/dismiss', HIRING, tx((db, ctx, req) => merge.dismissDuplicate(db, ctx, req.body)));
api.post('/candidates/:id/merge', HIRING, tx((db, ctx, req) => merge.mergeCandidates(db, ctx, req.params.id, req.body)));
api.patch('/candidates/:id', HIRING, tx((db, ctx, req) => candidates.editCandidate(db, ctx, req.params.id, req.body)));
api.get('/candidates/:id/interviews', HIRING, tx((db, ctx, req, res) => {
  res.set('Cache-Control', 'private, no-store');
  return candidates.interviewHistory(db, ctx, req.params.id);
}));
api.get('/candidates/:id', HIRING, tx((db, ctx, req) => candidates.getCandidate(db, ctx, req.params.id)));
api.post('/candidates/:id/documents', HIRING, upload, tx((db, ctx, req) => docs.uploadCandidateDocument(db, ctx, req.params.id, fileOf(req), { docType: req.query.type || 'resume' })));
api.get('/candidates/:id/documents/:docId', HIRING, tx(async (db, ctx, req, res) => sendFile(res, await docs.downloadCandidateDocument(db, ctx, req.params.id, req.params.docId))));
api.post('/candidates/:id/documents/:docId/rematch', HIRING, tx((db, ctx, req) => docs.rematchResume(db, ctx, req.params.id, req.params.docId)));
api.delete('/candidates/:id/documents/:docId', HIRING, tx((db, ctx, req) => docs.deleteCandidateDocument(db, ctx, req.params.id, req.params.docId)));
api.post('/applications/:id/stage', HIRING, tx((db, ctx, req) => candidates.setStage(db, ctx, req.params.id, req.body)));
api.patch('/applications/:id/source', allow('org_admin','recruiter'), tx((db,ctx,req) => candidates.setSource(db,ctx,req.params.id,req.body)));

/* ------------------------------------------------------------------ candidate self-service */
api.get('/me/privacy', allow('candidate'), tx(privacy.myPrivacy));
api.patch('/me/voice-reminders', allow('candidate'), tx((db,ctx,req)=>ivr.setPreference(db,ctx,req.body)));
api.post('/me/privacy/code', allow('candidate'), tx(privacy.requestCode));
api.post('/me/privacy/requests', allow('candidate'), async (req,res) => {
  const result = await withTx(req.ctx, db => privacy.submit(db,req.ctx,req.body));
  if (!result) throw new HttpError(400,'Incorrect code. Please check and try again.');
  res.status(201).json(result);
});
api.post('/me/privacy/requests/:id/withdraw', allow('candidate'), tx((db,ctx,req)=>privacy.withdraw(db,ctx,req.params.id)));
api.get('/settings/privacy', ADMIN, tx(privacy.listRequests));
api.get('/settings/privacy/:id', ADMIN, tx((db,ctx,req)=>privacy.review(db,ctx,req.params.id)));
api.post('/settings/privacy/:id', ADMIN, tx((db,ctx,req)=>privacy.decide(db,ctx,req.params.id,req.body)));
api.get('/me/profile', allow('candidate'), tx(async (db, ctx) => {
  const c = await candidates.getCandidate(db, ctx, ctx.candidateId);
  const consents = await db.many(
    `SELECT DISTINCT ON (consent_type) consent_type, granted, policy_version, recorded_at FROM consent_records
     WHERE subject_type = 'candidate' AND subject_id = ANY($1::uuid[]) ORDER BY consent_type, recorded_at DESC`,
    [[ctx.candidateId, ...(await merge.mergedIds(db, ctx.candidateId))]]);
  return {
    name: c.name, email: c.email, phone: c.phone, location: c.location, resume: c.resume, otpVerified: c.otpVerified,
    applications: c.applications.map((a) => ({ jobTitle: a.jobTitle, stage: a.stage })), interviews: c.interviews.map(({ hasScorecard, ...i }) => i),
    consents: consents.map((x) => ({ type: x.consent_type, granted: x.granted, policy: x.policy_version, at: x.recorded_at })), org: ctx.tenantName
  };
}));

/* ------------------------------------------------------------------ interviews */
api.get('/interviews', allow([...ROLES.STAFF, 'candidate']), tx((db, ctx, req) => interviews.listInterviews(db, ctx, { status: req.query.status || 'All' })));
api.post('/interviews', HIRING, tx((db, ctx, req) => interviews.scheduleInterview(db, ctx, req.body)));
api.get('/interviews/slots', HIRING, tx((db, ctx, req) => interviews.suggestSlots(db, ctx, req.query)));
api.get('/interviews/scheduling', HIRING, tx(schedulingPreferences));
api.get('/interviews/schedule-options', HIRING, tx((db, ctx, req, res) => {
  res.set('Cache-Control', 'private, no-store');
  return scheduleOptions(db, ctx, req.query);
}));
api.post('/interviews/quick', HIRING, tx((db, ctx, req) => quickSchedule(db, ctx, req.body)));
api.get('/interviews/:id/calendar.ics', allow([...ROLES.STAFF, 'candidate']), tx(async (db, ctx, req, res) => {
  const iv = await interviews.loadInterview(db, req.params.id);
  if (!interviews.canAccessInterview(ctx, iv)) throw forbidden();
  if (iv.booking_from) throw new HttpError(409,'Choose an interview time first.');
  res.set('Cache-Control','private, no-store').attachment('interview.ics').type('text/calendar').send(calendarEvent(iv, ctx.email));
}));
api.get('/interviews/:id', allow([...ROLES.STAFF, 'candidate']), tx(async (db, ctx, req) => {
  const iv = await interviews.loadInterview(db, req.params.id);
  if (!interviews.canAccessInterview(ctx, iv)) throw forbidden();
  // Staff also get the liveness result, shown on the post-interview feedback badge.
  const spoof = ctx.kind === 'staff'
    ? await db.one('SELECT MAX(liveness_score) AS score, bool_or(is_spoof_detected) AS flagged FROM anti_spoof_events WHERE interview_id = $1', [iv.id])
    : null;
  return { ...interviews.interviewDto(iv, ctx), ...(spoof?.score != null ? { antiSpoof: { score: Math.round(Number(spoof.score)), flagged: Boolean(spoof.flagged) } } : {}) };
}));
api.post('/interviews/:id/accept', STAFF, tx((db, ctx, req) => interviews.acceptAssignment(db, ctx, req.params.id)));
api.post('/interviews/:id/decline', STAFF, tx((db, ctx, req) => interviews.declineAssignment(db, ctx, req.params.id, req.body)));
api.post('/interviews/:id/reschedule', HIRING, tx((db, ctx, req) => interviews.rescheduleInterview(db, ctx, req.params.id, req.body)));
api.get('/interviews/:id/available-times', allow('candidate'), tx((db,ctx,req) => interviews.candidateSlots(db,ctx,req.params.id)));
api.post('/interviews/:id/available-times', allow('candidate'), tx((db,ctx,req) => interviews.selectCandidateSlot(db,ctx,req.params.id,req.body)));
api.post('/interviews/:id/request-reschedule', allow([...ROLES.STAFF, 'candidate']), tx((db, ctx, req) => interviews.requestReschedule(db, ctx, req.params.id, req.body)));
api.post('/interviews/:id/cancel', HIRING, tx((db, ctx, req) => interviews.cancelInterview(db, ctx, req.params.id, req.body)));
api.post('/interviews/:id/resend-invite', HIRING, tx((db, ctx, req) => interviews.resendInvite(db, ctx, req.params.id, req.body)));
api.get('/interviews/:id/scorecard', STAFF, tx((db, ctx, req, res) => {
  res.set('Cache-Control', 'private, no-store');
  return interviews.scorecardForm(db, ctx, req.params.id);
}));
api.post('/interviews/:id/scorecard', STAFF, tx((db, ctx, req) => interviews.submitScorecard(db, ctx, req.params.id, req.body)));
api.post('/interviews/:id/draft-feedback', STAFF, tx((db, ctx, req) => interviews.draftFeedback(db, ctx, req.params.id, req.body)));

/* ------------------------------------------------------------------ interview room */
const ROOM = allow([...ROLES.STAFF, 'candidate']);
api.use('/interviews/:id/room', (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});
api.get('/interviews/:id/room', ROOM, tx((db, ctx, req) => room.getRoom(db, ctx, req.params.id)));
api.post('/interviews/:id/room/otp', ROOM, tx((db, ctx, req) => room.sendRoomOtp(db, ctx, req.params.id)));
const roomEntry = action => async (req, res) => {
  if (req.ctx.kind === 'candidate' && req.body?.code) {
    await checkOtpAttempt(req.ctx, (db) => room.verifyRoomOtp(db, req.ctx, req.params.id, req.body.code));
  }
  res.json(await withTx(req.ctx, (db) => action(db, req.ctx, req.params.id, { ...req.body, userAgent: req.get('user-agent') })));
};
api.post('/interviews/:id/room/consent', allow('candidate'), roomEntry(room.prepareConsent));
api.post('/interviews/:id/room/camera-presence',allow('candidate'),
  tx((db,ctx,req)=>room.cameraPresence(db,ctx,req.params.id,req.body)));
api.post('/interviews/:id/room/join', ROOM, roomEntry(room.joinRoom));
api.get('/interviews/:id/room/events', ROOM, async (req, res) => {
  await withTx(req.ctx, (db) => room.roomParticipantCheck(db, req.ctx, req.params.id));
  subscribe(req.params.id, res, { role: req.ctx.role, name: req.ctx.name });
});
api.post('/interviews/:id/room/recording', ROOM, tx((db,ctx,req) => room.captureControl(db,ctx,req.params.id,req.body)));
api.post('/interviews/:id/room/recording/clip', ROOM, express.raw({type:'video/webm',limit:'24mb'}),
  tx((db,ctx,req) => room.saveCapture(db,ctx,req.params.id,req.get('X-Capture-Key'),req.body)));
api.post('/interviews/:id/room/chat', ROOM, tx((db, ctx, req) => room.sendChat(db, ctx, req.params.id, req.body)));
api.post('/interviews/:id/room/transcript', ROOM, tx((db, ctx, req) => room.addTranscript(db, ctx, req.params.id, req.body)));
api.get('/interviews/:id/room/notes', STAFF, tx((db, ctx, req) => room.getNotes(db, ctx, req.params.id)));
api.put('/interviews/:id/room/notes', STAFF, tx((db, ctx, req) => room.saveNotes(db, ctx, req.params.id, req.body)));
api.post('/interviews/:id/room/bookmarks', STAFF, tx((db, ctx, req) => room.addBookmark(db, ctx, req.params.id, req.body)));
api.post('/interviews/:id/room/whiteboard/stroke', ROOM, tx((db, ctx, req) => room.addStroke(db, ctx, req.params.id, req.body)));
api.post('/interviews/:id/room/whiteboard/clear', ROOM, tx((db, ctx, req) => room.clearWhiteboard(db, ctx, req.params.id)));
api.put('/interviews/:id/room/whiteboard/text', ROOM, tx((db, ctx, req) => room.setWhiteboardText(db, ctx, req.params.id, req.body)));
api.post('/interviews/:id/room/whiteboard/snapshot', STAFF, tx((db, ctx, req) => room.snapshotWhiteboard(db, ctx, req.params.id, req.body)));
api.post('/interviews/:id/room/ai-turn', allow('candidate'), async (req, res) => {
  res.json(await room.aiTurn(req.ctx, req.params.id, req.body));
  runInlineJobs();
});
api.post('/interviews/:id/room/end', ROOM, tx((db, ctx, req) => room.endRoom(db, ctx, req.params.id)));
api.post('/interviews/:id/room/feedback', allow('candidate'), tx((db, ctx, req) => room.submitRoomFeedback(db, ctx, req.params.id, req.body)));

/* ------------------------------------------------------------------ work queue */
api.get('/queue', TENANT_STAFF, tx((db, ctx, req) => queue.listTasks(db, ctx, { filter: req.query.filter || 'Open' })));
api.post('/queue/:id/claim', TENANT_STAFF, tx((db, ctx, req) => queue.claimTask(db, ctx, req.params.id)));
api.post('/queue/:id/release', TENANT_STAFF, tx((db, ctx, req) => queue.releaseTask(db, ctx, req.params.id)));
api.post('/queue/:id/complete', TENANT_STAFF, tx((db, ctx, req) => queue.completeTask(db, ctx, req.params.id, req.body)));
api.post('/queue/:id/handoff', TENANT_STAFF, tx((db, ctx, req) => queue.handoffTask(db, ctx, req.params.id, req.body)));

/* ------------------------------------------------------------------ reports */
api.get('/reports', STAFF, tx((db, ctx, req) => reports.listReports(db, ctx, { jobId: req.query.jobId || null })));
api.get('/reports/:id', STAFF, tx((db, ctx, req) => reports.getReport(db, ctx, req.params.id)));
api.get('/reports/:id/transcript.vtt', STAFF, tx(async (db, ctx, req, res) => {
  const report = await reports.getReport(db, ctx, req.params.id);
  await audit(db, ctx, { entityType: 'report', entityId: report.id, action: 'exported',
    summary: 'Exported interview captions', refs: { interview_id: report.id, candidate_id: report.candidateId } });
  res.set('Cache-Control', 'no-store').attachment('interview.vtt').type('text/vtt').send(reports.toWebVtt(report.transcript));
}));
api.get('/reports/:id/export.txt', STAFF, tx(async (db, ctx, req, res) => {
  const r = await reports.getReport(db, ctx, req.params.id);
  await audit(db, ctx, { entityType: 'report', entityId: req.params.id, action: 'exported', summary: `Exported evidence report for ${r.candidateName}`, refs: { candidate_id: r.candidateId, interview_id: req.params.id } });
  res.type('text/plain; charset=utf-8').attachment(`senoryx-report-${r.candidateName.replace(/\W+/g, '-').toLowerCase()}.txt`).send(reports.reportToText(r, ctx.tenantName));
}));
api.get('/media/:id', STAFF, tx(async (db, ctx, req, res) => {
  const m = await db.one('SELECT m.*, i.interviewer_user_id FROM room_media_assets m JOIN interviews i ON i.id = m.interview_id WHERE m.id = $1 AND m.deleted_at IS NULL AND m.retention_until > NOW()', [req.params.id]);
  if (!m) throw notFound('File');
  if (!ROLES.HIRING.includes(ctx.role) && m.interviewer_user_id !== ctx.userId) throw forbidden();
  const body = await getObject(m.s3_bucket, m.s3_key);
  if (m.asset_type === 'video_recording') {
    await audit(db, ctx, {entityType:'interview',entityId:m.interview_id,action:'recording_viewed',
      summary:'Opened a browser recording', refs:{interview_id:m.interview_id}});
    res.set({'Cache-Control':'private, no-store','Accept-Ranges':'bytes'}).type('video/webm');
    const range = req.range(body.length);
    if (range === -1) return res.status(416).set('Content-Range','bytes */'+body.length).end();
    if (Array.isArray(range) && range.type === 'bytes' && range.length === 1) {
      const {start,end} = range[0];
      return res.status(206).set('Content-Range',`bytes ${start}-${end}/${body.length}`).send(body.subarray(start,end+1));
    }
    return res.send(body);
  }
  res.type(m.asset_type === 'whiteboard_png' ? 'image/png' : 'application/octet-stream').set('Cache-Control', 'private, max-age=300').send(body);
}));

/* ------------------------------------------------------------------ availability & calendar */
api.get('/calendar/google/start', TENANT_STAFF, (req, res) => res.redirect(experts.googleAuthUrl(req.ctx)));
api.get('/calendar/google/callback', TENANT_STAFF, async (req, res) => {
  try {
    await withTx(req.ctx, (db) => experts.googleCallback(db, req.ctx, req.query));
    res.redirect('/#/availability?calendar=connected');
  } catch (err) {
    res.redirect(`/#/availability?calendar_error=${encodeURIComponent(err.message)}`);
  }
});
api.post('/calendar/disconnect', TENANT_STAFF, tx((db, ctx) => experts.disconnectCalendar(db, ctx)));
api.post('/calendar/sync', TENANT_STAFF, tx(experts.syncCalendar));

/* ------------------------------------------------------------------ team, settings, billing */
api.get('/team', TENANT_STAFF, tx((db, ctx) => settings.listTeam(db, ctx)));
api.post('/team/invite', ADMIN, tx((db, ctx, req) => settings.inviteMember(db, ctx, req.body)));
api.patch('/team/:id', ADMIN, tx((db, ctx, req) => settings.updateMember(db, ctx, req.params.id, req.body)));
api.get('/settings/ats', ADMIN, tx((db,ctx,req)=>settings.listAts(db,ctx,req.query)));
api.post('/settings/ats/deliveries/:id/replay', ADMIN, tx((db,ctx,req)=>settings.replayDelivery(db,ctx,req.params.id,req.body)));
api.post('/settings/ats/keys', ADMIN, tx((db, ctx, req) => settings.createApiKey(db, ctx, req.body)));
api.delete('/settings/ats/keys/:id', ADMIN, tx((db, ctx, req) => settings.revokeApiKey(db, ctx, req.params.id)));
api.post('/settings/ats/webhooks', ADMIN, tx((db, ctx, req) => settings.saveWebhook(db, ctx, req.body)));
api.post('/settings/ats/webhooks/:id/test', ADMIN, tx((db, ctx, req) => settings.testWebhook(db, ctx, req.params.id)));
api.get('/settings/organization', ADMIN, tx((db,ctx)=>organization.profile(db,ctx)));
api.put('/settings/organization', ADMIN, tx((db,ctx,req)=>organization.saveProfile(db,ctx,req.body)));
api.get('/organization', allow('org_admin','recruiter'), tx((db,ctx)=>organization.publicOrganization(db,ctx.tenantId)));
api.get('/settings/compliance', HIRING, tx((db, ctx) => settings.getCompliance(db, ctx)));
api.patch('/settings/compliance', ADMIN, tx((db, ctx, req) => settings.updateCompliance(db, ctx, req.body)));
api.get('/billing', HIRING, tx((db, ctx) => settings.billing(db, ctx)));
api.post('/billing/quote', ADMIN, tx((db,ctx,req) => billing.quote(db,ctx,req.body)));
api.post('/billing/checkout', ADMIN, tx((db,ctx,req) => billing.startCheckout(db,ctx,req.body)));
api.post('/billing/checkout/:id/refresh', ADMIN, tx((db,ctx,req) => billing.reconcile(db,ctx,req.params.id)));
api.post('/billing/checkout/:id/simulate', ADMIN, tx((db,ctx,req) => billing.simulate(db,ctx,req.params.id,req.body)));
api.get('/billing/invoices/:id', ADMIN, tx(async (db,ctx,req,res) => sendFile(res,await billing.invoice(db,ctx,req.params.id))));
api.get('/platform/payouts', PLATFORM, tx(db => billing.payouts(db)));
api.post('/platform/payouts/:id/simulate', PLATFORM, tx((db,ctx,req) => billing.reviewPayout(db,ctx,req.params.id,req.body)));

/* ------------------------------------------------------------------ alerts & comms */
api.get('/alerts', TENANT_STAFF, tx((db, ctx) => settings.listAlerts(db, ctx)));
api.post('/alerts/read', TENANT_STAFF, tx((db, ctx, req) => settings.markAlertsRead(db, ctx, req.body || {})));
api.get('/notifications/rules', HIRING, tx((db, ctx) => settings.listRules(db, ctx)));
api.get('/notifications/sms', HIRING, tx(sms.inbox));
api.post('/notifications/sms/preview', HIRING, async(req,res)=>res.json(await sms.preview(req.body)));
api.post('/notifications/sms/:id/reply', allow('org_admin','recruiter'), tx((db,ctx,req)=>sms.manualReply(db,ctx,req.params.id,req.body)));
api.patch('/notifications/rules/:id', ADMIN, tx((db, ctx, req) => settings.updateRule(db, ctx, req.params.id, req.body)));
api.get('/notifications/deliveries', HIRING, tx((db, ctx) => settings.listDeliveries(db, ctx)));
api.post('/notifications/deliveries/:id/simulate', ADMIN, tx((db,ctx,req)=>ivr.simulate(db,req.params.id,req.body)));
api.post('/notifications/send', HIRING, tx((db, ctx, req) => settings.sendManual(db, ctx, req.body)));

/* ------------------------------------------------------------------ audit history */
api.get('/history', HIRING, tx((db, ctx, req) => settings.history(db, ctx, { user: req.query.user || '', module: req.query.module || '', before: req.query.before || null })));
api.get('/history.csv', HIRING, tx(async (db, ctx, req, res) => {
  const csv = await settings.historyCsv(db, ctx, { user: req.query.user || '', module: req.query.module || '' });
  res.type('text/csv; charset=utf-8').attachment(`senoryx-audit-${new Date().toISOString().slice(0, 10)}.csv`).send(csv);
}));

/* ------------------------------------------------------------------ external experts */
api.get('/platform/experts/:id/documents/:docId', PLATFORM, async (req,res) => {
  const file = await withTx(req.ctx, db => platform.downloadKyc(db,req.ctx,req.params.id,req.params.docId));
  sendFile(res,file);
});
api.post('/platform/experts/:id/documents/:docId', PLATFORM,
  tx((db,ctx,req) => platform.reviewKyc(db,ctx,req.params.id,req.params.docId,req.body)));
api.get('/platform/experts/:id/introduction', PLATFORM, tx(async (db,ctx,req,res) => {
  const row = await db.one('SELECT intro_bucket, intro_key FROM expert_profiles WHERE id=$1 AND intro_key IS NOT NULL AND intro_expires_at>NOW()',[req.params.id]);
  if (!row) throw notFound('Introduction');
  res.type('video/webm').set('Cache-Control','private, no-store').send(await getObject(row.intro_bucket,row.intro_key));
}));
api.get('/expert/earnings', allow('external_expert'), tx((db, ctx) => experts.earnings(db, ctx)));
api.get('/expert/earnings/:invoice/invoice.txt', allow('external_expert'), tx(async (db, ctx, req, res) => {
  const inv = await experts.payoutInvoice(db, ctx, req.params.invoice);
  res.type('text/plain; charset=utf-8').attachment(`senoryx-${inv.invoice.toLowerCase()}.txt`).send(inv.text);
}));

/* ------------------------------------------------------------------ platform superadmin */
api.get('/platform/inquiries', PLATFORM, tx((db,ctx,req,res)=>{
  res.set('Cache-Control','private, no-store');
  return sales.inbox(db,ctx,req.query);
}));
api.patch('/platform/inquiries/:id', PLATFORM, tx((db,ctx,req)=>sales.updateInquiry(db,ctx,req.params.id,req.body)));
api.delete('/platform/inquiries/:id', PLATFORM, tx((db,ctx,req)=>sales.removeInquiry(db,ctx,req.params.id)));
api.post('/platform/demo-slots', PLATFORM, tx((db,ctx,req)=>sales.publishSlot(db,ctx,req.body)));
api.delete('/platform/demo-slots/:id', PLATFORM, tx((db,ctx,req)=>sales.withdrawSlot(db,ctx,req.params.id)));
api.get('/platform/orgs', PLATFORM, tx((db, ctx) => platform.listOrgs(db, ctx)));
api.post('/platform/orgs', PLATFORM, tx((db, ctx, req) => platform.provisionOrg(db, ctx, req.body)));
api.post('/platform/orgs/:id/status', PLATFORM, tx((db, ctx, req) => platform.setOrgStatus(db, ctx, req.params.id, req.body)));
api.get('/platform/plans', PLATFORM, tx((db, ctx) => platform.listPlans(db, ctx)));
api.patch('/platform/plans/:id', PLATFORM, tx((db, ctx, req) => platform.updatePlan(db, ctx, req.params.id, req.body)));
api.get('/platform/voices', allow([...ROLES.STAFF, ...ROLES.PLATFORM]), tx((db, ctx) => platform.voiceProfiles(db, ctx)));
api.post('/platform/voices', PLATFORM, tx((db, ctx, req) => platform.saveVoiceProfile(db, ctx, req.body)));
api.post('/platform/voices/default', PLATFORM, tx((db, ctx, req) => platform.setDefaultVoice(db, ctx, req.body)));
api.get('/platform/usage', PLATFORM, tx((db, ctx) => platform.usage(db, ctx)));
api.get('/platform/jobs', PLATFORM, tx((db, ctx) => bgJobs.jobsOverview(db, ctx)));
api.get('/platform/jobs/failed', PLATFORM, tx((db, ctx, req) => bgJobs.listFailedJobs(db, ctx, req.query)));
api.post('/platform/jobs/failed/replay', PLATFORM, tx((db, ctx, req) => bgJobs.replayFailedJobs(db, ctx, req.body)));
api.post('/platform/jobs/failed/dismiss', PLATFORM, tx((db, ctx, req) => bgJobs.dismissFailedJobs(db, ctx, req.body)));
api.post('/platform/jobs/:id/run-now', PLATFORM, tx((db, ctx, req) => bgJobs.runJobNow(db, ctx, req.params.id)));
api.get('/platform/experts', PLATFORM, tx((db, ctx) => platform.listExperts(db, ctx)));
api.post('/platform/experts/:id/review', PLATFORM, tx((db, ctx, req) => platform.reviewExpert(db, ctx, req.params.id, req.body)));

/* ------------------------------------------------------------------ copilot */
api.post('/copilot', TENANT_STAFF, async (req, res) => {
  res.json(await runCopilot(req.ctx, { text: req.body?.text, channel: req.body?.channel, sessionId: req.body?.sessionId }));
  runInlineJobs();
});

api.use((req, _res, next) => next(new HttpError(404, `No API route for ${req.method} ${req.path}`)));

