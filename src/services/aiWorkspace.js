import { z } from 'zod';
import { config } from '../config.js';
import { parse, badRequest, conflict, encrypt, decrypt, randomToken } from '../lib/util.js';
import { audit, enqueueJob } from './events.js';

export const SIMULATED_TARGET = 'demo://post-call';
export function targets(tenantId) {
  if (config.devLogin && !config.isTest) return [SIMULATED_TARGET];
  const urls = config.ai.callbackTargets?.[tenantId];
  return [...(config.isTest ? [SIMULATED_TARGET] : []), ...(Array.isArray(urls) ? urls : []).filter(value => {
    try {
      const url = new URL(value);
      return url.protocol==='https:' && !url.username && !url.password && !url.hash && !url.search;
    } catch { return false; }
  })];
}

function record(db,ctx,action,summary) {
  return audit(db,ctx,{entityType:'ai_workspace',entityId:ctx.tenantId,action,summary});
}

export async function workspace(db,ctx) {
  const {tenantId}=ctx;
  const settings=await db.one(`SELECT s.default_voice_profile_id AS "voiceId", a.interviewer_key_enc IS NOT NULL AS "hasKey",
    a.key_updated_at AS "keyUpdatedAt",a.voice_rate_inr AS "voiceRate",a.avatar_rate_inr AS "avatarRate"
    FROM tenant_settings s LEFT JOIN ai_workspaces a ON a.tenant_id=s.tenant_id WHERE s.tenant_id=$1`,[tenantId]);
  const voices=await db.many('SELECT id,name,locale,style_notes AS notes,provider FROM ai_voice_profiles WHERE is_active ORDER BY name');
  const hook=await db.one(`SELECT target_url AS url,is_active AS active,updated_at AS "updatedAt"
    FROM ats_webhooks WHERE tenant_id=$1 AND ai_post_call`,[tenantId]);
  const deliveries=await db.many(`SELECT d.id,d.event_type AS event,d.created_at AS at,d.status,d.http_status AS "httpStatus",
    d.attempt_count AS attempts,d.next_retry_at AS "retryAt"
    FROM ats_webhook_deliveries d JOIN ats_webhooks h ON h.id=d.webhook_id
    WHERE h.ai_post_call AND d.tenant_id=$1 ORDER BY d.created_at DESC LIMIT 12`,[tenantId]);
  const calls=await db.many(`SELECT interview_mode AS mode,count(*)::int AS calls,sum(duration_seconds) AS seconds
    FROM interviews WHERE tenant_id=$1 AND status='completed' AND interview_mode IN ('ai_voice','ai_avatar')
    AND actual_ended_at>=now()-interval '30 days' GROUP BY interview_mode ORDER BY interview_mode`,[tenantId]);
  const usage=await db.many(`SELECT service_category AS service,provider_name AS provider,model_name AS model,
    usage_unit AS unit,sum(quantity) AS quantity,sum(estimated_cost_inr) AS cost,
    count(*) FILTER (WHERE estimated_cost_inr IS NULL)::int AS unrated
    FROM ai_provider_usage_logs WHERE tenant_id=$1 AND recorded_at>=now()-interval '30 days'
    AND service_category IN ('ai_avatar','ai_voice','llm_inference')
    GROUP BY service_category,provider_name,model_name,usage_unit ORDER BY 1,2,3,4`,[tenantId]);
  return {settings,voices,hook,targets:targets(tenantId),deliveries,calls,usage,model:config.ai.model,
    demo:config.devLogin,platformKey:config.ai.enabled};
}

const rate=z.number().min(0).max(999999).nullable();
export async function configure(db,ctx,input) {
  const data=parse(z.object({voiceId:z.string().uuid(),voiceRate:rate,avatarRate:rate}).strict(),input);
  if (!await db.val('SELECT 1 FROM ai_voice_profiles WHERE id=$1 AND is_active',[data.voiceId])) {
    throw badRequest('Choose an active voice profile.');
  }
  await db.query('UPDATE tenant_settings SET default_voice_profile_id=$2 WHERE tenant_id=$1',[ctx.tenantId,data.voiceId]);
  await db.query(`INSERT INTO ai_workspaces(tenant_id,voice_rate_inr,avatar_rate_inr) VALUES($1,$2,$3)
    ON CONFLICT(tenant_id) DO UPDATE SET voice_rate_inr=$2,avatar_rate_inr=$3`,[ctx.tenantId,data.voiceRate,data.avatarRate]);
  await record(db,ctx,'ai_voice_updated','Updated the AI interviewer voice and minute rates');
}

export async function setKey(db,ctx,input) {
  const {key}=parse(z.object({key:z.string().trim().min(20).max(512).regex(/^[!-~]+$/).nullable()}).strict(),input);
  if (config.devLogin && !config.isTest && key && key!=='demo-interviewer-key') throw badRequest('Demo mode only accepts the sample key.');
  await db.query(`INSERT INTO ai_workspaces(tenant_id,interviewer_key_enc,key_updated_at) VALUES($1,$2,now())
    ON CONFLICT(tenant_id) DO UPDATE SET interviewer_key_enc=$2,key_updated_at=now()`,[ctx.tenantId,encrypt(key)]);
  await record(db,ctx,key?'ai_key_saved':'ai_key_removed',key?'Saved the interviewer API key':'Removed the interviewer API key');
}

// The interactive interviewer alone uses this override. Never share clients between tenants.
export async function interviewerKey(db,tenantId) {
  if (config.devLogin && !config.isTest) return null;
  const key=await db.val('SELECT interviewer_key_enc FROM ai_workspaces WHERE tenant_id=$1',[tenantId]);
  return key ? decrypt(key) : null;
}

async function queueCallback(db,hook,event,data) {
  const id=await db.val(`INSERT INTO ats_webhook_deliveries(tenant_id,webhook_id,event_type,payload_json)
    VALUES($1,$2,$3,$4) RETURNING id`,[hook.tenant_id,hook.id,event,JSON.stringify(data)]);
  await enqueueJob(db,{tenantId:hook.tenant_id,jobType:'deliver_ats_webhook',payload:{deliveryId:id},idempotencyKey:'ai-hook:'+id});
  return id;
}

export async function callbackAction(db,ctx,input) {
  const data=parse(z.discriminatedUnion('action',[
    z.object({action:z.literal('connect'),url:z.string().max(1000)}).strict(),
    z.object({action:z.enum(['disable','enable','rotate','test'])}).strict()
  ]),input);
  const tid=ctx.tenantId;
  await db.query('SELECT tenant_id FROM tenant_settings WHERE tenant_id=$1 FOR UPDATE',[tid]);
  const hook=await db.one('SELECT id,tenant_id,target_url,is_active FROM ats_webhooks WHERE ai_post_call AND tenant_id=$1 FOR UPDATE',[tid]);
  const {action}=data;
  if (!hook && action!=='connect') throw conflict('Configure a destination first.');
  if (action!=='disable' && !targets(tid).includes(data.url || hook?.target_url)) throw badRequest('Select an approved destination.');
  if (action==='test') {
    if (!hook.is_active) throw conflict('Enable the webhook first.');
    const id=await queueCallback(db,hook,'ai.call.test',{mode:'ai_voice',duration_seconds:60,test:true});
    await record(db,ctx,'ai_hook_test','Queued a synthetic post-call test');
    return {id};
  }
  const secret=['connect','rotate'].includes(action) ? 'whsec_'+randomToken(32) : null;
  if (hook && (secret || action==='disable')) {
    // Pending calls must never be redirected to a different receiver or signed with a replacement key.
    await db.query(`UPDATE ats_webhook_deliveries SET status='dead_letter',next_retry_at=NULL,response_excerpt='Configuration changed'
      WHERE webhook_id=$1 AND status IN ('pending','retrying')`,[hook.id]);
  }
  if (action==='connect') {
    await db.query(`INSERT INTO ats_webhooks(tenant_id,target_url,signing_secret_enc,subscribed_events,ai_post_call)
      VALUES($1,$2,$3,ARRAY['ai.call.completed'],true)
      ON CONFLICT(tenant_id) WHERE ai_post_call DO UPDATE SET target_url=$2,signing_secret_enc=$3,is_active=true,updated_at=now()`,
      [tid,data.url,encrypt(secret)]);
  } else if (action==='rotate') {
    await db.query('UPDATE ats_webhooks SET signing_secret_enc=$2,updated_at=now() WHERE id=$1',[hook.id,encrypt(secret)]);
  } else {
    await db.query('UPDATE ats_webhooks SET is_active=$2,updated_at=now() WHERE id=$1',[hook.id,action==='enable']);
  }
  await record(db,ctx,'ai_hook_'+action,({connect:'Configured the post-call webhook',rotate:'Rotated the signing key',
    disable:'Disabled the post-call webhook',enable:'Enabled the post-call webhook'})[action]);
  return secret ? {secret} : {ok:true};
}

// Runs in the transaction that first transitions an interview to completed.
export async function completedCall(db,iv) {
  if (!['ai_voice','ai_avatar'].includes(iv.interview_mode)) return;
  const tid=iv.tenant_id;
  const profile=await db.one(`SELECT v.name, a.voice_rate_inr,a.avatar_rate_inr FROM tenant_settings s
    LEFT JOIN ai_workspaces a ON a.tenant_id=s.tenant_id
    LEFT JOIN ai_voice_profiles v ON v.id=s.default_voice_profile_id AND v.is_active WHERE s.tenant_id=$1`,[tid]);
  const price=iv.interview_mode==='ai_voice' ? profile?.voice_rate_inr : profile?.avatar_rate_inr;
  await db.query(`INSERT INTO ai_provider_usage_logs(tenant_id,interview_id,service_category,provider_name,model_name,usage_unit,quantity,estimated_cost_inr)
    VALUES($1,$2,$3,'Senoryx interview',$4,'session_minute',$5::numeric/60,$5::numeric/60*$6::numeric)`,
    [tid,iv.id,iv.interview_mode,profile?.name || 'Default',iv.duration_seconds,price ?? null]);
  const hook=await db.one('SELECT id,tenant_id FROM ats_webhooks WHERE tenant_id=$1 AND ai_post_call AND is_active FOR SHARE',[tid]);
  if (hook) await queueCallback(db,hook,'ai.call.completed',{interview_id:iv.id,mode:iv.interview_mode,
    duration_seconds:iv.duration_seconds,ended_at:iv.actual_ended_at});
}
