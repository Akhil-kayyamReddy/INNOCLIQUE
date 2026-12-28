// Shared browser helpers: API client, escaping, toasts, modals, formatting and
// the per-role navigation map (ported from the prototype's ROLE_NAV).

export const session = { me: null, features: {}, dev: null };

export class ApiError extends Error {
  constructor(status, message, body) { super(message); this.status = status; this.body = body; }
}

/** JSON API call. Throws ApiError with the server's message on non-2xx. */
export async function api(path, { method = 'GET', body, raw, headers = {} } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'same-origin',
    headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: text }; }
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/auth/')) {
      session.me = null;
      window.dispatchEvent(new Event('auth:lost'));
    }
    throw new ApiError(res.status, data?.error || data?.message || `Request failed (${res.status})`, data);
  }
  return data;
}

export const post = (path, body = {}) => api(path, { method: 'POST', body });
export const patch = (path, body = {}) => api(path, { method: 'PATCH', body });
export const put = (path, body = {}) => api(path, { method: 'PUT', body });
export const del = (path) => api(path, { method: 'DELETE' });
/** Uploads a File as the raw body; the server detects the type from its content. */
export const uploadFile = (path, file, headers = {}) => api(path, {
  method: 'POST', raw: file, headers: { ...headers, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) }
});
export const fmtSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
export const DOC_ACCEPT = '.pdf,.docx,.txt,.md,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain';
export const RESUME_ACCEPT = DOC_ACCEPT + ',.jpg,.jpeg,.png,image/png,image/jpeg';
export const matchEngine = engine => ({claude:'Claude assisted',rules:'Skill rules',fallback:'Skill rules · Claude unavailable'})[engine] || '';
export const resumeNotice = () => session.features.resumeClaude
  ? 'Claude receives filtered résumé text and job skills. Check the evidence before making a decision.'
  : 'Matching uses local skill rules. Claude assistance is off.';

export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const initials = (s) => String(s || 'U').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || 'U';
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
export const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
export const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** Dates are shown in the workspace's time zone (e.g. IST), so everyone on a team sees the same clock. */
const zone = () => session.me?.tenant?.timezone || undefined;
const HM = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short' };

export function fmtDateTime(iso, { time = true } = {}) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('en-IN', { timeZone: zone(), day: '2-digit', month: 'short', year: 'numeric', ...(time ? HM : {}) });
}

/** Short name of the workspace time zone, e.g. "IST". */
export const tzLabel = () => new Date().toLocaleTimeString('en-IN', { timeZone: zone(), timeZoneName: 'short' }).split(' ').pop();

/** Timeline label, as in the prototype: "Today, 09:50 IST", "Yesterday, 16:30 IST" or "08 Dec 2026, 16:30 IST". */
export function fmtWhen(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const tz = zone();
  const day = (x) => x.toLocaleDateString('en-CA', { timeZone: tz });
  const k = day(d);
  const label = k === day(new Date()) ? 'Today' : k === day(new Date(Date.now() - 86400000)) ? 'Yesterday'
    : d.toLocaleDateString('en-IN', { timeZone: tz, day: '2-digit', month: 'short', year: 'numeric' });
  return `${label}, ${d.toLocaleTimeString('en-IN', { timeZone: tz, ...HM })}`;
}
export const fmtDate = (iso) => fmtDateTime(iso, { time: false });

export function fmtMs(ms) {
  const s = Math.max(0, Math.floor((ms || 0) / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export function todayOffset(days) {
  const d = new Date(Date.now() + days * 86400000);
  return d.toLocaleDateString('en-CA', { timeZone: zone() }); // YYYY-MM-DD in the workspace's zone
}

export function toast(msg, kind = 'info') {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.dataset.kind = kind;
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), kind === 'error' ? 5200 : 3000);
}

/** Shows an API/validation error as a toast and returns false (handy in handlers). */
export function fail(err) {
  console.error(err);
  toast(err?.message || 'Something went wrong.', 'error');
  return false;
}

/* ------------------------------------------------------------------ modal */
let modalCleanup = null;
export function openModal(title, bodyHtml, { wide = false } = {}) {
  const box = document.getElementById('modalBox');
  box.classList.toggle('wide', wide);
  box.innerHTML = `<div class="modal-head"><h2>${esc(title)}</h2><button type="button" class="btn btn-sm" data-close-modal>Close</button></div>${bodyHtml}`;
  document.getElementById('modalBackdrop').classList.add('open');
  box.querySelector('[data-close-modal]').addEventListener('click', closeModal);
  setTimeout(() => { if (!box.contains(document.activeElement)) box.querySelector('input:not([type=hidden]),select,textarea')?.focus(); }, 30);
  return box;
}
export function closeModal() {
  document.getElementById('modalBackdrop').classList.remove('open');
  modalCleanup?.();
  modalCleanup = null;
}
export const onModalClose = (fn) => { modalCleanup = fn; };

/** Wires a form: disables the submit button while the handler runs and reports errors. */
export function bindForm(form, handler) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = form.querySelector('[type=submit]');
    const label = btn?.textContent;
    if (btn) { btn.disabled = true; btn.textContent = 'Working…'; }
    try {
      await handler(Object.fromEntries(new FormData(form)), form);
    } catch (err) {
      fail(err);
    } finally {
      if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = label; }
    }
  });
}

/** Runs an async click action with a busy state on the button. */
export async function busy(btn, fn) {
  if (btn.disabled) return;
  // Plain-text buttons get their label back (handlers may show "Sending…" meanwhile).
  // Buttons with markup inside (e.g. a live counter) manage their own content.
  const label = btn.children.length ? null : btn.textContent;
  btn.disabled = true;
  try { return await fn(); } catch (err) { fail(err); } finally {
    btn.disabled = false;
    if (label !== null && btn.isConnected && !btn.children.length) btn.textContent = label;
  }
}

export function confirmModal(title, message, { confirmLabel = 'Confirm', danger = false, withReason = false } = {}) {
  return new Promise((resolve) => {
    const box = openModal(title, `
      <p style="margin-bottom:12px;color:var(--copy)">${esc(message)}</p>
      ${withReason ? '<div class="field"><label for="confirmReason">Reason (optional)</label><input id="confirmReason" class="input" maxlength="500"></div>' : ''}
      <div class="btn-row" style="justify-content:flex-end">
        <button type="button" class="btn" data-no>Cancel</button>
        <button type="button" class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-yes>${esc(confirmLabel)}</button>
      </div>`);
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    onModalClose(() => finish(null));
    box.querySelector('[data-no]').addEventListener('click', () => { closeModal(); });
    box.querySelector('[data-yes]').addEventListener('click', () => {
      const reason = box.querySelector('#confirmReason')?.value || '';
      finish({ reason });
      closeModal();
    });
  });
}

/* ------------------------------------------------------------------ badges & cards */
export const modeBadge = (mode) => `<span class="badge ${/human/i.test(mode) ? 'b-blue' : 'b-amber'}">${esc(mode)}</span>`;

export function statusBadge(status) {
  const s = String(status || '');
  const cls = /complet|active|paid|deliver|verified|approved|sent|advance|open/i.test(s) ? 'b-green'
    : /cancel|fail|suspend|declin|reject|dead|bounce|revoked|overdue/i.test(s) ? 'b-red'
      : /pending|review|process|hold|reschedule|retry|draft|paused|invited|claimed/i.test(s) ? 'b-amber'
        : /schedul|progress/i.test(s) ? 'b-blue' : 'b-gray';
  return `<span class="badge ${cls}">${esc(s)}</span>`;
}

const MODULE_TONE = (m) => (/report|consent/i.test(m) ? 'ok' : /comms|alert/i.test(m) ? 'amber' : '');

/** Timeline card (prototype renderTimelineCard) over audit rows from the API. */
export function timelineCard(title, subtitle, items = []) {
  return `
    <div class="card">
      <div class="card-head">
        <div><h2>${esc(title)}</h2><p>${esc(subtitle)}</p></div>
        <span class="badge b-gray">${plural(items.length, 'event')}</span>
      </div>
      ${items.length ? `<div class="timeline">${items.map((a) => `
        <div class="tl-item">
          <span class="tl-dot ${MODULE_TONE(a.entityType || a.module || '')}"></span>
          <div class="tl-head">
            <b>${esc(a.actor)}</b>
            <span class="badge b-gray">${esc(a.actorRole || 'Member')}</span>
            <span class="badge b-blue">${esc(a.module || labelEntity(a.entityType))}</span>
            ${a.source && !['web', 'ui'].includes(a.source) ? `<span class="badge b-gray">${esc(sourceLabel(a.source))}</span>` : ''}
          </div>
          <div style="font-size:.84rem;color:var(--copy);margin-top:3px">${esc(a.detail)}</div>
          <div class="tl-meta">${esc(a.atLabel || fmtWhen(a.at))}</div>
        </div>`).join('')}</div>` : '<p class="sub">No timeline events recorded yet.</p>'}
    </div>`;
}

export const labelEntity = (t) => ({
  job: 'Job', candidate: 'Candidate', interview: 'Interview', report: 'Report', consent: 'Consent', work_queue: 'Work Queue',
  comms: 'Comms', team: 'Team', tenant: 'Organization', ats: 'ATS Engine', expert: 'Expert', billing: 'Billing', settings: 'Settings',
  scorecard: 'Scorecard', availability: 'Availability'
}[t] || (t ? t[0].toUpperCase() + t.slice(1).replace(/_/g, ' ') : 'Activity'));

export const sourceLabel = (s) => ({ copilot_chat: 'Copilot', copilot_voice: 'Copilot · Voice', ats_api: 'ATS API', background_job: 'Automation', system: 'System' }[s] || s);

export const CONSENT_LABEL = {
  recording_transcription: ['Recording & Transcription', 'I consent to session recording and live captions for this interview.'],
  data_processing_dpdp: ['Data Processing (DPDP Act 2023)', 'I consent to my interview data being processed for this hiring decision and retained per the employer\'s policy.'],
  ai_face_anti_spoof: ['Camera motion check', 'I consent to a blink and head-turn check on this device. Only the outcome is saved. This check does not verify identity.'],
  camera_presence: ['In-call camera checks', 'I agree to local checks during this interview for zero, one or multiple faces and video interruptions. Reviewers can see timestamped changes. These checks save no images or face measurements, do not affect scores and can be stopped at any time.']
};

/* ------------------------------------------------------------------ navigation */
const HIRING_NAV = [
  ['Overview', '#/overview'], ['Jobs', '#/jobs'], ['Candidates', '#/candidates'], ['Interviews', '#/interviews'],
  ['Work Queue', '#/queue'], ['Reports', '#/reports']
];
const HIRING_MORE = [['Question Bank', '#/question-bank'], ['Alerts & Comms', '#/alerts'], ['Activity History', '#/history']];

export const ROLE_NAV = {
  recruiter: { main: [...HIRING_NAV, ['Hiring Analytics', '#/analytics']], more: [...HIRING_MORE,['Organization', '#/organization']] },
  ai_operator: { main: [['AI Interviews', '#/ai-interviews'], ['AI Workspace', '#/ai-workspace'], ['Avatar Practice', '#/avatar-practice'], ['Question Bank', '#/question-bank'], ...HIRING_NAV], more: HIRING_MORE.slice(1) },
  org_admin: { main: [...HIRING_NAV, ['Hiring Analytics', '#/analytics'], ['AI Workspace', '#/ai-workspace'], ['Settings & Team', '#/settings']], more: HIRING_MORE },
  internal_interviewer: {
    main: [['Assigned Interviews', '#/interviews'], ['Interview Room', '#/room'], ['Availability', '#/availability'], ['Work Queue', '#/queue'], ['My Reports', '#/reports']],
    more: [['Alerts', '#/alerts']]
  },
  expert_applicant: {
    main: [['My application', '#/expert'], ['Availability', '#/availability']], more: []
  },
  external_expert: {
    main: [['Assigned Interviews', '#/interviews'], ['Interview Room', '#/room'], ['Availability', '#/availability'], ['Onboarding & KYC', '#/expert'], ['Earnings', '#/earnings'], ['Work Queue', '#/queue'], ['My Reports', '#/reports']],
    more: [['Alerts', '#/alerts']]
  },
  platform_admin: {
    main: [['Overview', '#/overview'], ['Organizations', '#/platform/orgs'], ['Demo inquiries', '#/platform/inquiries'], ['Plans & Billing', '#/platform/plans'], ['AI Console', '#/platform/ai'], ['Question Bank', '#/question-bank'], ['Expert Review', '#/platform/experts'], ['Background Jobs', '#/platform/jobs']],
    more: []
  },
  candidate: { main: [['My Interviews', '#/interviews'], ['Interview Room', '#/room'], ['Avatar Practice', '#/avatar-practice'], ['My Profile', '#/profile']], more: [] }
};

export const HIRING_ROLES = ['org_admin', 'recruiter', 'ai_operator'];
export const INTERVIEWER_ROLES = ['internal_interviewer', 'external_expert'];
export const role = () => session.me?.role;
export const isHiring = () => HIRING_ROLES.includes(role());
export const isAdmin = () => role() === 'org_admin';
export const isCandidate = () => role() === 'candidate';
export const isPlatform = () => role() === 'platform_admin';
export const isTenantStaff = () => [...HIRING_ROLES, ...INTERVIEWER_ROLES].includes(role());
export const homeRoute = () => ROLE_NAV[role()]?.main[0]?.[1] || '#/login';

export const go = (hash) => { if (location.hash === hash) window.dispatchEvent(new HashChangeEvent('hashchange')); else location.hash = hash; };
export const refresh = () => window.dispatchEvent(new Event('app:refresh'));
