// Interview room: verified join (candidate email OTP + DPDP consents + device
// check), live transcript, bookmarks, collaborative whiteboard, AI interviewer
// turns, end-of-call and candidate experience feedback.
import { z } from 'zod';
import { config } from '../config.js';
import { withTx } from '../db.js';
import { parse, forbidden, conflict, badRequest, otpCode, hashOtp, maskEmail, MODE_LABEL } from '../lib/util.js';
import { audit, createAlert } from './events.js';
import { completeTasksFor } from './queue.js';
import { sendOtpNow } from './notify.js';
import { joinConfig } from './videosdk.js';
import { putObject, deleteObject } from './storage.js';
import { publish } from './realtime.js';
import { interviewerTurn, logUsage } from './ai.js';
import { interviewerKey } from './aiWorkspace.js';
import { loadInterview, canAccessInterview, interviewDto, completeInterview, KIT_SCOPE } from './interviews.js';
import { ROLES, can, verifyOtp } from '../auth.js';

import { publicOrganization, POLICY_VERSION } from './organization.js';
export { POLICY_VERSION };
const VERIFIED_WINDOW = "INTERVAL '12 hours'";

function roomRole(ctx, iv) {
  if (ctx.kind === 'candidate') return 'candidate';
  if (iv.interviewer_user_id && iv.interviewer_user_id === ctx.userId) return 'host';
  if (can(ctx, ROLES.HIRING)) return 'observer';
  return null;
}

async function access(db, ctx, id) {
  const iv = await loadInterview(db, id);
  if (!canAccessInterview(ctx, iv)) throw forbidden('You are not part of this interview.');
  if (iv.booking_from) throw conflict('Choose an interview time under My Interviews before opening the room.');
  const role = roomRole(ctx, iv);
  if (!role) throw forbidden('You are not part of this interview.');
  return { iv, role };
}

function requiredConsents(policy) {
  return [
    'recording_transcription',
    ...(policy.requireDpdpConsent ? ['data_processing_dpdp'] : []),
    ...(policy.requireAntiSpoof ? ['ai_face_anti_spoof'] : [])
  ];
}

async function otpVerified(db, iv, ctx) {
  return Boolean(await db.val(
    `SELECT 1 FROM otp_verifications WHERE interview_id = $1 AND target_email = $2
     AND purpose = 'candidate_room_join' AND verified_session_hash=$3 AND verified_at > NOW() - ${VERIFIED_WINDOW} LIMIT 1`,
    [iv.id, iv.candidate_email, ctx.roomSessionHash]
  ));
}

async function participantFor(db, ctx, iv, role) {
  if (role === 'candidate') return db.one(`SELECT * FROM interview_participants WHERE interview_id = $1 AND participant_type = 'candidate'`, [iv.id]);
  if (role === 'host') return db.one(`SELECT * FROM interview_participants WHERE interview_id = $1 AND user_id = $2 AND room_role = 'host' ORDER BY created_at LIMIT 1`, [iv.id, ctx.userId]);
  return db.one(`SELECT * FROM interview_participants WHERE interview_id = $1 AND user_id = $2 AND room_role = 'observer'`, [iv.id, ctx.userId]);
}

const segDto = (s) => ({ id: s.id, seq: s.sequence_no, role: s.speaker_role, name: s.speaker_name, text: s.transcript_text, startMs: s.start_ms, endMs: s.end_ms });

async function canTranscribe(db, iv) {
  if (iv.interview_mode !== 'human_video' || iv.status !== 'in_progress') return false;
  return Boolean(await db.val(`SELECT granted FROM consent_records
    WHERE interview_id=$1 AND subject_type='candidate' AND subject_id=$2
      AND consent_type='recording_transcription' AND EXISTS (
        SELECT 1 FROM interview_participants WHERE interview_id=$1 AND participant_type='candidate'
          AND joined_at IS NOT NULL AND left_at IS NULL)
    ORDER BY recorded_at DESC LIMIT 1`, [iv.id, iv.candidate_id]));
}

/** Everything the room screen needs, filtered by who is asking. */
export async function getRoom(db, ctx, id) {
  const { iv, role } = await access(db, ctx, id);
  const isStaff = role !== 'candidate';
  const participant = await participantFor(db, ctx, iv, role);
  const cand = await db.one(`SELECT c.full_name, c.email, c.resume_summary, a.ai_match_score FROM candidates c JOIN applications a ON a.id = $2 WHERE c.id = $1`, [iv.candidate_id, iv.application_id]);
  const questions = await (isStaff ? db.many(`SELECT id, question_text, sample_answer, question_type FROM job_round_questions WHERE job_id = $1 AND ${KIT_SCOPE} ORDER BY question_order, created_at`, [iv.job_id, iv.round_id]) : []);
  const transcript = await db.many('SELECT * FROM interview_transcript_segments WHERE interview_id = $1 ORDER BY sequence_no', [id]);
  const bookmarks = await (isStaff ? db.many(`SELECT b.id, b.note, b.timestamp_ms, u.full_name AS by FROM interview_bookmarks b LEFT JOIN users u ON u.id = b.created_by WHERE b.interview_id = $1 ORDER BY b.created_at`, [id]) : []);
  const wb = await db.one('SELECT latest_elements_json, latest_text_content, revision_count FROM whiteboard_sessions WHERE interview_id = $1', [id]);
  const spoof = await db.one('SELECT liveness_score, face_match_score, is_spoof_detected, raw_signal_json FROM anti_spoof_events WHERE interview_id = $1 ORDER BY captured_at DESC LIMIT 1', [id]);
  const feedback = await (role === 'candidate' ? db.one('SELECT experience_rating FROM candidate_room_feedback WHERE interview_id = $1', [id]) : null);
  const organization = await publicOrganization(db,iv.tenant_id);
  const required = requiredConsents(organization.policy);
  const org = organization.policy.name;
  const verified = isStaff || await otpVerified(db, iv, ctx);
  const admitted = verified && (isStaff || participant?.room_session_hash === ctx.roomSessionHash);
  const consents = role === 'candidate' && verified
    ? (await db.many(`SELECT DISTINCT ON (consent_type) consent_type, granted FROM consent_records WHERE interview_id = $1 AND subject_type = 'candidate' ORDER BY consent_type, recorded_at DESC`, [id]))
      .filter((c) => c.granted).map((c) => c.consent_type)
    : [];
  const motion = await db.val("SELECT motion_check FROM interview_participants WHERE interview_id=$1 AND participant_type='candidate'", [id]);
  const candidateId = role === 'host' && config.videosdk.enabled
    ? await db.val("SELECT id FROM interview_participants WHERE interview_id=$1 AND participant_type='candidate'", [id]) : null;
  const joined = Boolean(admitted && participant?.joined_at && !participant?.left_at) || (role === 'observer' && iv.status === 'in_progress');
  const isAi = iv.interview_mode !== 'human_video';
  const details = isStaff && joined ? await db.one(`SELECT j.jd_raw_text AS description, j.department, j.location,
    (SELECT d.extracted_text FROM candidate_documents d WHERE d.candidate_id=$2 AND d.doc_type='resume' AND d.is_primary AND (d.expires_at IS NULL OR d.expires_at>NOW()) LIMIT 1) AS resume
    FROM jobs j WHERE j.id=$1`, [iv.job_id, iv.candidate_id]) : undefined;
  return {
    details,
    privateNotes: role === 'host' && joined && !isAi && iv.status === 'in_progress' && ctx.tenantId === iv.tenant_id
      ? await readNotes(db, ctx, id) : undefined,
    voice: isAi ? await db.one(`SELECT v.name,v.locale FROM tenant_settings s JOIN ai_voice_profiles v
      ON v.id=s.default_voice_profile_id WHERE s.tenant_id=$1 AND v.is_active`,[iv.tenant_id]) : null,
    interview: interviewDto(iv),
    orgName: org,
    me: { role, name: ctx.name, participantId: participant?.id || null },
    lobby: {
      needsOtp: role === 'candidate' && !verified,
      otpEmail: role === 'candidate' ? maskEmail(cand.email) : null,
      requiredConsents: role === 'candidate' ? required : [],
      grantedConsents: consents,
      policyVersion: organization.version,
      organization: role==='candidate' ? organization : undefined
    },
    joined,
    presenceReceipt: joined && !isStaff && iv.status==='in_progress' ? participant?.presence_receipt : null,
    canTranscribe: joined && role !== 'observer' && await canTranscribe(db, iv),
    ended: ['completed', 'cancelled', 'no_show', 'failed'].includes(iv.status),
    partnerLabel: isAi ? `Senoryx ${MODE_LABEL[iv.interview_mode]}` : role === 'candidate' ? `${iv.interviewer_name || 'Interviewer'} (Interviewer)` : cand.full_name,
    candidate: { name: cand.full_name, email: isStaff ? cand.email : undefined, resume: isStaff ? cand.resume_summary : undefined, match: isStaff ? cand.ai_match_score : undefined },
    questions: questions.map((q) => ({ id: q.id, q: q.question_text, sample: q.sample_answer, type: q.question_type })),
    transcript: isStaff || joined ? transcript.map(segDto) : [],
    bookmarks: bookmarks.map((b) => ({ id: b.id, note: b.note, atMs: b.timestamp_ms, by: b.by })),
    whiteboard: isStaff || joined ? { strokes: wb?.latest_elements_json || [], text: wb?.latest_text_content || '', revision: wb?.revision_count || 0 } : { strokes: [], text: '', revision: 0 },
    motion: isStaff || joined ? motion : null,
    antiSpoof: (isStaff || joined) && spoof ? { score: spoof.liveness_score, faceMatch: spoof.face_match_score, flagged: spoof.is_spoof_detected, simulated: Boolean(spoof.raw_signal_json?.simulated) } : null,
    aiState: isAi && (isStaff || joined) ? iv.ai_agent_state_json : undefined,
    canGiveFeedback: role === 'candidate' && admitted && iv.status === 'completed',
    feedbackSubmitted: admitted && Boolean(feedback),
    media: participant && joined && iv.status === 'in_progress' ? joinConfig(iv.provider_room_id, { participantId: participant.id, candidateId, isHost: role === 'host' }) : { enabled: false },
    canEnd: joined && (role === 'host' || (role === 'candidate' && isAi))
  };
}

/** Sends the room-entry OTP to the candidate's email. */
export async function sendRoomOtp(db, ctx, id) {
  const { iv, role } = await access(db, ctx, id);
  if (role !== 'candidate') throw badRequest('Only candidates verify with a code.');
  if (['completed', 'cancelled'].includes(iv.status)) throw conflict(`This interview is ${iv.status}.`);
  const recent = await db.val(`SELECT COUNT(*) FROM otp_verifications WHERE interview_id = $1 AND purpose = 'candidate_room_join' AND created_at > NOW() - INTERVAL '10 minutes'`, [id]);
  if (Number(recent) >= 5) throw badRequest('Too many codes requested. Please wait a few minutes.');
  const code = otpCode();
  await db.query(
    `INSERT INTO otp_verifications (tenant_id, target_email, purpose, interview_id, code_hash, expires_at) VALUES ($1,$2,'candidate_room_join',$3,$4, NOW() + INTERVAL '10 minutes')`,
    [iv.tenant_id, iv.candidate_email, id, hashOtp(code)]
  );
  const r = await sendOtpNow(db, iv.tenant_id, { channel: 'email', to: iv.candidate_email, code, entityType: 'interview', entityId: id });
  return { sentTo: maskEmail(iv.candidate_email), devCode: r.devCode };
}

/** Verifies a room OTP. Call in its own transaction so failed attempts are counted. */
export async function verifyRoomOtp(db, ctx, id, code) {
  const { iv, role } = await access(db, ctx, id);
  if (role !== 'candidate') return true;
  if (!/^\d{6}$/.test(String(code || ''))) throw badRequest('Enter the 6-digit code from your email.');
  const ok = await verifyOtp(db, { email: iv.candidate_email, purpose: 'candidate_room_join', code, interviewId: id, roomSessionHash: ctx.roomSessionHash });
  if (ok) {
    await db.query(
      'UPDATE candidates SET otp_verified = TRUE WHERE id = $1 AND email = $2 AND NOT otp_verified',
      [iv.candidate_id, iv.candidate_email]
    );
  }
  return ok;
}

const JoinInput = z.object({
  policyVersion: z.string().max(80).optional(),
  consentId: z.string().uuid().optional(),
  consents: z.object({
    recording_transcription: z.boolean().optional(), ai_face_anti_spoof: z.boolean().optional(), data_processing_dpdp: z.boolean().optional(),
    camera_presence: z.boolean().optional()
  }).optional().default({}),
  device: z.object({
    camera: z.boolean().default(false), microphone: z.boolean().default(false), speaker: z.boolean().default(true),
    latencyMs: z.coerce.number().int().min(0).max(60000).optional(), browser: z.string().max(300).optional()
  }).optional(),
  motion: z.enum(['completed', 'incomplete', 'unavailable']).optional(),
  userAgent: z.string().max(400).optional()
});

async function entryAccess(db, ctx, id) {
  await db.query('SELECT id FROM interviews WHERE id=$1 FOR UPDATE', [id]);
  const { iv, role } = await access(db, ctx, id);
  if (['completed', 'cancelled', 'no_show', 'failed'].includes(iv.status)) throw conflict(`This interview is ${statusWord(iv.status)}.`);
  if (role === 'candidate' && iv.status !== 'in_progress' && iv.completion_deadline_at && new Date(iv.completion_deadline_at) < new Date()) {
    throw conflict('This interview deadline has passed. Request a new time from the recruiter.');
  }
  if (role === 'candidate' && !await otpVerified(db, iv, ctx)) throw badRequest('Verify the code sent to your email first.');
  return { iv, role };
}

async function checkChoices(db, iv, d) {
  if (d.consents.camera_presence && !d.consents.ai_face_anti_spoof)
    throw badRequest('Enable the camera motion check before choosing in-call checks.');
  const current = await publicOrganization(db,iv.tenant_id,true);
  const {privacyNotice,privacyUrl,privacyEmail} = current.policy;
  // Older API clients may omit the version only without a custom notice.
  if ((d.policyVersion !== undefined || privacyNotice || privacyUrl || privacyEmail) && d.policyVersion !== current.version) {
    throw conflict('The privacy notice changed. Reload the interview and review the current choices.');
  }
  const missing = requiredConsents(current.policy).filter(c => d.consents[c] !== true);
  if (missing.length) throw badRequest(`Please accept the required consent${missing.length > 1 ? 's' : ''} to continue: ${missing.map(consentLabel).join(', ')}.`);
  return current;
}

// One timestamp for the whole submission. Use the recording row as the receipt.
async function recordChoices(db, ctx, iv, d, current) {
  // A new choice invalidates any in-call permission from a previous receipt.
  await db.query(`UPDATE interview_participants SET presence_receipt=NULL WHERE interview_id=$1
    AND participant_type='candidate' AND presence_receipt IS NOT NULL`,[iv.id]);
  const rows = await db.many(`INSERT INTO consent_records
    (tenant_id, subject_type, subject_id, interview_id, consent_type, policy_version, granted, ip_address, user_agent, recorded_at,policy_snapshot,notice_version)
    SELECT $1,'candidate',$2,$3,key,$4,value::boolean,$5,$6,statement_timestamp(),
      CASE WHEN key='recording_transcription' THEN $8::jsonb END, $9
    FROM jsonb_each_text($7::jsonb) RETURNING id, consent_type, recorded_at`,
    [iv.tenant_id, iv.candidate_id, iv.id, POLICY_VERSION, ipOrNull(ctx.ip), d.userAgent || null, JSON.stringify(d.consents),JSON.stringify(current.policy),current.version]);
  const row = rows.find(r => r.consent_type === 'recording_transcription');
  return { consentId: row.id, recordedAt: row.recorded_at };
}

// The transaction commits before the browser can begin the optional camera challenge.
// This does not admit a participant, start a call or issue a VideoSDK token.
export async function prepareConsent(db, ctx, id, input) {
  const d = parse(JoinInput.pick({consents:true, userAgent:true,policyVersion:true}), input);
  const { iv, role } = await entryAccess(db, ctx, id);
  if (role !== 'candidate') throw forbidden();
  const current = await checkChoices(db, iv, d);
  return recordChoices(db, ctx, iv, d, current);
}

async function verifyReceipt(db, iv, d, version) {
  const rows = await db.many(`SELECT id, consent_type, granted, policy_version,notice_version FROM consent_records
    WHERE interview_id=$1 AND subject_id=$2 AND subject_type='candidate'
      AND recorded_at = (SELECT MAX(recorded_at) FROM consent_records WHERE interview_id=$1
        AND subject_id=$2 AND subject_type='candidate')
      AND recorded_at > NOW() - INTERVAL '10 minutes'`, [iv.id, iv.candidate_id]);
  if (!rows.some(r => r.id === d.consentId && r.consent_type === 'recording_transcription') ||
      rows.length !== Object.keys(d.consents).length ||
      rows.some(r => r.policy_version !== POLICY_VERSION || r.notice_version !== version || r.granted !== d.consents[r.consent_type])) {
    throw conflict('Consent changed or expired. Confirm your choices again.');
  }
}

export async function joinRoom(db, ctx, id, input) {
  const d = parse(JoinInput, input);
  const { iv, role } = await entryAccess(db, ctx, id);
  let participant = await participantFor(db, ctx, iv, role);
  let policyVersion;
  if (role === 'candidate') {
    const current = await checkChoices(db, iv, d);
    policyVersion = current.version;
    if (d.consents.camera_presence && !d.consentId) throw badRequest('Confirm in-call camera consent before joining.');
    if (d.motion && (!d.consentId || !d.consents.ai_face_anti_spoof)) {
      throw badRequest('Confirm camera consent before the motion check.');
    }
    if (d.consentId) await verifyReceipt(db, iv, d, policyVersion);
    else await recordChoices(db, ctx, iv, d, current); // Direct join without a camera challenge.
  }
  if (role === 'observer' && !participant) {
    participant = await db.one(
      `INSERT INTO interview_participants (tenant_id, interview_id, participant_type, user_id, room_role, can_end_for_all) VALUES ($1,$2,'observer',$3,'observer',FALSE) RETURNING *`,
      [iv.tenant_id, id, ctx.userId]
    );
  }
  if (!participant) throw forbidden('You are not a participant in this interview.');
  if (d.device) {
    await db.query(
      `INSERT INTO interview_device_checks (tenant_id, interview_id, participant_id, camera_ok, microphone_ok, speaker_ok, latency_ms, browser_info) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [iv.tenant_id, id, participant.id, d.device.camera, d.device.microphone, d.device.speaker, d.device.latencyMs ?? null, d.device.browser || d.userAgent || null]
    );
  }
  await db.query(`UPDATE interview_participants SET joined_at = COALESCE(joined_at, NOW()), left_at = NULL,
    room_session_hash=$2,presence_receipt=$3 WHERE id=$1`, [participant.id, ctx.roomSessionHash || null,
      role==='candidate' && d.consents.camera_presence ? d.consentId : null]);
  const startsCall = role === 'candidate' || role === 'host';
  if (startsCall && ['scheduled', 'invited', 'reschedule_requested'].includes(iv.status)) {
    await db.query(`UPDATE interviews SET status = 'in_progress', actual_started_at = COALESCE(actual_started_at, NOW()) WHERE id = $1`, [id]);
    await completeTasksFor(db, ctx, { interviewId:id, categories:['reminder_followup','sms_followup'], note:'Interview started' });
  }

  // Browser observations are advisory. They are never treated as identity proof.
  if (role === 'candidate' && d.consents.ai_face_anti_spoof) {
    const motion = d.device?.camera ? d.motion || 'unavailable' : 'unavailable';
    await db.query('UPDATE interview_participants SET motion_check = $2 WHERE id = $1', [participant.id, motion]);
    if (motion !== 'completed' && !participant.motion_check) {
      await createAlert(db, iv.tenant_id, { severity: 'warning', title: 'Motion check needs review',
        detail: `Browser check for ${iv.candidate_name}: ${motion}. This does not indicate fraud.`, entityType: 'interview', entityId: id });
    }
  }
  if (role === 'candidate') {
    await audit(db, ctx, {
      entityType: 'consent', entityId: id, action: 'room_joined',
      summary: `${iv.candidate_name} verified email OTP, accepted consent (${policyVersion}) and joined the ${MODE_LABEL[iv.interview_mode]} room`,
      refs: { candidate_id: iv.candidate_id, job_id: iv.job_id, interview_id: id }
    });
  }
  db.afterCommit(() => publish(id, 'joined', { role, name: ctx.name }));
  return getRoom(db, ctx, id);
}

const statusWord = (s) => ({ no_show: 'marked as a no-show', failed: 'closed' }[s] || s);
const consentLabel = (c) => ({ recording_transcription: 'recording & transcription', data_processing_dpdp: 'DPDP data processing', ai_face_anti_spoof: 'AI face verification' }[c] || c);
const ipOrNull = (ip) => (ip && /^[0-9a-f.:]+$/i.test(String(ip).replace(/^::ffff:/, '')) ? String(ip).replace(/^::ffff:/, '') : null);

async function requireLive(db, ctx, id) {
  const { iv, role } = await access(db, ctx, id);
  if (iv.status !== 'in_progress') throw conflict(iv.status === 'completed' ? 'This interview has ended.' : 'Join the room first.');
  if (role === 'candidate' && !(await otpVerified(db, iv, ctx))) throw forbidden('Verify your email first.');
  if (role !== 'observer') {
    const participant = await participantFor(db, ctx, iv, role);
    if (!participant?.joined_at || participant.left_at || (role === 'candidate' && participant.room_session_hash !== ctx.roomSessionHash)) throw forbidden('Join the room first.');
    return { iv, role, participant };
  }
  return { iv, role };
}

const NotesInput = z.object({
  revision: z.number().int().nonnegative(),
  strengths: z.string().max(5000),
  gaps: z.string().max(5000),
  evidence: z.array(z.object({ id: z.string().uuid(), text: z.string().max(2000) }).strict()).max(100)
}).strict();

async function readNotes(db, ctx, id) {
  const row = await db.one('SELECT revision, content FROM interviewer_notes WHERE interview_id=$1 AND reviewer_id=$2', [id, ctx.userId]);
  return row ? { revision: row.revision, ...row.content } : { revision: 0, strengths: '', gaps: '', evidence: [] };
}

function checkReviewer(ctx, iv, role) {
  if (ctx.kind !== 'staff' || role !== 'host' || iv.interview_mode !== 'human_video' || iv.tenant_id !== ctx.tenantId) {
    throw forbidden('Only the assigned human interviewer can access private notes.');
  }
}

export async function getNotes(db, ctx, id) {
  const { iv, role } = await access(db, ctx, id);
  checkReviewer(ctx, iv, role);
  if (iv.status !== 'completed') await requireLive(db, ctx, id);
  return readNotes(db, ctx, id);
}

export async function saveNotes(db, ctx, id, input) {
  const d = parse(NotesInput, input);
  // Serialize edits with ending the call and reassignments. Recheck membership under the lock.
  await db.query('SELECT id FROM interviews WHERE id=$1 FOR UPDATE', [id]);
  const { iv, role } = await requireLive(db, ctx, id);
  checkReviewer(ctx, iv, role);
  const prior = await readNotes(db, ctx, id);
  if (prior.revision !== d.revision) throw conflict('Notes changed in another tab. Copy your edits and reload.');
  const questions = await db.many(`SELECT id, question_text FROM job_round_questions
    WHERE job_id=$1 AND ${KIT_SCOPE}`, [iv.job_id, iv.round_id]);
  // Preserve the original prompt if someone edits the kit during a call.
  const prompts = new Map(questions.map(q => [q.id, q.question_text]));
  for (const q of prior.evidence) prompts.set(q.id, q.prompt);
  const evidence = d.evidence.filter(q => q.text.trim()).map(({ id, text }) => {
    if (!prompts.has(id)) throw badRequest('Choose a question from this interview.');
    const prompt = prompts.get(id);
    prompts.delete(id);
    return { id, prompt, text };
  });
  const content = { strengths: d.strengths, gaps: d.gaps, evidence };
  const revision = await db.val(`INSERT INTO interviewer_notes (tenant_id, interview_id, reviewer_id, content)
    VALUES ($1,$2,$3,$4) ON CONFLICT (interview_id, reviewer_id) DO UPDATE
    SET revision=interviewer_notes.revision+1, content=EXCLUDED.content RETURNING revision`,
    [iv.tenant_id, id, ctx.userId, JSON.stringify(content)]);
  return { revision };
}

const elapsedMs = (iv) => Math.max(0, Date.now() - new Date(iv.actual_started_at || iv.scheduled_start_at).getTime());

const presenceInput=z.object({
  receipt:z.string().uuid(),
  state:z.enum(['check','one_face','no_face','multiple_faces','camera_off','stalled','unavailable','stopped'])
}).strict();

// Only the current, verified participant may send a state change. Never accept
// video, landmarks, timestamps, confidence scores or free text from a client.
export async function cameraPresence(db,ctx,id,input) {
  const {receipt,state}=parse(presenceInput,input);
  await db.query('SELECT id FROM interviews WHERE id=$1 FOR UPDATE',[id]);
  const {iv,role,participant}=await requireLive(db,ctx,id);
  if (role!=='candidate' || !ctx.roomSessionHash || participant.presence_receipt!==receipt)
    throw forbidden('In-call camera checks are not enabled for this session.');
  if (state==='check') return {active:true};
  const stop=state==='stopped';
  if (stop) {
    await db.query(`UPDATE interview_participants SET presence_receipt=NULL WHERE id=$1`,[participant.id]);
    await db.query(`INSERT INTO consent_records
      (tenant_id,subject_type,subject_id,interview_id,consent_type,policy_version,granted,notice_version,ip_address)
      SELECT tenant_id,subject_type,subject_id,interview_id,'camera_presence',policy_version,false,notice_version,$2
      FROM consent_records WHERE id=$1`,[receipt,ipOrNull(ctx.ip)]);
  }
  const last=await db.one(`SELECT state,receipt_id,observed_at>clock_timestamp()-interval '4 seconds' AS recent
    FROM interview_camera_events WHERE interview_id=$1 ORDER BY id DESC LIMIT 1`,[id]);
  if (!stop && last?.receipt_id===receipt) {
    if (last.state===state) return {active:true};
    if (last.recent) return {active:true,retry:true};
  }
  if (!stop && await db.val('SELECT count(*) FROM interview_camera_events WHERE interview_id=$1',[id])>=240)
    return {active:false,limit:true};
  await db.query(`INSERT INTO interview_camera_events (tenant_id,interview_id,receipt_id,state,offset_ms)
    VALUES ($1,$2,$3,$4,$5)`,[iv.tenant_id,id,receipt,state,elapsedMs(iv)]);
  return {active:!stop};
}

async function appendSegment(db, iv, { role, name, text, startMs, endMs, eventKey = null }) {
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`transcript:${iv.id}`]);
  if (eventKey) {
    const prior = await db.one('SELECT * FROM interview_transcript_segments WHERE interview_id=$1 AND event_key=$2', [iv.id, eventKey]);
    if (prior) return segDto(prior);
  }
  const seq = Number(await db.val('SELECT COALESCE(MAX(sequence_no), 0) + 1 FROM interview_transcript_segments WHERE interview_id = $1', [iv.id]));
  const now = elapsedMs(iv);
  const seg = await db.one(
    `INSERT INTO interview_transcript_segments (tenant_id, interview_id, sequence_no, speaker_role, speaker_name, start_ms, end_ms, transcript_text, event_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [iv.tenant_id, iv.id, seq, role, name, Math.min(startMs ?? now, endMs ?? now), endMs ?? now, text, eventKey]
  );
  db.afterCommit(() => publish(iv.id, 'transcript', segDto(seg)));
  return segDto(seg);
}

export async function addTranscript(db, ctx, id, input) {
  const d = parse(z.object({ eventId: z.string().max(160).optional(), text: z.string().trim().min(1).max(4000), startMs: z.number().int().min(0).optional(), endMs: z.number().int().min(0).optional() }), input);
  const { iv, role, participant } = await requireLive(db, ctx, id);
  if (role === 'observer') throw forbidden('Observers cannot speak in this room.');
  if (iv.interview_mode !== 'human_video') throw badRequest('Submit answers through the AI interviewer.');
  if (!await canTranscribe(db, iv)) throw forbidden('Wait for the candidate to consent and join before transcribing.');
  const eventKey = d.eventId ? participant.id + ':' + d.eventId : null;
  return appendSegment(db, iv, { eventKey, role: role === 'candidate' ? 'candidate' : 'interviewer', name: ctx.name, text: d.text, startMs: d.startMs, endMs: d.endMs });
}

export async function addBookmark(db, ctx, id, input = {}) {
  const d = parse(z.object({ note: z.string().trim().max(1000).optional() }), input);
  const { iv, role } = await access(db, ctx, id);
  if (role === 'candidate') throw forbidden();
  const lastSeg = await db.one(`SELECT id, transcript_text, speaker_name FROM interview_transcript_segments WHERE interview_id = $1 AND speaker_role = 'candidate' ORDER BY sequence_no DESC LIMIT 1`, [id]);
  const at = elapsedMs(iv);
  const mmss = `${String(Math.floor(at / 60000)).padStart(2, '0')}:${String(Math.floor(at / 1000) % 60).padStart(2, '0')}`;
  const note = d.note || (lastSeg ? `${mmss} — ${lastSeg.speaker_name}: “${lastSeg.transcript_text.slice(0, 180)}”` : `Moment at ${mmss}`);
  const b = await db.one(
    `INSERT INTO interview_bookmarks (tenant_id, interview_id, created_by, timestamp_ms, transcript_seg_id, note) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [iv.tenant_id, id, ctx.userId, at, lastSeg?.id || null, note]
  );
  return { id: b.id, note, atMs: at, by: ctx.name };
}

/* ------------------------------------------------------------------ whiteboard */
const Stroke = z.object({
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/), width: z.number().min(1).max(30).default(3),
  points: z.array(z.tuple([z.number().min(0).max(4000), z.number().min(0).max(4000)])).min(1).max(3000)
});

async function ensureBoard(db, iv) {
  return db.one(
    `INSERT INTO whiteboard_sessions (tenant_id, interview_id) VALUES ($1,$2)
     ON CONFLICT (interview_id) DO UPDATE SET interview_id = EXCLUDED.interview_id RETURNING *`,
    [iv.tenant_id, iv.id]
  );
}

export async function addStroke(db, ctx, id, input) {
  const stroke = parse(Stroke, input?.stroke ?? input);
  const { iv, role } = await requireLive(db, ctx, id);
  if (role === 'observer') throw forbidden();
  if (iv.interview_mode !== 'human_video') throw badRequest('The whiteboard is available in Human 1:1 Video interviews.');
  const wb = await ensureBoard(db, iv);
  if ((wb.latest_elements_json?.length || 0) >= 5000) throw badRequest('Whiteboard is full — clear it to keep drawing.');
  const s = { ...stroke, by: role };
  await db.query(`UPDATE whiteboard_sessions SET latest_elements_json = latest_elements_json || $2::jsonb WHERE id = $1`, [wb.id, JSON.stringify([s])]);
  db.afterCommit(() => publish(id, 'wb_stroke', { stroke: s, from: ctx.kind === 'candidate' ? ctx.candidateId : ctx.userId }));
  return { ok: true };
}

async function saveRevision(db, ctx, iv, wb, { bookmarked = false, mediaId = null }) {
  const rev = wb.revision_count + 1;
  const r = await db.one(
    `INSERT INTO whiteboard_revisions (tenant_id, whiteboard_id, interview_id, revision_no, text_content, elements_json, snapshot_media_id, is_bookmarked_snap, author_role, author_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [iv.tenant_id, wb.id, iv.id, rev, wb.latest_text_content, JSON.stringify(wb.latest_elements_json), mediaId, bookmarked,
      ctx.kind === 'candidate' ? 'candidate' : 'host', ctx.kind === 'candidate' ? ctx.candidateId : ctx.userId]
  );
  await db.query('UPDATE whiteboard_sessions SET revision_count = $2 WHERE id = $1', [wb.id, rev]);
  return { id: r.id, revision: rev };
}

export async function clearWhiteboard(db, ctx, id) {
  const { iv, role } = await requireLive(db, ctx, id);
  if (role === 'observer') throw forbidden();
  const wb = await ensureBoard(db, iv);
  if (wb.latest_elements_json?.length) await saveRevision(db, ctx, iv, wb, {});
  await db.query(`UPDATE whiteboard_sessions SET latest_elements_json = '[]'::jsonb WHERE id = $1`, [wb.id]);
  db.afterCommit(() => publish(id, 'wb_clear', {}));
  return { ok: true };
}

export async function setWhiteboardText(db, ctx, id, input) {
  const { text } = parse(z.object({ text: z.string().max(20000) }), input);
  const { iv, role } = await requireLive(db, ctx, id);
  if (role === 'observer') throw forbidden();
  const wb = await ensureBoard(db, iv);
  await db.query('UPDATE whiteboard_sessions SET latest_text_content = $2 WHERE id = $1', [wb.id, text]);
  db.afterCommit(() => publish(id, 'wb_text', { text }));
  return { ok: true };
}

export async function snapshotWhiteboard(db, ctx, id, input) {
  const d = parse(z.object({ png: z.string().startsWith('data:image/png;base64,').max(6_000_000), note: z.string().max(500).optional() }), input);
  const { iv, role } = await access(db, ctx, id);
  if (role !== 'host' && role !== 'observer') throw forbidden('Only the interviewer can take snapshots.');
  const wb = await ensureBoard(db, iv);
  const png = Buffer.from(d.png.slice('data:image/png;base64,'.length), 'base64');
  const retention = Number(await db.val('SELECT COALESCE(transcript_retention_days,retention_days) FROM tenant_settings WHERE tenant_id = $1', [iv.tenant_id])) || 90;
  const obj = await putObject(`${iv.tenant_id}/interviews/${id}/whiteboard/rev-${wb.revision_count + 1}-${Date.now()}.png`, png, 'image/png');
  const media = await db.one(
    `INSERT INTO room_media_assets (tenant_id, interview_id, asset_type, s3_bucket, s3_key, kms_key_id, file_size_bytes, retention_until)
     VALUES ($1,$2,'whiteboard_png',$3,$4,$5,$6, NOW() + make_interval(days => $7)) RETURNING id`,
    [iv.tenant_id, id, obj.bucket, obj.key, obj.kmsKeyId, obj.size, retention]
  );
  const rev = await saveRevision(db, ctx, iv, wb, { bookmarked: true, mediaId: media.id });
  const at = elapsedMs(iv);
  const note = d.note || `Whiteboard snapshot (revision ${rev.revision})`;
  await db.query(
    `INSERT INTO interview_bookmarks (tenant_id, interview_id, created_by, timestamp_ms, whiteboard_rev_id, note) VALUES ($1,$2,$3,$4,$5,$6)`,
    [iv.tenant_id, id, ctx.userId, at, rev.id, note]
  );
  return { revision: rev.revision, mediaId: media.id, note };
}

async function checkCapture(db, ctx, id, finishing = false) {
  const { iv, role } = await access(db, ctx, id);
  const allowed = iv.interview_mode === 'human_video' ? 'host' : 'candidate';
  if (role !== allowed) throw forbidden();
  const grace = finishing && iv.status === 'completed' && Date.now() - new Date(iv.actual_ended_at).getTime() < 180000;
  if (!grace) await requireLive(db,ctx,id);
  const participant = await participantFor(db, ctx, iv, role);
  if (!participant?.joined_at || (role === 'candidate' && (participant.room_session_hash !== ctx.roomSessionHash || !await otpVerified(db, iv, ctx)))) throw forbidden();
  const consent = await db.val(`SELECT granted FROM consent_records WHERE interview_id=$1 AND subject_type='candidate'
    AND subject_id=$2 AND consent_type='recording_transcription' ORDER BY recorded_at DESC LIMIT 1`,[id,iv.candidate_id]);
  if (!consent) throw forbidden('The candidate has not agreed to recording.');
  return { iv, participant, role };
}

export async function captureControl(db, ctx, id, input) {
  const { action, key } = parse(z.object({action:z.enum(['start','stop']), key:z.string().uuid().optional()}),input);
  const start = action === 'start';
  const {participant, iv} = await checkCapture(db,ctx,id,!start);
  if (start && !await db.val(`SELECT 1 FROM interview_participants WHERE interview_id=$1 AND participant_type='candidate'
    AND joined_at IS NOT NULL AND left_at IS NULL`,[id])) throw conflict('Wait for the candidate to join.');
  const session = start ? crypto.randomUUID() : null;
  const changed = await db.one(`UPDATE interview_participants SET capture_key=$2 WHERE id=$1
    AND ($3 OR capture_key=$4) RETURNING id`,[participant.id,session,start,key || null]);
  if (!changed) throw conflict('Recording session has changed.');
  await audit(db,ctx,{entityType:'interview',entityId:id,action:start?'capture_started':'capture_stopped',
    summary:start?'Started browser recording':'Stopped browser recording',refs:{interview_id:iv.id}});
  db.afterCommit(() => publish(id,'capture',{active:start}));
  return {key:session};
}

export async function saveCapture(db,ctx,id,key,bytes) {
  const {iv,participant} = await checkCapture(db,ctx,id,true);
  if (!key || key !== participant.capture_key) throw forbidden('Start a recording first.');
  if (!Buffer.isBuffer(bytes) || bytes.length < 128 || bytes.readUInt32BE(0) !== 0x1a45dfa3 ||
      !bytes.subarray(0,100).includes('webm')) throw badRequest('Expected a WebM recording.');
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',['capture:'+id]);
  const count = await db.val("SELECT count(*) FROM room_media_assets WHERE interview_id=$1 AND asset_type='video_recording'",[id]);
  if (Number(count) >= 100) throw conflict('Recording limit reached.');
  const days = Number(await db.val('SELECT COALESCE(recording_retention_days,retention_days) FROM tenant_settings WHERE tenant_id=$1',[iv.tenant_id])) || 90;
  const object = await putObject(iv.tenant_id + '/interviews/' + id + '/capture/' + crypto.randomUUID() + '.webm', bytes, 'video/webm');
  try {
    return await db.one(`INSERT INTO room_media_assets(tenant_id,interview_id,asset_type,s3_bucket,s3_key,kms_key_id,file_size_bytes,retention_until)
      VALUES ($1,$2,'video_recording',$3,$4,$5,$6,now()+make_interval(days=>$7)) RETURNING id`,
      [iv.tenant_id,id,object.bucket,object.key,object.kmsKeyId,object.size,days]);
  } catch (err) { await deleteObject(object.bucket,object.key); throw err; }
}

/* ------------------------------------------------------------------ AI interviewer */
/**
 * One AI interviewer turn: stores the candidate's answer, asks the model (or the
 * rules engine) for the next utterance, stores it and advances the cursor. The
 * model call runs outside any transaction; an optimistic check on the cursor
 * stops double-submits from skipping questions.
 */
export async function aiTurn(ctx, id, input = {}) {
  const { answer, answerTo } = parse(z.object({
    answer: z.string().trim().max(4000).optional(),
    answerTo: z.string().uuid().optional()
  }), input);
  if (answer && !answerTo) throw badRequest('Include the question ID with your answer. Refresh the room to continue.');
  const prep = await withTx(ctx, async (db) => {
    const { iv, role } = await requireLive(db, ctx, id);
    if (role !== 'candidate') throw forbidden('Only the candidate talks to the AI interviewer.');
    if (iv.interview_mode === 'human_video') throw badRequest('This is a human-led interview.');
    const state = iv.ai_agent_state_json || {};
    if (answer && state.questionIndex == null) throw conflict('Wait for the first question.');
    const answerAt = elapsedMs(iv);
    const questions = await db.many(`SELECT question_text, sample_answer FROM job_round_questions WHERE job_id = $1 AND ${KIT_SCOPE} ORDER BY question_order, created_at`, [iv.job_id, iv.round_id]);
    const transcript = await db.many('SELECT * FROM interview_transcript_segments WHERE interview_id = $1 ORDER BY sequence_no', [id]);
    const latest = transcript.at(-1);
    if (answer && (latest?.speaker_role !== 'ai_agent' || latest.id !== answerTo)) {
      // A response may have been lost after commit. Only replay the exact last exchange.
      const retry = latest?.speaker_role === 'ai_agent' && transcript.at(-3)?.id === answerTo &&
        transcript.at(-2)?.speaker_role === 'candidate' && transcript.at(-2).transcript_text === answer;
      if (!retry) throw conflict('This question has changed. Reload the room to see the current question.');
      return { iv, questions, transcript, state, retry };
    }
    if (answer) transcript.push({ speaker_role:'candidate', speaker_name:iv.candidate_name, transcript_text:answer });
    return { iv, questions, transcript, state, answerAt, apiKey:await interviewerKey(db,iv.tenant_id) };
  });
  if (prep.state.done) return { say: null, done: true };
  const previous = prep.transcript.at(-1);
  if ((!answer || prep.retry) && previous?.speaker_role === 'ai_agent') {
    return { say:previous.transcript_text, segment:segDto(previous), engine:prep.state.engine, done:false,
      progress:{ current:prep.state.questionIndex + 1, total:prep.questions.length } };
  }
  const turn = await interviewerTurn({
    jobTitle: prep.iv.job_title, candidateName: prep.iv.candidate_name, questions: prep.questions, transcript: prep.transcript,
    state: prep.state, tenantId: prep.iv.tenant_id, interviewId: id, apiKey:prep.apiKey,
    onUsage:usage=>withTx(ctx,db=>logUsage(db,ctx.tenantId,usage,id)).catch(()=>{})
  });
  return withTx(ctx, async (db) => {
    const next = {
      questionIndex: turn.questionIndex, followUps: turn.followUps || 0, done: Boolean(turn.done), engine: turn.engine,
      questionCount: prep.questions.length, answeredCount: answer ? prep.state.questionIndex + 1 : 0
    };
    const moved = await db.one(
      `UPDATE interviews SET ai_agent_state_json = $2 WHERE id = $1 AND ai_agent_state_json = $3::jsonb AND status = 'in_progress' RETURNING id`,
      [id, JSON.stringify(next), JSON.stringify(prep.state)]
    );
    if (!moved) throw conflict('The interviewer is already responding — please wait a moment.');
    const iv = await loadInterview(db, id);
    // Commit the answer and prompt together only after winning the state transition.
    if (answer) await appendSegment(db, iv, { role:'candidate', name:iv.candidate_name, text:answer,
      startMs:prep.answerAt, endMs:prep.answerAt });
    const seg = await appendSegment(db, iv, { role: 'ai_agent', name: `Senoryx ${MODE_LABEL[iv.interview_mode]}`, text: turn.say });
    if (turn.done) {
      await completeInterview(db, ctx, id, 'ai_agent');
      db.afterCommit(() => publish(id, 'ended', { by: 'ai_agent' }));
    }
    return {
      say: turn.say, done: next.done, engine: turn.engine, segment: seg,
      progress: { current: Math.min(next.questionIndex + 1, prep.questions.length), total: prep.questions.length }
    };
  });
}

/* ------------------------------------------------------------------ end & feedback */
export async function endRoom(db, ctx, id) {
  const { iv, role } = await requireLive(db, ctx, id);
  if (role === 'host') {
    await completeInterview(db, ctx, id, 'host');
  } else if (role === 'candidate' && iv.interview_mode !== 'human_video') {
    await completeInterview(db, ctx, id, 'candidate_early_submit');
  } else {
    // Candidates and observers in a human-led call can only leave; the host ends it for everyone.
    const p = await participantFor(db, ctx, iv, role);
    if (p) await db.query('UPDATE interview_participants SET left_at = NOW() WHERE id = $1', [p.id]);
    db.afterCommit(() => publish(id, 'left', { role, name: ctx.name }));
    return { ended: false, left: true };
  }
  await audit(db, ctx, {
    entityType: 'interview', entityId: id, action: 'completed',
    summary: `${role === 'host' ? ctx.name : iv.candidate_name} ended the ${MODE_LABEL[iv.interview_mode]} call with ${iv.candidate_name}`,
    refs: { candidate_id: iv.candidate_id, job_id: iv.job_id, interview_id: id }
  });
  db.afterCommit(() => publish(id, 'ended', { by: role }));
  return { ended: true };
}

export async function submitRoomFeedback(db, ctx, id, input) {
  const d = parse(z.object({
    experienceRating: z.coerce.number().int().min(1).max(5), audioVideoRating: z.coerce.number().int().min(1).max(5).optional(),
    comments: z.string().max(2000).optional()
  }), input);
  const { iv, role } = await access(db, ctx, id);
  if (role !== 'candidate' || iv.status !== 'completed' || !await otpVerified(db, iv, ctx) ||
      (await participantFor(db, ctx, iv, role))?.room_session_hash !== ctx.roomSessionHash) throw forbidden();
  await db.query(
    `INSERT INTO candidate_room_feedback (tenant_id, interview_id, candidate_id, experience_rating, audio_video_rating, comments) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (interview_id) DO UPDATE SET experience_rating = EXCLUDED.experience_rating, audio_video_rating = EXCLUDED.audio_video_rating, comments = EXCLUDED.comments, submitted_at = NOW()`,
    [iv.tenant_id, id, iv.candidate_id, d.experienceRating, d.audioVideoRating ?? null, d.comments || null]
  );
  return { ok: true };
}

// Chat is ephemeral and excluded from transcript scoring and exports.
export async function sendChat(db, ctx, id, input) {
  const { iv, role } = await requireLive(db, ctx, id);
  if (iv.interview_mode !== 'human_video' || role === 'observer') throw forbidden();
  const { text } = parse(z.object({ text: z.string().trim().min(1).max(750) }), input);
  const message = { id: crypto.randomUUID(), name: ctx.name, role, text, at: Date.now() };
  db.afterCommit(() => publish(id, 'chat', message));
  return message;
}

export async function roomParticipantCheck(db, ctx, id) {
  await requireLive(db, ctx, id);
  return true;
}

