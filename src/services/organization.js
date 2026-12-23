import { z } from 'zod';
import { conflict, forbidden, notFound, parse, sha256 } from '../lib/util.js';
import { audit } from './events.js';

export const emailOrBlank = z.string().trim().max(254).email().or(z.literal(''));
export const webOrBlank = z.string().trim().max(500).refine(value => {
  if (!value) return true;
  if (!/^https:\/\/[^\s\\]+$/i.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password && Boolean(url.hostname);
  } catch { return false; }
},'Use an HTTPS link without embedded credentials.');

const line = max => z.string().trim().max(max).regex(/^[^\x00-\x1f\x7f]*$/, 'Use a single line of text.');
const profileInput = z.object({
  revision:z.string().min(1).max(80), name:line(120).refine(v=>v.length>=2,'Enter the organization name.'),
  industry:line(80), website:webOrBlank, about:z.string().trim().max(600),
  billingEmail:emailOrBlank, gstin:z.string().trim().toUpperCase().regex(/^(\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d])?$/, 'Check the GSTIN format.')
}).strict();

export async function profile(db,ctx,lock=false) {
  if (ctx.role !== 'org_admin') throw forbidden();
  const row = await db.one(`SELECT name,industry,website,about,billing_email AS "billingEmail",gstin,
    slug,primary_region AS region,updated_at::text AS revision
    FROM organizations WHERE id=$1 AND deleted_at IS NULL ${lock?'FOR UPDATE':''}`,[ctx.tenantId]);
  if (!row) throw notFound('Organization');
  return row;
}

export async function saveProfile(db,ctx,input) {
  const before = await profile(db,ctx,true);
  const d = parse(profileInput,input);
  if (before.revision !== d.revision) throw conflict('The organization changed. Reload before saving.');
  const changed = Object.keys(d).filter(k=>k!=='revision' && d[k] !== (before[k] ?? ''));
  if (!changed.length) return before;
  await db.query(`UPDATE organizations SET name=$2,industry=$3,website=$4,about=$5,billing_email=$6,gstin=$7
    WHERE id=$1`,[ctx.tenantId,d.name,d.industry||null,d.website||null,d.about||null,d.billingEmail||null,d.gstin||null]);
  // History is visible to the hiring team. Keep billing and tax values out of it.
  await audit(db,ctx,{entityType:'organization',entityId:ctx.tenantId,action:'organization_profile_updated',
    summary:'Updated organization profile · '+changed.map(k=>k==='billingEmail'?'billing email':k).join(', '),after:{changed}});
  return profile(db,ctx);
}

export const POLICY_VERSION = 'dpdp-2026.1';

// Shared projection for the candidate profile, interview lobby and recruiter view.
// At entry take shared locks so an edit cannot land between checking and recording consent.
export async function publicOrganization(db,tenantId,lock=false) {
  const row = await db.one(`SELECT o.name,o.industry,o.website,o.about,
      s.privacy_email AS "privacyEmail",s.privacy_url AS "privacyUrl",s.privacy_notice AS "privacyNotice",
      coalesce(s.recording_retention_days,s.retention_days) AS recordings,
      coalesce(s.transcript_retention_days,s.retention_days) AS transcripts,
      coalesce(s.resume_retention_days,s.retention_days) AS resumes,
      s.require_dpdp_consent AS "requireDpdpConsent",s.require_anti_spoof AS "requireAntiSpoof"
    FROM organizations o JOIN tenant_settings s ON s.tenant_id=o.id
    WHERE o.id=$1 AND o.deleted_at IS NULL ${lock?'FOR SHARE OF o,s':''}`,[tenantId]);
  if (!row) throw notFound('Organization');
  const {industry,website,about,...policy} = row;
  const version = POLICY_VERSION+'-'+sha256(JSON.stringify(policy)).slice(0,16);
  return {industry,website,about,policy,version};
}
