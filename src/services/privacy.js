// A candidate starts a request. Only an administrator in that organization can approve it.
// Deleting relational data and queuing its files is one transaction. Storage cleanup
// happens only after commit, so a rollback never destroys a file.
import { z } from 'zod';
import { badRequest, conflict, forbidden, hashOtp, maskEmail, notFound, otpCode, parse } from '../lib/util.js';
import { verifyOtp } from '../auth.js';
import { audit } from './events.js';
import { sendOtpNow } from './notify.js';
import { preference } from './ivr.js';
import { publicOrganization } from './organization.js';
import { deleteAndVerifyObject } from './storage.js';
import { withSystem } from '../db.js';
import { config } from '../config.js';

const ref = row => row.id.slice(0,8).toUpperCase();
const view = r => ({
  id:r.id, reference:ref(r), status:r.status, requestedAt:r.requested_at,
  reviewedAt:r.reviewed_at, reason:r.reason, completedAt:r.completed_at
});
const log = (db,ctx,row,action,summary) => audit(db,
  ctx.kind === 'candidate' ? { ...ctx, name:'Candidate', ip:null } : ctx,
  { tenantId:row.tenant_id, entityType:'compliance', entityId:row.id, action:'erasure_'+action,
    summary:'Privacy request '+ref(row)+' · '+summary });

async function ownProfile(db,ctx) {
  if (ctx.role !== 'candidate') throw forbidden();
  const c = await db.one(`SELECT id,email FROM candidates WHERE id=$1 AND tenant_id=$2
    AND deleted_at IS NULL AND erased_at IS NULL FOR UPDATE`,[ctx.candidateId,ctx.tenantId]);
  if (!c) throw notFound('Profile');
  if (await db.val("SELECT 1 FROM erasure_requests WHERE candidate_id=$1 AND status='pending'",[c.id])) {
    throw conflict('You already have a pending request.');
  }
  return c;
}

export async function requestCode(db,ctx) {
  const c = await ownProfile(db,ctx);
  const count = await db.val(`SELECT count(*) FROM otp_verifications WHERE privacy_candidate_id=$1
    AND created_at > now()-interval '10 minutes'`,[c.id]);
  if (Number(count)>=5) throw badRequest('Too many codes. Try again in ten minutes.');
  const code = otpCode();
  await db.query(`INSERT INTO otp_verifications(tenant_id,target_email,purpose,privacy_candidate_id,code_hash,expires_at)
    VALUES($1,$2,'candidate_erasure',$3,$4,now()+interval '10 minutes')`,[ctx.tenantId,c.email,c.id,hashOtp(code)]);
  const {devCode} = await sendOtpNow(db,ctx.tenantId,{to:c.email,code,entityType:'candidate',entityId:c.id,privacy:true});
  return {sentTo:maskEmail(c.email),devCode};
}

// The route commits failed attempts before reporting a wrong code.
export async function submit(db,ctx,input) {
  const {code} = parse(z.object({code:z.string().regex(/^\d{6}$/),confirm:z.literal(true)}).strict(),input);
  const c = await ownProfile(db,ctx);
  if (!await verifyOtp(db,{purpose:'candidate_erasure',privacyCandidateId:c.id,email:c.email,code})) return null;
  const row = await db.one('INSERT INTO erasure_requests(tenant_id,candidate_id) VALUES($1,$2) RETURNING *',[ctx.tenantId,c.id]);
  await log(db,ctx,row,'requested','Email verified and erasure requested');
  return view(row);
}

export async function withdraw(db,ctx,id) {
  const row = await db.one(`UPDATE erasure_requests SET status='withdrawn',reviewed_at=now()
    WHERE tenant_id=$1 AND candidate_id=$2 AND id=$3 AND status='pending' RETURNING *`,[ctx.tenantId,ctx.candidateId,id]);
  if (!row) throw notFound('Pending request');
  await log(db,ctx,row,'withdrawn','Withdrawn by candidate');
  return view(row);
}

export async function myPrivacy(db,ctx) {
  const requests = await db.many(`SELECT * FROM erasure_requests WHERE candidate_id=$1 AND tenant_id=$2
    ORDER BY requested_at DESC LIMIT 5`,[ctx.candidateId,ctx.tenantId]);
  const organization = await publicOrganization(db,ctx.tenantId);
  const {recordings,transcripts,resumes} = organization.policy;
  return {requests:requests.map(view),policy:{recordings,transcripts,resumes},organization,voice:await preference(db,ctx)};
}

export async function listRequests(db,ctx) {
  const rows = await db.many(`SELECT r.*,c.full_name,c.email,
    (SELECT count(*)::int FROM erasure_files f WHERE f.request_id=r.id) AS remaining,
    (SELECT json_agg(json_build_object('at',a.created_at,'actor',a.actor_name,'summary',a.summary_text)
      ORDER BY a.created_at,a.action) FROM entity_audit_logs a
      WHERE a.tenant_id=r.tenant_id AND a.entity_type='compliance' AND a.entity_id=r.id) AS history
    FROM erasure_requests r LEFT JOIN candidates c ON c.id=r.candidate_id AND c.tenant_id=r.tenant_id
    WHERE r.tenant_id=$1 ORDER BY (r.status IN ('pending','retry','processing')) DESC, r.requested_at DESC`,[ctx.tenantId]);
  return rows.map(r=>({...view(r),name:r.status==='pending'?r.full_name:null,
    email:r.status==='pending'?maskEmail(r.email):null,inventory:r.inventory,remaining:r.remaining,history:r.history || []}));
}

async function request(db,ctx,id,lock=false) {
  if (ctx.role!=='org_admin') throw forbidden();
  const row = await db.one('SELECT * FROM erasure_requests WHERE tenant_id=$1 AND id=$2'+(lock?' FOR UPDATE':''),[ctx.tenantId,id]);
  if (!row) throw notFound('Privacy request');
  return row;
}

async function scope(db,row,lock=false) {
  // UNION also bounds cycles and includes the entire chain of earlier merges.
  const profiles = await db.many(`WITH RECURSIVE family(id) AS (
    SELECT $1::uuid UNION SELECT l.merged_candidate_id FROM candidate_merge_logs l JOIN family f ON l.primary_candidate_id=f.id)
    SELECT id,email,deleted_at FROM candidates WHERE tenant_id=$2 AND id IN (SELECT id FROM family)
    ORDER BY id`+(lock?' FOR UPDATE':''),[row.candidate_id,row.tenant_id]);
  if (!profiles.some(p=>p.id===row.candidate_id && !p.deleted_at) ||
      profiles.some(p=>p.id!==row.candidate_id && !p.deleted_at)) throw conflict('The profile changed. Review its merge history.');
  const ids = profiles.map(p=>p.id);
  const interviews = await db.many('SELECT id,status FROM interviews WHERE candidate_id=ANY($1::uuid[]) ORDER BY id'+(lock?' FOR UPDATE':''),[ids]);
  const rooms = interviews.map(i=>i.id);
  const inventory = await db.one(`SELECT
    (SELECT count(*)::int FROM applications WHERE candidate_id=ANY($1)) applications,
    (SELECT count(*)::int FROM candidate_documents WHERE candidate_id=ANY($1)) documents,
    (SELECT count(*)::int FROM room_media_assets WHERE interview_id=ANY($2) AND deleted_at IS NULL) media,
    (SELECT count(*)::int FROM interview_transcript_segments WHERE interview_id=ANY($2)) segments,
    (SELECT count(*)::int FROM interview_camera_events WHERE interview_id=ANY($2)) AS "cameraEvents",
    (SELECT count(*)::int FROM scorecards WHERE candidate_id=ANY($1)) scorecards`,[ids,rooms]);
  inventory.profiles=ids.length;
  inventory.interviews=rooms.length;
  inventory.live=interviews.filter(i=>i.status==='in_progress').length;
  inventory.upcoming=interviews.filter(i=>['scheduled','invited','reschedule_requested'].includes(i.status)).length;
  return {ids,rooms,profiles,inventory};
}

export async function review(db,ctx,id) {
  const row = await request(db,ctx,id);
  if (row.status!=='pending') throw conflict('This request has already been reviewed.');
  return (await scope(db,row)).inventory;
}

export async function decide(db,ctx,id,input) {
  const d=parse(z.discriminatedUnion('action',[
    z.object({action:z.literal('decline'),reason:z.enum(['retention_hold','identity_review','other'])}),
    z.object({action:z.literal('approve'),confirmation:z.string(),inventory:z.record(z.string(),z.number())}),
    z.object({action:z.literal('retry')})
  ]),input);
  const row=await request(db,ctx,id,true);
  if (d.action==='retry') {
    if (row.status!=='retry') throw conflict('No failed storage cleanup to retry.');
    await db.query("UPDATE erasure_requests SET status='processing',next_attempt_at=now(),attempts=0 WHERE id=$1",[id]);
    await log(db,ctx,row,'retried','Storage cleanup queued again');
    return {status:'processing'};
  }
  if (row.status!=='pending') throw conflict('This request is no longer pending.');
  if (d.action==='decline') {
    await db.query("UPDATE erasure_requests SET status='declined',reviewed_by=$2,reviewed_at=now(),reason=$3 WHERE id=$1",[id,ctx.userId,d.reason]);
    await log(db,ctx,row,'declined','Declined · '+d.reason.replaceAll('_',' '));
    return {status:'declined'};
  }
  if (d.confirmation!=='ERASE '+ref(row)) throw badRequest('Enter ERASE and the request reference to confirm.');
  const plan=await scope(db,row,true);
  const {inventory}=plan;
  if (inventory.live) throw conflict('End the live interview before approving erasure.');
  if (Object.entries(inventory).some(([k,v])=>d.inventory[k]!==v)) throw conflict('Data changed. Reopen the review before approving.');
  await db.query(`UPDATE erasure_requests SET status='processing',reviewed_by=$2,reviewed_at=now(),inventory=$3,
    next_attempt_at=now() WHERE id=$1`,[id,ctx.userId,JSON.stringify(inventory)]);
  await log(db,ctx,row,'approved','Approved by organization administrator');
  const queuedJobs=await erase(db,row,plan);
  if (!queuedJobs && !await db.val('SELECT 1 FROM erasure_files WHERE request_id=$1',[id])) {
    await finish(db,row);
    return {status:'completed'};
  }
  return {status:'processing'};
}

async function erase(db,row,{ids,rooms,profiles}) {
  const tenant=row.tenant_id;
  const emails=profiles.map(p=>p.email.toLowerCase());
  const files=await db.many(`SELECT s3_bucket,s3_key FROM candidate_documents WHERE candidate_id=ANY($1)
    UNION SELECT s3_bucket,s3_key FROM room_media_assets WHERE interview_id=ANY($2) AND deleted_at IS NULL`,[ids,rooms]);
  const prefixes=[...ids.map(id=>'tenants/'+tenant+'/candidates/'+id+'/'), ...rooms.map(id=>tenant+'/interviews/'+id+'/')];
  for (const f of files) {
    if (!prefixes.some(prefix=>f.s3_key.startsWith(prefix)) || !safeObject(tenant,f.s3_bucket,f.s3_key)) {
      throw conflict('A file is outside managed storage. Review its location before approving.');
    }
    await db.query('INSERT INTO erasure_files(tenant_id,request_id,bucket,object_key) VALUES($1,$2,$3,$4)',
      [tenant,row.id,f.s3_bucket,f.s3_key]);
  }

  // Keep a closed set of identifiers for tables with polymorphic references.
  const linked=await db.many(`SELECT id FROM applications WHERE candidate_id=ANY($1)
    UNION SELECT id FROM scorecards WHERE candidate_id=ANY($1)
    UNION SELECT id FROM candidate_documents WHERE candidate_id=ANY($1)
    UNION SELECT id FROM interview_transcript_segments WHERE interview_id=ANY($2)
    UNION SELECT id FROM whiteboard_sessions WHERE interview_id=ANY($2)
    UNION SELECT id FROM room_media_assets WHERE interview_id=ANY($2)
    UNION SELECT id FROM ai_interview_reports WHERE interview_id=ANY($2)
    UNION SELECT id FROM work_queue_tasks WHERE candidate_id=ANY($1) OR interview_id=ANY($2)`,[ids,rooms]);
  const refs=[...ids,...rooms,...linked.map(r=>r.id)];
  const deliveries=await db.many(`DELETE FROM notification_deliveries WHERE tenant_id=$1 AND
    (entity_id=ANY($2) OR lower(recipient_address)=ANY($3)) RETURNING id`,[tenant,refs,emails]);
  const callbacks=await db.many(`DELETE FROM ats_webhook_deliveries WHERE tenant_id=$1
    AND (payload_json->>'candidate_id'=ANY($2) OR payload_json->>'interview_id'=ANY($2)
      OR payload_json->>'application_id'=ANY($2)) RETURNING id`,[tenant,refs]);
  refs.push(...deliveries.map(d=>d.id),...callbacks.map(d=>d.id));
  const jobs=await db.many(`DELETE FROM background_jobs WHERE tenant_id=$1 AND
    (payload_json->>'deliveryId'=ANY($2) OR payload_json->>'candidateId'=ANY($2)
      OR payload_json->>'interviewId'=ANY($2)) RETURNING id`,[tenant,refs]);
  // Dead letters are only visible to the system worker. Hand over only matching job IDs.
  if (jobs.length) await db.query('UPDATE erasure_requests SET cleanup_job_ids=$2 WHERE id=$1',[row.id,jobs.map(j=>j.id)]);
  await db.query(`DELETE FROM outbox_events WHERE tenant_id=$1 AND (aggregate_id=ANY($2::uuid[])
    OR payload_json->>'candidate_id'=ANY($3) OR payload_json->>'interview_id'=ANY($3))`,[tenant,refs,refs]);
  await db.query('DELETE FROM alerts WHERE tenant_id=$1 AND entity_id=ANY($2)',[tenant,refs]);
  await db.query('DELETE FROM copilot_actions WHERE tenant_id=$1 AND target_entity_id=ANY($2)',[tenant,refs]);
  await db.query('DELETE FROM document_embeddings WHERE tenant_id=$1 AND source_id=ANY($2)',[tenant,refs]);
  await db.query("DELETE FROM entity_skill_links WHERE tenant_id=$1 AND entity_type='candidate' AND entity_id=ANY($2)",[tenant,ids]);
  await db.query('DELETE FROM work_queue_tasks WHERE candidate_id=ANY($1) OR interview_id=ANY($2)',[ids,rooms]);
  await db.query('DELETE FROM candidate_import_rows WHERE candidate_id=ANY($1)',[ids]);
  await db.query('DELETE FROM otp_verifications WHERE tenant_id=$1 AND (privacy_candidate_id=ANY($2) OR interview_id=ANY($3))',[tenant,ids,rooms]);

  // The ledger is append-only. Exclude linked historical entries from application
  // access while leaving the separate, non-identifying request audit visible.
  await db.query(`INSERT INTO private_ledger_rows(tenant_id,record_id)
    SELECT tenant_id,id FROM consent_records WHERE tenant_id=$1 AND subject_type='candidate' AND subject_id=ANY($2)
    UNION SELECT tenant_id,id FROM entity_audit_logs WHERE tenant_id=$1 AND
      (entity_id=ANY($3) OR after_json->>'candidate_id'=ANY($4) OR after_json->>'other_candidate_id'=ANY($4)
       OR after_json->>'interview_id'=ANY($4) OR before_json->>'candidate_id'=ANY($4))
    ON CONFLICT DO NOTHING`,[tenant,ids,refs,refs]);
  // Cascades remove applications, interviews, recordings metadata, reports,
  // feedback, transcripts, whiteboards, scorecards, participant invites and merge snapshots.
  const removed=await db.query('DELETE FROM candidates WHERE tenant_id=$1 AND id=ANY($2)',[tenant,ids]);
  if (removed.rowCount!==ids.length) throw conflict('The profile changed. Reopen the review.');
  return jobs.length;
}

function safeObject(tenant,bucket,key) {
  return (bucket==='local' || (config.storage.s3Bucket && bucket===config.storage.s3Bucket)) &&
    (key.startsWith('tenants/'+tenant+'/candidates/') || key.startsWith(tenant+'/interviews/')) &&
    key.split('/').every(part=>part!=='.' && part!=='..' && /^[a-zA-Z0-9._-]+$/.test(part));
}

const worker={source:'background_job',name:'Privacy worker'};
async function finish(db,row) {
  await db.query("UPDATE erasure_requests SET status='completed',completed_at=now(),next_attempt_at=NULL WHERE id=$1",[row.id]);
  await log(db,worker,row,'completed','Application data and managed files removed');
}

// Each transaction owns one request. A crash between deletion and commit simply
// repeats an idempotent delete. Never record a filename or raw provider error.
export async function cleanupErasure(remove=deleteAndVerifyObject) {
  return withSystem(async db=>{
    const row=await db.one(`SELECT * FROM erasure_requests WHERE status='processing' AND next_attempt_at<=now()
      ORDER BY next_attempt_at LIMIT 1 FOR UPDATE SKIP LOCKED`);
    if (!row) return false;
    if (row.cleanup_job_ids.length) {
      await db.query('DELETE FROM job_dead_letters WHERE tenant_id=$1 AND original_job_id=ANY($2)',[row.tenant_id,row.cleanup_job_ids]);
      await db.query("UPDATE erasure_requests SET cleanup_job_ids='{}' WHERE id=$1",[row.id]);
    }
    const files=await db.many('SELECT * FROM erasure_files WHERE tenant_id=$1 AND request_id=$2 ORDER BY id LIMIT 10',[row.tenant_id,row.id]);
    for (const file of files) {
      try {
        if (!safeObject(row.tenant_id,file.bucket,file.object_key)) throw new Error('Invalid object');
        await remove(file.bucket,file.object_key);
      } catch {
        const retry=row.attempts>=2;
        await db.query(`UPDATE erasure_requests SET attempts=attempts+1,status=$2,next_attempt_at=now()+interval '5 minutes'
          WHERE id=$1`,[row.id,retry?'retry':'processing']);
        await log(db,worker,row,'cleanup_failed',retry?'Storage cleanup needs administrator review':'Storage cleanup will retry');
        return true;
      }
      await db.query('DELETE FROM erasure_files WHERE id=$1',[file.id]);
    }
    if (!await db.val('SELECT 1 FROM erasure_files WHERE request_id=$1',[row.id])) await finish(db,row);
    else await db.query('UPDATE erasure_requests SET next_attempt_at=now(),attempts=0 WHERE id=$1',[row.id]);
    return true;
  });
}
