// Only scheduled reminders can create calls. The public callback routes never
// accept a tenant, a phone number to dial or a change to the interview itself.
import twilio from 'twilio';
import { z } from 'zod';
import { config } from '../config.js';
import { withSystem, withTx } from '../db.js';
import { badRequest, forbidden, notFound, parse } from '../lib/util.js';
import { audit, createAlert } from './events.js';
import { createTask } from './queue.js';

const phone = /^\+[1-9]\d{7,14}$/;
const endpoint = (id, action) => `${config.baseUrl}/api/ivr/${id}/${action}`;

export async function preference(db, ctx) {
  const c = await db.one(`SELECT phone_e164, ivr_consent_at FROM candidates
    WHERE id=$1 AND deleted_at IS NULL AND erased_at IS NULL`, [ctx.candidateId]);
  if (!c) throw notFound('Candidate');
  return { enabled: Boolean(c.ivr_consent_at), lastFour: phone.test(c.phone_e164) ? c.phone_e164.slice(-4) : null };
}

export async function setPreference(db, ctx, input) {
  const { enabled } = parse(z.object({ enabled:z.boolean() }).strict(), input);
  const c = await db.one(`SELECT phone_e164, ivr_consent_at FROM candidates
    WHERE id=$1 AND deleted_at IS NULL AND erased_at IS NULL FOR UPDATE`, [ctx.candidateId]);
  if (!c) throw notFound('Candidate');
  if (enabled && !phone.test(c.phone_e164)) throw badRequest('Ask your recruiter to check your phone number.');
  if (Boolean(c.ivr_consent_at) !== enabled) {
    await db.query('UPDATE candidates SET ivr_consent_at=CASE WHEN $2 THEN now() END WHERE id=$1', [ctx.candidateId, enabled]);
    await audit(db, { ...ctx, name:'Candidate', ip:null }, { entityType:'comms', entityId:ctx.candidateId,
      action:enabled ? 'ivr_opt_in' : 'ivr_opt_out', summary:enabled ? 'Enabled interview reminder calls' : 'Disabled interview reminder calls' });
  }
  return preference(db, ctx);
}

export async function queueCall(db, iv) {
  if (!phone.test(iv.candidate_phone)) return;
  const start = new Date(iv.scheduled_start_at).toISOString();
  const provider = config.twilio.voiceEnabled || config.isProd ? 'twilio' : 'dev_outbox';
  await db.query(`INSERT INTO notification_deliveries
    (tenant_id,trigger_event,channel,provider,recipient_address,entity_type,entity_id,idempotency_key,ivr_start_at)
    SELECT i.tenant_id,'reminder_1h','ivr',$2,c.phone_e164,'interview',i.id,$3,i.scheduled_start_at
    FROM interviews i JOIN candidates c ON c.id=i.candidate_id
      JOIN notification_rules r ON r.tenant_id=i.tenant_id AND r.trigger_event='reminder_1h'
    WHERE i.id=$1 AND r.ivr_enabled AND i.status='scheduled' AND c.ivr_consent_at IS NOT NULL
      AND i.scheduled_start_at=$4 AND i.scheduled_start_at BETWEEN now() AND now()+interval '1 hour'
    ON CONFLICT (idempotency_key) DO NOTHING`, [iv.id, provider, 'ivr:'+iv.id+':'+start, start]);
}

// Lock the interview so a reschedule cannot leave an obsolete follow-up open.
async function current(db, d) {
  return db.one(`SELECT i.id,i.job_id,i.candidate_id,i.scheduled_start_at,r.escalate_unconfirmed,c.full_name
    FROM interviews i JOIN candidates c ON c.id=i.candidate_id
    JOIN notification_rules r ON r.tenant_id=i.tenant_id AND r.trigger_event='reminder_1h'
    WHERE i.id=$1 AND i.status='scheduled' AND i.scheduled_start_at=$2 AND i.scheduled_start_at>now()
      AND c.phone_e164=$3 AND c.ivr_consent_at <= (SELECT created_at FROM notification_deliveries WHERE id=$4)
      AND c.deleted_at IS NULL AND c.erased_at IS NULL AND r.ivr_enabled
      AND NOT EXISTS (SELECT 1 FROM erasure_requests e WHERE e.candidate_id=c.id AND e.status='pending')
    FOR UPDATE OF i`, [d.entity_id, d.ivr_start_at, d.recipient_address, d.id]);
}

const locked = (db,id) => db.one(`SELECT *, ivr_attempt_at < now()-interval '5 minutes' AS timed_out
  FROM notification_deliveries WHERE id=$1 AND channel='ivr' FOR UPDATE`,[id]);

async function finish(db, d, outcome) {
  if (!d || !d.ivr_attempt_at) return 'skipped';
  if (d.ivr_outcome) return d.ivr_outcome;
  const iv = await current(db,d);
  if (!iv) outcome = 'skipped';
  const reached = ['confirmed','callback','unconfirmed'].includes(outcome);
  const status = reached ? 'delivered' : outcome === 'skipped' ? 'skipped' : 'failed';
  await db.query(`UPDATE notification_deliveries SET status=$2,ivr_outcome=$3,
    delivered_at=CASE WHEN $2='delivered' THEN now() END WHERE id=$1`, [d.id,status,outcome]);
  if (iv && (outcome === 'callback' || (iv.escalate_unconfirmed && outcome !== 'confirmed'))) {
    const title = outcome === 'callback' ? 'Candidate requested a callback' : 'Check interview attendance';
    const detail = iv.full_name+' · Reminder call · '+outcome.replaceAll('_',' ');
    await createTask(db,d.tenant_id,{ category:'reminder_followup', title, detail, jobId:iv.job_id,
      candidateId:iv.candidate_id, interviewId:iv.id, dueAt:iv.scheduled_start_at });
    await createAlert(db,d.tenant_id,{ severity:'warning', title, detail, entityType:'interview', entityId:iv.id });
  }
  return outcome;
}

async function placeCall(d) {
  const { accountSid, authToken, voiceFrom, voiceEnabled } = config.twilio;
  if (!voiceEnabled) throw new Error('Voice is unavailable');
  const response = new twilio.twiml.VoiceResponse();
  response.gather({ input:'dtmf', numDigits:1, timeout:6, actionOnEmptyResult:true,
    action:endpoint(d.id,'answer'), method:'POST' })
    .say('This is a Senoryx reminder for your upcoming interview. Check your email for details. Press 1 to confirm attendance, or 2 to request a call from the hiring team.');
  const result = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Calls.json`, {
    method:'POST', signal:AbortSignal.timeout(10000), redirect:'error',
    headers:{ Authorization:'Basic '+Buffer.from(accountSid+':'+authToken).toString('base64') },
    body:new URLSearchParams({ From:voiceFrom, To:d.recipient_address, Twiml:response.toString(),
      Timeout:'25', StatusCallback:endpoint(d.id,'status'), StatusCallbackMethod:'POST' })
  });
  if (!result.ok) throw new Error('Voice provider rejected request');
  const { sid } = await result.json();
  if (!/^CA[0-9a-f]{32}$/i.test(sid)) throw new Error('Missing call identifier');
  return sid;
}

// Persist the claim BEFORE contacting Twilio. On worker crash or a missing
// callback we escalate once instead of risking another outbound call.
async function dispatch({ id, tenant_id:tenantId }) {
  const ctx = { tenantId };
  const call = await withTx(ctx, async db => {
    const d = await locked(db,id);
    if (!d || d.ivr_outcome) return;
    if (d.ivr_attempt_at) {
      if (d.provider==='twilio' && d.timed_out) await finish(db,d,'timeout');
      return;
    }
    if (!await current(db,d)) {
      await db.query("UPDATE notification_deliveries SET status='skipped',ivr_outcome='skipped' WHERE id=$1",[id]);
      return;
    }
    await db.query(`UPDATE notification_deliveries SET ivr_attempt_at=now(),
      status=CASE WHEN provider='dev_outbox' THEN 'sent' ELSE 'queued' END WHERE id=$1`,[id]);
    return d;
  });
  if (!call || call.provider !== 'twilio') return;
  let sid;
  try { sid = await placeCall(call); }
  catch {
    await withTx(ctx,async db => finish(db,await locked(db,id),'failed'));
    return;
  }
  await withTx(ctx,db => db.query(`UPDATE notification_deliveries SET sent_at=now(),provider_message_id=$2,
    status=CASE WHEN ivr_outcome IS NULL THEN 'sent' ELSE status END
    WHERE id=$1 AND (provider_message_id IS NULL OR provider_message_id=$2)`,[id,sid]));
}

export async function processCalls() {
  const rows = await withSystem(db => db.many(`SELECT id,tenant_id FROM notification_deliveries
    WHERE channel='ivr' AND ivr_outcome IS NULL AND (ivr_attempt_at IS NULL OR
      (provider='twilio' AND ivr_attempt_at < now()-interval '5 minutes')) ORDER BY created_at LIMIT 10`));
  for (const row of rows) await dispatch(row);
}

export async function simulate(db,id,input) {
  if (!config.devLogin) throw notFound('Route');
  const { outcome } = parse(z.object({ outcome:z.enum(['confirmed','callback','no_answer']) }),input);
  const d = await locked(db,id);
  if (d?.provider !== 'dev_outbox' || !d.ivr_attempt_at) throw notFound('Simulated call');
  return { outcome:await finish(db,d,outcome) };
}

export async function callback(req,res) {
  const { id, action } = req.params;
  const { voiceEnabled, authToken, accountSid } = config.twilio;
  const p = req.body;
  if (!voiceEnabled || !['answer','status'].includes(action) || !z.string().uuid().safeParse(id).success ||
      !p || Object.values(p).some(v=>typeof v !== 'string') || p.AccountSid !== accountSid ||
      !/^CA[0-9a-f]{32}$/i.test(p.CallSid) || !twilio.validateRequest(authToken,
        req.get('X-Twilio-Signature') || '',endpoint(id,action),p)) throw forbidden();
  const result = action === 'answer'
    ? (p.Digits==='1' ? 'confirmed' : p.Digits==='2' ? 'callback' : 'unconfirmed')
    : new Map([['completed','unconfirmed'],['busy','busy'],['no-answer','no_answer'],['failed','failed'],['canceled','failed']]).get(p.CallStatus);
  if (!result) return res.sendStatus(204);
  const tenantId = await withSystem(db=>db.val("SELECT tenant_id FROM notification_deliveries WHERE id=$1 AND channel='ivr' AND provider='twilio'",[id]));
  if (!tenantId) return res.sendStatus(204);
  const outcome = await withTx({tenantId},async db=>{
    const d = await locked(db,id);
    if (!d || !d.ivr_attempt_at || d.recipient_address!==p.To) return 'skipped';
    if (d.provider_message_id && d.provider_message_id!==p.CallSid) return 'skipped';
    // A signed callback can race the outbound API response. Bind only the
    // configured sender and destination before accepting that first event.
    if (!d.provider_message_id) {
      if (p.From!==config.twilio.voiceFrom) return 'skipped';
      await db.query('UPDATE notification_deliveries SET provider_message_id=$2 WHERE id=$1',[id,p.CallSid]);
    }
    return finish(db,d,result);
  });
  if (action==='status') return res.sendStatus(204);
  const response = new twilio.twiml.VoiceResponse();
  response.say(outcome==='confirmed' ? 'Attendance confirmed.' : outcome==='callback'
    ? 'Your callback request was sent to the hiring team.' : 'Please check your email for interview details.');
  response.hangup();
  res.type('text/xml').send(response.toString());
}
