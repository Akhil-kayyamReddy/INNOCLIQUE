// Interviewer availability, calendar sync (Google Calendar free/busy), external
// expert onboarding & KYC, and expert earnings.
import { z } from 'zod';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { parse, forbidden, notFound, badRequest, DAYS, encrypt, decrypt, cap, tzShort } from '../lib/util.js';
import { audit } from './events.js';
import { putObject, deleteObject } from './storage.js';
import { ROLES, can } from '../auth.js';

const staffOnly = (ctx) => { if (ctx.kind !== 'staff' || ctx.role === 'platform_admin') throw forbidden(); };
const availabilityAccess = ctx => { if (ctx.kind !== 'applicant') staffOnly(ctx); };
// External experts work across organizations, so their windows are platform-wide (tenant_id NULL).
const windowTenant = (ctx) => (ctx.role === 'external_expert' || ctx.kind === 'applicant' ? null : ctx.tenantId);

/* ------------------------------------------------------------------ availability */
export async function getAvailability(db, ctx, userId = null) {
  availabilityAccess(ctx);
  const target = userId && can(ctx, ROLES.HIRING) ? userId : ctx.userId;
  const rows = await db.many(
    'SELECT id, day_of_week, start_time, end_time, timezone FROM availability_windows WHERE user_id = $1 AND is_active ORDER BY day_of_week, start_time',
    [target]
  );
  const cal = target === ctx.userId && await db.one(`SELECT provider, external_account_id, status, last_checked_at,last_check_ok FROM calendar_connections
    WHERE user_id=$1 AND provider='google' AND status IN ('connected','expired')`, [target]);
  return {
    windows: rows.map((w) => ({ id: w.id, day: DAYS[w.day_of_week], dayOfWeek: w.day_of_week, start: w.start_time.slice(0, 5), end: w.end_time.slice(0, 5), tz: tzShort(w.timezone) })),
    calendar: cal ? { connected: cal.status==='connected', expired:cal.status==='expired', provider: cap(cal.provider),
      account: cal.external_account_id, checkedAt:cal.last_checked_at, lastCheckOk:cal.last_check_ok } : { connected: false },
    calendarAvailable: googleEnabled()
  };
}

export async function addWindow(db, ctx, input) {
  availabilityAccess(ctx);
  const d = parse(z.object({
    day: z.union([z.coerce.number().int().min(0).max(6), z.enum(DAYS)]),
    start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), timezone: z.string().optional()
  }), input);
  const dow = typeof d.day === 'number' ? d.day : DAYS.indexOf(d.day);
  await db.query("SELECT pg_advisory_xact_lock(hashtext($1))",['availability:'+ctx.userId]);
  if (d.end <= d.start) throw badRequest('End time must be after start time.');
  const overlap = await db.one(
    `SELECT 1 FROM availability_windows WHERE user_id = $1 AND is_active AND day_of_week = $2 AND start_time < $4::time AND end_time > $3::time`,
    [ctx.userId, dow, d.start, d.end]
  );
  if (overlap) throw badRequest(`That overlaps an existing ${DAYS[dow]} window.`);
  const tz = d.timezone || (await db.val('SELECT timezone FROM users WHERE id = $1', [ctx.userId])) || 'Asia/Kolkata';
  try { new Intl.DateTimeFormat('en',{timeZone:tz}); } catch { throw badRequest('Choose a valid timezone.'); }
  const w = await db.one(
    `INSERT INTO availability_windows (tenant_id, user_id, day_of_week, start_time, end_time, timezone) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [windowTenant(ctx), ctx.userId, dow, d.start, d.end, tz]
  );
  if (ctx.tenantId) await audit(db, ctx, { entityType: 'availability', entityId: w.id, action: 'created', summary: `Added weekly window ${DAYS[dow]} ${d.start}–${d.end} ${tzShort(tz)}` });
  return { id: w.id };
}

export async function removeWindow(db, ctx, id) {
  availabilityAccess(ctx);
  const w = await db.one('DELETE FROM availability_windows WHERE id = $1 AND user_id = $2 RETURNING day_of_week, start_time, end_time', [id, ctx.userId]);
  if (!w) throw notFound('Availability window');
  if (ctx.tenantId) await audit(db, ctx, { entityType: 'availability', entityId: id, action: 'deleted', summary: `Removed weekly window ${DAYS[w.day_of_week]} ${w.start_time.slice(0, 5)}–${w.end_time.slice(0, 5)}` });
  return { ok: true };
}

/* ------------------------------------------------------------------ Google Calendar */
const GOOGLE = { auth: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token', freeBusy: 'https://www.googleapis.com/calendar/v3/freeBusy' };
export const googleEnabled = () => Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
const redirectUri = () => `${config.baseUrl}/api/calendar/google/callback`;

export function googleAuthUrl(ctx) {
  staffOnly(ctx);
  if (!googleEnabled()) throw badRequest('Calendar sync is not configured on this server (set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET).');
  const state = jwt.sign({ uid: ctx.userId, tid: ctx.tenantId, p: 'gcal' }, config.jwtSecret, { expiresIn: '10m' });
  const q = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri(), response_type: 'code', access_type: 'offline', prompt: 'consent',
    scope: 'openid email https://www.googleapis.com/auth/calendar.freebusy', state
  });
  return `${GOOGLE.auth}?${q}`;
}

export async function googleCallback(db, ctx, { code, state }) {
  let s;
  try { s = jwt.verify(String(state), config.jwtSecret); } catch { throw badRequest('Calendar connection expired. Please try again.'); }
  staffOnly(ctx);
  if (s.p !== 'gcal' || s.uid !== ctx.userId || s.tid !== ctx.tenantId) throw forbidden();
  if (!googleEnabled() || !code) throw badRequest('Calendar connection was not completed.');
  const res = await fetch(GOOGLE.token, {
    method: 'POST', signal:AbortSignal.timeout(8000), headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code: String(code), client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, redirect_uri: redirectUri(), grant_type: 'authorization_code' })
  });
  const tok = await res.json().catch(() => ({}));
  if (!res.ok || !tok.access_token) throw badRequest(`Google sign-in failed: ${tok.error_description || tok.error || res.status}`);
  // The id_token comes straight from Google's token endpoint over TLS, so its claims can be read without re-verifying.
  const email = tok.id_token ? JSON.parse(Buffer.from(tok.id_token.split('.')[1], 'base64url').toString()).email : 'google-account';
  await db.query(
    `INSERT INTO calendar_connections (tenant_id, user_id, provider, external_account_id, primary_calendar_id, encrypted_access_token, encrypted_refresh_token, token_expires_at, status)
     VALUES ($1,$2,'google',$3,'primary',$4,$5, NOW() + make_interval(secs => $6), 'connected')
     ON CONFLICT (user_id, provider) DO UPDATE SET external_account_id = EXCLUDED.external_account_id, encrypted_access_token = EXCLUDED.encrypted_access_token,
       encrypted_refresh_token = COALESCE(EXCLUDED.encrypted_refresh_token,
          CASE WHEN EXCLUDED.external_account_id=calendar_connections.external_account_id THEN calendar_connections.encrypted_refresh_token END),
       last_checked_at=NULL, last_check_ok=NULL, token_expires_at = EXCLUDED.token_expires_at, status = 'connected'`,
    [windowTenant(ctx), ctx.userId, email, encrypt(tok.access_token), tok.refresh_token ? encrypt(tok.refresh_token) : null, Number(tok.expires_in || 3600)]
  );
  if (ctx.tenantId) await audit(db, ctx, { entityType: 'availability', entityId: ctx.userId, action: 'calendar_connected', summary: `Connected Google Calendar (${email})` });
  return { ok: true };
}

export async function disconnectCalendar(db, ctx) {
  staffOnly(ctx);
  const r = await db.query(`UPDATE calendar_connections SET status = 'disconnected', encrypted_access_token = 'revoked',
    encrypted_refresh_token=NULL,last_checked_at=NULL,last_check_ok=NULL
    WHERE user_id=$1 AND provider='google' AND status IN ('connected','expired')`, [ctx.userId]);
  if (r.rowCount && ctx.tenantId) await audit(db, ctx, { entityType: 'availability', entityId: ctx.userId, action: 'calendar_disconnected', summary: 'Disconnected calendar sync' });
  return { ok: true };
}

/** Never equate an unsuccessful FreeBusy response with a free calendar. */
export async function calendarAvailability(db,userId,start,end) {
  const c=await db.one(`SELECT * FROM calendar_connections WHERE user_id=$1 AND provider='google'
    AND status IN ('connected','expired')`,[userId]);
  if (!c) return {state:'local',busy:[]};
  let busy=null;
  if (c.status==='connected' && googleEnabled()) {
    try { busy=await fetchGoogleBusy(db,c,start,end); }
    catch (err) { if (err.severity) throw err; } // Database errors must roll back.
  }
  const result=await db.one(`UPDATE calendar_connections SET last_checked_at=clock_timestamp(),last_check_ok=$2
    WHERE id=$1 AND status<>'disconnected' AND external_account_id=$3 RETURNING last_checked_at`,[c.id,busy!==null,c.external_account_id]);
  return result && busy!==null ? {state:'checked',busy,checkedAt:result.last_checked_at} : {state:'unavailable',busy:[]};
}

export async function syncCalendar(db,ctx) {
  staffOnly(ctx);
  const start=new Date();
  const result=await calendarAvailability(db,ctx.userId,start,new Date(+start+7*86400000));
  if (result.state==='local') throw badRequest('Connect a calendar first.');
  return {state:result.state,checkedAt:result.checkedAt};
}

async function fetchGoogleBusy(db,c,start,end) {
  let access = decrypt(c.encrypted_access_token);
  if (new Date(c.token_expires_at) < new Date(Date.now() + 60_000) && c.encrypted_refresh_token) {
    const r = await fetch(GOOGLE.token, {
      method: 'POST', signal:AbortSignal.timeout(8000), headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ refresh_token: decrypt(c.encrypted_refresh_token), client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, grant_type: 'refresh_token' })
    });
    const t = await r.json().catch(() => ({}));
    if (!r.ok || !t.access_token) {
      if (t.error==='invalid_grant') await db.query(`UPDATE calendar_connections SET status='expired' WHERE id=$1 AND encrypted_refresh_token=$2`, [c.id,c.encrypted_refresh_token]);
      return null;
    }
    access = t.access_token;
    const refreshed=await db.query(`UPDATE calendar_connections SET encrypted_access_token=$2,token_expires_at=NOW()+make_interval(secs=>$3)
      WHERE id=$1 AND status='connected' AND encrypted_refresh_token=$4`,[c.id,encrypt(access),Number(t.expires_in || 3600),c.encrypted_refresh_token]);
    if (!refreshed.rowCount) return null;
  }
  const r = await fetch(GOOGLE.freeBusy, {
    method: 'POST', headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ timeMin: start.toISOString(), timeMax: end.toISOString(), items: [{ id: c.primary_calendar_id || 'primary' }] }),
    signal: AbortSignal.timeout(8000)
  });
  if (!r.ok) return null;
  const data = await r.json();
  // Google can report a calendar-level failure even on a successful HTTP request.
  const calendar = data.calendars?.[c.primary_calendar_id || 'primary'];
  if (!calendar || calendar.errors?.length || !Array.isArray(calendar.busy)) return null;
  if (calendar.busy.some(b => !(Date.parse(b?.end) > Date.parse(b?.start)))) return null;
  return calendar.busy.map(b=>({start:Date.parse(b.start),end:Date.parse(b.end)}));
}

/* ------------------------------------------------------------------ expert onboarding */
export const ONBOARDING_STEPS = ['Account Setup', 'Professional Profile', 'KYC Verification', 'Weekly Availability', 'Recorded Verification Interview'];

async function expertProfile(db, ctx) {
  if (!['external_expert','expert_applicant'].includes(ctx.role)) throw forbidden('This area is for external experts.');
  let p = await db.one('SELECT * FROM expert_profiles WHERE user_id = $1', [ctx.userId]);
  if (!p) p = await db.one(`INSERT INTO expert_profiles (user_id, onboarding_step, approval_status) VALUES ($1, 1, 'draft') RETURNING *`, [ctx.userId]);
  return p;
}

export async function getOnboarding(db, ctx) {
  const p = await expertProfile(db, ctx);
  const kyc = await db.many('SELECT doc_type, verification_status, created_at FROM expert_kyc_documents WHERE expert_id = $1 ORDER BY created_at', [p.id]);
  const windows = Number(await db.val('SELECT COUNT(*) FROM availability_windows WHERE user_id = $1 AND is_active', [ctx.userId]));
  return {
    step: p.onboarding_step, steps: ONBOARDING_STEPS, approval: cap(p.approval_status.replace('_', ' ')),
    profile: { headline: p.headline, years: p.years_experience, skills: p.primary_skills, rateInr: p.payout_rate_inr, ifsc: p.ifsc_code, hasBank: Boolean(p.bank_account_encrypted), hasPan: Boolean(p.pan_encrypted) },
    kyc: kyc.map((k) => ({ type: k.doc_type, status: cap(k.verification_status), at: k.created_at })),
    hasIntroduction: Boolean(p.intro_key && new Date(p.intro_expires_at) > new Date()),
    availabilityWindows: windows
  };
}

const StepInput = z.object({
  headline: z.string().trim().min(3).max(160).optional(), years: z.coerce.number().min(0).max(60).optional(), skills: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  pan: z.string().trim().regex(/^[A-Z]{5}[0-9]{4}[A-Z]$/, 'PAN must look like ABCDE1234F').optional(),
  bankAccount: z.string().trim().regex(/^\d{9,18}$/, 'Bank account must be 9–18 digits').optional(),
  ifsc: z.string().trim().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, 'IFSC must look like HDFC0001234').optional(),
  document: z.object({ type: z.enum(['pan', 'aadhaar_masked', 'passport', 'bank_proof']), dataUrl: z.string().max(8_000_000) }).optional()
});

/** Completes the expert's current onboarding step after validating what that step needs. */
export async function completeStep(db, ctx, input) {
  const d = parse(StepInput, input);
  const profile = await expertProfile(db, ctx);
  const p = await db.one('SELECT * FROM expert_profiles WHERE id=$1 FOR UPDATE',[profile.id]);
  if (['suspended','rejected'].includes(p.approval_status)) throw forbidden('This application is closed.');
  const step = p.onboarding_step; // 1-based count of completed steps
  if (step >= ONBOARDING_STEPS.length) return getOnboarding(db, ctx);
  let next = step + 1;
  if (next === 2) {
    const headline = d.headline || p.headline;
    if (!headline) throw badRequest('Add a professional headline.');
    await db.query('UPDATE expert_profiles SET headline = $2, years_experience = COALESCE($3, years_experience), primary_skills = COALESCE($4, primary_skills) WHERE id = $1',
      [p.id, headline, d.years ?? null, d.skills || null]);
  } else if (next === 3) {
    const hasDoc = Number(await db.val("SELECT COUNT(*) FROM expert_kyc_documents WHERE expert_id = $1 AND verification_status <> 'rejected'", [p.id])) > 0;
    if (!d.document && !hasDoc) throw badRequest('Upload a KYC document (PAN, masked Aadhaar or passport).');
    if (!(d.pan || p.pan_encrypted) || !(d.bankAccount || p.bank_account_encrypted) || !(d.ifsc || p.ifsc_code)) throw badRequest('Enter your PAN, bank account number and IFSC for payouts.');
    if (d.document) {
      const m = /^data:([\w/.+-]+);base64,(.+)$/.exec(d.document.dataUrl);
      if (!m || !['application/pdf', 'image/png', 'image/jpeg'].includes(m[1])) throw badRequest('KYC documents must be PDF, PNG or JPEG.');
      const bytes = Buffer.from(m[2], 'base64');
      const signature = { 'application/pdf':'255044462d', 'image/png':'89504e470d0a1a0a', 'image/jpeg':'ffd8ff' }[m[1]];
      if (bytes.length > 5242880 || !bytes.subarray(0,8).toString('hex').startsWith(signature))
        throw badRequest('The document must match the selected file format and be at most 5 MB.');
      const obj = await putObject(`experts/${p.id}/kyc/${d.document.type}-${crypto.randomUUID()}.${m[1].split('/')[1].replace('jpeg', 'jpg')}`, bytes, m[1]);
      await db.query(`INSERT INTO expert_kyc_documents (expert_id, doc_type, s3_bucket, s3_key, kms_key_id) VALUES ($1,$2,$3,$4,$5)`, [p.id, d.document.type, obj.bucket, obj.key, obj.kmsKeyId]);
    }
    await db.query(`UPDATE expert_profiles SET pan_encrypted = COALESCE($2, pan_encrypted), bank_account_encrypted = COALESCE($3, bank_account_encrypted), ifsc_code = COALESCE($4, ifsc_code) WHERE id = $1`,
      [p.id, d.pan ? encrypt(d.pan) : null, d.bankAccount ? encrypt(d.bankAccount) : null, d.ifsc || null]);
  } else if (next === 4) {
    const n = Number(await db.val('SELECT COUNT(*) FROM availability_windows WHERE user_id = $1 AND is_active', [ctx.userId]));
    if (!n) throw badRequest('Add at least one weekly availability window first (Availability page).');
    // Reuse an unexpired introduction after a document correction.
    if (p.intro_key && new Date(p.intro_expires_at) > new Date()) next = 5;
  }
  if (next === 5) {
    if (!p.intro_key || new Date(p.intro_expires_at) <= new Date()) throw badRequest('Submit a recorded introduction for review first.');
    await db.query(`UPDATE expert_profiles SET approval_status = 'in_review' WHERE id = $1`, [p.id]);
  }
  await db.query('UPDATE expert_profiles SET onboarding_step = $2 WHERE id = $1', [p.id, next]);
  if (ctx.tenantId) {
    await audit(db, ctx, { entityType: 'expert', entityId: p.id, action: 'onboarding_step', summary: `Completed onboarding step ${next}: ${ONBOARDING_STEPS[next - 1]}` });
  }
  return getOnboarding(db, ctx);
}

export async function submitIntroduction(db,ctx,video,consent) {
  if (consent !== 'yes') throw badRequest('Please confirm permission to store your introduction for review.');
  const profile = await expertProfile(db,ctx);
  const current = await db.one('SELECT * FROM expert_profiles WHERE id=$1 FOR UPDATE',[profile.id]);
  if (['rejected','suspended'].includes(current.approval_status)) throw forbidden('This application is closed.');
  if (current.onboarding_step !== 4) throw badRequest('Complete profile, documents and availability first.');
  if (!Buffer.isBuffer(video) || video.length < 1024 || video.readUInt32BE(0) !== 0x1a45dfa3 || !video.subarray(0,100).includes('webm'))
    throw badRequest('Record a WebM introduction before submitting.');
  const obj = await putObject('experts/'+current.id+'/intro/'+crypto.randomUUID()+'.webm',video,'video/webm');
  try {
    await db.query(`UPDATE expert_profiles SET intro_bucket=$2, intro_key=$3, intro_consent_at=NOW(), intro_expires_at=NOW()+interval '30 days'
      WHERE id=$1`,[current.id,obj.bucket,obj.key]);
    return await completeStep(db,ctx,{});
  } catch (err) {
    await deleteObject(obj.bucket,obj.key);
    throw err;
  }
}

export async function earnings(db, ctx) {
  const p = await expertProfile(db, ctx);
  const rows = await db.many(
    `SELECT p.invoice_number, p.demo_reference, p.description, p.amount_inr, p.tds_inr, p.net_payable_inr, p.status, p.paid_at, p.created_at, j.title AS job_title
     FROM expert_payouts p LEFT JOIN interviews i ON i.id = p.interview_id LEFT JOIN jobs j ON j.id = i.job_id
     WHERE p.expert_id = $1 ORDER BY p.created_at DESC`,
    [p.id]
  );
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
  const paidMonth = rows.filter((r) => r.status === 'paid' && r.paid_at && new Date(r.paid_at) >= monthStart);
  const processing = rows.filter((r) => r.status === 'processing');
  return {
    paidThisMonth: { amount: paidMonth.reduce((s, r) => s + r.amount_inr, 0), count: paidMonth.length },
    processing: { amount: processing.reduce((s, r) => s + r.amount_inr, 0), count: processing.length },
    rateInr: p.payout_rate_inr,
    payouts: rows.map((r) => ({
      invoice: r.invoice_number, demoReference:r.demo_reference, title: payoutTitle(r), amount: r.amount_inr, tds: r.tds_inr, net: r.net_payable_inr,
      status: cap(r.status), date: (r.paid_at || r.created_at)
    }))
  };
}

const payoutTitle = (r) => r.description || (r.job_title ? `${r.job_title} panel` : 'Interview panel');
const money = (n) => `INR ${Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (d) => (d ? new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }).format(new Date(d)) : '—');

/** Plain-text payout invoice for one of the signed-in expert's own payouts. */
export async function payoutInvoice(db, ctx, invoiceNumber) {
  const p = await expertProfile(db, ctx);
  const r = await db.one(
    `SELECT p.*, j.title AS job_title, u.full_name, u.email
     FROM expert_payouts p JOIN expert_profiles e ON e.id = p.expert_id JOIN users u ON u.id = e.user_id
     LEFT JOIN interviews i ON i.id = p.interview_id LEFT JOIN jobs j ON j.id = i.job_id
     WHERE p.expert_id = $1 AND p.invoice_number = $2`,
    [p.id, invoiceNumber]
  );
  if (!r) throw notFound('Invoice');
  const pan = p.pan_encrypted ? decrypt(p.pan_encrypted) : '';
  const tdsPct = Number(r.amount_inr) ? Math.round((Number(r.tds_inr) / Number(r.amount_inr)) * 100) : 0;
  const text = [
    'SENORYX — EXPERT PAYOUT INVOICE',
    '='.repeat(40),
    `Invoice:        ${r.invoice_number}`,
    `Date:           ${day(r.created_at)}`,
    `Expert:         ${r.full_name} <${r.email}>`,
    `PAN:            ${pan ? `${'X'.repeat(Math.max(pan.length - 4, 0))}${pan.slice(-4)}` : 'not on file'}`,
    `Engagement:     ${payoutTitle(r)}`,
    '',
    `Interview fee:  ${money(r.amount_inr)}`,
    `TDS (${tdsPct}%):      ${money(r.tds_inr)}`,
    `Net payable:    ${money(r.net_payable_inr)}`,
    '',
    `Status:         ${cap(r.status)}${r.paid_at ? ` on ${day(r.paid_at)}` : ''}`,
    '',
    r.demo_reference ? 'SIMULATION ONLY. No money transferred. Reference '+r.demo_reference : 'Amounts in Indian Rupees.'
  ].join('\n');
  return { invoice: r.invoice_number, text };
}
