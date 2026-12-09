// Job labels: tenant-defined tags ("Urgent", "Campus 2027") on jobs, used to
// group and filter the jobs list. job_labels.label_name is CITEXT, unique per
// tenant; both tables are tenant-isolated by row-level security.
import { z } from 'zod';
import { parse, notFound, forbidden, conflict } from '../lib/util.js';
import { audit } from './events.js';
import { ROLES, can } from '../auth.js';

export const LABEL_COLORS = ['#0B6EFD', '#16A34A', '#D97706', '#DC2626', '#7C3AED', '#0891B2', '#DB2777', '#475569'];

const assertHiring = (ctx) => { if (!can(ctx, ROLES.HIRING)) throw forbidden(); };
const name = z.string().trim().min(1, 'Name the label.').max(40, 'Keep labels under 40 characters.').regex(/^[^<>]+$/, 'Labels cannot contain < or >.');
const color = z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, 'Pick a colour like #0B6EFD.').transform((c) => c.toUpperCase());

const dto = (l) => ({ id: l.id, name: l.label_name, color: l.color_hex, jobs: Number(l.job_count || 0) });

export async function listLabels(db, ctx) {
  assertHiring(ctx);
  const rows = await db.many(
    `SELECT l.*, (SELECT COUNT(*) FROM job_label_links jl JOIN jobs j ON j.id = jl.job_id WHERE jl.label_id = l.id AND j.deleted_at IS NULL) AS job_count
     FROM job_labels l ORDER BY lower(l.label_name)`);
  return { labels: rows.map(dto), colors: LABEL_COLORS };
}

async function saveName(db, sql, args) {
  try {
    return await db.one(sql, args);
  } catch (err) {
    if (err.code === '23505') throw conflict('A label with that name already exists.');
    throw err;
  }
}

export async function createLabel(db, ctx, input) {
  assertHiring(ctx);
  const d = parse(z.object({ name, color: color.default(LABEL_COLORS[0]) }), input);
  const l = await saveName(db, 'INSERT INTO job_labels (tenant_id, label_name, color_hex) VALUES ($1,$2,$3) RETURNING *', [ctx.tenantId, d.name, d.color]);
  await audit(db, ctx, { entityType: 'job', entityId: l.id, action: 'label_created', summary: `Created job label “${d.name}”` });
  return dto(l);
}

export async function updateLabel(db, ctx, id, input) {
  assertHiring(ctx);
  const d = parse(z.object({ name: name.optional(), color: color.optional() }), input);
  const before = await db.one('SELECT * FROM job_labels WHERE id = $1', [id]);
  if (!before) throw notFound('Label');
  const l = await saveName(db,
    'UPDATE job_labels SET label_name = COALESCE($2, label_name), color_hex = COALESCE($3, color_hex) WHERE id = $1 RETURNING *', [id, d.name, d.color]);
  if (d.name && d.name !== before.label_name) {
    await audit(db, ctx, { entityType: 'job', entityId: id, action: 'label_renamed', summary: `Renamed job label “${before.label_name}” to “${d.name}”` });
  }
  return dto(l);
}

export async function deleteLabel(db, ctx, id) {
  assertHiring(ctx);
  const l = await db.one('DELETE FROM job_labels WHERE id = $1 RETURNING label_name', [id]);
  if (!l) throw notFound('Label');
  await audit(db, ctx, { entityType: 'job', entityId: id, action: 'label_deleted', summary: `Deleted job label “${l.label_name}” (removed from its jobs)` });
  return { ok: true };
}

/** Replaces a job's labels with exactly `labelIds`. */
export async function setJobLabels(db, ctx, jobId, input) {
  assertHiring(ctx);
  const d = parse(z.object({ labelIds: z.array(z.string().uuid()).max(10, 'A job can carry up to 10 labels.') }), input);
  const ids = [...new Set(d.labelIds)];
  const job = await db.one('SELECT id, title FROM jobs WHERE id = $1 AND deleted_at IS NULL', [jobId]);
  if (!job) throw notFound('Job');
  // RLS hides other tenants' labels, so a foreign id simply is not found.
  const labels = ids.length ? await db.many('SELECT id, label_name FROM job_labels WHERE id = ANY($1::uuid[]) ORDER BY lower(label_name)', [ids]) : [];
  if (labels.length !== ids.length) throw notFound('Label');
  const before = (await db.many(
    'SELECT l.label_name FROM job_label_links jl JOIN job_labels l ON l.id = jl.label_id WHERE jl.job_id = $1 ORDER BY lower(l.label_name)', [jobId]))
    .map((r) => r.label_name);
  await db.query('DELETE FROM job_label_links WHERE job_id = $1 AND NOT (label_id = ANY($2::uuid[]))', [jobId, ids]);
  for (const l of labels) {
    await db.query('INSERT INTO job_label_links (tenant_id, job_id, label_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [ctx.tenantId, jobId, l.id]);
  }
  const after = labels.map((l) => l.label_name);
  if (before.join('|') !== after.join('|')) {
    await audit(db, ctx, {
      entityType: 'job', entityId: jobId, action: 'labels_changed',
      summary: `Labels on ${job.title}: ${after.length ? after.join(', ') : 'none'}`, before: { labels: before }, after: { labels: after }, refs: { job_id: jobId }
    });
  }
  return { labels: labels.map((l) => ({ id: l.id, name: l.label_name })) };
}
