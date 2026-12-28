// Organization settings: team & invitations, ATS API keys and webhooks,
// compliance (tenant_settings), billing, notification rules, alerts,
// delivery log, manual messages and the audit history (+ CSV export).
import { z } from 'zod';
import { orderView } from './billing.js';
import { emailOrBlank, webOrBlank } from './organization.js';
import { config } from '../config.js';
import {
  parse, forbidden, notFound, conflict, badRequest, ROLE_LABEL, ENTITY_LABEL, randomToken, sha256, encrypt, cap, localParts, tzShort, maskPhone
} from '../lib/util.js';
import { audit,enqueueJob } from './events.js';
import { queueDelivery, renderTemplate } from './notify.js';
import { assertSafeTarget, attemptDelivery, blockedReason } from './webhooks.js';
import { auditDto } from './jobs.js';
import { ROLES, can } from '../auth.js';

const admin = (ctx) => { if (!can(ctx, ROLES.ADMIN)) throw forbidden('Only organization admins can change this.'); };
const hiring = (ctx) => { if (!can(ctx, ROLES.HIRING)) throw forbidden(); };
const ASSIGNABLE = ['org_admin', 'recruiter', 'internal_interviewer', 'external_expert', 'ai_operator'];

/* ------------------------------------------------------------------ team */
export async function listTeam(db, ctx) {
  if (ctx.kind !== 'staff') throw forbidden();
  const rows = await db.many(
    `SELECT m.id, m.role, m.status, m.invited_at, m.accepted_at, u.id AS user_id, u.full_name, u.email, u.last_login_at
     FROM organization_memberships m JOIN users u ON u.id = m.user_id
     WHERE m.status <> 'revoked' ORDER BY CASE m.role WHEN 'org_admin' THEN 1 WHEN 'recruiter' THEN 2 WHEN 'ai_operator' THEN 3 WHEN 'internal_interviewer' THEN 4 ELSE 5 END, u.full_name`
  );
  return rows.map((m) => ({
    id: m.id, userId: m.user_id, name: m.full_name, email: m.email, role: ROLE_LABEL[m.role], roleCode: m.role,
    status: cap(m.status), lastLoginAt: m.last_login_at
  }));
}

async function checkExpertApproval(db,userId,role) {
  if (role !== 'external_expert') return;
  const profile = await db.one('SELECT approval_status FROM expert_profiles WHERE user_id=$1 AND self_registered_at IS NOT NULL FOR UPDATE',[userId]);
  if (profile && profile.approval_status !== 'approved') throw conflict('The expert must complete platform review before activation.');
}

export async function inviteMember(db, ctx, input) {
  admin(ctx);
  const d = parse(z.object({ name: z.string().trim().min(2).max(120), email: z.string().trim().email(), role: z.string() }), input);
  const role = ASSIGNABLE.find((r) => r === d.role || ROLE_LABEL[r] === d.role);
  if (!role) throw badRequest('Choose a valid role.');
  let user = await db.one('SELECT id, full_name, status FROM users WHERE email = $1', [d.email]);
  if (!user) {
    user = await db.one(`INSERT INTO users (email, full_name, status) VALUES ($1,$2,'invited') RETURNING id, full_name, status`, [d.email, d.name]);
  }
  await checkExpertApproval(db,user.id,role);
  const existing = await db.one('SELECT id, status, role FROM organization_memberships WHERE user_id = $1 AND role = $2', [user.id, role]);
  if (existing && existing.status !== 'revoked') throw conflict(`${user.full_name} is already a ${ROLE_LABEL[role]} here.`);
  if (existing) {
    await db.query(`UPDATE organization_memberships SET status = 'invited', invited_by = $2, invited_at = NOW() WHERE id = $1`, [existing.id, ctx.userId]);
  } else {
    await db.query(
      `INSERT INTO organization_memberships (tenant_id, user_id, role, status, invited_by, invited_at) VALUES ($1,$2,$3,'invited',$4,NOW())`,
      [ctx.tenantId, user.id, role, ctx.userId]
    );
  }
  const { subject, body } = await renderTemplate(db, ctx.tenantId, 'team_invite', 'email', {
    name: d.name, inviter: ctx.name, org_name: ctx.tenantName, role: ROLE_LABEL[role], login_url: `${config.baseUrl}/#/login`
  });
  await queueDelivery(db, ctx.tenantId, { trigger: 'team_invite', channel: 'email', to: d.email, subject, body, entityType: 'team', entityId: user.id });
  await audit(db, ctx, { entityType: 'team', entityId: user.id, action: 'invited', summary: `Invited ${d.name} (${d.email}) as ${ROLE_LABEL[role]}` });
  return { ok: true };
}

export async function updateMember(db, ctx, membershipId, input) {
  admin(ctx);
  const d = parse(z.object({ role: z.string().optional(), status: z.enum(['active', 'suspended', 'revoked']).optional() }), input);
  const m = await db.one('SELECT m.*, u.full_name FROM organization_memberships m JOIN users u ON u.id = m.user_id WHERE m.id = $1', [membershipId]);
  if (!m) throw notFound('Member');
  const role = d.role ? ASSIGNABLE.find((r) => r === d.role || ROLE_LABEL[r] === d.role) : m.role;
  if (!role) throw badRequest('Choose a valid role.');
  const status = d.status || m.status;
  if (['active','invited'].includes(status)) await checkExpertApproval(db,m.user_id,role);
  if (m.role === 'org_admin' && (role !== 'org_admin' || status !== 'active')) {
    const admins = Number(await db.val(`SELECT COUNT(*) FROM organization_memberships WHERE role = 'org_admin' AND status = 'active' AND id <> $1`, [m.id]));
    if (!admins) throw badRequest('An organization needs at least one active admin.');
  }
  await db.query('UPDATE organization_memberships SET role = $2, status = $3 WHERE id = $1', [m.id, role, status]);
  await audit(db, ctx, {
    entityType: 'team', entityId: m.user_id, action: 'updated', before: { role: m.role, status: m.status }, after: { role, status },
    summary: `Updated ${m.full_name}: ${ROLE_LABEL[role]} · ${cap(status)}`
  });
  return { ok: true };
}

/* ------------------------------------------------------------------ ATS keys & webhooks */
export async function listAts(db, ctx, query={}) {
  admin(ctx);
  const filters=parse(z.object({
    status:z.enum(['all','dead_letter','pending','retrying','delivered']).default('all'),
    hook:z.string().uuid().optional(),page:z.coerce.number().int().min(1).max(1000000).default(1)
  }),query);
  const keys = await db.many(`SELECT k.id, k.name, k.key_prefix, k.scopes, k.last_used_at, k.revoked_at, k.created_at, u.full_name AS created_by FROM ats_api_keys k LEFT JOIN users u ON u.id = k.created_by ORDER BY k.created_at DESC`);
  const hooks = await db.many('SELECT id, target_url, subscribed_events, is_active, updated_at FROM ats_webhooks WHERE NOT ai_post_call ORDER BY created_at');
  const deliveries = await db.many(
    `SELECT d.id,d.webhook_id,d.event_type,d.http_status,d.attempt_count,d.status,d.next_retry_at,
       d.response_excerpt,d.created_at,d.replay_count,d.target_version,w.target_version AS current_version,
       w.is_active,w.subscribed_events
     FROM ats_webhook_deliveries d JOIN ats_webhooks w ON w.id=d.webhook_id AND w.tenant_id=d.tenant_id
     WHERE d.tenant_id=$1 AND NOT w.ai_post_call AND ($2='all' OR d.status=$2)
       AND ($3::uuid IS NULL OR d.webhook_id=$3)
     ORDER BY d.created_at DESC,d.id DESC LIMIT 26 OFFSET $4`,
    [ctx.tenantId,filters.status,filters.hook??null,(filters.page-1)*25]
  );
  return {
    keys: keys.map((k) => ({ id: k.id, name: k.name, prefix: `${k.key_prefix}…`, scopes: k.scopes, lastUsedAt: k.last_used_at, revoked: Boolean(k.revoked_at), createdAt: k.created_at, createdBy: k.created_by })),
    webhooks: hooks.map((h) => ({ id: h.id, url: h.target_url, events: h.subscribed_events, active: h.is_active, updatedAt: h.updated_at })),
    deliveryPage:{...filters,hasMore:deliveries.length>25},
    deliveries: deliveries.slice(0,25).map(x=>({
      id:x.id,hookId:x.webhook_id,event:x.event_type,httpStatus:x.http_status,
      attempts:x.attempt_count-(['pending','retrying'].includes(x.status)?1:0),
      status:x.status,nextRetryAt:x.next_retry_at,response:x.response_excerpt,at:x.created_at,
      replayCount:x.replay_count,blocked:x.status==='dead_letter'?blockedReason(x,true):null
    })),
    events: WEBHOOK_EVENTS,
    endpoints: [
      'POST /api/v1/ats/candidates            # Ingest a candidate into a job (dedupes by email/phone/ATS ref)',
      'POST /api/v1/ats/interviews/schedule   # Schedule an interview room (Idempotency-Key header supported)',
      'GET  /api/v1/ats/interviews/:id        # Interview status',
      'GET  /api/v1/ats/reports/:interviewId  # Scorecards + AI report',
      'WEBHOOK '+WEBHOOK_EVENTS.join(' | ')
    ]
  };
}

export const WEBHOOK_EVENTS = ['interview.scheduled', 'interview.rescheduled', 'interview.cancelled', 'interview.completed', 'scorecard.submitted', 'candidate.created','report.ready'];

export async function replayDelivery(db,ctx,id,input) {
  admin(ctx);
  const {replayCount}=parse(z.object({replayCount:z.number().int().nonnegative()}).strict(),input);
  const d=await db.one(`SELECT d.id,d.event_type,d.status,d.target_version,d.replay_count,d.http_status,
    w.is_active,w.subscribed_events,w.target_version AS current_version FROM ats_webhook_deliveries d
    JOIN ats_webhooks w ON w.id=d.webhook_id AND w.tenant_id=d.tenant_id
    WHERE d.tenant_id=$1 AND d.id=$2 AND NOT w.ai_post_call FOR UPDATE OF d FOR SHARE OF w`,
    [ctx.tenantId,parse(z.string().uuid(),id)]);
  if(!d) throw notFound('Webhook delivery');
  if(d.status!=='dead_letter' || d.replay_count!==replayCount) throw conflict('Delivery changed. Refresh before retrying.');
  const reason=blockedReason(d,true);
  if(reason) throw conflict(reason);
  const replay=replayCount+1;
  await db.query(`UPDATE ats_webhook_deliveries SET status='pending',replay_count=$2,attempt_count=1,
    next_retry_at=NULL,http_status=NULL,response_excerpt=NULL WHERE id=$1`,[id,replay]);
  await enqueueJob(db,{tenantId:ctx.tenantId,jobType:'deliver_ats_webhook',
    payload:{deliveryId:d.id,replay,attempt:1},idempotencyKey:`wh:${d.id}:${replay}:1`});
  await audit(db,ctx,{entityType:'ats',entityId:d.id,action:'webhook_requeued',
    summary:`Queued ${d.event_type} for redelivery (replay ${replay})`,
    before:{status:d.status,httpStatus:d.http_status},after:{status:'pending',replay}});
  return {id:d.id,status:'pending',replayCount:replay};
}

export async function createApiKey(db, ctx, input) {
  admin(ctx);
  const d = parse(z.object({ name: z.string().trim().min(2).max(80), scopes: z.array(z.enum(['candidates:write', 'interviews:write', 'interviews:read', 'reports:read'])).optional() }), input);
  const key = `ik_live_${randomToken(24)}`;
  const scopes = d.scopes?.length ? d.scopes : ['candidates:write', 'interviews:write', 'interviews:read', 'reports:read'];
  const row = await db.one(
    `INSERT INTO ats_api_keys (tenant_id, name, key_prefix, key_hash, scopes, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [ctx.tenantId, d.name, key.slice(0, 12), sha256(key), scopes, ctx.userId]
  );
  await audit(db, ctx, { entityType: 'ats', entityId: row.id, action: 'api_key_created', summary: `Created ATS API key "${d.name}" (${key.slice(0, 12)}…)` });
  return { id: row.id, key, note: 'Copy this key now — it will not be shown again.' };
}

export async function revokeApiKey(db, ctx, id) {
  admin(ctx);
  const k = await db.one(`UPDATE ats_api_keys SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL RETURNING name, key_prefix`, [id]);
  if (!k) throw notFound('Active API key');
  await audit(db, ctx, { entityType: 'ats', entityId: id, action: 'api_key_revoked', summary: `Revoked ATS API key "${k.name}" (${k.key_prefix}…)` });
  return { ok: true };
}

export async function saveWebhook(db, ctx, input) {
  admin(ctx);
  const d = parse(z.object({
    id: z.string().uuid().optional(), url: z.string().trim().url('Enter a valid URL').max(500),
    events: z.array(z.enum(WEBHOOK_EVENTS)).optional(), active: z.boolean().optional(), rotateSecret: z.boolean().optional()
  }), input);
  await assertSafeTarget(d.url);
  let secret = null;
  let id = d.id;
  if (id) {
    const before = await db.one('SELECT target_url, subscribed_events, is_active FROM ats_webhooks WHERE id = $1 AND NOT ai_post_call', [id]);
    if (!before) throw notFound('Webhook');
    if (d.rotateSecret) secret = `whsec_${randomToken(24)}`;
    await db.query(
      `UPDATE ats_webhooks SET target_url = $2, subscribed_events = COALESCE($3, subscribed_events), is_active = COALESCE($4, is_active),
         signing_secret_enc = COALESCE($5, signing_secret_enc) WHERE id = $1 AND NOT ai_post_call`,
      [id, d.url, d.events || null, d.active ?? null, secret ? encrypt(secret) : null]
    );
    await audit(db, ctx, { entityType: 'ats', entityId: id, action: 'webhook_updated', before, after: { target_url: d.url }, summary: `Updated ATS webhook → ${d.url}${secret ? ' (secret rotated)' : ''}` });
  } else {
    secret = `whsec_${randomToken(24)}`;
    const r = await db.one(
      `INSERT INTO ats_webhooks (tenant_id, target_url, signing_secret_enc, subscribed_events) VALUES ($1,$2,$3,$4) RETURNING id`,
      [ctx.tenantId, d.url, encrypt(secret), d.events?.length ? d.events : ['interview.scheduled', 'interview.completed', 'scorecard.submitted']]
    );
    id = r.id;
    await audit(db, ctx, { entityType: 'ats', entityId: id, action: 'webhook_created', summary: `Added ATS webhook → ${d.url}` });
  }
  return { id, signingSecret: secret || undefined, note: secret ? 'Copy the signing secret now — it will not be shown again.' : undefined };
}

/** Sends a signed test event right away and reports the receiver's response. */
export async function testWebhook(db, ctx, id) {
  admin(ctx);
  const hook = await db.one('SELECT id, target_url FROM ats_webhooks WHERE id = $1 AND NOT ai_post_call', [id]);
  if (!hook) throw notFound('Webhook');
  const r = await db.one(
    `INSERT INTO ats_webhook_deliveries (tenant_id, webhook_id, event_type, payload_json) VALUES ($1,$2,'webhook.test',$3) RETURNING id`,
    [ctx.tenantId, id, JSON.stringify({ message: 'Test event from Senoryx', sent_by: ctx.name, org: ctx.tenantName })]
  );
  const out = await attemptDelivery(db, r.id);
  await audit(db, ctx, { entityType: 'ats', entityId: id, action: 'webhook_tested', summary: `Sent test event to ${hook.target_url} → ${out.status ? `HTTP ${out.status}` : out.excerpt}` });
  return { ok: out.ok, httpStatus: out.status, response: out.excerpt };
}

/* ------------------------------------------------------------------ compliance */
export async function getCompliance(db, ctx) {
  hiring(ctx);
  const s = await db.one(
    `SELECT s.*, s.updated_at::text AS revision, o.primary_region, v.name AS voice_name
     FROM tenant_settings s JOIN organizations o ON o.id=s.tenant_id
     LEFT JOIN ai_voice_profiles v ON v.id = s.default_voice_profile_id WHERE s.tenant_id = $1`,
    [ctx.tenantId]
  );
  const voices = await db.many('SELECT id, name, locale, style_notes FROM ai_voice_profiles WHERE is_active ORDER BY name');
  const consentStats = await db.one(
    `SELECT COUNT(*) FILTER (WHERE granted)::int AS granted, COUNT(*) FILTER (WHERE NOT granted)::int AS declined FROM consent_records WHERE recorded_at > NOW() - INTERVAL '30 days'`
  );
  return {
    recordingDays:s.recording_retention_days ?? s.retention_days, transcriptDays:s.transcript_retention_days ?? s.retention_days,
    resumeDays:s.resume_retention_days ?? s.retention_days,
    retentionDays: s.retention_days, requireDpdpConsent: s.require_dpdp_consent, requireAntiSpoof: s.require_anti_spoof,
    timezone: s.default_timezone, mediaProvider: s.default_media_provider, autoSlotSelection: s.auto_slot_selection,
    voiceProfileId: s.default_voice_profile_id, voiceProfile: s.voice_name, voices,
    consentLast30Days: consentStats, region:s.primary_region, revision:s.revision,
    privacyEmail:s.privacy_email, privacyUrl:s.privacy_url, privacyNotice:s.privacy_notice
  };
}

export async function updateCompliance(db, ctx, input) {
  admin(ctx);
  const days = z.coerce.number().int().min(7).max(3650).optional();
  const d = parse(z.object({
    recordingDays:days, transcriptDays:days, resumeDays:days,
    revision:z.string().min(1).max(80).optional(), privacyEmail:emailOrBlank.optional(),
    privacyUrl:webOrBlank.optional(), privacyNotice:z.string().trim().max(1200).optional(),
    retentionDays: z.coerce.number().int().min(7).max(3650).optional(), requireDpdpConsent: z.boolean().optional(), requireAntiSpoof: z.boolean().optional(),
    timezone: z.string().max(64).optional(), voiceProfileId: z.string().uuid().nullable().optional(), autoSlotSelection: z.boolean().optional()
  }).strict(), input);
  if (d.timezone) { try { new Intl.DateTimeFormat('en', { timeZone: d.timezone }); } catch { throw badRequest('Unknown timezone.'); } }
  const fields = 'recording_retention_days, transcript_retention_days, resume_retention_days, retention_days, require_dpdp_consent, require_anti_spoof, default_timezone, default_voice_profile_id, auto_slot_selection, privacy_email, privacy_url, privacy_notice';
  const before = await db.one(`SELECT ${fields},updated_at::text AS revision FROM tenant_settings WHERE tenant_id=$1 FOR UPDATE`,[ctx.tenantId]);
  if (d.revision && before.revision!==d.revision) throw conflict('Trust Center settings changed. Reload before saving.');
  delete before.revision;
  const after = await db.one(
    `UPDATE tenant_settings SET retention_days = COALESCE($2, retention_days), require_dpdp_consent = COALESCE($3, require_dpdp_consent),
       require_anti_spoof = COALESCE($4, require_anti_spoof), default_timezone = COALESCE($5, default_timezone),
       default_voice_profile_id = CASE WHEN $6::boolean THEN $7::uuid ELSE default_voice_profile_id END,
       auto_slot_selection = COALESCE($8, auto_slot_selection),
       recording_retention_days = COALESCE($9, recording_retention_days),
       transcript_retention_days = COALESCE($10, transcript_retention_days),
       resume_retention_days = COALESCE($11, resume_retention_days),
       privacy_email = NULLIF(COALESCE($12,privacy_email),''),
       privacy_url = NULLIF(COALESCE($13,privacy_url),''),
       privacy_notice = NULLIF(COALESCE($14,privacy_notice),'')
     WHERE tenant_id = $1 RETURNING ${fields}`,
    [ctx.tenantId, d.retentionDays ?? null, d.requireDpdpConsent ?? null, d.requireAntiSpoof ?? null, d.timezone || null,
      d.voiceProfileId !== undefined, d.voiceProfileId ?? null, d.autoSlotSelection ?? null, d.recordingDays ?? d.retentionDays ?? null,
      d.transcriptDays ?? d.retentionDays ?? null, d.resumeDays ?? d.retentionDays ?? null,
      d.privacyEmail ?? null,d.privacyUrl ?? null,d.privacyNotice ?? null]
  );
  // A shorter policy also shortens existing deadlines. Never extend a stored expiry.
  if (d.recordingDays || d.transcriptDays || d.resumeDays || d.retentionDays) {
    await db.query(`UPDATE room_media_assets SET retention_until=LEAST(retention_until,created_at+
      make_interval(days=>CASE WHEN asset_type IN ('whiteboard_png','raw_transcript') THEN $2::int ELSE $3::int END))
      WHERE tenant_id=$1 AND deleted_at IS NULL`,
      [ctx.tenantId,after.transcript_retention_days ?? after.retention_days,after.recording_retention_days ?? after.retention_days]);
    await db.query(`UPDATE candidate_documents SET expires_at=LEAST(expires_at,created_at+make_interval(days=>$2))
      WHERE tenant_id=$1`,[ctx.tenantId,after.resume_retention_days ?? after.retention_days]);
  }
  const changed = Object.keys(after).filter((k) => String(after[k]) !== String(before[k]));
  if (changed.length) {
    await audit(db, ctx, {
      entityType: changed.length === 1 && changed[0]==='default_voice_profile_id' ? 'ai_console' : 'compliance',
      entityId: ctx.tenantId, action: 'settings_updated', before, after,
      summary: `Updated ${changed.map((k) => k.replace(/_/g, ' ')).join(', ')}${d.retentionDays ? ` (retention ${after.retention_days} days)` : ''}`
    });
  }
  return getCompliance(db, ctx);
}

/* ------------------------------------------------------------------ billing */
export async function billing(db, ctx) {
  hiring(ctx);
  const sub = await db.one(
    `SELECT s.status, s.current_period_start, s.current_period_end, p.code, p.name, p.monthly_price_inr, p.included_credits, p.features_json
     FROM subscriptions s JOIN plans p ON p.id = s.plan_id ORDER BY s.created_at DESC LIMIT 1`
  );
  const balance = Number(await db.val('SELECT COALESCE(SUM(delta_credits), 0) FROM credit_ledger'));
  const used = await db.many(
    `SELECT credit_type, -SUM(delta_credits)::int AS used FROM credit_ledger WHERE delta_credits < 0 AND created_at >= COALESCE($1, date_trunc('month', NOW())) GROUP BY credit_type`,
    [sub?.current_period_start || null]
  );
  const ledger = await db.many('SELECT credit_type, delta_credits, reason, created_at FROM credit_ledger ORDER BY created_at DESC LIMIT 20');
  const pending = ctx.role === 'org_admin' ? await db.one("SELECT * FROM invoices_inr WHERE checkout_mode IS NOT NULL AND status='pending'") : null;
  const invoices = await db.many('SELECT id,checkout_mode,invoice_number, subtotal_inr, discount_inr, gst_inr, total_inr, status, issued_at, paid_at FROM invoices_inr ORDER BY issued_at DESC LIMIT 12');
  const plans = await db.many('SELECT code, name, monthly_price_inr, included_credits FROM plans WHERE is_active ORDER BY monthly_price_inr');
  return {
    plan: sub ? { code: sub.code, name: sub.name, priceInr: sub.monthly_price_inr, includedCredits: sub.included_credits, status: cap(sub.status), periodEnd: sub.current_period_end, features: sub.features_json } : null,
    credits: { balance, usedThisPeriod: used.reduce((s, u) => s + u.used, 0), byType: Object.fromEntries(used.map((u) => [u.credit_type, u.used])) },
    ledger: ledger.map((l) => ({ type: l.credit_type, delta: l.delta_credits, reason: l.reason, at: l.created_at })),
    invoices: invoices.map((i) => ({ id:i.id,mode:i.checkout_mode,number: i.invoice_number, subtotal: i.subtotal_inr, discount: i.discount_inr, gst: i.gst_inr, total: i.total_inr, status: cap(i.status), issuedAt: i.issued_at, paidAt: i.paid_at })),
    plans: plans.map((p) => ({ code: p.code, name: p.name, priceInr: p.monthly_price_inr, credits: p.included_credits })),
    mode: ctx.role === 'org_admin' ? config.razorpay.mode : 'disabled',
    pending: pending ? orderView(pending) : null,
    razorpay: config.razorpay.enabled
  };
}

/* ------------------------------------------------------------------ notification rules */
const TRIGGER_LABEL = {
  candidate_invite: 'Candidate Interview Invitation', reminder_1h: '1-Hour Interview Reminder', scheduling_conflict: 'Scheduling Conflict',
  overdue_feedback: 'Overdue Interviewer Feedback', scorecard_ready: 'Scorecard & Report Ready', invite_bounced: 'Invitation Bounced'
};

export async function listRules(db, ctx) {
  hiring(ctx);
  const rows = await db.many('SELECT * FROM notification_rules ORDER BY trigger_event');
  const order = Object.keys(TRIGGER_LABEL);
  return rows.sort((a, b) => order.indexOf(a.trigger_event) - order.indexOf(b.trigger_event)).map((r) => ({
    id: r.id, trigger: TRIGGER_LABEL[r.trigger_event] || r.trigger_event, triggerCode: r.trigger_event,
    email: r.email_enabled, sms: r.sms_enabled, whatsapp: r.whatsapp_enabled, inApp: r.in_app_enabled,
    ivr: r.ivr_enabled, escalate: r.escalate_unconfirmed, smsAssistant:r.sms_assistant_enabled
  }));
}

export async function updateRule(db, ctx, id, input) {
  admin(ctx);
  const d = parse(z.object({ channel: z.enum(['email', 'sms', 'whatsapp', 'inApp', 'ivr','escalate','smsAssistant']), enabled: z.boolean() }), input);
  const col = { email: 'email_enabled', sms: 'sms_enabled', whatsapp: 'whatsapp_enabled', inApp: 'in_app_enabled',
    ivr:'ivr_enabled', escalate:'escalate_unconfirmed', smsAssistant:'sms_assistant_enabled' }[d.channel];
  if (['ivr','escalate','smsAssistant'].includes(d.channel)) {
    const event = await db.val('SELECT trigger_event FROM notification_rules WHERE id=$1',[id]);
    if (!event) throw notFound('Rule');
    if (event !== 'reminder_1h') throw badRequest('This option applies only to one-hour reminders.');
    if (d.channel==='smsAssistant' && d.enabled && config.isProd &&
        (!config.twilio.enabled || !/^\+[1-9]\d{7,14}$/.test(config.twilio.smsFrom) || !config.baseUrl.startsWith('https://'))) {
      throw badRequest('Configure a two-way Twilio number and a public HTTPS address first.');
    }
    if (d.channel==='ivr' && d.enabled && config.isProd && !config.twilio.voiceEnabled) {
      throw badRequest('Configure Twilio Voice and a public HTTPS address first.');
    }
  }
  const channelLabel = { inApp:'in-app', sms:'SMS', smsAssistant:'two-way SMS reminders', ivr:'IVR calls', escalate:'unconfirmed call escalations' }[d.channel] || cap(d.channel);
  const r = await db.one(`UPDATE notification_rules SET ${col} = $2 WHERE id = $1 RETURNING trigger_event`, [id, d.enabled]);
  if (!r) throw notFound('Rule');
  await audit(db, ctx, {
    entityType: 'comms', entityId: id, action: 'rule_updated',
    summary: `${d.enabled ? 'Enabled' : 'Disabled'} ${channelLabel} for "${TRIGGER_LABEL[r.trigger_event]}"`
  });
  return { ok: true };
}

/* ------------------------------------------------------------------ alerts & deliveries */
export async function listAlerts(db, ctx, { limit = 50 } = {}) {
  if (ctx.kind !== 'staff') throw forbidden();
  const tz = (await db.val('SELECT default_timezone FROM tenant_settings WHERE tenant_id = $1', [ctx.tenantId])) || 'Asia/Kolkata';
  const audience = can(ctx, ROLES.HIRING) ? '(recipient_user_id IS NULL OR recipient_user_id = $1)' : 'recipient_user_id = $1';
  const rows = await db.many(`SELECT * FROM alerts WHERE ${audience} ORDER BY created_at DESC LIMIT $2`, [ctx.userId, limit]);
  const unread = Number(await db.val(`SELECT COUNT(*) FROM alerts WHERE ${audience} AND read_at IS NULL`, [ctx.userId]));
  return {
    unread,
    alerts: rows.map((a) => {
      const p = localParts(a.created_at, tz);
      return {
        id: a.id, severity: cap(a.severity), title: a.title, detail: a.detail, read: Boolean(a.read_at), at: a.created_at,
        atLabel: `${p.date === localParts(new Date(), tz).date ? 'Today' : p.date} ${p.time} ${tzShort(tz)}`,
        channel: a.recipient_user_id ? 'In-App · You' : 'In-App · Team', entityType: a.entity_type, entityId: a.entity_id
      };
    })
  };
}

export async function markAlertsRead(db, ctx, { id = null } = {}) {
  if (ctx.kind !== 'staff') throw forbidden();
  const audience = can(ctx, ROLES.HIRING) ? '(recipient_user_id IS NULL OR recipient_user_id = $1)' : 'recipient_user_id = $1';
  const r = await db.query(`UPDATE alerts SET read_at = NOW() WHERE read_at IS NULL AND ${audience} AND ($2::uuid IS NULL OR id = $2)`, [ctx.userId, id]);
  return { updated: r.rowCount };
}

const CHANNEL_LABEL = { email: 'Email (AWS SES)', sms: 'SMS (Twilio)', whatsapp: 'WhatsApp (Twilio)', in_app: 'In-App', ivr:'Voice call (IVR)' };
const PROVIDER_LABEL = { aws_ses: 'AWS SES', twilio: 'Twilio', in_app: 'In-App', dev_outbox: 'Dev outbox (not sent)' };

export async function listDeliveries(db, ctx) {
  hiring(ctx);
  const tz = (await db.val('SELECT default_timezone FROM tenant_settings WHERE tenant_id = $1', [ctx.tenantId])) || 'Asia/Kolkata';
  // Name the recipient where the address belongs to a candidate or teammate; phone numbers are masked.
  const rows = await db.many(
    `SELECT d.*, COALESCE(
       (SELECT c.full_name FROM candidates c WHERE c.deleted_at IS NULL AND (c.email = d.recipient_address OR c.phone_e164 = d.recipient_address) LIMIT 1),
       (SELECT u.full_name FROM users u WHERE u.email = d.recipient_address LIMIT 1)) AS recipient_name
     FROM notification_deliveries d ORDER BY d.created_at DESC LIMIT 100`
  );
  return rows.map((d) => {
    const p = localParts(d.created_at, tz);
    const address = d.channel === 'ivr' ? '•••• '+d.recipient_address.slice(-4)
      : d.channel === 'sms' || d.channel === 'whatsapp' ? maskPhone(d.recipient_address) : d.recipient_address;
    return {
      id: d.id, to: d.recipient_name ? `${d.recipient_name} (${address})` : address, channel: CHANNEL_LABEL[d.channel] || d.channel, channelCode: d.channel,
      provider: PROVIDER_LABEL[d.provider] || d.provider,
      callOutcome: d.ivr_outcome,
      simulate: Boolean(config.devLogin && ctx.role==='org_admin' && d.provider==='dev_outbox' && d.ivr_attempt_at && !d.ivr_outcome),
      event: d.subject || TRIGGER_LABEL[d.trigger_event] || d.trigger_event, trigger: TRIGGER_LABEL[d.trigger_event] || d.trigger_event,
      status: cap(d.status), error: d.error_detail, at: d.created_at, atLabel: `${p.date} ${p.time} ${tzShort(tz)}`
    };
  });
}

export async function sendManual(db, ctx, input) {
  hiring(ctx);
  const d = parse(z.object({
    channel: z.enum(['email', 'sms', 'whatsapp']), candidateId: z.string().uuid().optional(), to: z.string().trim().max(200).optional(),
    subject: z.string().trim().max(200).optional(), message: z.string().trim().min(2).max(2000)
  }), input);
  let to = d.to;
  let name = d.to;
  if (d.candidateId) {
    const c = await db.one('SELECT full_name, email, phone_e164 FROM candidates WHERE id = $1 AND deleted_at IS NULL', [d.candidateId]);
    if (!c) throw notFound('Candidate');
    to = d.channel === 'email' ? c.email : c.phone_e164;
    name = c.full_name;
    if (!to) throw badRequest(`${c.full_name} has no ${d.channel === 'email' ? 'email address' : 'phone number'} on file.`);
  }
  if (!to) throw badRequest('Choose a candidate or enter a recipient.');
  if (d.channel === 'email' && !z.string().email().safeParse(to).success) throw badRequest('Enter a valid email address.');
  if (d.channel !== 'email' && !/^\+[1-9]\d{7,14}$/.test(to)) throw badRequest('Phone numbers must be in international format, e.g. +919876543210.');
  const delivery = await queueDelivery(db, ctx.tenantId, {
    trigger: 'manual', channel: d.channel, to, subject: d.channel === 'email' ? (d.subject || `Message from ${ctx.tenantName}`) : null, body: d.message,
    entityType: d.candidateId ? 'candidate' : null, entityId: d.candidateId || null
  });
  await audit(db, ctx, {
    entityType: 'comms', entityId: d.candidateId || delivery.id, action: 'sent', summary: `Sent ${CHANNEL_LABEL[d.channel]} message to ${name}`,
    refs: d.candidateId ? { candidate_id: d.candidateId } : {}
  });
  return { id: delivery.id, provider: PROVIDER_LABEL[delivery.provider] };
}

/* ------------------------------------------------------------------ audit history */
export async function history(db, ctx, { user = '', module = '', limit = 200, before = null } = {}) {
  hiring(ctx);
  const entityTypes = module ? Object.entries(ENTITY_LABEL).filter(([, v]) => v === module).map(([k]) => k) : null;
  const rows = await db.many(
    `SELECT * FROM entity_audit_logs WHERE ($1 = '' OR actor_name = $1) AND ($2::text[] IS NULL OR entity_type = ANY($2))
       AND ($3::timestamptz IS NULL OR created_at < $3)
     ORDER BY created_at DESC LIMIT $4`,
    [user, entityTypes, before, Math.min(Number(limit) || 200, 1000)]
  );
  const actors = await db.many('SELECT DISTINCT actor_name FROM entity_audit_logs ORDER BY actor_name');
  const modules = await db.many('SELECT DISTINCT entity_type FROM entity_audit_logs');
  const tz = (await db.val('SELECT default_timezone FROM tenant_settings WHERE tenant_id = $1', [ctx.tenantId])) || 'Asia/Kolkata';
  return {
    rows: rows.map((a) => ({ ...auditDto(a), module: ENTITY_LABEL[a.entity_type] || cap(a.entity_type), atLabel: fmtAt(a.created_at, tz) })),
    users: actors.map((a) => a.actor_name),
    modules: [...new Set(modules.map((m) => ENTITY_LABEL[m.entity_type] || cap(m.entity_type)))].sort()
  };
}

function fmtAt(d, tz) {
  const p = localParts(d, tz);
  return `${p.date} ${p.time} ${tzShort(tz)}`;
}

/** CSV with spreadsheet formula-injection protection. */
export function toCsv(rows, columns) {
  const cell = (v) => {
    let s = v == null ? '' : v instanceof Date ? v.toISOString() : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.map((c) => cell(c.label)).join(','), ...rows.map((r) => columns.map((c) => cell(r[c.key])).join(','))].join('\r\n') + '\r\n';
}

export async function historyCsv(db, ctx, filters) {
  const { rows } = await history(db, ctx, { ...filters, limit: 1000 });
  await audit(db, ctx, { entityType: 'compliance', entityId: ctx.tenantId, action: 'exported', summary: `Exported ${rows.length} audit records to CSV` });
  return toCsv(rows.map((r) => ({ ...r, at: new Date(r.at).toISOString() })), [
    { key: 'at', label: 'Timestamp (UTC)' }, { key: 'actor', label: 'User' }, { key: 'actorRole', label: 'Role' },
    { key: 'module', label: 'Module' }, { key: 'action', label: 'Action' }, { key: 'detail', label: 'Detail' }, { key: 'source', label: 'Source' }
  ]);
}

