import crypto from 'node:crypto';
import { config } from '../config.js';

/* ------------------------------------------------------------------ errors */
export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}
export const badRequest = (m, x) => new HttpError(400, m, x);
export const forbidden = (m = 'You do not have permission to do that.') => new HttpError(403, m);
export const notFound = (what = 'Resource') => new HttpError(404, `${what} not found.`);
export const conflict = (m, x) => new HttpError(409, m, x);

/** Validates with a zod schema; throws a 400 with a readable message. */
export function parse(schema, data) {
  const r = schema.safeParse(data ?? {});
  if (r.success) return r.data;
  const issue = r.error.issues[0];
  const field = issue.path.join('.');
  throw badRequest(field ? `${field}: ${issue.message}` : issue.message);
}

/* ------------------------------------------------------------------ crypto */
export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const otpCode = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
export const hashOtp = (code) => crypto.createHmac('sha256', config.jwtSecret).update(`otp:${code}`).digest('hex');
export function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** AES-256-GCM field encryption (stand-in for KMS envelope encryption). */
export function encrypt(plain) {
  if (plain === null || plain === undefined || plain === '') return plain;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', config.encryptionKey, iv);
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return 'v1:' + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
export function decrypt(enc) {
  if (!enc || !String(enc).startsWith('v1:')) return enc;
  const buf = Buffer.from(String(enc).slice(3), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', config.encryptionKey, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
}
export const maskEmail = (e) => String(e || '').replace(/^(.)(.*)(.@.*)$/, (_, a, b, c) => a + '*'.repeat(Math.min(b.length, 6)) + c);
export const maskPhone = (p) => (p ? String(p).replace(/(\+\d{2})(\d{2})\d+(\d{5})$/, '$1 $2***-$3') : p);

/* ------------------------------------------------------------------ time */
function tzOffsetMinutes(date, tz) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    }).formatToParts(date).map((p) => [p.type, p.value])
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return (asUtc - date.getTime()) / 60000;
}

/** 'YYYY-MM-DD' + 'HH:MM' in tz → Date (UTC instant). */
export function zonedToUtc(date, time, tz = 'Asia/Kolkata') {
  const guess = new Date(`${date}T${time.length === 5 ? time + ':00' : time}Z`);
  if (Number.isNaN(guess.getTime())) throw badRequest('Invalid date or time.');
  const off = tzOffsetMinutes(guess, tz);
  let utc = new Date(guess.getTime() - off * 60000);
  const off2 = tzOffsetMinutes(utc, tz);
  if (off2 !== off) utc = new Date(guess.getTime() - off2 * 60000);
  return utc;
}

/** Date → { date: 'YYYY-MM-DD', time: 'HH:MM' } in tz. */
export function localParts(d, tz = 'Asia/Kolkata') {
  if (!d) return { date: null, time: null };
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
    }).formatToParts(new Date(d)).map((x) => [x.type, x.value])
  );
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

export const tzShort = (tz) => (tz === 'Asia/Kolkata' ? 'IST' : tz);
export const todayIn = (tz = 'Asia/Kolkata', offsetDays = 0) =>
  localParts(new Date(Date.now() + offsetDays * 86400000), tz).date;

/* ------------------------------------------------------------------ labels */
export const ROLE_LABEL = {
  org_admin: 'Organization Admin',
  recruiter: 'Recruiter',
  internal_interviewer: 'Internal Interviewer',
  expert_applicant: 'Expert applicant',
  external_expert: 'External Expert',
  ai_operator: 'AI Operator',
  platform_admin: 'Platform Superadmin',
  candidate: 'Candidate',
  system: 'Automation'
};

export const MODE_LABEL = { human_video: 'Human 1:1 Video', ai_voice: 'AI Voice', ai_avatar: 'AI Avatar' };
export const MODE_FROM_LABEL = Object.fromEntries(Object.entries(MODE_LABEL).map(([k, v]) => [v, k]));
export const toMode = (v) => (MODE_LABEL[v] ? v : MODE_FROM_LABEL[v] || null);

/** Preset round setups offered in the UI → ordered list of round modes. */
export const ROUND_PRESETS = {
  'AI Voice + Human 1:1': ['ai_voice', 'human_video'],
  'AI Avatar + Human 1:1': ['ai_avatar', 'human_video'],
  'AI Voice': ['ai_voice'],
  'AI Avatar': ['ai_avatar'],
  'Human 1:1 Video': ['human_video']
};
export const ROUND_DEFAULTS = {
  ai_voice: { title: 'AI Voice Screening', duration: 30, pool: null },
  ai_avatar: { title: 'AI Avatar Screening', duration: 30, pool: null },
  human_video: { title: 'Human 1:1 Technical', duration: 60, pool: 'internal' }
};
export function roundSetupLabel(rounds) {
  const modes = rounds.map((r) => r.interview_mode || r.mode);
  if (modes.length === 1) return MODE_LABEL[modes[0]] || modes[0];
  return modes.map((m) => (m === 'human_video' ? 'Human 1:1' : MODE_LABEL[m])).join(' + ');
}

export const STAGES = ['applied', 'shortlisted', 'screening', 'interview', 'reviewed', 'offer', 'hired', 'rejected', 'withdrawn'];
export const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
export const VERDICT = { Advance: 'advance', Hold: 'hold', Decline: 'decline' };

export const QUEUE_CATEGORY_LABEL = {
  scheduling_conflict: 'Scheduling',
  failed_invitation: 'Invitation',
  reminder_followup: 'Reminder follow-up',
  sms_followup: 'SMS reply',
  overdue_feedback: 'Feedback',
  question_review: 'Questions',
  availability_request: 'Availability',
  access_review: 'Access'
};

export const ENTITY_LABEL = {
  organization: 'Organization Profile',
  job: 'Job', candidate: 'Candidate', interview: 'Interview', report: 'Report', work_queue: 'Work Queue',
  comms: 'Comms', compliance: 'Compliance', availability: 'Availability', team: 'Team', ats: 'ATS Engine',
  tenant: 'Tenant', billing: 'Billing', expert: 'Expert Onboarding', ai_console: 'AI Console',
  consent: 'Consent', alert: 'Alert', settings: 'Settings', question_bank: 'Question Bank', background_job: 'Background Jobs'
};

export const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
export const slugify = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);
