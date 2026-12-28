// Outbound ATS/HRIS webhooks. Each delivery is signed with the webhook's secret:
//   X-Innoclique-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">
// Receivers should recompute the HMAC, compare in constant time and reject
// timestamps older than ~5 minutes. Failures retry with exponential backoff and
// end in dead_letter after MAX_ATTEMPTS.
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { config } from '../config.js';
import { badRequest, decrypt } from '../lib/util.js';
import { targets, SIMULATED_TARGET } from './aiWorkspace.js';

export const MAX_ATTEMPTS = 6;
const BACKOFF_MIN = [1, 5, 30, 120, 720]; // minutes before attempts 2..6

export function sign(secret, body, t = Math.floor(Date.now() / 1000)) {
  const mac = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return `t=${t},v1=${mac}`;
}

export function verifySignature(secret, body, header, toleranceSec = 300) {
  const parts = Object.fromEntries(String(header || '').split(',').map((p) => p.split('=')));
  const t = Number(parts.t);
  if (!t || Math.abs(Date.now() / 1000 - t) > toleranceSec || !parts.v1) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return expected.length === parts.v1.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
}

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const v = ip.toLowerCase();
  return v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('::ffff:') && isPrivateIp(v.slice(7));
}

/** Rejects non-HTTPS and internal targets in production (SSRF guard). */
export async function assertSafeTarget(url) {
  let u;
  try { u = new URL(url); } catch { throw badRequest('Enter a valid webhook URL.'); }
  if (!['https:', 'http:'].includes(u.protocol)) throw badRequest('Webhook URL must use https.');
  if (!config.isProd) return u;
  if (u.protocol !== 'https:') throw badRequest('Webhook URL must use https.');
  const addrs = await dns.lookup(u.hostname, { all: true }).catch(() => []);
  if (!addrs.length) throw badRequest('Webhook host could not be resolved.');
  if (addrs.some((a) => isPrivateIp(a.address))) throw badRequest('Webhook URL must point to a public host.');
  return u;
}

/** Recheck destination and subscription at dispatch, including after a manual replay. */
export function blockedReason(d,manual=false) {
  if (!d.is_active) return 'Webhook disabled';
  if (d.ai_post_call) return targets(d.tenant_id).includes(d.target_url) ? null : 'Webhook disabled';
  if (d.event_type==='webhook.test') return manual ? 'Send a new test event instead.' : null;
  if (d.target_version==null && (manual || d.current_version!==1)) return 'Original destination unavailable';
  if (d.target_version!=null && d.target_version!==d.current_version) return 'Destination changed';
  if (!d.subscribed_events.includes(d.event_type)) return 'Event no longer subscribed';
  return null;
}

export async function attemptDelivery(db, deliveryId, expected={}) {
  const d = await db.one(
    `SELECT d.*, w.target_url, w.signing_secret_enc, w.is_active, w.ai_post_call,
       w.target_version AS current_version,w.subscribed_events FROM ats_webhook_deliveries d
     JOIN ats_webhooks w ON w.id=d.webhook_id AND w.tenant_id=d.tenant_id WHERE d.id=$1 FOR UPDATE OF d FOR SHARE OF w`,
    [deliveryId]
  );
  if (!d || d.status === 'delivered' || d.status === 'dead_letter') return { ok: d?.status === 'delivered', skipped: true };
  if ((expected.replay ?? 0)!==d.replay_count || (expected.attempt && expected.attempt!==d.attempt_count)) return {skipped:true};
  const reason=blockedReason(d);
  if (reason) {
    await db.query(`UPDATE ats_webhook_deliveries SET status='dead_letter', response_excerpt=$2,
      next_retry_at=NULL, http_status=NULL,attempt_count=GREATEST(0,attempt_count-1) WHERE id=$1`,[d.id,reason]);
    return {ok:false,status:null,excerpt:reason,blocked:true};
  }
  const body = JSON.stringify({ id: d.id, type: d.event_type, created_at: d.created_at, data: d.payload_json });
  if (d.ai_post_call && d.target_url===SIMULATED_TARGET) {
    const secret=decrypt(d.signing_secret_enc);
    if (!verifySignature(secret,body,sign(secret,body))) throw new Error('Simulation failed');
    await db.query("UPDATE ats_webhook_deliveries SET status='delivered',response_excerpt='Simulated',next_retry_at=NULL WHERE id=$1",[d.id]);
    return {ok:true,simulated:true};
  }
  let status = null;
  let excerpt = '';
  try {
    await assertSafeTarget(d.target_url);
    const res = await fetch(d.target_url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', 'User-Agent': 'Innoclique-Webhooks/1.0',
        'X-Innoclique-Event': d.event_type, 'X-Innoclique-Delivery': d.id,
        'X-Innoclique-Signature': sign(decrypt(d.signing_secret_enc), body)
      },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000)
    });
    status = res.status;
    if (d.ai_post_call) await res.body?.cancel().catch(()=>{});
    else excerpt = (await res.text().catch(() => '')).slice(0, 500);
  } catch (err) {
    excerpt = d.ai_post_call ? 'Post-call delivery failed' : `Network error: ${err.message}`.slice(0, 500);
  }
  const ok = status >= 200 && status < 300;
  const attempt = d.attempt_count;
  if (ok) {
    await db.query(`UPDATE ats_webhook_deliveries SET status = 'delivered', http_status = $2, response_excerpt = $3, next_retry_at = NULL WHERE id = $1`, [d.id, status, excerpt]);
  } else if (attempt >= MAX_ATTEMPTS || d.event_type==='webhook.test') {
    await db.query(`UPDATE ats_webhook_deliveries SET status = 'dead_letter', http_status = $2, response_excerpt = $3, next_retry_at = NULL WHERE id = $1`, [d.id, status, excerpt]);
  } else {
    const next = new Date(Date.now() + BACKOFF_MIN[Math.min(attempt - 1, BACKOFF_MIN.length - 1)] * 60_000);
    await db.query(
      `UPDATE ats_webhook_deliveries SET status = 'retrying', http_status = $2, response_excerpt = $3, attempt_count = attempt_count + 1, next_retry_at = $4 WHERE id = $1`,
      [d.id, status, excerpt, next]
    );
  }
  return { ok, status, excerpt, attempt };
}

/** Fans an outbox event out to every active webhook subscribed to it. Returns delivery ids. */
export async function fanOut(db, evt) {
  const hooks = await db.many(
    `SELECT id,target_version FROM ats_webhooks WHERE tenant_id = $1 AND NOT ai_post_call AND is_active AND $2 = ANY(subscribed_events)`,
    [evt.tenant_id, evt.event_name]
  );
  const ids = [];
  for (const h of hooks) {
    const r = await db.one(
      `INSERT INTO ats_webhook_deliveries (tenant_id, webhook_id, event_type, payload_json, status,target_version) VALUES ($1,$2,$3,$4,'pending',$5) RETURNING id`,
      [evt.tenant_id, h.id, evt.event_name, JSON.stringify({ ...evt.payload_json, event_id: evt.id }),h.target_version]
    );
    ids.push(r.id);
  }
  return ids;
}
