// Organization admin, alerts/comms, audit history, interviewer availability,
// expert onboarding/earnings, platform console and the candidate profile.
import {
  api, post, patch, del, esc, $, $$, toast, fail, openModal, closeModal, bindForm, busy, confirmModal, go, refresh,
  statusBadge, fmtDateTime, fmtWhen, inr, plural, session, isAdmin, isHiring, tzLabel
} from '../core.js';
import { candidatePrivacy, mountCandidatePrivacy, reviewPanel, mountReviews } from './privacy.js';
import { amount, checkoutPanel, mountCheckout, payoutPanel, mountPayouts } from './billing.js';
import { introduction, mountIntroduction } from './introduction.js';
import { assistantRule, smsPanel, mountSms } from './sms.js';
import { profileTab, trustFields } from './organization.js';
import { openSendCommsModal } from './hiring.js';

const ROLE_OPTIONS = [['recruiter', 'Recruiter'], ['org_admin', 'Organization Admin'], ['ai_operator', 'AI Operator'], ['internal_interviewer', 'Internal Interviewer'], ['external_expert', 'External Expert']];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const tabs = (base, items, active) => `<div class="tabs">${items.map(([k, label]) => `<a class="tab ${active === k ? 'active' : ''}" href="${base}?tab=${k}">${esc(label)}</a>`).join('')}</div>`;

/** Shows a secret exactly once with a copy button. */
function showSecret(title, label, value, note) {
  const box = openModal(title, `
    <div class="field"><label>${esc(label)}</label><div class="btn-row"><input class="input" id="secretVal" value="${esc(value)}" readonly style="flex:1;font-family:ui-monospace,monospace"><button type="button" class="btn btn-sm" id="copySecret">Copy</button></div></div>
    <p class="sub" style="color:var(--amber);margin-bottom:12px">${esc(note)}</p>
    <button type="button" class="btn btn-primary" style="width:100%" data-done>I have copied it</button>`);
  $('#copySecret', box).addEventListener('click', () => navigator.clipboard?.writeText(value).then(() => toast('Copied')));
  $('[data-done]', box).addEventListener('click', () => { closeModal(); refresh(); });
}

/* ================================================================== settings & team */
export async function settings({ query }) {
  const tab = query.get('tab') === 'compliance' ? 'trust' : query.get('tab') || 'team';
  const head = `
    <div class="page-head"><div><h1>Settings & Team</h1><p>Organization administration, ATS API integration engine, compliance, and billing.</p></div></div>
    ${tabs('#/settings', [['team', 'Team'], ['organization','Organization Profile'], ['trust','Trust Center'], ['ats', 'ATS API Engine'], ['billing', 'Billing (INR)']], tab)}`;
  if (tab === 'organization') return profileTab(head);
  if (tab === 'ats') return atsTab(head);
  if (tab === 'trust') return complianceTab(head);
  if (tab === 'billing') return billingTab(head);
  return teamTab(head);
}

async function teamTab(head) {
  const team = await api('/team');
  const me = session.me.user.id;
  return {
    crumb: 'Settings & Team',
    html: `${head}
      <div class="card">
        <div class="card-head"><div><h2>Workspace Members</h2><p>Role-scoped access and workspace permissions. Members sign in with an email one-time code.</p></div><button type="button" class="btn btn-primary" id="inviteBtn">+ Invite Member</button></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th><th>Last sign-in</th><th></th></tr></thead>
          <tbody>${team.map((m) => `<tr>
            <td><b>${esc(m.name)}</b>${m.userId === me ? ' <span class="badge b-gray">You</span>' : ''}</td>
            <td>${esc(m.email)}</td>
            <td><select class="input input-sm" data-role-m="${esc(m.id)}" ${m.userId === me ? 'disabled' : ''}>${ROLE_OPTIONS.map(([v, l]) => `<option value="${v}" ${v === m.roleCode ? 'selected' : ''}>${l}</option>`).join('')}</select></td>
            <td>${statusBadge(m.status)}</td>
            <td>${m.lastLoginAt ? esc(fmtDateTime(m.lastLoginAt)) : '<span class="sub">Never</span>'}</td>
            <td>${m.userId === me ? '' : m.status === 'Suspended'
              ? `<button type="button" class="btn btn-sm" data-status-m="${esc(m.id)}" data-status="active">Reactivate</button>`
              : `<button type="button" class="btn btn-sm btn-danger" data-status-m="${esc(m.id)}" data-status="suspended">Suspend</button>`}</td>
          </tr>`).join('')}</tbody>
        </table></div>
      </div>`,
    mount(root) {
      $('#inviteBtn', root).addEventListener('click', () => {
        const box = openModal('Invite Member', `
          <form id="inviteForm">
            <div class="field"><label>Full Name</label><input name="name" class="input" required minlength="2"></div>
            <div class="field"><label>Work Email</label><input name="email" type="email" class="input" required></div>
            <div class="field"><label>Role</label><select name="role" class="input">${ROLE_OPTIONS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>
            <button type="submit" class="btn btn-primary" style="width:100%">Send Invite</button>
          </form>`);
        bindForm($('#inviteForm', box), async (d) => { await post('/team/invite', d); closeModal(); toast(`Invited ${d.name}`); refresh(); });
      });
      $$('[data-role-m]', root).forEach((s) => s.addEventListener('change', async () => {
        try { await patch(`/team/${s.dataset.roleM}`, { role: s.value }); toast('Role updated'); } catch (err) { fail(err); refresh(); }
      }));
      $$('[data-status-m]', root).forEach((b) => b.addEventListener('click', async () => {
        if (b.dataset.status === 'suspended' && !(await confirmModal('Suspend member?', 'They will be signed out of this organization and cannot sign in until reactivated.', { confirmLabel: 'Suspend', danger: true }))) return;
        busy(b, async () => { await patch(`/team/${b.dataset.statusM}`, { status: b.dataset.status }); toast('Member updated'); refresh(); });
      }));
    }
  };
}

async function atsTab(head) {
  const a = await api('/settings/ats');
  return {
    crumb: 'Settings / ATS API Engine',
    html: `${head}
      <div class="card">
        <div class="card-head"><div><h2>Standardized ATS / HRIS Integration Engine</h2><p>Standardized REST APIs & signed webhooks ready for external ATS/HRIS integration.</p></div>${a.keys.some((k) => !k.revoked) ? '<span class="badge b-green">Ready</span>' : '<span class="badge b-gray">Create an API key to start</span>'}</div>
        <div class="code-box">${a.endpoints.map(esc).join('\n')}</div>
      </div>
      <div class="card">
        <div class="card-head"><div><h2>Signed Webhooks</h2><p>Events are delivered from a transactional outbox with <code>X-Innoclique-Signature: t=…,v1=HMAC-SHA256</code>, retried with backoff, then dead-lettered.</p></div><button type="button" class="btn btn-primary" id="newHook">+ Add Webhook</button></div>
        ${a.webhooks.map((w) => `<div class="list-item">
          <div style="flex:1;min-width:220px"><b style="word-break:break-all">${esc(w.url)}</b><span class="sub">${w.events.map(esc).join(', ')} · updated ${esc(fmtDateTime(w.updatedAt))}</span></div>
          <div class="btn-row">${w.active ? '<span class="badge b-green">Active</span>' : '<span class="badge b-gray">Paused</span>'}
            <button type="button" class="btn btn-sm" data-test-hook="${esc(w.id)}">Send Test Event</button>
            <button type="button" class="btn btn-sm" data-edit-hook="${esc(w.id)}">Edit</button></div>
        </div>`).join('') || '<p class="sub">No webhooks configured.</p>'}
      </div>
      <div class="card">
        <div class="card-head"><div><h2>API Keys</h2><p>ATS/HRIS systems call the REST API with <code>Authorization: Bearer ik_live_…</code>. Keys are stored hashed.</p></div><button type="button" class="btn btn-primary" id="newKey">+ Create API Key</button></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Name</th><th>Prefix</th><th>Scopes</th><th>Last used</th><th>Created</th><th></th></tr></thead>
          <tbody>${a.keys.map((k) => `<tr>
            <td><b>${esc(k.name)}</b></td><td><code>${esc(k.prefix)}</code></td>
            <td>${k.scopes.map((s) => `<span class="badge b-gray" style="margin:0 3px 3px 0">${esc(s)}</span>`).join('')}</td>
            <td>${k.lastUsedAt ? esc(fmtDateTime(k.lastUsedAt)) : '<span class="sub">Never</span>'}</td>
            <td>${esc(fmtDateTime(k.createdAt))}<span class="sub">${esc(k.createdBy || '')}</span></td>
            <td>${k.revoked ? '<span class="badge b-red">Revoked</span>' : `<button type="button" class="btn btn-sm btn-danger" data-revoke="${esc(k.id)}">Revoke</button>`}</td>
          </tr>`).join('') || '<tr><td colspan="6">No API keys yet.</td></tr>'}</tbody>
        </table></div>
      </div>
      <div class="card">
        <div class="card-head"><div><h2>Recent Deliveries</h2></div></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Event</th><th>Status</th><th>HTTP</th><th>Attempts</th><th>Response</th><th>When</th></tr></thead>
          <tbody>${a.deliveries.map((d) => `<tr><td><code>${esc(d.event)}</code></td><td>${statusBadge(d.status)}</td><td>${d.httpStatus ?? '—'}</td><td>${d.attempts}${d.nextRetryAt ? `<span class="sub">retry ${esc(fmtDateTime(d.nextRetryAt))}</span>` : ''}</td><td><span class="sub" style="word-break:break-all">${esc((d.response || '').slice(0, 120))}</span></td><td>${esc(fmtDateTime(d.at))}</td></tr>`).join('') || '<tr><td colspan="6">No deliveries yet.</td></tr>'}</tbody>
        </table></div>
      </div>`,
    mount(root) {
      $('#newKey', root).addEventListener('click', () => {
        const scopes = ['candidates:write', 'interviews:write', 'interviews:read', 'reports:read'];
        const box = openModal('Create API Key', `
          <form id="keyForm">
            <div class="field"><label>Name (e.g. the ATS it is for)</label><input name="name" class="input" required minlength="2" maxlength="80"></div>
            <div class="field"><label>Scopes</label>${scopes.map((s) => `<label class="check-row"><input type="checkbox" name="scope" value="${s}" checked><span>${s}</span></label>`).join('')}</div>
            <button type="submit" class="btn btn-primary" style="width:100%">Create Key</button>
          </form>`);
        bindForm($('#keyForm', box), async (d, form) => {
          const chosen = $$('[name=scope]:checked', form).map((c) => c.value);
          const r = await post('/settings/ats/keys', { name: d.name, scopes: chosen });
          showSecret('API Key Created', 'API key', r.key, r.note);
        });
      });
      $$('[data-revoke]', root).forEach((b) => b.addEventListener('click', async () => {
        if (!(await confirmModal('Revoke API key?', 'Integrations using this key stop working immediately.', { confirmLabel: 'Revoke', danger: true }))) return;
        busy(b, async () => { await del(`/settings/ats/keys/${b.dataset.revoke}`); toast('Key revoked'); refresh(); });
      }));
      const hookModal = (w) => {
        const box = openModal(w ? 'Edit Webhook' : 'Add Webhook', `
          <form id="hookForm">
            <div class="field"><label>Endpoint URL (HTTPS in production)</label><input name="url" class="input" type="url" required value="${esc(w?.url || '')}"></div>
            <div class="field"><label>Events</label>${a.events.map((ev) => `<label class="check-row"><input type="checkbox" name="ev" value="${esc(ev)}" ${!w || w.events.includes(ev) ? 'checked' : ''}><span>${esc(ev)}</span></label>`).join('')}</div>
            ${w ? `<label class="check-row"><input type="checkbox" name="active" ${w.active ? 'checked' : ''}><span>Active</span></label>
            <label class="check-row"><input type="checkbox" name="rotate"><span>Rotate signing secret</span></label>` : ''}
            <button type="submit" class="btn btn-primary" style="width:100%">Save Webhook</button>
          </form>`);
        bindForm($('#hookForm', box), async (d, form) => {
          const body = { url: d.url, events: $$('[name=ev]:checked', form).map((c) => c.value) };
          if (w) { body.id = w.id; body.active = Boolean(form.active.checked); body.rotateSecret = Boolean(form.rotate.checked); }
          const r = await post('/settings/ats/webhooks', body);
          if (r.signingSecret) showSecret('Webhook Saved', 'Signing secret', r.signingSecret, r.note);
          else { closeModal(); toast('Webhook saved'); refresh(); }
        });
      };
      $('#newHook', root).addEventListener('click', () => hookModal(null));
      $$('[data-edit-hook]', root).forEach((b) => b.addEventListener('click', () => hookModal(a.webhooks.find((w) => w.id === b.dataset.editHook))));
      $$('[data-test-hook]', root).forEach((b) => b.addEventListener('click', () => busy(b, async () => {
        b.textContent = 'Sending…';
        const r = await post(`/settings/ats/webhooks/${b.dataset.testHook}/test`, {});
        toast(r.ok ? `Delivered (HTTP ${r.httpStatus})` : `Failed: ${r.httpStatus || ''} ${r.response || ''}`, r.ok ? 'info' : 'error');
        refresh();
      })));
    }
  };
}

async function complianceTab(head) {
  const [c, h] = await Promise.all([api('/settings/compliance'), api('/history')]);
  const requests = isAdmin() ? await api('/settings/privacy') : [];
  const admin = isAdmin();
  const dis = admin ? '' : 'disabled';
  return {
    crumb: 'Settings / Trust Center',
    html: `${head}
      <div class="card-head"><div><h2>Trust Center</h2><p>Manage candidate information, consent, retention and erasure requests.</p></div>
        <a class="btn btn-sm" href="#/organization">View published settings →</a></div>
      <div class="card">
        <form id="compForm">
          ${trustFields(c)}
          <div class="privacy-periods">
            ${[['recordingDays','Recordings'],['transcriptDays','Transcripts & boards'],['resumeDays','Résumés & uploads']].map(([key,label])=>`<div class="field"><label for="${key}">${label} (days)</label><input class="input" id="${key}" name="${key}" type="number" min="7" max="3650" step="1" value="${c[key]}" required ${dis}></div>`).join('')}
          </div>
          <div class="card-head org-divider"><div><h2>Interview consent</h2><p>Recording and transcription always require consent. Unchecked options let candidates decline that choice and still join.</p></div></div>
          <label class="check-row"><input type="checkbox" name="requireDpdpConsent" ${c.requireDpdpConsent ? 'checked' : ''} ${dis}><span><b>Require DPDP data-processing consent</b> before a candidate can join.</span></label>
          <label class="check-row"><input type="checkbox" name="requireAntiSpoof" ${c.requireAntiSpoof ? 'checked' : ''} ${dis}><span><b>Require consent for camera motion checks</b>. The local check cannot verify identity.</span></label>
          <details class="org-defaults"><summary>Interview defaults</summary>
          <div class="field"><label for="org-zone">Default time zone</label><input name="timezone" id="org-zone" class="input" value="${esc(c.timezone)}" required ${dis}></div>
          <label class="check-row"><input type="checkbox" name="autoSlotSelection" ${c.autoSlotSelection ? 'checked' : ''} ${dis}><span><b>Auto-assign interviewers</b> for human interviews. Match eligible team members by round, weekly hours, existing interviews and connected calendars. When off, recruiters select a specific interviewer.</span></label>
          <div class="field"><label>AI interviewer voice</label><select name="voiceProfileId" class="input" ${dis}><option value="">Platform default</option>${c.voices.map((v) => `<option value="${esc(v.id)}" ${v.id === c.voiceProfileId ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}</select></div>
          </details>
          ${admin ? '<button type="submit" class="btn btn-primary">Save Trust Center settings</button>' : ''}
        </form>
      </div>
      ${admin ? reviewPanel(requests) : ''}
      <div class="metrics trust-metrics">
        <div class="metric static"><span>Consents granted (30 days)</span><strong>${c.consentLast30Days.granted}</strong><small>Ledger entries</small></div>
        <div class="metric static"><span>Consents declined (30 days)</span><strong>${c.consentLast30Days.declined}</strong><small>Recorded choices, including optional checks</small></div>
        <div class="metric static"><span>Media provider</span><strong style="font-size:1.1rem">${esc(c.mediaProvider === 'videosdk' ? 'VideoSDK' : c.mediaProvider)}</strong><small>${session.features.videosdk ? 'Configured' : 'Local dev room (no keys)'}</small></div>
      </div>
      <div class="card">
        <div class="card-head"><div><h2>Audit Trail (${h.rows.length >= 200 ? '200+' : h.rows.length})</h2><p>Every action is recorded with who, when, and from where (web, Copilot, ATS API or automation).</p></div><a class="btn" href="#/history">Open Activity History</a></div>
        ${h.rows.slice(0, 8).map((a) => `<div class="list-item"><div><b>${esc(a.module)}</b> · ${esc(a.detail)}<span class="sub">${esc(a.actor)} · ${esc(fmtWhen(a.at))}</span></div></div>`).join('') || '<p class="sub">No activity yet.</p>'}
      </div>`,
    mount(root) {
      if (!admin) return;
      mountReviews(root,requests);
      bindForm($('#compForm', root), async (d, form) => {
        if (['recordingDays','resumeDays','transcriptDays'].some(k=>Number(d[k])<c[k]) &&
          !await confirmModal('Shorten retention?', 'Older records may expire immediately and be deleted during the next cleanup. This cannot be undone.', {confirmLabel:'Shorten retention',danger:true})) return;
        await patch('/settings/compliance', {
          revision:c.revision,privacyNotice:d.privacyNotice,privacyUrl:d.privacyUrl,privacyEmail:d.privacyEmail,
          recordingDays:Number(d.recordingDays), transcriptDays:Number(d.transcriptDays), resumeDays:Number(d.resumeDays), timezone: d.timezone, voiceProfileId: d.voiceProfileId || null,
          requireDpdpConsent: form.requireDpdpConsent.checked, requireAntiSpoof: form.requireAntiSpoof.checked, autoSlotSelection: form.autoSlotSelection.checked
        });
        if (session.me.tenant) session.me.tenant.timezone=d.timezone;
        toast('Trust Center settings saved');
        refresh();
      });
    }
  };
}

async function billingTab(head) {
  const b = await api('/billing');
  return {
    crumb: 'Settings / Billing',
    html: `${head}
      <div class="card">
        <div class="card-head"><div><h2>Plans & Credits (INR)</h2><p>Review balances, checkout history and invoice summaries.</p></div><span class="badge b-blue">INR Billing</span></div>
      <div class="metrics" style="margin-bottom:0">
        <div class="metric static"><span>Active Plan</span><strong>${esc(b.plan?.name || '—')}</strong><small>${b.plan ? `${inr(b.plan.priceInr)}/mo + GST · ${esc(b.plan.status)}` : 'No subscription'}</small></div>
        <div class="metric static"><span>Credits Remaining</span><strong>${b.credits.balance}</strong><small>${b.plan?.includedCredits ?? '—'} included per month</small></div>
        <div class="metric static"><span>Used This Period</span><strong>${b.credits.usedThisPeriod}</strong><small>${Object.entries(b.credits.byType || {}).map(([k, v]) => `${k.replace('_', ' ')} ${v}`).join(' · ') || '—'}</small></div>
        <div class="metric static"><span>Period ends</span><strong style="font-size:1.1rem">${esc(b.plan?.periodEnd ? fmtDateTime(b.plan.periodEnd, { time: false }) : '—')}</strong><small>${b.razorpay ? 'Razorpay test mode' : b.mode==='demo' ? 'Local simulation' : 'Contact support for changes'}</small></div>
      </div>
      </div>
      ${checkoutPanel(b)}
      <div class="grid-2 billing-history">
        <div class="card">
          <div class="card-head"><div><h2>Invoice summaries</h2><p>Latest 12 records. Test entries are marked.</p></div></div>
          <div class="table-wrap"><table><thead><tr><th>Invoice</th><th>After discount</th><th>GST</th><th>Total</th><th>Status</th></tr></thead>
          <tbody>${b.invoices.map((i) => `<tr><td><a class="btn btn-sm" href="/api/billing/invoices/${esc(i.id)}" title="${esc(i.number)}" download>${esc(i.mode?'Test · '+i.number.slice(-8):i.number)} ↓</a><span class="sub">${esc(fmtDateTime(i.issuedAt, { time: false }))}</span></td><td>${amount(i.subtotal - i.discount)}</td><td>${amount(i.gst)}</td><td><b>${amount(i.total)}</b></td><td>${statusBadge(i.status)}</td></tr>`).join('') || '<tr><td colspan="5">No invoices yet.</td></tr>'}</tbody></table></div>
        </div>
        <div class="card">
          <div class="card-head"><div><h2>Credit Ledger</h2></div></div>
          ${b.ledger.map((l) => `<div class="list-item" style="flex-wrap:nowrap"><div style="flex:1;min-width:0"><b>${esc(l.reason)}</b><span class="sub">${esc(fmtDateTime(l.at))} · ${esc(l.type.replace('_', ' '))}</span></div><span class="badge ${l.delta < 0 ? 'b-amber' : 'b-green'}">${l.delta > 0 ? '+' : ''}${l.delta}</span></div>`).join('') || '<p class="sub">No ledger entries.</p>'}
        </div>
      </div>
      ${b.mode==='disabled' ? `<div class="card">
        <div class="card-head"><div><h2>Available Plans</h2></div></div>
        <div class="table-wrap"><table><thead><tr><th>Plan</th><th>Price</th><th>Interview credits</th></tr></thead>
        <tbody>${b.plans.map((p) => `<tr><td><b>${esc(p.name)}</b>${p.code === b.plan?.code ? ' <span class="badge b-blue">Current</span>' : ''}</td><td>${inr(p.priceInr)}/mo</td><td>${p.credits}</td></tr>`).join('')}</tbody></table></div>
      </div>` : ''}`,
    mount(root) { mountCheckout(root,b); }
  };
}

/* ================================================================== alerts & comms */
export async function alerts({ params, query }) {
  const hiring = isHiring();
  const tab = hiring ? (query.get('tab') || params[0] || 'inbox') : 'inbox';
  const head = `
    <div class="page-head">
      <div><h1>${hiring ? 'Alerts & Multi-Channel Notifications' : 'Alerts'}</h1><p>${hiring ? 'Manage email, SMS, WhatsApp, automated calls and in-app alerts.' : 'Interview assignments, reminders and feedback requests.'}</p></div>
    </div>
    ${hiring ? tabs('#/alerts', [['inbox', 'Inbox'], ['rules', 'Notification Rules'], ...(session.features.smsAssistant?[['sms','SMS replies']]:[]), ['log', 'Delivery Log']], tab) : ''}`;
  const sendBtn = (label) => (hiring ? `<button type="button" class="btn btn-sm btn-primary" id="sendComms">${label}</button>` : '');
  let body = '';
  if (tab === 'sms' && session.features.smsAssistant) {
    body = await smsPanel();
  } else if (tab === 'rules') {
    const rules = await api('/notifications/rules');
    const reminder = rules.find(r=>r.triggerCode==='reminder_1h' && typeof r.ivr==='boolean');
    const ruleSwitch = (key,label,hint) => `<div class="list-item">
      <div style="flex:1;min-width:190px"><b>${label}</b><span class="sub">${hint}</span></div>
      <button type="button" role="switch" aria-checked="${reminder[key]}" aria-label="${label}"
        class="switch-pill ${reminder[key]?'on':''}" data-rule="${esc(reminder.id)}" data-ch="${key}"
        data-on="${reminder[key]?1:0}" ${isAdmin()?'':'disabled'}>${reminder[key]?'ON':'OFF'}</button></div>`;
    body = assistantRule(reminder,ruleSwitch) + (reminder ? `<section class="card">
      <div class="card-head"><div><h2>Automated reminder calls</h2><p>Only candidates who allow calls in My Profile are eligible.</p></div>
        <span class="badge ${session.features.ivr?'b-green':'b-amber'}">${session.features.ivr?'Twilio Voice':session.features.devLogin?'Simulation only':'Voice unavailable'}</span></div>
      ${ruleSwitch('ivr','Call one hour before interviews','Candidates can confirm attendance or request a callback. Callback requests always go to the recruiter queue.')}
      ${ruleSwitch('escalate','Follow up on unconfirmed calls','When calls are on, alert the hiring team and create a recruiter task for missed, failed or unanswered calls.')}
    </section>` : '') + `<div class="card">
      <div class="card-head"><div><h2>Multi-Channel Notification Rules</h2><p>Toggle Email (AWS SES), SMS & WhatsApp (Twilio), and In-App alerts per hiring event.${isAdmin() ? '' : ' Only organization admins can change these.'}</p></div>${sendBtn('+ Send Manual Alert')}</div>
      <div class="table-wrap"><table><thead><tr><th>Hiring Trigger</th><th>Email (AWS SES)</th><th>SMS (Twilio)</th><th>WhatsApp (Twilio)</th><th>In-App</th></tr></thead>
      <tbody>${rules.map((r) => `<tr><td><b>${esc(r.trigger)}</b></td>${['email', 'sms', 'whatsapp', 'inApp'].map((ch) => `<td><button type="button" class="switch-pill ${r[ch] ? 'on' : ''}" data-rule="${esc(r.id)}" data-ch="${ch}" data-on="${r[ch] ? 1 : 0}" ${isAdmin() ? '' : 'disabled'}>${r[ch] ? 'ON' : 'OFF'}</button></td>`).join('')}</tr>`).join('')}</tbody></table></div>
    </div>`;
  } else if (tab === 'log') {
    const log = await api('/notifications/deliveries');
    body = `<div class="card">
      <div class="card-head"><div><h2>Delivery Log (${log.length})</h2><p>Invitations, verification codes, reminders and call responses.</p></div>${sendBtn('+ Send Message')}</div>
      <div class="table-wrap"><table><thead><tr><th>Recipient</th><th>Channel</th><th>Message / Event</th><th>Provider</th><th>Time</th><th>Status</th></tr></thead>
      <tbody>${log.map((l) => `<tr><td><b>${esc(l.to)}</b></td><td><span class="badge ${l.channelCode === 'email' ? 'b-blue' : l.channelCode === 'whatsapp' ? 'b-green' : 'b-amber'}">${esc(l.channel)}</span></td><td>${esc(l.event)}${l.trigger !== l.event ? `<span class="sub">${esc(l.trigger)}</span>` : ''}</td><td><span class="sub">${esc(l.provider)}</span></td><td style="white-space:nowrap" title="${esc(l.atLabel)}">${esc(fmtWhen(l.at))}</td><td>${statusBadge(l.simulate ? 'Simulated' : l.status)}
        ${l.callOutcome ? `<span class="sub">${esc(l.callOutcome.replaceAll('_',' '))}</span>` : ''}
        ${l.simulate ? `<div class="btn-row">${[['confirmed','Confirm'],['callback','Request callback'],['no_answer','No answer']].map(([value,label])=>
          `<button type="button" class="btn btn-sm" data-simulate="${esc(l.id)}" data-outcome="${value}">${label}</button>`).join('')}</div>` : ''}
        ${l.error ? `<span class="sub" style="color:var(--danger)">${esc(l.error)}</span>` : ''}</td></tr>`).join('') || '<tr><td colspan="6">No messages yet.</td></tr>'}</tbody></table></div>
      ${session.features.email && session.features.sms ? '' : `<p class="sub" style="margin-top:10px">${session.features.email ? '' : 'Email is not configured: messages go to the dev outbox (logged, not delivered). '}${session.features.sms ? '' : 'SMS/WhatsApp need Twilio credentials.'}</p>`}
    </div>`;
  } else {
    const a = await api('/alerts');
    body = `<div class="card">
      <div class="card-head"><div><h2>Live Alerts & Notifications (${a.unread} unread)</h2><p>Operational alerts across scheduling conflicts, OTP verification, anti-spoofing, and queue handoffs.</p></div>
        <div class="btn-row"><button type="button" class="btn btn-sm" id="readAll" ${a.unread ? '' : 'disabled'}>Mark All Read</button>${sendBtn('+ Send Email / SMS / WhatsApp')}</div></div>
      ${a.alerts.map((x) => `<div class="list-item ${x.read ? 'is-read' : 'is-unread'}">
        <div style="flex:1;min-width:220px">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <span class="badge ${x.severity === 'Critical' ? 'b-red' : x.severity === 'Warning' ? 'b-amber' : 'b-blue'}">${esc(x.severity)}</span>
            <b>${esc(x.title)}</b><span class="badge b-gray">${esc(x.channel)}</span>
          </div>
          <span class="sub" style="margin-top:3px">${esc(x.detail)} · ${esc(fmtWhen(x.at))}</span>
        </div>
        <div class="btn-row">${alertLink(x)}${x.read ? '<span class="sub">Read</span>' : `<button type="button" class="btn btn-sm" data-read="${esc(x.id)}">Mark Read</button>`}</div>
      </div>`).join('') || '<p class="sub">No alerts yet.</p>'}
    </div>`;
  }
  return {
    crumb: 'Alerts & Comms',
    html: head + body,
    mount(root) {
      if (tab==='sms') mountSms(root);
      $$('[data-simulate]',root).forEach(b=>b.addEventListener('click',()=>busy(b,async()=>{
        await post('/notifications/deliveries/'+b.dataset.simulate+'/simulate',{outcome:b.dataset.outcome});
        refresh();
      })));
      $('#sendComms', root)?.addEventListener('click', () => openSendCommsModal());
      $('#readAll', root)?.addEventListener('click', (e) => busy(e.currentTarget, async () => { await post('/alerts/read', {}); refresh(); }));
      $$('[data-read]', root).forEach((b) => b.addEventListener('click', () => busy(b, async () => { await post('/alerts/read', { id: b.dataset.read }); refresh(); })));
      $$('[data-rule]', root).forEach((b) => b.addEventListener('click', () => busy(b, async () => {
        await patch(`/notifications/rules/${b.dataset.rule}`, { channel: b.dataset.ch, enabled: b.dataset.on !== '1' });
        refresh();
      })));
    }
  };
}

function alertLink(x) {
  const id = esc(x.entityId || '');
  if (!id) return '';
  if (x.entityType === 'report') return `<a class="btn btn-sm" href="#/reports/${id}">Open</a>`;
  if (x.entityType === 'interview') return `<a class="btn btn-sm" href="#/${isHiring() ? 'interviews' : 'room/' + id}">Open</a>`;
  if (x.entityType === 'work_queue') return '<a class="btn btn-sm" href="#/queue">Open</a>';
  if (x.entityType === 'candidate' && isHiring()) return `<a class="btn btn-sm" href="#/candidates/${id}">Open</a>`;
  if (x.entityType === 'job' && isHiring()) return `<a class="btn btn-sm" href="#/jobs/${id}">Open</a>`;
  return '';
}

/* ================================================================== activity history */
export async function history({ query }) {
  const user = query.get('user') || '';
  const module = query.get('module') || '';
  const qs = new URLSearchParams({ ...(user ? { user } : {}), ...(module ? { module } : {}) });
  const h = await api(`/history?${qs}`);
  const row = (a) => `<tr>
    <td style="white-space:nowrap" title="${esc(a.atLabel)}">${esc(fmtWhen(a.at))}</td>
    <td><b>${esc(a.actor)}</b></td>
    <td><span class="badge b-gray">${esc(a.actorRole || 'Member')}</span></td>
    <td><span class="badge b-blue">${esc(a.module)}</span>${a.source && !['web', 'ui'].includes(a.source) ? `<span class="sub">${esc(a.source.replace(/_/g, ' '))}</span>` : ''}</td>
    <td>${esc(a.detail)}</td></tr>`;
  let rows = h.rows;
  return {
    crumb: 'Activity History',
    html: `
      <div class="page-head">
        <div><h1>Activity History · Who Did What</h1><p>Immutable tenant audit log tracking every user action across jobs, candidates, rooms, queue, and alerts.</p></div>
        <a class="btn" href="/api/history.csv?${esc(qs.toString())}" download>Export Audit CSV</a>
      </div>
      <div class="search-bar">
        <label class="inline-label">User: <select id="histUser" class="input"><option value="">All</option>${h.users.map((u) => `<option ${u === user ? 'selected' : ''}>${esc(u)}</option>`).join('')}</select></label>
        <label class="inline-label">Module: <select id="histMod" class="input"><option value="">All</option>${h.modules.map((m) => `<option ${m === module ? 'selected' : ''}>${esc(m)}</option>`).join('')}</select></label>
      </div>
      <div class="card">
        <div class="table-wrap"><table>
          <thead><tr><th>Timestamp</th><th>User</th><th>Role</th><th>Module</th><th>Action Performed</th></tr></thead>
          <tbody id="histRows">${rows.map(row).join('') || '<tr><td colspan="5">No matching activity records.</td></tr>'}</tbody>
        </table></div>
        ${rows.length >= 200 ? '<div style="text-align:center;margin-top:12px"><button type="button" class="btn btn-sm" id="olderBtn">Load older</button></div>' : ''}
      </div>`,
    mount(root) {
      const apply = () => {
        const p = new URLSearchParams();
        if ($('#histUser', root).value) p.set('user', $('#histUser', root).value);
        if ($('#histMod', root).value) p.set('module', $('#histMod', root).value);
        go(`#/history${p.toString() ? `?${p}` : ''}`);
      };
      $('#histUser', root).addEventListener('change', apply);
      $('#histMod', root).addEventListener('change', apply);
      $('#olderBtn', root)?.addEventListener('click', (e) => { const btn = e.currentTarget; busy(btn, async () => {
        const more = await api(`/history?${new URLSearchParams({ ...Object.fromEntries(qs), before: rows[rows.length - 1].at })}`);
        rows = rows.concat(more.rows);
        $('#histRows', root).insertAdjacentHTML('beforeend', more.rows.map(row).join(''));
        if (more.rows.length < 200) btn.remove();
      }); });
    }
  };
}

/* ================================================================== availability */
export async function availability({ query }) {
  const a = await api('/availability');
  const applicant = session.me.role === 'expert_applicant';
  const calMsg = query.get('calendar') === 'connected' ? 'Google Calendar connected.' : query.get('calendar_error') ? `Calendar connection failed: ${query.get('calendar_error')}` : '';
  return {
    crumb: 'Availability',
    html: `
      <div class="page-head">
        <div><h1>Weekly Availability</h1><p>${applicant ? 'Set your regular interview times' : 'Manage interview slots and calendar sync'} (${esc(a.windows[0]?.tz || tzLabel())}).</p></div>
        <button type="button" class="btn btn-primary" id="addSlot">+ Add Window</button>
      </div>
      ${calMsg ? `<div class="card notice">${esc(calMsg)}</div>` : ''}
      <div class="grid-2">
        <div class="card">
          <div class="card-head"><h2>Active Interview Windows</h2></div>
          ${a.windows.map((w) => `<div class="list-item"><div><b>${esc(w.day)}</b><span class="sub">${esc(w.start)} – ${esc(w.end)} ${esc(w.tz)}</span></div><button type="button" class="btn btn-sm btn-danger" data-rem="${esc(w.id)}">Remove</button></div>`).join('') || '<p class="sub">No availability windows set.</p>'}
        </div>
        <div class="card">
          ${applicant ? '<h2>Application availability</h2><p class="sub" style="margin:12px 0">Add a weekly window, then return to your application to complete the availability step.</p><a class="btn" href="#/expert">Return to application</a>' : `<div class="card-head"><h2>Google Calendar</h2>
            ${a.calendar.expired || a.calendar.lastCheckOk===false ? '<span class="badge b-amber">Needs attention</span>' : a.calendar.connected ? '<span class="badge b-green">Connected</span>' : '<span class="badge b-gray">Disconnected</span>'}</div>
            <p class="sub">We check busy times on your primary calendar when someone searches or books. Event titles and attendees stay private. Confirmed interviews arrive as calendar invitations.</p>
            ${a.calendar.account?`<p class="sub" style="margin-top:10px">${esc(a.calendar.account)} · ${a.calendar.checkedAt?'Last check '+esc(fmtDateTime(a.calendar.checkedAt)):'No checks yet'}</p>`:''}
            ${a.calendar.expired || a.calendar.lastCheckOk===false?'<p class="sub">Bookings are paused for this calendar. Try checking again or reconnect.</p>':''}
            <div class="btn-row" style="margin-top:14px">
              ${a.calendar.connected?'<button type="button" class="btn btn-primary" id="syncCal">Check next 7 days</button>':''}
              ${a.calendarAvailable?`<a class="btn" href="/api/calendar/google/start">${a.calendar.account?'Reconnect':'Connect Google Calendar'}</a>`:'<p class="sub">Google Calendar is unavailable on this server. Unconnected accounts use weekly hours and interview bookings.</p>'}
              ${a.calendar.connected||a.calendar.expired?'<button type="button" class="btn" id="disconnectCal">Disconnect</button>':''}
            </div>` }
        </div>
      </div>`,
    mount(root) {
      $('#addSlot', root).addEventListener('click', () => {
        const box = openModal('Add Availability Window', `
          <form id="slotForm">
            <div class="field"><label>Day</label><select name="day" class="input">${DAYS.map((d, i) => `<option value="${i}" ${i === 1 ? 'selected' : ''}>${d}</option>`).join('')}</select></div>
            <div class="field-row">
              <div class="field"><label>Start</label><input name="start" type="time" class="input" value="10:00" required></div>
              <div class="field"><label>End</label><input name="end" type="time" class="input" value="13:00" required></div>
            </div>
            <button type="submit" class="btn btn-primary" style="width:100%">Add Window</button>
          </form>`);
        bindForm($('#slotForm', box), async (d) => { await post('/availability', { day: Number(d.day), start: d.start, end: d.end }); closeModal(); toast('Window added'); refresh(); });
      });
      $$('[data-rem]', root).forEach((b) => b.addEventListener('click', () => busy(b, async () => { await del(`/availability/${b.dataset.rem}`); toast('Window removed'); refresh(); })));
      $('#syncCal',root)?.addEventListener('click',e=>busy(e.currentTarget,async()=>{
        const r=await post('/calendar/sync');
        if (r.state==='checked') toast('Google Calendar checked for the next seven days.');
        else toast('Calendar unavailable. Retry or reconnect.','error');
        refresh();
      }));
      $('#disconnectCal', root)?.addEventListener('click', (e) => busy(e.currentTarget, async () => { await post('/calendar/disconnect', {}); toast('Calendar disconnected'); refresh(); }));
    }
  };
}

/* ================================================================== expert onboarding & earnings */
export async function expert() {
  let release;
  const o = await api('/expert/onboarding');
  const closed = ['Rejected','Suspended'].includes(o.approval);
  const cur = o.step; // number of completed steps; index of the next step
  const form = () => {
    if (closed) return '';
    if (cur === 1) return `<form id="stepForm">
        <div class="field"><label>Professional headline</label><input name="headline" class="input" required minlength="3" value="${esc(o.profile.headline || '')}" placeholder="e.g. Staff Engineer · Distributed Systems"></div>
        <div class="field-row">
          <div class="field"><label>Years of experience</label><input name="years" type="number" min="0" max="60" class="input" value="${esc(o.profile.years ?? '')}"></div>
          <div class="field"><label>Skills (comma separated)</label><input name="skills" class="input" value="${esc((o.profile.skills || []).join(', '))}"></div>
        </div>
        <button type="submit" class="btn btn-primary">Save & Continue</button></form>`;
    if (cur === 2) return `<form id="stepForm">
        <div class="field-row">
          <div class="field"><label>Document type</label><select name="docType" class="input"><option value="pan">PAN card</option><option value="aadhaar_masked">Aadhaar (masked)</option><option value="passport">Passport</option><option value="bank_proof">Bank proof</option></select></div>
          <div class="field"><label>Upload (PDF, PNG or JPEG, max 5 MB)</label><input type="file" id="kycFile" accept="application/pdf,image/png,image/jpeg" class="input"></div>
        </div>
        <div class="field-row">
          <div class="field"><label>PAN</label><input name="pan" class="input" pattern="[A-Za-z]{5}[0-9]{4}[A-Za-z]" ${o.profile.hasPan ? 'placeholder="Saved — enter to replace"' : 'placeholder="ABCDE1234F" required'}></div>
          <div class="field"><label>IFSC</label><input name="ifsc" class="input" placeholder="HDFC0001234" value="${esc(o.profile.ifsc || '')}" required></div>
        </div>
        <div class="field"><label>Bank account number</label><input name="bankAccount" class="input" inputmode="numeric" ${o.profile.hasBank ? 'placeholder="Saved — enter to replace"' : 'required'}></div>
        <p class="sub" style="margin-bottom:10px">PAN and bank details are encrypted at rest (AES-256-GCM) and only used for payouts and TDS.</p>
        <button type="submit" class="btn btn-primary">Submit KYC</button></form>`;
    if (cur === 3) return `<p class="sub">You have ${plural(o.availabilityWindows, 'weekly window')} set${o.availabilityWindows ? '' : ' — add at least one first'}. <a href="#/availability">Manage availability</a></p>`;
    if (cur === 4) return introduction;
    return '';
  };
  // The final step uses the recording panel.
  const action = (i) => {
    if (i < cur) return '<span class="badge b-green">Done</span>';
    if (closed || i > cur) return '<span class="badge b-gray">Pending</span>';
    if (cur === 3) return `<button type="button" class="btn btn-sm btn-primary" id="stepBtn" ${o.availabilityWindows ? '' : 'disabled'}>Complete Step</button>`;
    if (cur === 4) return '<span class="badge b-blue">Introduction required</span>';
    return '<span class="badge b-blue">Current</span>';
  };
  return {
    crumb: 'Onboarding & KYC',
    unmount() { release?.(); },
    html: `
      ${session.features.devLogin ? '<div class="card notice">Local preview. Use fictional details and test documents only.</div>' : ''}
      <div class="page-head"><div><h1>External Expert Onboarding & KYC</h1><p>Complete your profile, KYC, weekly availability, and recorded verification to join the panel.</p></div>${statusBadge(o.approval)}</div>
      ${closed ? '<div class="card notice">This application is closed. Contact the platform team for assistance.</div>' :
        cur === 2 && o.kyc.some(k => k.status === 'Rejected') ? '<div class="card notice">Your document was rejected. Upload a replacement to continue.</div>' :
        cur === 5 ? '<div class="card notice">' + (o.approval === 'Approved' ? 'Your application is approved. Sign in after an organization invites you to access assignments.' : 'Your application is under review. Sign in again to check its status.') + '</div>' : ''}
      <div class="card">
        <div class="card-head"><h2>Progress: ${Math.min(cur, o.steps.length)} of ${o.steps.length} complete</h2></div>
        ${o.steps.map((s, i) => `<div class="list-item" style="display:block">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:10px">
            <div><b>Step ${i + 1}: ${esc(s)}</b><span class="sub">${i < cur ? 'Completed' : i === cur ? 'Ready to complete' : 'Upcoming'}</span></div>
            ${action(i)}
          </div>
          ${i === cur && form() ? `<div style="margin-top:${cur >= 3 ? 6 : 12}px">${form()}</div>` : ''}
        </div>`).join('')}
      </div>
      ${o.kyc.length ? `<div class="card"><div class="card-head"><h2>KYC Documents</h2></div>${o.kyc.map((k) => `<div class="list-item"><div><b>${esc(k.type.replace('_', ' ').toUpperCase())}</b><span class="sub">${esc(fmtDateTime(k.at))}</span></div>${statusBadge(k.status)}</div>`).join('')}</div>` : ''}`,
    mount(root) {
      if (cur === 4 && !closed) release = mountIntroduction(root);
      const submit = async (body) => { await post('/expert/onboarding/step', body); toast('Step completed'); refresh(); };
      const f = $('#stepForm', root);
      if (f) bindForm(f, async (d) => {
        if (cur === 1) return submit({ headline: d.headline, years: d.years ? Number(d.years) : undefined, skills: d.skills ? d.skills.split(',').map((s) => s.trim()).filter(Boolean) : undefined });
        const body = {};
        if (d.pan) body.pan = d.pan.trim().toUpperCase();
        if (d.ifsc) body.ifsc = d.ifsc.trim().toUpperCase();
        if (d.bankAccount) body.bankAccount = d.bankAccount.trim();
        const file = $('#kycFile', root).files[0];
        if (file) {
          if (file.size > 5 * 1024 * 1024) throw new Error('KYC files must be 5 MB or smaller.');
          body.document = { type: d.docType, dataUrl: await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(file); }) };
        }
        return submit(body);
      });
      $('#stepBtn', root)?.addEventListener('click', (e) => busy(e.currentTarget, () => submit({})));
    }
  };
}

export async function earnings() {
  const e = await api('/expert/earnings');
  return {
    crumb: 'Earnings',
    html: `
      <div class="page-head"><div><h1>Expert Earnings & Payouts (INR)</h1><p>Track completed interview payouts and downloadable invoices in INR.</p></div></div>
      <div class="metrics" style="grid-template-columns:repeat(2,minmax(0,1fr))">
        <div class="metric static"><span>Paid This Month</span><strong>${inr(e.paidThisMonth.amount)}</strong><small>${plural(e.paidThisMonth.count, 'completed interview')}</small></div>
        <div class="metric static"><span>Processing</span><strong>${inr(e.processing.amount)}</strong><small>${plural(e.processing.count, 'interview')} pending payout</small></div>
      </div>
      <div class="card">
        <div class="card-head"><h2>Recent Payouts</h2><span class="sub">${inr(e.rateInr)} per interview · 10% TDS deducted</span></div>
        ${e.payouts.map((p) => `<div class="list-item">
          <div><b>${esc(p.invoice)} · ${esc(p.title)}</b><span class="sub">${esc(fmtDateTime(p.date, { time: false }))} · Net ${inr(p.net)} after ${inr(p.tds)} TDS</span></div>
          <div class="btn-row">
            <span class="badge ${p.status === 'Paid' ? 'b-green' : p.status === 'Failed' ? 'b-red' : 'b-amber'}">${inr(p.amount)} · ${esc(p.status)}${p.demoReference?' (simulated)':''}</span>
            <a class="btn btn-sm" href="/api/expert/earnings/${encodeURIComponent(p.invoice)}/invoice.txt" download>Invoice</a>
          </div>
        </div>`).join('') || '<p class="sub">No payouts yet.</p>'}
      </div>`
  };
}

/* ================================================================== platform console */
export async function platformOrgs({ query }) {
  const orgs = await api('/platform/orgs');
  return {
    crumb: 'Organizations',
    html: `
      <div class="page-head"><div><h1>Customer Organizations</h1><p>Provision isolated multi-tenant workspaces in India (ap-south-1). Each gets its own admin, settings, notification rules and credit ledger.</p></div><button type="button" class="btn btn-primary" id="addOrg">+ Provision Tenant</button></div>
      <div class="card"><div class="table-wrap"><table>
        <thead><tr><th>Organization</th><th>Region</th><th>Plan</th><th>Usage</th><th>Status</th></tr></thead>
        <tbody>${orgs.map((o) => `<tr><td><b>${esc(o.name)}</b></td><td>${esc(o.region)}</td><td>${esc(o.plan || '—')}</td><td>${plural(o.monthInterviews, 'interview')}<span class="sub">this month · ${o.interviewsUsed} / ${o.quota ?? '—'} credits used</span></td>
          <td><select class="input input-sm" data-org="${esc(o.id)}">${['active', 'suspended', 'offboarding', 'archived'].map((s) => `<option value="${s}" ${s === String(o.status).toLowerCase() ? 'selected' : ''}>${s[0].toUpperCase() + s.slice(1)}</option>`).join('')}</select></td></tr>`).join('')}</tbody>
      </table></div></div>`,
    async mount(root) {
      const open = async () => {
        const plans = await api('/platform/plans').catch(fail);
        if (!plans) return;
        const box = openModal('Provision Tenant', `
          <form id="orgForm">
            <div class="field-row">
              <div class="field"><label>Organization name</label><input name="name" class="input" required minlength="2"></div>
              <div class="field"><label>Industry</label><input name="industry" class="input"></div>
            </div>
            <div class="field-row">
              <div class="field"><label>Billing email</label><input name="billingEmail" type="email" class="input"></div>
              <div class="field"><label>GSTIN (optional)</label><input name="gstin" class="input" placeholder="27ABCDE1234F1Z5"></div>
            </div>
            <div class="field-row">
              <div class="field"><label>Plan</label><select name="plan" class="input">${plans.plans.filter((p) => p.active).map((p) => `<option value="${esc(p.code)}">${esc(p.name)} · ${inr(p.priceInr)} · ${p.credits} credits</option>`).join('')}</select></div>
              <div class="field"><label>Monthly interview quota (optional)</label><input name="monthlyQuota" type="number" min="1" class="input"></div>
            </div>
            <div class="field-row">
              <div class="field"><label>First admin — name</label><input name="adminName" class="input" required minlength="2"></div>
              <div class="field"><label>First admin — email</label><input name="adminEmail" type="email" class="input" required></div>
            </div>
            <button type="submit" class="btn btn-primary" style="width:100%">Provision</button>
          </form>`, { wide: true });
        bindForm($('#orgForm', box), async (d) => {
          const body = Object.fromEntries(Object.entries(d).filter(([, v]) => v !== ''));
          if (body.monthlyQuota) body.monthlyQuota = Number(body.monthlyQuota);
          await post('/platform/orgs', body);
          closeModal();
          toast(`${d.name} provisioned. ${d.adminEmail} can sign in with an email code.`);
          go('#/platform/orgs');
        });
      };
      $('#addOrg', root).addEventListener('click', open);
      if (query.get('new')) open();
      $$('[data-org]', root).forEach((s) => s.addEventListener('change', async () => {
        if (s.value !== 'active' && !(await confirmModal('Change tenant status?', `Members of this organization lose access while it is ${s.value}.`, { confirmLabel: 'Change status', danger: true }))) return refresh();
        try { await post(`/platform/orgs/${s.dataset.org}/status`, { status: s.value }); toast('Status updated'); } catch (err) { fail(err); refresh(); }
      }));
    }
  };
}

export async function platformPlans() {
  const [p,payouts] = await Promise.all([api('/platform/plans'),api('/platform/payouts')]);
  return {
    crumb: 'Plans & Billing',
    html: `
      <div class="page-head"><div><h1>Plans & Billing (INR)</h1><p>Subscription plans, coupons and expert payouts. Revenue excludes sandbox checkouts.</p></div></div>
      <div class="card">
        <div class="card-head"><div><h2>Plans & Credits (INR)</h2><p>Monthly plans, interview credits and coupon reservations.</p></div><span class="badge b-blue">INR Billing</span></div>
        <div class="metrics" style="grid-template-columns:repeat(3,minmax(0,1fr));margin-bottom:0">
          <div class="metric static"><span>Invoiced This Month</span><strong>${inr(p.revenue.month)}</strong><small>Incl. GST</small></div>
          <div class="metric static"><span>Pending Collection</span><strong>${inr(p.revenue.pending)}</strong><small>Unpaid invoices</small></div>
          <div class="metric static"><span>Currency</span><strong>INR (₹)</strong><small>Sandbox tax estimate 18%</small></div>
        </div>
      </div>
      <div class="card">
        <div class="card-head"><div><h2>Plans</h2><p>Only active plans marked public show their name, monthly price and credits on the <a href="/interviews/#pricing">public site</a>.</p></div></div>
        <div class="table-wrap"><table><thead><tr><th>Plan</th><th>Monthly price (₹)</th><th>Included credits</th><th>Tenants</th><th>Active</th><th>Public</th><th></th></tr></thead>
        <tbody>${p.plans.map((x) => `<tr data-plan="${esc(x.id)}">
          <td><b>${esc(x.name)}</b><span class="sub">${esc(x.code)} · ${Object.entries(x.features || {}).filter(([, v]) => v).map(([k, v]) => (v === true ? k.replace('_', ' ') : `${k.replace('_', ' ')} ${v}`)).join(', ')}</span></td>
          <td><input class="input input-sm" type="number" min="0" name="priceInr" value="${x.priceInr}" style="width:110px"></td>
          <td><input class="input input-sm" type="number" min="0" name="credits" value="${x.credits}" style="width:90px"></td>
          <td>${x.tenants}</td>
          <td><input type="checkbox" name="active" ${x.active ? 'checked' : ''}></td>
          <td><input type="checkbox" name="published" aria-label="Publish ${esc(x.name)} price" ${x.published ? 'checked' : ''}></td>
          <td><button type="button" class="btn btn-sm btn-primary" data-save-plan>Save</button></td></tr>`).join('')}</tbody></table></div>
      </div>
      <div class="card">
        <div class="card-head"><h2>Coupons</h2></div>
        <div class="table-wrap"><table><thead><tr><th>Code</th><th>Discount</th><th>Used</th><th>Valid until</th><th>Status</th></tr></thead>
        <tbody>${p.coupons.map((c) => `<tr><td><code>${esc(c.code)}</code></td><td>${c.type === 'percent' ? `${c.value}%` : inr(c.value)}</td><td>${c.used}${c.max ? ` / ${c.max}` : ''}${c.reserved ? ' · '+c.reserved+' held':''}</td><td>${c.validUntil ? esc(fmtDateTime(c.validUntil, { time: false })) : '—'}</td><td>${c.active ? '<span class="badge b-green">Active</span>' : '<span class="badge b-gray">Inactive</span>'}</td></tr>`).join('') || '<tr><td colspan="5">No coupons.</td></tr>'}</tbody></table></div>
      </div>
      ${payoutPanel(payouts)}`,
    mount(root) {
      mountPayouts(root,payouts);
      $$('[data-save-plan]', root).forEach((b) => b.addEventListener('click', () => busy(b, async () => {
        const tr = b.closest('[data-plan]');
        await patch(`/platform/plans/${tr.dataset.plan}`, { priceInr: Number($('[name=priceInr]', tr).value), credits: Number($('[name=credits]', tr).value), active: $('[name=active]', tr).checked, published: $('[name=published]',tr).checked });
        toast('Plan saved');
      })));
    }
  };
}

export async function platformAi() {
  const voices = await api('/platform/voices');
  const u = await api('/platform/usage');
  const voiceModal = (v) => {
    const box = openModal(v ? 'Edit Voice Profile' : 'Add Voice Profile', `
      <form id="voiceForm">
        <div class="field-row">
          <div class="field"><label>Display name</label><input name="name" class="input" required value="${esc(v?.name || '')}"></div>
          <div class="field"><label>Locale</label><input name="locale" class="input" value="${esc(v?.locale || 'en-IN')}"></div>
        </div>
        <div class="field-row">
          <div class="field"><label>Provider</label><input name="provider" class="input" required value="${esc(v?.provider || 'videosdk-tts')}"></div>
          <div class="field"><label>Provider voice id</label><input name="voiceId" class="input" required value="${esc(v?.voiceId || '')}"></div>
        </div>
        <div class="field"><label>Style notes</label><input name="notes" class="input" maxlength="300" value="${esc(v?.notes || '')}"></div>
        <label class="check-row"><input type="checkbox" name="active" ${!v || v.active ? 'checked' : ''}><span>Active</span></label>
        <button type="submit" class="btn btn-primary" style="width:100%">Save Voice</button>
      </form>`);
    bindForm($('#voiceForm', box), async (d, form) => {
      await post('/platform/voices', { ...(v ? { id: v.id } : {}), name: d.name, locale: d.locale, provider: d.provider, voiceId: d.voiceId, notes: d.notes || undefined, active: form.active.checked });
      closeModal(); toast('Voice saved'); refresh();
    });
  };
  return {
    crumb: 'AI Console',
    html: `
      <div class="page-head"><div><h1>Conversational AI Management Console</h1><p>Manage AI voice profiles, model status, and call usage telemetry.</p></div><button type="button" class="btn btn-primary" id="addVoice">+ Add Voice</button></div>
      <div class="metrics">
        <div class="metric static"><span>AI Engine</span><strong style="font-size:1.05rem">${u.ai.enabled ? 'Claude' : 'Rules fallback'}</strong><small>${u.ai.enabled ? esc(u.ai.model) : 'Set ANTHROPIC_API_KEY to enable'}</small></div>
        <div class="metric static"><span>Media</span><strong style="font-size:1.05rem">${u.videosdk ? 'VideoSDK' : 'Local dev room'}</strong><small>${u.videosdk ? 'Live media relay' : 'Set VIDEOSDK_API_KEY/SECRET'}</small></div>
        <div class="metric static"><span>AI Minutes</span><strong>${u.totals.aiMinutes}</strong><small>${u.totals.completed} completed interviews</small></div>
        <div class="metric static"><span>Usage Cost</span><strong>${inr(u.totals.costInr)}</strong><small>Metered this month</small></div>
      </div>
      <div class="grid-2">
        <div class="card">
          <div class="card-head"><div><h2>Default AI Voice Profile</h2><p>New tenants start with this voice; each tenant can change it in Settings.</p></div></div>
          <div class="field" style="margin-bottom:0"><label for="defaultVoice">Voice Model</label><select id="defaultVoice" class="input">${voices.filter((v) => v.active).map((v) => `<option value="${esc(v.id)}" ${v.platformDefault ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}</select></div>
        </div>
        <div class="card">
          <div class="card-head"><h2>Capacity Estimate</h2></div>
          <p class="sub">${u.capacity.interviews.toLocaleString('en-IN')} interviews/month across active tenant quotas · AI screening ~30 min (${u.capacity.aiSessionMinutes.toLocaleString('en-IN')} session-min) · Human 1:1 ~60 min (${u.capacity.humanParticipantMinutes.toLocaleString('en-IN')} participant-min).</p>
        </div>
      </div>
      <div class="grid-2">
        <div class="card">
          <div class="card-head"><h2>Voice Profiles</h2></div>
          ${voices.map((v) => `<div class="list-item"><div><b>${esc(v.name)}</b><span class="sub">${esc(v.provider)} · ${esc(v.voiceId)} · ${esc(v.locale)}${v.notes ? ` · ${esc(v.notes)}` : ''} · ${plural(v.tenants, 'tenant')}</span></div><div class="btn-row">${v.platformDefault ? '<span class="badge b-blue">Default</span>' : ''}${v.active ? '<span class="badge b-green">Active</span>' : '<span class="badge b-gray">Off</span>'}<button type="button" class="btn btn-sm" data-voice="${esc(v.id)}">Edit</button></div></div>`).join('')}
        </div>
        <div class="card">
          <div class="card-head"><h2>Usage by Tenant</h2></div>
          <div class="table-wrap"><table><thead><tr><th>Organization</th><th>Category</th><th>Quantity</th><th>Cost</th></tr></thead>
          <tbody>${u.rows.map((r) => `<tr><td>${esc(r.org)}</td><td>${esc(r.category.replace(/_/g, ' '))}</td><td>${r.quantity} ${esc(r.unit.replace(/_/g, ' '))}</td><td>${inr(r.costInr)}</td></tr>`).join('') || '<tr><td colspan="4">No usage recorded.</td></tr>'}</tbody></table></div>
        </div>
      </div>`,
    mount(root) {
      $('#addVoice', root).addEventListener('click', () => voiceModal(null));
      $('#defaultVoice', root)?.addEventListener('change', async (e) => {
        try {
          const r = await post('/platform/voices/default', { id: e.target.value });
          toast(`Default voice set to ${r.name} — new tenants start with it`);
          refresh();
        } catch (err) { fail(err); refresh(); }
      });
      $$('[data-voice]', root).forEach((b) => b.addEventListener('click', () => voiceModal(voices.find((v) => v.id === b.dataset.voice))));
    }
  };
}

export async function platformExperts() {
  const list = await api('/platform/experts');
  return {
    crumb: 'Expert Review',
    html: `
      <div class="page-head"><div><h1>External Expert Review</h1><p>Approve experts after KYC and the recorded verification interview. Download each submitted document and record its review decision before approval.</p></div></div>
      <div class="card"><div class="table-wrap"><table>
        <thead><tr><th>Expert</th><th>Skills</th><th>Onboarding</th><th>KYC</th><th>Status</th><th></th></tr></thead>
        <tbody>${list.map((x) => `<tr>
          <td><b>${esc(x.name)}</b><span class="sub">${esc(x.email)}${x.headline ? ` · ${esc(x.headline)}` : ''}${x.years ? ` · ${x.years} yrs` : ''}</span></td>
          <td>${(x.skills || []).map((s) => `<span class="badge b-gray" style="margin:0 3px 3px 0">${esc(s)}</span>`).join('')}</td>
          <td>Step ${x.step} of 5${x.hasIntroduction ? `<details><summary>Review introduction</summary><video style="max-width:280px" controls playsinline preload="none" src="/api/platform/experts/${esc(x.id)}/introduction"></video></details>` : ''}</td>
          <td>${x.kyc.map((k) => `<div class="sub">${esc(k.type)} · ${esc(k.status)}</div>
            ${k.status === 'pending' ? `<a class="btn btn-sm" download href="/api/platform/experts/${esc(x.id)}/documents/${esc(k.id)}">Download</a>
            <div class="btn-row"><button class="btn btn-sm" data-document="${esc(k.id)}" data-expert="${esc(x.id)}" data-result="verified">Verify</button>
            <button class="btn btn-sm" data-document="${esc(k.id)}" data-expert="${esc(x.id)}" data-result="rejected">Request replacement</button></div>` : ''}`).join('') || '<span class="sub">None</span>'}</td>
          <td>${statusBadge(x.approval[0].toUpperCase()+x.approval.slice(1).replace('_', ' '))}</td>
          <td><div class="btn-row">
            <button type="button" class="btn btn-sm btn-primary" data-review="${esc(x.id)}" data-decision="approved" ${x.step < 5 || x.kyc.some(k=>k.status==='pending') || !x.kyc.some(k=>k.status==='verified') || x.approval==='approved' ? 'disabled title="Complete onboarding and document review first"' : ''}>Approve</button>
            <button type="button" class="btn btn-sm btn-danger" data-review="${esc(x.id)}" data-decision="rejected">Reject</button>
          </div></td></tr>`).join('') || '<tr><td colspan="6">No experts yet.</td></tr>'}</tbody>
      </table></div></div>`,
    mount(root) {
      $$('[data-document]', root).forEach(b => b.addEventListener('click', () => busy(b, async () => {
        const verify = b.dataset.result === 'verified';
        const name = b.closest('tr').querySelector('b').textContent;
        if (!await confirmModal(verify ? 'Verify document' : 'Request replacement',
          verify ? 'Confirm that you inspected the submitted document for ' + name + ' and accept it.' :
            'Return the application to ' + name + ' for a replacement document.', {danger:!verify})) return;
        await post('/platform/experts/'+b.dataset.expert+'/documents/'+b.dataset.document,{decision:b.dataset.result});
        refresh();
      })));
      $$('[data-review]', root).forEach((b) => b.addEventListener('click', () => busy(b, async () => {
        if (!await confirmModal('Review application', 'Mark ' + b.closest('tr').querySelector('b').textContent + ' as ' + b.dataset.decision + '?', {danger:b.dataset.decision==='rejected'})) return;
        await post(`/platform/experts/${b.dataset.review}/review`, { decision: b.dataset.decision });
        toast(`Expert ${b.dataset.decision}`);
        refresh();
      })));
    }
  };
}

/* ================================================================== candidate profile */
export async function profile() {
  const [p,privacy] = await Promise.all([api('/me/profile'),api('/me/privacy')]);
  return {
    crumb: 'My Profile',
    html: `
      <div class="page-head"><div><h1>My Profile</h1><p>Your details as shared with ${esc(p.org)}, and the consents you have given.</p></div></div>
      <div class="grid-2">
        <div class="card">
          <div class="list-item"><div><b>${esc(p.name)}</b><span class="sub">${esc(p.email)}${p.phone ? ` · ${esc(p.phone)}` : ''}${p.location ? ` · ${esc(p.location)}` : ''}</span></div>${p.otpVerified ? '<span class="badge b-green">Email Verified</span>' : '<span class="badge b-gray">Not verified</span>'}</div>
          <p class="sub" style="margin-top:10px;white-space:pre-wrap">${esc(p.resume || '')}</p>
          <div style="margin-top:12px">${p.applications.map((a) => `<div class="list-item"><div><b>${esc(a.jobTitle)}</b></div><span class="badge b-blue">${esc(a.stage)}</span></div>`).join('')}</div>
        </div>
        <div class="card">
          <div class="card-head"><div><h2>Consent Records</h2><p>Recorded each time you join an interview. Contact ${esc(p.org)} to withdraw consent.</p></div></div>
          ${p.consents.map((c) => `<div class="list-item"><div><b>${esc(c.type.replace(/_/g, ' '))}</b><span class="sub">${esc(c.policy)} · ${esc(fmtDateTime(c.at))}</span></div>${c.granted ? '<span class="badge b-green">Granted</span>' : '<span class="badge b-red">Declined</span>'}</div>`).join('') || '<p class="sub">No consents recorded yet.</p>'}
        </div>
      </div>
      ${candidatePrivacy(privacy)}
      <div class="card">
        <div class="card-head"><h2>My Interviews</h2><a class="btn btn-sm" href="#/interviews">Open</a></div>
        ${p.interviews.map((i) => `<div class="list-item"><div><b>${esc(i.jobTitle)} · ${esc(i.mode)}</b><span class="sub">${esc(i.date)} · ${esc(i.time)} ${esc(i.tz)} · ${esc(i.interviewer)}</span></div>${statusBadge(i.status)}</div>`).join('') || '<p class="sub">No interviews yet.</p>'}
      </div>`,
    mount: mountCandidatePrivacy
  };
}
