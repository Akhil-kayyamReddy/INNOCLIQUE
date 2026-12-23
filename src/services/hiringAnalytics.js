import { z } from 'zod';
import { parse, notFound } from '../lib/util.js';

const date = z.iso.date().refine(v => !v.startsWith('0000'), 'Enter a valid year');
const filters = z.object({
  jobId: z.string().uuid().optional(),
  from: date.optional(),
  to: date.optional()
}).strict().refine(f => !f.from || !f.to || f.from <= f.to, 'Start date must be on or before the end date');

const measures = ['applications','arranged','completed','scored','hired'];
function combine(rows, key) {
  const groups = new Map();
  for (const row of rows) {
    const name = row[key] ?? 'unknown';
    if (!groups.has(name)) groups.set(name, {name});
    const group = groups.get(name);
    for (const m of measures) group[m] = (group[m] || 0) + row[m];
  }
  return [...groups.values()].sort((a,b) => b.applications - a.applications || a.name.localeCompare(b.name));
}

export async function hiringAnalytics(db, ctx, input) {
  const {jobId, from, to} = parse(filters, input);
  const jobs = await db.many('SELECT id,title FROM jobs WHERE tenant_id=$1 AND deleted_at IS NULL ORDER BY title,id', [ctx.tenantId]);
  if (jobId && !jobs.some(j => j.id === jobId.toLowerCase())) throw notFound('Job');
  const timezone = await db.val('SELECT default_timezone FROM tenant_settings WHERE tenant_id=$1', [ctx.tenantId]) || 'Asia/Kolkata';

  // The date range selects applications. Later activity still belongs to that
  // cohort. Collapse multiple rounds and reviewers before computing any totals.
  const rows = await db.many(`WITH milestones AS (
    SELECT a.id, a.acquisition_source, a.source, a.stage,
      bool_or(i.id IS NOT NULL) AS arranged,
      bool_or(i.status='completed') AS completed,
      bool_or(i.status='completed' AND s.id IS NOT NULL) AS scored
    FROM applications a
    JOIN candidates c ON c.id=a.candidate_id AND c.tenant_id=a.tenant_id
    JOIN jobs j ON j.id=a.job_id AND j.tenant_id=a.tenant_id
    LEFT JOIN interviews i ON i.application_id=a.id AND i.tenant_id=a.tenant_id
    LEFT JOIN scorecards s ON s.interview_id=i.id AND s.application_id=a.id AND s.tenant_id=a.tenant_id
    WHERE a.tenant_id=$1 AND c.deleted_at IS NULL AND c.erased_at IS NULL AND j.deleted_at IS NULL
      AND ($2::uuid IS NULL OR a.job_id=$2)
      AND ($3::date IS NULL OR a.created_at >= ($3::date::timestamp AT TIME ZONE $5))
      AND ($4::date IS NULL OR a.created_at < (($4::date + 1)::timestamp AT TIME ZONE $5))
    GROUP BY a.id
  )
  SELECT acquisition_source, source, count(*) AS applications,
    count(*) FILTER (WHERE arranged) AS arranged,
    count(*) FILTER (WHERE completed) AS completed,
    count(*) FILTER (WHERE scored) AS scored,
    count(*) FILTER (WHERE stage='hired') AS hired
  FROM milestones GROUP BY acquisition_source,source`,
  [ctx.tenantId, jobId || null, from || null, to || null, timezone]);

  const totals = Object.fromEntries(measures.map(m => [m,rows.reduce((sum,r) => sum + r[m],0)]));
  return {jobs,timezone,totals,sources:combine(rows,'acquisition_source'),channels:combine(rows,'source')};
}
