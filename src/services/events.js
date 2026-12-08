// Cross-cutting write helpers: audit timeline, alerts, transactional outbox and
// background jobs. All take the request transaction (db) so they commit or roll
// back together with the business change.
import { ROLE_LABEL } from '../lib/util.js';

/** Appends to the immutable entity_audit_logs timeline. */
export async function audit(db, ctx, { entityType, entityId, action, summary, refs = {}, before = null, after = null, tenantId }) {
  const tid = tenantId || ctx.tenantId;
  if (!tid) return;
  await db.query(
    `INSERT INTO entity_audit_logs
       (tenant_id, entity_type, entity_id, action, summary_text, actor_user_id, actor_name, actor_role, source,
        before_json, after_json, request_id, ip_address)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      tid, entityType, entityId, action, summary,
      ctx.kind === 'staff' ? ctx.userId : null,
      ctx.name || 'System',
      ctx.roleLabel || ROLE_LABEL[ctx.role] || 'Automation',
      ctx.source || (ctx.kind ? 'ui' : 'system'),
      before ? JSON.stringify(before) : null,
      JSON.stringify({ ...(after || {}), ...refs }),
      ctx.requestId || null,
      ctx.ip || null
    ]
  );
}

/** In-app alert; recipientUserId null = broadcast to the tenant's hiring team. */
export async function createAlert(db, tenantId, { recipientUserId = null, severity = 'info', title, detail, entityType = null, entityId = null }) {
  await db.query(
    `INSERT INTO alerts (tenant_id, recipient_user_id, severity, title, detail, entity_type, entity_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [tenantId, recipientUserId, severity, title, detail, entityType, entityId]
  );
}

/** Transactional outbox: published to ATS webhooks (and SQS/EventBridge in AWS) by the worker. */
export async function emitEvent(db, tenantId, { aggregateType, aggregateId, eventName, payload }) {
  await db.query(
    `INSERT INTO outbox_events (tenant_id, aggregate_type, aggregate_id, event_name, payload_json) VALUES ($1,$2,$3,$4,$5)`,
    [tenantId, aggregateType, aggregateId, eventName, JSON.stringify(payload)]
  );
}

/** Enqueues a background job; idempotencyKey makes repeated enqueues no-ops. */
export async function enqueueJob(db, { tenantId = null, jobType, payload = {}, runAfter = null, priority = 5, idempotencyKey = null, maxAttempts = 5 }) {
  await db.query(
    `INSERT INTO background_jobs (tenant_id, job_type, payload_json, run_after, priority, idempotency_key, max_attempts)
     VALUES ($1,$2,$3,COALESCE($4, NOW()),$5,$6,$7)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [tenantId, jobType, JSON.stringify(payload), runAfter, priority, idempotencyKey, maxAttempts]
  );
}
