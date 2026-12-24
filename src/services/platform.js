// Platform superadmin: tenant provisioning & lifecycle, plans, AI voice
// profiles, AI/media usage telemetry and expert approvals. Runs with
// app.is_superadmin = true (cross-tenant), so every function checks the role.
import { z } from 'zod';
import { config } from '../config.js';
import { parse, forbidden, notFound, conflict, badRequest, slugify, cap, ROLE_LABEL } from '../lib/util.js';
import { audit } from './events.js';
import { renderTemplate, queueDelivery } from './notify.js';
import { getObject } from './storage.js';
import { overview } from './reports.js';

const platformOnly = (ctx) => { if (ctx.role !== 'platform_admin') throw forbidden('Platform superadmins only.'); };

const DEFAULT_RULES = [
  ['candidate_invite', true, true, true, true], ['reminder_1h', true, true, false, true], ['scheduling_conflict', true, false, false, true],
  ['overdue_feedback', true, false, false, true], ['scorecard_ready', true, false, false, true], ['invite_bounced', true, true, true, true]
];

export async function listOrgs(db, ctx) {
  platformOnly(ctx);
  return (await overview(db, ctx)).orgs;
}

export async function provisionOrg(db, ctx, input) {
  platformOnly(ctx);
  const d = parse(z.object({
    name: z.string().trim().min(2).max(120), industry: z.string().trim().max(80).optional(), billingEmail: z.string().trim().email().optional(),
    gstin: z.string().trim().regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/, 'GSTIN format looks wrong').optional().or(z.literal('')),
    plan: z.string().default('launch'), adminName: z.string().trim().min(2).max(120), adminEmail: z.string().trim().email(),
    monthlyQuota: z.coerce.number().int().min(1).max(100000).optional()
  }), input);
  const plan = await db.one('SELECT * FROM plans WHERE code = $1 AND is_active', [d.plan]);
  if (!plan) throw badRequest('Unknown plan.');
  let slug = slugify(d.name);
  if (await db.val('SELECT 1 FROM organizations WHERE slug = $1', [slug])) slug = `${slug}-${Math.random().toString(36).slice(2, 6)}`;
  const org = await db.one(
    `INSERT INTO organizations (name, slug, industry, billing_email, gstin, monthly_quota, status) VALUES ($1,$2,$3,$4,$5,$6,'active') RETURNING id`,
    [d.name, slug, d.industry || null, d.billingEmail || d.adminEmail, d.gstin || null, d.monthlyQuota || plan.included_credits || 500]
  );
  const voice = await db.val('SELECT id FROM ai_voice_profiles WHERE is_active ORDER BY is_platform_default DESC, created_at LIMIT 1');
  await db.query('INSERT INTO tenant_settings (tenant_id, default_voice_profile_id) VALUES ($1,$2)', [org.id, voice]);
  for (const [t, e, s, w, a] of DEFAULT_RULES) {
    await db.query(`INSERT INTO notification_rules (tenant_id, trigger_event, email_enabled, sms_enabled, whatsapp_enabled, in_app_enabled) VALUES ($1,$2,$3,$4,$5,$6)`, [org.id, t, e, s, w, a]);
  }
  await db.query(
    `INSERT INTO subscriptions (tenant_id, plan_id, status, current_period_start, current_period_end) VALUES ($1,$2,'active', date_trunc('month', NOW()), date_trunc('month', NOW()) + INTERVAL '1 month')`,
    [org.id, plan.id]
  );
  if (plan.included_credits) {
    await db.query(`INSERT INTO credit_ledger (tenant_id, credit_type, delta_credits, reason, reference_type) VALUES ($1,'general',$2,$3,'subscription')`, [org.id, plan.included_credits, `${plan.name} plan credits`]);
  }
  let user = await db.one('SELECT id FROM users WHERE email = $1', [d.adminEmail]);
  if (!user) user = await db.one(`INSERT INTO users (email, full_name, status) VALUES ($1,$2,'invited') RETURNING id`, [d.adminEmail, d.adminName]);
  await db.query(
    `INSERT INTO organization_memberships (tenant_id, user_id, role, status, invited_by, invited_at) VALUES ($1,$2,'org_admin','invited',$3,NOW())`,
    [org.id, user.id, ctx.userId]
  );
  const { subject, body } = await renderTemplate(db, org.id, 'team_invite', 'email', {
    name: d.adminName, inviter: `${ctx.name} (Senoryx)`, org_name: d.name, role: ROLE_LABEL.org_admin, login_url: `${config.baseUrl}/#/login`
  });
  await queueDelivery(db, org.id, { trigger: 'team_invite', channel: 'email', to: d.adminEmail, subject, body, entityType: 'team', entityId: user.id });
  await audit(db, { ...ctx, roleLabel: ROLE_LABEL.platform_admin }, {
    tenantId: org.id, entityType: 'tenant', entityId: org.id, action: 'provisioned',
    summary: `Provisioned ${d.name} on the ${plan.name} plan; invited ${d.adminName} as Organization Admin`
  });
  return { id: org.id, slug };
}

export async function setOrgStatus(db, ctx, id, input) {
  platformOnly(ctx);
  const { status } = parse(z.object({ status: z.enum(['active', 'suspended', 'offboarding', 'archived']) }), input);
  const before = await db.one('SELECT name, status FROM organizations WHERE id = $1', [id]);
  if (!before) throw notFound('Organization');
  if (before.status === status) return { ok: true };
  await db.query('UPDATE organizations SET status = $2 WHERE id = $1', [id, status]);
  await audit(db, { ...ctx, roleLabel: ROLE_LABEL.platform_admin }, {
    tenantId: id, entityType: 'tenant', entityId: id, action: 'status_changed', before: { status: before.status }, after: { status },
    summary: `${cap(status === 'active' ? 'reactivated' : status)} organization ${before.name}`
  });
  return { ok: true };
}

export async function listPlans(db, ctx) {
  platformOnly(ctx);
  const plans = await db.many(
    `SELECT p.*, (SELECT COUNT(*) FROM subscriptions s WHERE s.plan_id = p.id AND s.status IN ('active','trialing'))::int AS tenants FROM plans p ORDER BY monthly_price_inr`
  );
  const coupons = await db.many('SELECT code, discount_type, discount_value, redeemed_count, reserved_count, max_redemptions, valid_until, is_active FROM coupons ORDER BY created_at');
  const revenue = await db.one(`SELECT COALESCE(SUM(total_inr) FILTER (WHERE status = 'paid' AND paid_at > date_trunc('month', NOW())), 0) AS month, COALESCE(SUM(total_inr) FILTER (WHERE status = 'pending'), 0) AS pending FROM invoices_inr WHERE checkout_mode IS NULL`);
  return {
    plans: plans.map((p) => ({ id: p.id, code: p.code, name: p.name, priceInr: p.monthly_price_inr, credits: p.included_credits, features: p.features_json, active: p.is_active, published: p.public_listing, tenants: p.tenants })),
    coupons: coupons.map((c) => ({ code: c.code, type: c.discount_type, value: c.discount_value, used: c.redeemed_count, reserved:c.reserved_count, max: c.max_redemptions, validUntil: c.valid_until, active: c.is_active })),
    revenue: { month: revenue.month, pending: revenue.pending }
  };
}

export async function updatePlan(db, ctx, id, input) {
  platformOnly(ctx);
  const d = parse(z.object({ priceInr: z.coerce.number().min(0).optional(), credits: z.coerce.number().int().min(0).optional(), active: z.boolean().optional(), published:z.boolean().optional() }), input);
  const p = await db.one(
    `UPDATE plans SET monthly_price_inr = COALESCE($2, monthly_price_inr), included_credits = COALESCE($3, included_credits), is_active = COALESCE($4, is_active), public_listing = COALESCE($5, public_listing) WHERE id = $1 RETURNING name`,
    [id, d.priceInr ?? null, d.credits ?? null, d.active ?? null, d.published ?? null]
  );
  if (!p) throw notFound('Plan');
  return { ok: true };
}

export async function voiceProfiles(db, ctx) {
  if (ctx.kind !== 'staff') throw forbidden();
  const rows = await db.many(
    `SELECT v.*, (SELECT COUNT(*) FROM tenant_settings s WHERE s.default_voice_profile_id = v.id)::int AS tenants FROM ai_voice_profiles v ORDER BY v.name`
  );
  return rows.map((v) => ({
    id: v.id, name: v.name, provider: v.provider, voiceId: v.provider_voice_id, locale: v.locale, notes: v.style_notes, active: v.is_active, tenants: v.tenants,
    platformDefault: v.is_platform_default
  }));
}

/** Platform default voice: new tenants start with it. Existing tenants keep their own choice. */
export async function setDefaultVoice(db, ctx, input) {
  platformOnly(ctx);
  const d = parse(z.object({ id: z.string().uuid() }), input);
  const v = await db.one('SELECT id, name, is_active FROM ai_voice_profiles WHERE id = $1', [d.id]);
  if (!v) throw notFound('Voice profile');
  if (!v.is_active) throw badRequest('Activate this voice before making it the default.');
  // Two statements: the unique index allows only one default at any moment.
  await db.query('UPDATE ai_voice_profiles SET is_platform_default = false WHERE is_platform_default AND id <> $1', [d.id]);
  await db.query('UPDATE ai_voice_profiles SET is_platform_default = true WHERE id = $1', [d.id]);
  return { id: v.id, name: v.name };
}

export async function saveVoiceProfile(db, ctx, input) {
  platformOnly(ctx);
  const d = parse(z.object({
    id: z.string().uuid().optional(), name: z.string().trim().min(2).max(80), provider: z.string().trim().min(2).max(40), voiceId: z.string().trim().min(1).max(120),
    locale: z.string().trim().max(10).default('en-IN'), notes: z.string().max(300).optional(), active: z.boolean().optional()
  }), input);
  if (d.id) {
    const r = await db.one(
      `UPDATE ai_voice_profiles SET name=$2, provider=$3, provider_voice_id=$4, locale=$5, style_notes=$6, is_active=COALESCE($7, is_active) WHERE id=$1 RETURNING id`,
      [d.id, d.name, d.provider, d.voiceId, d.locale, d.notes || null, d.active ?? null]
    );
    if (!r) throw notFound('Voice profile');
    return { id: d.id };
  }
  const r = await db.one(`INSERT INTO ai_voice_profiles (name, provider, provider_voice_id, locale, style_notes) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [d.name, d.provider, d.voiceId, d.locale, d.notes || null]);
  return { id: r.id };
}

export async function usage(db, ctx) {
  platformOnly(ctx);
  const rows = await db.many(
    `SELECT o.name AS org, l.service_category, l.usage_unit, SUM(l.quantity) AS qty, SUM(l.estimated_cost_inr) AS cost
     FROM ai_provider_usage_logs l JOIN organizations o ON o.id = l.tenant_id
     WHERE l.recorded_at > date_trunc('month', NOW())
     GROUP BY o.name, l.service_category, l.usage_unit ORDER BY o.name, l.service_category`
  );
  const minutes = await db.one(
    `SELECT COALESCE(SUM(duration_seconds) FILTER (WHERE interview_mode <> 'human_video'), 0) / 60 AS ai_minutes,
            COALESCE(SUM(duration_seconds) FILTER (WHERE interview_mode = 'human_video'), 0) / 60 AS human_minutes,
            COUNT(*) FILTER (WHERE status = 'completed')::int AS completed
     FROM interviews WHERE actual_ended_at > date_trunc('month', NOW())`
  );
  // Capacity: active tenants' monthly interview quotas. AI screening ~30 min; human 1:1 ~60 min with two participants.
  const quota = Number(await db.val(`SELECT COALESCE(SUM(monthly_quota), 0) FROM organizations WHERE status = 'active'`));
  return {
    capacity: { interviews: quota, aiSessionMinutes: quota * 30, humanParticipantMinutes: quota * 60 * 2 },
    rows: rows.map((r) => ({ org: r.org, category: r.service_category, unit: r.usage_unit, quantity: Number(r.qty), costInr: Math.round(Number(r.cost || 0) * 100) / 100 })),
    totals: { costInr: Math.round(rows.reduce((s, r) => s + Number(r.cost || 0), 0) * 100) / 100, aiMinutes: Math.round(Number(minutes.ai_minutes)), humanMinutes: Math.round(Number(minutes.human_minutes)), completed: minutes.completed },
    ai: { enabled: config.ai.enabled, model: config.ai.model },
    videosdk: config.videosdk.enabled
  };
}

export async function listExperts(db, ctx) {
  platformOnly(ctx);
  const rows = await db.many(
    `SELECT p.id, p.headline, p.years_experience, p.primary_skills, p.onboarding_step, p.approval_status, (p.intro_key IS NOT NULL AND p.intro_expires_at > NOW()) AS has_intro, u.full_name, u.email,
       (SELECT json_agg(json_build_object('id', k.id, 'type', k.doc_type, 'status', k.verification_status)) FROM expert_kyc_documents k WHERE k.expert_id = p.id) AS kyc
     FROM expert_profiles p JOIN users u ON u.id = p.user_id ORDER BY p.created_at`
  );
  return rows.map((r) => ({ id: r.id, name: r.full_name, email: r.email, headline: r.headline, years: r.years_experience, skills: r.primary_skills, step: r.onboarding_step, hasIntroduction: r.has_intro, approval: r.approval_status, kyc: r.kyc || [] }));
}

export async function downloadKyc(db,ctx,id,docId) {
  platformOnly(ctx);
  const doc = await db.one('SELECT * FROM expert_kyc_documents WHERE expert_id=$1 AND id=$2',[id,docId]);
  if (!doc || !doc.s3_key.startsWith('experts/'+id+'/kyc/')) throw notFound('Document');
  const body = await getObject(doc.s3_bucket,doc.s3_key);
  await db.query('INSERT INTO expert_kyc_access (document_id,reviewer_id) VALUES ($1,$2)',[doc.id,ctx.userId]);
  const ext = doc.s3_key.split('.').pop();
  return {body, mime:'application/octet-stream', fileName:'expert-'+doc.doc_type+'.'+ext};
}

export async function reviewKyc(db,ctx,id,docId,input) {
  platformOnly(ctx);
  const {decision} = parse(z.object({decision:z.enum(['verified','rejected'])}),input);
  const p = await db.one('SELECT * FROM expert_profiles WHERE id=$1 FOR UPDATE',[id]);
  if (!p) throw notFound('Expert');
  if (!['draft','in_review'].includes(p.approval_status)) throw conflict('This application is closed.');
  if (!await db.val('SELECT 1 FROM expert_kyc_access WHERE document_id=$1 AND reviewer_id=$2',[docId,ctx.userId]))
    throw conflict('Download and review the document first.');
  const doc = await db.one(`UPDATE expert_kyc_documents SET verification_status=$3, reviewed_by=$4, reviewed_at=NOW()
    WHERE expert_id=$1 AND id=$2 AND verification_status='pending' RETURNING id`,[id,docId,decision,ctx.userId]);
  if (!doc) throw conflict('This document is no longer pending review.');
  if (decision === 'rejected') {
    await db.query("UPDATE expert_profiles SET onboarding_step=2,approval_status='draft' WHERE id=$1",[id]);
  }
  return {ok:true};
}

export async function reviewExpert(db, ctx, id, input) {
  platformOnly(ctx);
  const { decision } = parse(z.object({ decision: z.enum(['approved', 'rejected', 'suspended']) }), input);
  const p = await db.one('SELECT onboarding_step, intro_key, intro_expires_at, verification_interview_id, user_id, self_registered_at FROM expert_profiles WHERE id = $1 FOR UPDATE', [id]);
  if (!p) throw notFound('Expert');
  if (decision === 'approved' && p.onboarding_step < 5) throw conflict('The expert has not finished onboarding yet.');
  if (decision === 'approved' && !p.verification_interview_id && (!p.intro_key || new Date(p.intro_expires_at) <= new Date())) throw conflict('A current verification recording is required.');
  if (decision === 'approved') {
    const docs = await db.many('SELECT verification_status FROM expert_kyc_documents WHERE expert_id=$1',[id]);
    if (!docs.some(d => d.verification_status === 'verified') || docs.some(d => d.verification_status === 'pending'))
      throw conflict('Review all pending documents and verify at least one before approving the expert.');
    if (!await db.val('SELECT 1 FROM availability_windows WHERE user_id=$1 AND is_active',[p.user_id]))
      throw conflict('The expert needs an active availability window.');
  } else if (p.self_registered_at) {
    await db.query(`UPDATE organization_memberships SET status='suspended'
      WHERE user_id=$1 AND role='external_expert' AND status IN ('active','invited')`,[p.user_id]);
  }
  await db.query('UPDATE expert_profiles SET approval_status = $2 WHERE id = $1', [id, decision]);
  return { ok: true };
}
