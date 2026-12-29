// Authentication & authorization.
//  - Staff: passwordless email OTP → signed session cookie (swap for Cognito by
//    mapping the Cognito sub/email to users.cognito_sub in loadStaff()).
//  - Candidates: emailed invite link (/join/:token) → limited candidate session;
//    entering an interview room additionally requires an email OTP + consent.
//  - DEV_LOGIN: one-click user switcher for local development (off in production).
import express from 'express';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { config } from './config.js';
import { hasLocalSpeech } from './services/localSpeech.js';
import { withSystem, withTx } from './db.js';
import { HttpError, forbidden, parse, otpCode, hashOtp, safeEqual, sha256, ROLE_LABEL, notFound } from './lib/util.js';
import { requireOtpDelivery, sendOtpNow } from './services/notify.js';

const COOKIE = 'ic_session';

export const ROLES = {
  ADMIN: ['org_admin'],
  HIRING: ['org_admin', 'recruiter', 'ai_operator'],
  INTERVIEWER: ['internal_interviewer', 'external_expert'],
  STAFF: ['org_admin', 'recruiter', 'ai_operator', 'internal_interviewer', 'external_expert'],
  PLATFORM: ['platform_admin']
};

/* ------------------------------------------------------------------ sessions */
function issue(res, payload) {
  if (payload.k === 'candidate') payload = { ...payload, jti: crypto.randomUUID() };
  const token = jwt.sign(payload, config.jwtSecret, { expiresIn: `${config.sessionHours}h` });
  res.cookie(COOKIE, token, {
    httpOnly: true, sameSite: 'lax', secure: config.isProd, maxAge: config.sessionHours * 3600 * 1000, path: '/'
  });
  return token;
}

async function loadApplicant(userId) {
  return withSystem(async db => {
    const u = await db.one(`SELECT u.id, u.full_name, u.email FROM users u JOIN expert_profiles p ON p.user_id=u.id
      WHERE u.id=$1 AND u.status='active' AND u.deleted_at IS NULL AND p.self_registered_at IS NOT NULL`, [userId]);
    if (!u) return null;
    return { kind:'applicant', userId:u.id, name:u.full_name, email:u.email, role:'expert_applicant',
      tenantId:null, tenantName:null, isSuperadmin:false };
  });
}

async function loadStaff(userId, tenantId, platform) {
  return withSystem(async (db) => {
    const u = await db.one(`SELECT id, full_name, email, status, is_platform_admin FROM users WHERE id = $1 AND deleted_at IS NULL`, [userId]);
    if (!u || u.status === 'suspended' || u.status === 'deleted') return null;
    if (platform) {
      if (!u.is_platform_admin) return null;
      return { kind: 'staff', userId: u.id, name: u.full_name, email: u.email, role: 'platform_admin', tenantId: null, tenantName: null, isSuperadmin: true };
    }
    const m = await db.one(
      `SELECT m.role, o.name AS tenant_name, o.status AS org_status FROM organization_memberships m
       JOIN organizations o ON o.id = m.tenant_id
       WHERE m.user_id = $1 AND m.tenant_id = $2 AND m.status = 'active' ORDER BY m.created_at LIMIT 1`,
      [userId, tenantId]
    );
    if (!m || m.org_status === 'suspended' || m.org_status === 'archived') return null;
    return { kind: 'staff', userId: u.id, name: u.full_name, email: u.email, role: m.role, tenantId, tenantName: m.tenant_name, isSuperadmin: false };
  });
}

async function loadCandidate(candidateId, tenantId, revision = 0) {
  return withTx({ tenantId }, async (db) => {
    const c = await db.one(`SELECT id, full_name, email FROM candidates WHERE id = $1 AND deleted_at IS NULL AND erased_at IS NULL
      AND access_revision = $2`, [candidateId, revision]);
    const o = await db.one('SELECT name FROM organizations WHERE id = $1', [tenantId]);
    if (!c) return null;
    return { kind: 'candidate', candidateId: c.id, name: c.full_name, email: c.email, role: 'candidate', tenantId, tenantName: o?.name, isSuperadmin: false };
  });
}

/** Populates req.ctx (or leaves it undefined for anonymous requests). */
export async function sessionMiddleware(req, _res, next) {
  const header = req.headers.authorization || '';
  const token = req.cookies?.[COOKIE] || (header.startsWith('Bearer ') && !header.startsWith('Bearer ik_') ? header.slice(7) : null);
  if (!token) return next();
  try {
    const p = jwt.verify(token, config.jwtSecret);
    const ctx = p.k === 'applicant' ? await loadApplicant(p.sub) : p.k === 'candidate' ? await loadCandidate(p.cid, p.tid, p.rev) : await loadStaff(p.sub, p.tid, p.pa);
    if (ctx) {
      if (ctx.kind === 'candidate') ctx.roomSessionHash = sha256(token);
      ctx.roleLabel = ROLE_LABEL[ctx.role];
      ctx.requestId = req.requestId;
      ctx.ip = req.ip;
      ctx.source = 'ui';
      req.ctx = ctx;
    }
  } catch { /* expired or invalid token → anonymous */ }
  next();
}

export const requireAuth = (req, _res, next) => (req.ctx ? next() : next(new HttpError(401, 'Please sign in.')));
export const allow = (...roles) => {
  const set = new Set(roles.flat());
  return (req, _res, next) => {
    if (!req.ctx) return next(new HttpError(401, 'Please sign in.'));
    return set.has(req.ctx.role) ? next() : next(forbidden());
  };
};
export const can = (ctx, ...roles) => roles.flat().includes(ctx.role);

/* ------------------------------------------------------------------ helpers */
async function membershipsOf(db, userId) {
  return db.many(
    `SELECT m.tenant_id, m.role, m.status, o.name AS tenant_name FROM organization_memberships m
     JOIN organizations o ON o.id = m.tenant_id
     WHERE m.user_id = $1 AND m.status IN ('active','invited') AND o.status NOT IN ('suspended','archived')
     ORDER BY m.status, m.created_at`,
    [userId]
  );
}

async function startStaffSession(res, db, user, preferredTenant) {
  const ms = await membershipsOf(db, user.id);
  // Accept pending invitations on first sign-in.
  await db.query(`UPDATE organization_memberships SET status='active', accepted_at=NOW() WHERE user_id=$1 AND status='invited'`, [user.id]);
  await db.query(`UPDATE users SET status='active', last_login_at=NOW() WHERE id=$1`, [user.id]);
  const m = ms.find((x) => x.tenant_id === preferredTenant) || ms[0];
  if (!m && !user.is_platform_admin) {
    if (await db.val('SELECT self_registered_at FROM expert_profiles WHERE user_id=$1',[user.id])) {
      return issue(res, { k:'applicant', sub:user.id });
    }
    throw forbidden('Your account has no active organization membership.');
  }
  if (!m) return issue(res, { k: 'staff', sub: user.id, pa: true });
  return issue(res, { k: 'staff', sub: user.id, tid: m.tenant_id });
}

const otpLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: config.isTest ? 1000 : 20, standardHeaders: 'draft-7', legacyHeaders: false,
  message: { error: 'Too many verification attempts. Please wait a few minutes and try again.' } });

/* ------------------------------------------------------------------ routes */
export const authRouter = express.Router();

authRouter.get('/me', async (req, res) => {
  const ctx = req.ctx;
  const features = {
    aiWorkspace: true,
    resumeClaude: config.ai.resumeClaude,
    smsAssistant: true,
    ai: config.ai.enabled, videosdk: config.videosdk.enabled, email: config.email.enabled, sms: config.twilio.enabled,
    localSpeech: hasLocalSpeech(req), expertSignup: config.expertSignup, ivr: config.twilio.voiceEnabled,
    storage: config.storage.driver, devLogin: config.devLogin, devShowOtp: config.devShowOtp
  };
  let dev = null;
  if (config.devLogin && ctx?.kind !== 'applicant') {
    dev = await withSystem(async (db) => ({
      users: await db.many(
        `SELECT u.id, u.full_name AS name, u.email, COALESCE(m.role, 'platform_admin') AS role, m.tenant_id, o.name AS tenant_name
         FROM users u LEFT JOIN organization_memberships m ON m.user_id = u.id AND m.status = 'active'
         LEFT JOIN organizations o ON o.id = m.tenant_id
         WHERE u.deleted_at IS NULL AND (m.id IS NOT NULL OR u.is_platform_admin)
         ORDER BY o.name NULLS FIRST, CASE COALESCE(m.role,'platform_admin') WHEN 'recruiter' THEN 1 WHEN 'org_admin' THEN 2
           WHEN 'internal_interviewer' THEN 3 WHEN 'external_expert' THEN 4 ELSE 5 END, u.full_name`
      ),
      candidates: await db.many(
        `SELECT c.id, c.full_name AS name, c.tenant_id, o.name AS tenant_name FROM candidates c JOIN organizations o ON o.id = c.tenant_id
         WHERE c.deleted_at IS NULL AND EXISTS (SELECT 1 FROM interviews i WHERE i.candidate_id = c.id)
         ORDER BY o.name, (SELECT MIN(i.scheduled_start_at) FROM interviews i WHERE i.candidate_id = c.id AND i.status IN ('scheduled','in_progress')) NULLS LAST,
           c.full_name LIMIT 25`
      )
    }));
  }
  if (!ctx) return res.json({ authenticated: false, features, dev });
  const memberships = ctx.kind === 'staff' ? await withSystem((db) => membershipsOf(db, ctx.userId)) : [];
  const timezone = ctx.tenantId
    ? await withSystem((db) => db.val('SELECT default_timezone FROM tenant_settings WHERE tenant_id = $1', [ctx.tenantId]))
    : null;
  const isPlatformAdmin = ctx.kind === 'staff' && (ctx.role === 'platform_admin' ||
    (await withSystem((db) => db.val('SELECT is_platform_admin FROM users WHERE id = $1', [ctx.userId]))));
  res.json({
    authenticated: true,
    user: { id: ctx.userId || ctx.candidateId, name: ctx.name, email: ctx.email, kind: ctx.kind },
    role: ctx.role, roleLabel: ctx.roleLabel, tenant: ctx.tenantId ? { id: ctx.tenantId, name: ctx.tenantName, timezone: timezone || 'Asia/Kolkata' } : null,
    memberships: memberships.map((m) => ({ tenantId: m.tenant_id, tenantName: m.tenant_name, role: m.role, roleLabel: ROLE_LABEL[m.role] })),
    isPlatformAdmin, features, dev
  });
});

// A separate OTP purpose keeps a signup code from authorizing a staff session.
const signupEmail = z.string().trim().email().max(254).toLowerCase();
const signupEnabled = (_req, _res, next) => config.expertSignup ? next() : next(notFound('Route'));
authRouter.post('/expert/request', signupEnabled, otpLimiter, async (req, res) => {
  const { email } = parse(z.object({ email:signupEmail }).strict(), req.body);
  requireOtpDelivery();
  const out = await withSystem(async db => {
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',['expert-signup:'+email]);
    const count = await db.val(`SELECT count(*) FROM otp_verifications WHERE target_email=$1
      AND purpose='expert_signup' AND created_at > NOW()-interval '15 minutes'`,[email]);
    if (count >= 5) throw new HttpError(429,'Please wait 15 minutes before requesting another code.');
    const code = otpCode();
    await db.query(`INSERT INTO otp_verifications (target_email,purpose,code_hash,expires_at)
      VALUES ($1,'expert_signup',$2,NOW()+interval '10 minutes')`,[email,hashOtp(code)]);
    return sendOtpNow(db,null,{channel:'email',to:email,code});
  });
  res.json({ok:true, message:'Enter the 6-digit code we sent. It expires in 10 minutes.', devCode:out.devCode});
});

authRouter.post('/expert/verify', signupEnabled, otpLimiter, async (req,res) => {
  const { email, name, code } = parse(z.object({
    email:signupEmail, name:z.string().trim().min(2).max(100), code:z.string().regex(/^\d{6}$/)
  }).strict(),req.body);
  const result = await withSystem(async db => {
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',['expert-signup:'+email]);
    if (!await verifyOtp(db,{ email, code, purpose:'expert_signup' })) return {invalid:true};
    const user = await db.one(`INSERT INTO users (email,full_name,last_login_at) VALUES ($1,$2,NOW())
      ON CONFLICT (email) DO NOTHING RETURNING id`,[email,name]);
    if (!user) return {exists:true};
    await db.query(`INSERT INTO expert_profiles (user_id,approval_status,self_registered_at)
      VALUES ($1,'draft',NOW())`,[user.id]);
    return user;
  });
  // Errors here preserve failed attempt counts and consume even a duplicate signup's code.
  if (result.invalid) throw new HttpError(400,'Incorrect code. Please check and try again.');
  if (result.exists) throw new HttpError(409,'This email already has an account. Sign in with a new login code.');
  issue(res,{ k:'applicant',sub:result.id });
  res.status(201).json({ok:true});
});

authRouter.post('/login/request', otpLimiter, async (req, res) => {
  requireOtpDelivery(); // Give the same response for known and unknown addresses.
  const { email } = parse(z.object({ email: z.string().trim().email() }), req.body);
  const out = await withSystem(async (db) => {
    const u = await db.one(`SELECT id, email FROM users WHERE email = $1 AND deleted_at IS NULL AND status NOT IN ('suspended', 'deleted')`, [email]);
    if (!u) return {}; // Do not reveal whether an account exists.
    const code = otpCode();
    await db.query(
      `INSERT INTO otp_verifications (tenant_id, target_email, purpose, code_hash, expires_at)
       VALUES (NULL, $1, 'login', $2, NOW() + INTERVAL '10 minutes')`,
      [u.email, hashOtp(code)]
    );
    return sendOtpNow(db, null, { channel: 'email', to: u.email, code });
  });
  res.json({ ok: true, message: 'If that email has an account, a 6-digit code is on its way.', devCode: out.devCode });
});

/** Commit the attempt counter before turning a mismatch into an HTTP error. */
export async function checkOtpAttempt(ctx, check) {
  const ok = await withTx(ctx, check);
  if (!ok) throw new HttpError(400, 'Incorrect code. Please check and try again.');
}

/** Only the latest code can be used, even after it was consumed or expired. */
export async function verifyOtp(db, { email, purpose, code, interviewId = null, roomSessionHash = null, privacyCandidateId = null }) {
  const row = await db.one(
    `SELECT *, expires_at <= NOW() AS expired FROM otp_verifications
     WHERE target_email = $1 AND purpose = $2
       AND interview_id IS NOT DISTINCT FROM $3::uuid
       AND privacy_candidate_id IS NOT DISTINCT FROM $4::uuid
     ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
    [email, purpose, interviewId, privacyCandidateId]
  );
  if (!row || row.verified_at || row.expired) throw new HttpError(400, 'That code has expired. Please request a new one.');
  if (row.attempts >= row.max_attempts) throw new HttpError(429, 'Too many incorrect attempts. Please request a new code.');
  const ok = safeEqual(row.code_hash, hashOtp(String(code).trim()));
  await db.query(`UPDATE otp_verifications SET attempts = attempts + 1,
    verified_at = CASE WHEN $2 THEN NOW() END, verified_session_hash = CASE WHEN $2 THEN $3 END
    WHERE id = $1`, [row.id, ok, roomSessionHash]);
  return ok;
}

authRouter.post('/login/verify', otpLimiter, async (req, res) => {
  const { email, code } = parse(z.object({ email: z.string().trim().email(), code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code') }), req.body);
  await checkOtpAttempt({ system: true }, (db) => verifyOtp(db, { email, purpose: 'login', code }));
  await withSystem(async (db) => {
    const u = await db.one(`SELECT id, is_platform_admin FROM users
      WHERE email = $1 AND deleted_at IS NULL AND status NOT IN ('suspended', 'deleted') FOR UPDATE`, [email]);
    if (!u) throw new HttpError(400, 'Account not found.');
    await startStaffSession(res, db, u);
  });
  res.json({ ok: true });
});

authRouter.post('/switch', requireAuth, async (req, res) => {
  const { tenantId, platform } = parse(z.object({ tenantId: z.string().uuid().optional(), platform: z.boolean().optional() }), req.body);
  if (req.ctx.kind !== 'staff') throw forbidden();
  await withSystem(async (db) => {
    if (platform) {
      const pa = await db.val('SELECT is_platform_admin FROM users WHERE id = $1', [req.ctx.userId]);
      if (!pa) throw forbidden();
      return issue(res, { k: 'staff', sub: req.ctx.userId, pa: true });
    }
    const m = await db.one(`SELECT tenant_id FROM organization_memberships WHERE user_id=$1 AND tenant_id=$2 AND status='active'`, [req.ctx.userId, tenantId]);
    if (!m) throw forbidden('You are not a member of that organization.');
    issue(res, { k: 'staff', sub: req.ctx.userId, tid: tenantId });
  });
  res.json({ ok: true });
});

authRouter.post('/logout', (_req, res) => {
  res.clearCookie(COOKIE, { path: '/' });
  res.json({ ok: true });
});

/** Candidate invite links: exchange the emailed token for a candidate session. */
export async function exchangeInviteToken(res, token) {
  const hit = await withSystem((db) => db.one(
    `SELECT p.tenant_id, p.candidate_id, p.interview_id, i.booking_from, c.access_revision FROM interview_participants p
     JOIN candidates c ON c.id=p.candidate_id AND c.deleted_at IS NULL AND c.erased_at IS NULL
     JOIN interviews i ON i.id = p.interview_id
     WHERE p.invite_token_hash = $1 AND p.participant_type = 'candidate' AND i.status NOT IN ('cancelled')`,
    [sha256(token)]
  ));
  if (!hit) throw notFound('Invitation');
  issue(res, { k: 'candidate', cid: hit.candidate_id, tid: hit.tenant_id, iid: hit.interview_id, rev: hit.access_revision });
  return hit;
}

authRouter.post('/invite/:token', async (req, res) => {
  const hit = await exchangeInviteToken(res, req.params.token);
  res.json({ ok: true, interviewId: hit.interview_id });
});

/* ------------------------------------------------------------------ dev login */
authRouter.post('/dev-login', async (req, res) => {
  if (!config.devLogin) throw notFound('Route');
  const body = parse(z.object({ userId: z.string().uuid().optional(), candidateId: z.string().uuid().optional(), tenantId: z.string().uuid().optional() }), req.body);
  await withSystem(async (db) => {
    if (body.candidateId) {
      const c = await db.one('SELECT id, tenant_id, access_revision FROM candidates WHERE id = $1', [body.candidateId]);
      if (!c) throw notFound('Candidate');
      return issue(res, { k: 'candidate', cid: c.id, tid: c.tenant_id, rev: c.access_revision });
    }
    const u = await db.one('SELECT id, is_platform_admin FROM users WHERE id = $1', [body.userId]);
    if (!u) throw notFound('User');
    await startStaffSession(res, db, u, body.tenantId);
  });
  res.json({ ok: true });
});
