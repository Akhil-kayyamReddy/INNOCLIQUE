import crypto from 'node:crypto';
import twilio from 'twilio';
import {z} from 'zod';
import {config} from '../config.js';
import {withSystem} from '../db.js';
import {badRequest,conflict,forbidden,notFound,parse,sha256} from '../lib/util.js';
import {enqueueJob,createAlert,audit} from './events.js';
import {createTask} from './queue.js';
import {cleanReply,composeReminder,interpret,responseFor} from './smsText.js';
import {queueDelivery} from './notify.js';

const phone=/^\+[1-9]\d{7,14}$/;
const sender=()=>config.twilio.smsFrom || 'demo';
const pairHash=(from,to)=>crypto.createHmac('sha256',config.encryptionKey).update('sms:'+from+':'+to).digest('hex');
const suppressed=(db,to,from=sender())=>db.val('SELECT sms_is_suppressed($1)',[pairHash(from,to)]);
const reference=()=>crypto.randomBytes(6).toString('hex').toUpperCase();
const referencePattern=/\bREF\s*[:#-]?\s*([a-f0-9]{12})\b/i;
const titles={reschedule:'Review SMS rescheduling request',cancel:'Review SMS cancellation request',
  callback:'Call candidate back',question:'Review candidate SMS'};
const help='Senoryx interview reminders. Reply YES, TIME, RESCHEDULE or CALL. Reply STOP to opt out.';

function localTime(iv) {
  return new Intl.DateTimeFormat('en-IN',{timeZone:iv.timezone||'Asia/Kolkata',day:'numeric',month:'short',
    hour:'numeric',minute:'2-digit',hour12:true,timeZoneName:'short'}).format(iv.scheduled_start_at);
}

async function current(db,id,start,to,lock=false) {
  const row=await db.one(`SELECT i.id,i.tenant_id,i.job_id,i.candidate_id,i.interview_mode,i.scheduled_start_at,i.timezone,
    c.full_name AS candidate_name,j.title AS job_title
    FROM interviews i JOIN candidates c ON c.id=i.candidate_id JOIN jobs j ON j.id=i.job_id
    JOIN notification_rules r ON r.tenant_id=i.tenant_id AND r.trigger_event='reminder_1h'
    WHERE i.id=$1 AND i.status='scheduled' AND i.scheduled_start_at=$2 AND i.scheduled_start_at>clock_timestamp()
      AND c.phone_e164=$3 AND c.deleted_at IS NULL AND c.erased_at IS NULL AND r.sms_enabled AND r.sms_assistant_enabled
      AND NOT EXISTS(SELECT 1 FROM erasure_requests e WHERE e.candidate_id=c.id AND e.status='pending')
    ${lock?'FOR UPDATE OF i':''}`,[id,start,to]);
  if (row) row.start_local=localTime(row);
  return row;
}

export async function queueReminder(db,tenantId,id,start,to) {
  if (!phone.test(to) || await suppressed(db,to)) return;
  const iv=await current(db,id,start,to);
  if (!iv) return;
  const key='sms-reminder:'+id+':'+iv.scheduled_start_at.toISOString();
  if (await db.val('SELECT 1 FROM notification_deliveries WHERE idempotency_key=$1',[key])) return;
  const ref=reference();
  const {body,engine}=await composeReminder(db,iv,ref);
  const d=await queueDelivery(db,tenantId,{trigger:'reminder_1h',channel:'sms',to,subject:'Personalized interview reminder',
    body,entityType:'interview',entityId:id,idempotencyKey:key});
  if (d) await db.query(`UPDATE notification_deliveries SET sms_reference=$2,sms_sender=$3,sms_start_at=$4,sms_engine=$5 WHERE id=$1`,
    [d.id,ref,sender(),start,engine]);
  return d;
}

// Recheck STOP even for manual sends, retries and SMS queued before an opt-out.
export async function canDispatch(db,d) {
  if (await suppressed(db,d.recipient_address)) return false;
  if (!d.sms_start_at) return true;
  return d.sms_sender===sender() && Boolean(await current(db,d.entity_id,d.sms_start_at,d.recipient_address));
}

function control(p) {
  if (['STOP','START','HELP'].includes(p.OptOutType)) return p.OptOutType;
  const text=p.Body.trim().toUpperCase().replace(/[.!?]+$/,'').trim();
  const request=text.replace(referencePattern,'').trim().replace(/[.!?,]+$/,'').trim();
  if (/^(STOPALL|UNSUBSCRIBE|END|QUIT|REVOKE|OPTOUT|OPT OUT|CANCEL)$/.test(request) ||
      /^(?:PLEASE[ ,]+)?STOP(?: (?:SMS|TEXTS?|MESSAGES?|TEXTING ME|SENDING (?:ME )?(?:TEXTS?|MESSAGES?)))?(?:[ ,]+PLEASE)?$/.test(request)) return 'STOP';
  if (/^(START|UNSTOP)$/.test(text)) return 'START';
  return ['HELP','INFO'].includes(text)?'HELP':null;
}

async function receive(db,p) {
  // The sender may be shared between organizations. Process carrier keywords
  // and duplicate message IDs before attempting any tenant resolution.
  const inserted=await db.val('INSERT INTO sms_receipts(sid_hash) VALUES($1) ON CONFLICT DO NOTHING RETURNING true',
    [sha256(p.AccountSid+':'+p.MessageSid)]);
  if (!inserted) return;
  const command=control(p);
  const hash=pairHash(p.To,p.From);
  if (command==='STOP') {
    await db.query('INSERT INTO sms_suppressions(pair_hash) VALUES($1) ON CONFLICT DO NOTHING',[hash]);
    return;
  }
  if (command==='START') {
    await db.query('DELETE FROM sms_suppressions WHERE pair_hash=$1',[hash]);
    return;
  }
  if (await suppressed(db,p.From,p.To)) return;
  if (command==='HELP') return p.OptOutType ? null : help;
  const ref=p.Body.match(referencePattern);
  if (!ref && /\bref\b/i.test(p.Body)) return;
  const text=cleanReply(ref?p.Body.replace(ref[0],''):p.Body);
  if (!text) return;
  const matches=await db.many(`SELECT * FROM notification_deliveries
    WHERE recipient_address=$1 AND sms_sender=$2 AND provider='twilio' AND channel='sms'
    AND sms_reference IS NOT NULL AND status IN ('sent','delivered') AND sent_at>now()-interval '24 hours'
    AND ($3::text IS NULL OR sms_reference=$3) ORDER BY sent_at DESC LIMIT 2`,[p.From,p.To,ref?.[1].toUpperCase()||null]);
  if (matches.length>1) return 'Please include the Ref code from your interview reminder with your reply.';
  const d=matches[0];
  if (!d || !await current(db,d.entity_id,d.sms_start_at,p.From)) return;
  const id=await db.val('INSERT INTO sms_replies(tenant_id,reminder_id,body) VALUES($1,$2,$3) RETURNING id',
    [d.tenant_id,d.id,text]);
  await enqueueJob(db,{tenantId:d.tenant_id,jobType:'process_sms_reply',priority:2,
    payload:{interviewId:d.entity_id,replyId:id},idempotencyKey:'sms-in:'+id});
}

export async function webhook(req,res) {
  const {accountSid,authToken,smsFrom,enabled}=config.twilio;
  const p=req.body;
  if (!enabled || !config.baseUrl.startsWith('https://') || !p || Object.values(p).some(v=>typeof v!=='string') ||
    p.AccountSid!==accountSid || !phone.test(p.From) || !phone.test(smsFrom) || p.To!==smsFrom ||
    !/^SM[a-f0-9]{32}$/i.test(p.MessageSid) || typeof p.Body!=='string' ||
    !twilio.validateRequest(authToken,req.get('X-Twilio-Signature')||'',config.baseUrl+'/api/sms/inbound',p)) throw forbidden();
  const reply=await withSystem(db=>receive(db,p));
  const xml=new twilio.twiml.MessagingResponse();
  if (reply) xml.message(reply);
  res.type('text/xml').send(xml.toString());
}

async function sendResponse(db,d,body,engine,key) {
  const out=await queueDelivery(db,d.tenant_id,{trigger:'sms_response',channel:'sms',to:d.recipient_address,
    subject:'Interview SMS response',body,entityType:'interview',entityId:d.entity_id,idempotencyKey:key});
  if (out) await db.query(`UPDATE notification_deliveries SET sms_parent_id=$2,sms_sender=$3,sms_start_at=$4,sms_engine=$5 WHERE id=$1`,
    [out.id,d.id,d.sms_sender,d.sms_start_at,engine]);
}

export async function processReply(db,{replyId}) {
  const d=await db.one(`SELECT d.*,s.body AS incoming FROM sms_replies s JOIN notification_deliveries d ON d.id=s.reminder_id
    WHERE s.id=$1 AND s.intent IS NULL FOR UPDATE OF s`,[replyId]);
  if (!d) return;
  const iv=await current(db,d.entity_id,d.sms_start_at,d.recipient_address,true);
  if (!iv || d.sms_sender!==sender() || await suppressed(db,d.recipient_address)) {
    await db.query("UPDATE sms_replies SET intent='skipped' WHERE id=$1",[replyId]);
    return;
  }
  const prior=await db.val('SELECT count(*) FROM sms_replies WHERE reminder_id=$1 AND intent IS NOT NULL',[d.id]);
  const {intent,engine}=prior>=5 ? {intent:'question',engine:'limit'} : await interpret(db,iv,d.incoming);
  await db.query('UPDATE sms_replies SET intent=$2,engine=$3 WHERE id=$1',[replyId,intent,engine]);
  if (prior>5) return;
  if (titles[intent]) {
    const title=titles[intent], detail=iv.candidate_name+' · '+iv.job_title+' · Check Alerts & Comms → SMS replies';
    await createTask(db,d.tenant_id,{category:'sms_followup',title,detail,jobId:iv.job_id,candidateId:iv.candidate_id,
      interviewId:iv.id,dueAt:iv.scheduled_start_at});
    await createAlert(db,d.tenant_id,{severity:'warning',title,detail,entityType:'interview',entityId:iv.id});
  }
  if (prior<5) await sendResponse(db,d,responseFor(intent,iv.start_local),engine,'sms-out:'+replyId);
}

export async function inbox(db,ctx) {
  const threads=await db.many(`SELECT d.id,d.sms_reference AS reference,d.sms_engine AS engine,d.body,d.sent_at AS at,d.status,
    c.full_name AS name,j.title AS job,i.id AS "interviewId",right(d.recipient_address,4) AS digits,d.provider='dev_outbox' AS simulated,
    d.recipient_address AS address,
    d.sms_sender=$2 AND r.sms_enabled AND r.sms_assistant_enabled AND c.erased_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM erasure_requests e WHERE e.candidate_id=c.id AND e.status='pending')
      AND i.status='scheduled' AND i.scheduled_start_at=d.sms_start_at AND i.scheduled_start_at>now()
      AND c.phone_e164=d.recipient_address AND d.status IN ('sent','delivered') AS active,
    (SELECT max(created_at) FROM sms_replies s WHERE s.reminder_id=d.id) AS latest
    FROM notification_deliveries d JOIN interviews i ON i.id=d.entity_id JOIN candidates c ON c.id=i.candidate_id
    JOIN jobs j ON j.id=i.job_id
    JOIN notification_rules r ON r.tenant_id=d.tenant_id AND r.trigger_event='reminder_1h'
    WHERE d.tenant_id=$1 AND d.sms_reference IS NOT NULL AND c.deleted_at IS NULL
    ORDER BY coalesce((SELECT max(created_at) FROM sms_replies s WHERE s.reminder_id=d.id),d.created_at) DESC LIMIT 40`,[ctx.tenantId,sender()]);
  const blocked=new Set((await db.many('SELECT hash FROM unnest($1::text[]) AS pairs(hash) WHERE sms_is_suppressed(hash)',
    [threads.filter(t=>t.active).map(t=>pairHash(sender(),t.address))])).map(row=>row.hash));
  const messages=await db.many(`SELECT reminder_id AS thread,created_at AS at,body,intent,engine,'received' AS status
    FROM sms_replies WHERE reminder_id=ANY($1)
    UNION ALL SELECT sms_parent_id,created_at,body,NULL,sms_engine,status FROM notification_deliveries
    WHERE sms_parent_id=ANY($1) ORDER BY at`,[threads.map(d=>d.id)]);
  return {threads:threads.map(({address,...d})=>({...d,active:d.active && !blocked.has(pairHash(sender(),address)),
    messages:messages.filter(m=>m.thread===d.id)})),
    preview:config.devLogin,claude:config.ai.enabled && !config.devLogin,model:config.ai.smsModel};
}

export async function manualReply(db,ctx,id,input) {
  const {body}=parse(z.object({body:z.string().trim().min(1).max(480)}).strict(),input);
  const d=await db.one("SELECT * FROM notification_deliveries WHERE id=$1 AND sms_reference IS NOT NULL AND status IN ('sent','delivered')",[id]);
  if (!d) throw notFound('Reminder');
  if (!await canDispatch(db,d)) throw conflict('This conversation is closed or the recipient opted out.');
  if (d.provider==='dev_outbox' && config.twilio.enabled) throw badRequest('Simulation cannot send live SMS.');
  await sendResponse(db,d,body,'staff','sms-staff:'+crypto.randomUUID());
  await audit(db,ctx,{entityType:'interview',entityId:d.entity_id,action:'staff_sms_queued',summary:'Queued a reply to an interview reminder'});
  return {queued:true};
}

// Stateless, loopback demo. It never invokes Twilio or creates interview events.
export async function preview(input) {
  if (!config.devLogin) throw notFound('Preview');
  const {body}=parse(z.object({body:z.string().trim().max(480).default('')}),input);
  const iv={candidate_name:'Maya Chen',job_title:'Product Designer',start_local:'4:00 pm IST',interview_mode:'human_video'};
  const reminder=await composeReminder(null,iv,'DECADE202601');
  if (!body) return {reminder};
  const command=control({Body:body});
  if (command) return {reminder,intent:command,reply:command==='HELP'?help:'Carrier handles '+command+' for this sender.'};
  const {intent}=await interpret(null,iv,cleanReply(body));
  return {reminder,intent,reply:responseFor(intent,iv.start_local),task:titles[intent]||null};
}
