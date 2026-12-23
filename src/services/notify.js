// Notification pipeline: rules → templates → notification_deliveries → provider.
// Deliveries are queued and sent by the worker (send_notification), except OTPs,
// which are sent inline so the code is never persisted in plaintext.
import { config } from '../config.js';
import { HttpError } from '../lib/util.js';
import { createAlert, enqueueJob } from './events.js';
import { providerFor, sendViaProvider } from './providers.js';
import { canDispatch, queueReminder } from './sms.js';

const fill = (tpl, vars) => (tpl == null ? null : String(tpl).replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] ?? '')));

export async function renderTemplate(db, tenantId, trigger, channel, vars) {
  const t = await db.one(
    `SELECT subject_template, body_template FROM notification_templates
     WHERE trigger_event = $1 AND channel = $2 AND is_active AND (tenant_id = $3 OR tenant_id IS NULL)
     ORDER BY tenant_id NULLS LAST, version DESC LIMIT 1`,
    [trigger, channel, tenantId]
  );
  return {
    subject: fill(t?.subject_template, vars) || vars.subject || null,
    body: fill(t?.body_template, vars) || vars.detail || vars.subject || ''
  };
}

/** Creates a queued delivery and a send job. Returns the delivery row. */
export async function queueDelivery(db, tenantId, { trigger, channel, to, subject, body, calendar = null, entityType = null, entityId = null, idempotencyKey = null, runAfter = null }) {
  const provider = providerFor(channel);
  const d = await db.one(
    `INSERT INTO notification_deliveries
       (tenant_id, trigger_event, channel, provider, recipient_address, entity_type, entity_id, subject, body, idempotency_key, calendar_ics)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING *`,
    [tenantId, trigger, channel, provider, to, entityType, entityId, subject, body, idempotencyKey, calendar]
  );
  if (d) {
    await enqueueJob(db, { tenantId, jobType: 'send_notification', payload: { deliveryId: d.id }, priority: 2, runAfter });
  }
  return d;
}

/**
 * Fans a hiring event out to a candidate and/or staff users according to the
 * tenant's notification_rules (email / sms / whatsapp / in-app toggles).
 */
export async function notifyEvent(db, tenantId, trigger, { calendar = null, candidate = null, users = [], vars = {}, entityType = null, entityId = null, severity = 'info', dedupeKey = null, runAfter = null, startAt = null }) {
  const ruleEvent = trigger === 'booking_invitation' ? 'candidate_invite' : trigger;
  const rule = (await db.one('SELECT * FROM notification_rules WHERE tenant_id = $1 AND trigger_event = $2', [tenantId, ruleEvent])) ||
    { email_enabled: true, sms_enabled: false, whatsapp_enabled: false, in_app_enabled: true };
  const created = [];
  const key = (suffix) => (dedupeKey ? `${dedupeKey}:${suffix}` : null);

  if (candidate) {
    const channels = [
      ['email', rule.email_enabled, candidate.email],
      ['sms', rule.sms_enabled, candidate.phone_e164 || candidate.phone],
      ['whatsapp', rule.whatsapp_enabled, candidate.phone_e164 || candidate.phone]
    ];
    for (const [channel, on, to] of channels) {
      if (!on || !to) continue;
      if (channel==='sms' && trigger==='reminder_1h' && rule.sms_assistant_enabled) {
        const reminder=await queueReminder(db,tenantId,entityId,startAt,to);
        if (reminder) created.push(reminder);
        continue;
      }
      const message = await renderTemplate(db, tenantId, trigger, channel, vars);
      const subject = message.subject || vars.subject;
      const body = [message.body, vars.join_url && !message.body.includes(vars.join_url) ? vars.join_url : '', vars.deadline || ''].filter(Boolean).join('\n');
      const d = await queueDelivery(db, tenantId, { trigger, channel, to, subject, body, calendar: channel === 'email' ? calendar : null, entityType, entityId, idempotencyKey: key(`${channel}:${to}`), runAfter });
      if (d) created.push(d);
    }
  }

  for (const u of users) {
    if (rule.in_app_enabled && u.inApp !== false) {
      await createAlert(db, tenantId, { recipientUserId: u.id || null, severity, title: vars.subject || trigger, detail: vars.detail || '', entityType, entityId });
    }
    if (rule.email_enabled && u.email) {
      const { subject, body } = await renderTemplate(db, tenantId, trigger, 'email', vars);
      const d = await queueDelivery(db, tenantId, { trigger, channel: 'email', to: u.email, subject, body, entityType, entityId, idempotencyKey: key(`email:${u.email}`), runAfter });
      if (d) created.push(d);
    }
  }
  return created;
}

export function requireOtpDelivery(channel = 'email') {
  if (config.isProd && providerFor(channel) === 'dev_outbox') {
    throw new HttpError(503, 'Verification delivery is not configured.');
  }
}

/** Sends a one-time code immediately. Never store the code in the delivery log. */
export async function sendOtpNow(db, tenantId, { channel = 'email', to, code, entityType = null, entityId = null, privacy = false }) {
  requireOtpDelivery(channel);
  const template = privacy ? {
    subject: 'Confirm your Senoryx data erasure request',
    body: `Enter ${code} in My Profile to request permanent data erasure. It expires in 10 minutes. Do not share it. If you did not request erasure, ignore this message.`
  } : await renderTemplate(db, tenantId, 'otp', channel, { code });
  // Fresh production databases have no demo templates. A custom template
  // missing the code placeholder must also yield a usable message.
  const subject = template.subject || (channel === 'email' ? 'Your Senoryx verification code' : null);
  const body = template.body.includes(code) ? template.body
    : `Your Senoryx verification code is ${code}. It expires in 10 minutes.`;
  const redact = (text) => text?.replaceAll(code, '••••••') ?? null;
  const provider = providerFor(channel);
  // Staff login OTPs have no tenant; deliveries require one, so only tenant OTPs are logged.
  const d = tenantId
    ? await db.one(
      `INSERT INTO notification_deliveries (tenant_id, trigger_event, channel, provider, recipient_address, entity_type, entity_id, subject, body)
       VALUES ($1,'otp',$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [tenantId, channel, provider, to, entityType, entityId, redact(subject), redact(body)]
    )
    : null;
  try {
    const r = await sendViaProvider({ provider, channel, to, subject, body });
    if (d) await db.query(`UPDATE notification_deliveries SET status='sent', sent_at=NOW(), provider_message_id=$2 WHERE id=$1`, [d.id, r.providerMessageId]);
  } catch (err) {
    if (d) await db.query(`UPDATE notification_deliveries SET status='failed', error_detail=$2 WHERE id=$1`, [d.id, String(err.message).slice(0, 500)]);
    throw new HttpError(502, `Could not send the verification code (${err.message}).`);
  }
  return { provider, devCode: config.devShowOtp ? code : undefined };
}

/** Called by the worker for send_notification jobs. */
export async function dispatchQueuedDelivery(db, deliveryId) {
  const d = await db.one('SELECT * FROM notification_deliveries WHERE id = $1 FOR UPDATE', [deliveryId]);
  // Voice calls have a separate, single-attempt dispatcher and signed callbacks.
  if (!d || d.status !== 'queued' || d.channel === 'ivr') return;
  if (d.trigger_event==='booking_invitation' && !await db.val(
    "SELECT 1 FROM interviews WHERE id=$1 AND status='invited' AND booking_from IS NOT NULL",[d.entity_id])) {
    await db.query("UPDATE notification_deliveries SET status='skipped',error_detail='Invitation closed' WHERE id=$1",[d.id]);
    return;
  }
  if (d.channel==='sms' && !await canDispatch(db,d)) {
    await db.query("UPDATE notification_deliveries SET status='skipped',error_detail='Opted out or reminder no longer active' WHERE id=$1",[d.id]);
    return;
  }
  try {
    if (d.provider === 'aws_ses' && await db.val(`SELECT EXISTS(SELECT 1 FROM notification_deliveries
      WHERE tenant_id=$1 AND provider='aws_ses' AND lower(recipient_address)=lower($2) AND error_detail='SES complaint')`,
      [d.tenant_id, d.recipient_address])) throw new Error('Email suppressed after a complaint');
    const r = await sendViaProvider({ provider: d.provider, channel: d.channel, to: d.recipient_address, subject: d.subject, body: d.body, calendar: d.calendar_ics });
    await db.query(
      `UPDATE notification_deliveries SET status=$2, provider_message_id=$3, sent_at=NOW() WHERE id=$1`,
      [d.id, r.status, r.providerMessageId || null]
    );
  } catch (err) {
    await db.query(`UPDATE notification_deliveries SET status='failed', error_detail=$2 WHERE id=$1`, [d.id, String(err.message).slice(0, 500)]);
    throw err;
  }
}
