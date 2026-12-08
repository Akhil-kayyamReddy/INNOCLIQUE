// Innoclique web app entry: session bootstrap, sign-in screen, app shell
// (sidebar, topbar, alerts badge, Copilot) and the hash router.
import {
  api, post, esc, $, $$, toast, fail, closeModal, session, initials, ROLE_NAV, homeRoute, role, isTenantStaff, ApiError
} from './js/core.js';
import * as hiring from './js/views/hiring.js';
import * as admin from './js/views/admin.js';
import { room, leaveRoom } from './js/room.js';
import { initCopilot, toggleCopilot, resetCopilot } from './js/copilot.js';

const H = ['org_admin', 'recruiter', 'ai_operator'];
const I = ['internal_interviewer', 'external_expert'];
const STAFF = [...H, ...I];

/** route head -> [view, roles allowed] */
const ROUTES = {
  overview: [hiring.overview, [...H, 'platform_admin']],
  jobs: [hiring.jobs, H],
  candidates: [hiring.candidates, H],
  interviews: [hiring.interviews, [...STAFF, 'candidate']],
  room: [room, [...STAFF, 'candidate']],
  queue: [hiring.queue, STAFF],
  reports: [hiring.reports, STAFF],
  settings: [admin.settings, ['org_admin']],
  alerts: [admin.alerts, STAFF],
  history: [admin.history, H],
  availability: [admin.availability, STAFF],
  expert: [admin.expert, ['external_expert']],
  earnings: [admin.earnings, ['external_expert']],
  profile: [admin.profile, ['candidate']],
  'platform/orgs': [admin.platformOrgs, ['platform_admin']],
  'platform/plans': [admin.platformPlans, ['platform_admin']],
  'platform/ai': [admin.platformAi, ['platform_admin']],
  'platform/experts': [admin.platformExperts, ['platform_admin']]
};

let current = null; // { hash, view }
let renderSeq = 0;

function parseHash(hash = location.hash) {
  const raw = hash.replace(/^#\/?/, '');
  const [path, qs = ''] = raw.split('?');
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
  let head = parts[0] || '';
  let params = parts.slice(1);
  if (head === 'platform' && parts[1]) { head = `platform/${parts[1]}`; params = parts.slice(2); }
  return { head, params, query: new URLSearchParams(qs) };
}

/* ------------------------------------------------------------------ boot */
async function loadSession() {
  const me = await api('/auth/me');
  session.features = me.features || {};
  session.dev = me.dev;
  session.me = me.authenticated ? me : null;
  return session.me;
}

async function boot() {
  initShellEvents();
  initCopilot();
  try { await loadSession(); } catch (err) { return showFatal(err); }
  window.addEventListener('hashchange', () => route());
  window.addEventListener('app:refresh', () => route({ keepScroll: true }));
  window.addEventListener('auth:lost', () => { session.me = null; showLogin(); });
  route();
  setInterval(updateAlertBadge, 60_000);
}

function showFatal(err) {
  document.body.innerHTML = `<div class="auth-wrap"><div class="auth-card"><img src="/logo.png" alt="Innoclique" class="auth-logo"><h1>We could not reach the server</h1><p class="sub" style="margin:8px 0 14px">${esc(err.message)}</p><button class="btn btn-primary" id="fatalRetry">Retry</button></div></div>`;
  document.getElementById('fatalRetry').addEventListener('click', () => location.reload());
}

/* ------------------------------------------------------------------ sign-in */
function showLogin(note = '') {
  leaveRoom('');
  resetCopilot();
  $('#appShell').hidden = true;
  const wrap = $('#authScreen');
  wrap.hidden = false;
  const dev = session.dev;
  const groups = {};
  for (const u of dev?.users || []) (groups[u.tenant_name || 'Innoclique Platform'] ||= []).push(u);
  const ROLE_LABEL = { platform_admin: 'Platform Superadmin', org_admin: 'Organization Admin', recruiter: 'Recruiter', ai_operator: 'AI Operator', internal_interviewer: 'Internal Interviewer', external_expert: 'External Expert' };
  wrap.innerHTML = `
    <div class="auth-wrap">
      <div class="auth-card">
        <img src="/logo.png" alt="Innoclique" class="auth-logo">
        <h1>Sign in</h1>
        <p class="sub" style="margin:4px 0 16px">AI interview platform for hiring teams. We email you a one-time code — no passwords.</p>
        ${note ? `<p class="auth-note">${esc(note)}</p>` : ''}
        <form id="loginForm">
          <div class="field"><label for="loginEmail">Work email</label><input id="loginEmail" name="email" type="email" class="input" required autocomplete="email"></div>
          <div class="field" id="codeField" hidden><label for="loginCode">6-digit code</label><input id="loginCode" name="code" class="input" inputmode="numeric" maxlength="6" autocomplete="one-time-code"><span class="sub" id="codeNote"></span></div>
          <button type="submit" class="btn btn-primary" style="width:100%" id="loginBtn">Email me a code</button>
        </form>
        <p class="sub" style="margin-top:14px">Candidates: open the link in your interview invitation email to join your interview.</p>
      </div>
      ${dev ? `<div class="auth-card dev-card">
        <h2>Development sign-in</h2>
        <p class="sub" style="margin-bottom:10px">Shown because DEV_LOGIN is enabled. Disable it in production.</p>
        ${Object.entries(groups).map(([org, users]) => `<div class="dev-group"><b>${esc(org)}</b>${users.map((u) => `<button type="button" class="dev-user" data-dev-user="${esc(u.id)}" data-dev-tenant="${esc(u.tenant_id || '')}"><span class="avatar sm">${esc(initials(u.name))}</span><span>${esc(u.name)}<small>${esc(ROLE_LABEL[u.role] || u.role)}</small></span></button>`).join('')}</div>`).join('')}
        ${dev.candidates?.length ? `<div class="dev-group"><b>Candidates</b>${dev.candidates.map((c) => `<button type="button" class="dev-user" data-dev-cand="${esc(c.id)}"><span class="avatar sm">${esc(initials(c.name))}</span><span>${esc(c.name)}<small>Candidate · ${esc(c.tenant_name)}</small></span></button>`).join('')}</div>` : ''}
      </div>` : ''}
    </div>`;
  let stage = 'email';
  $('#loginForm', wrap).addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#loginBtn', wrap);
    btn.disabled = true;
    const email = $('#loginEmail', wrap).value.trim();
    try {
      if (stage === 'email') {
        const r = await post('/auth/login/request', { email });
        stage = 'code';
        $('#codeField', wrap).hidden = false;
        $('#codeNote', wrap).innerHTML = `${esc(r.message)}${r.devCode ? ` <b class="dev-code">Dev code: ${esc(r.devCode)}</b>` : ''}`;
        btn.textContent = 'Verify & sign in';
        $('#loginCode', wrap).focus();
      } else {
        await post('/auth/login/verify', { email, code: $('#loginCode', wrap).value.trim() });
        await afterSignIn();
      }
    } catch (err) { fail(err); } finally { btn.disabled = false; }
  });
  $$('[data-dev-user],[data-dev-cand]', wrap).forEach((b) => b.addEventListener('click', async () => {
    try {
      await post('/auth/dev-login', b.dataset.devCand ? { candidateId: b.dataset.devCand } : { userId: b.dataset.devUser, ...(b.dataset.devTenant ? { tenantId: b.dataset.devTenant } : {}) });
      await afterSignIn();
    } catch (err) { fail(err); }
  }));
}

async function afterSignIn(target) {
  await loadSession();
  resetCopilot();
  if (!session.me) return showLogin('Sign-in did not complete. Please try again.');
  const want = target || location.hash;
  const { head } = parseHash(want);
  if (!head || head === 'login' || !allowed(head)) location.hash = homeRoute();
  route();
}

/* ------------------------------------------------------------------ shell */
function initShellEvents() {
  $('#menuToggle').addEventListener('click', () => document.body.classList.toggle('nav-open'));
  $('#alertsTopBtn').addEventListener('click', () => { location.hash = '#/alerts'; });
  $('#modalBackdrop').addEventListener('click', (e) => { if (e.target.id === 'modalBackdrop') closeModal(); });
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && session.me) { e.preventDefault(); toggleCopilot(); }
    if (e.key === 'Escape') { if ($('#modalBackdrop').classList.contains('open')) closeModal(); else toggleCopilot(false); }
  });
}

const allowed = (head) => Boolean(ROUTES[head]?.[1].includes(role()));

function renderSidebar(activeHead, activeHash) {
  const me = session.me;
  const nav = ROLE_NAV[me.role] || { main: [], more: [] };
  const isActive = (href) => {
    const h = parseHash(href).head;
    return h === activeHead || (activeHash === href);
  };
  const switcher = () => {
    if (session.dev) {
      const opts = [...session.dev.users.map((u) => ({ v: `u:${u.id}:${u.tenant_id || ''}`, l: `${u.name} — ${u.tenant_name ? `${u.tenant_name}` : 'Platform'}`, sel: me.user.kind === 'staff' && u.id === me.user.id && (u.tenant_id || null) === (me.tenant?.id || null) })),
        ...(session.dev.candidates || []).map((c) => ({ v: `c:${c.id}`, l: `${c.name} — Candidate`, sel: me.user.kind === 'candidate' && c.id === me.user.id }))];
      return `<div class="role-box"><label for="devSwitch">Dev: sign in as</label><select id="devSwitch">${opts.some((o) => o.sel) ? '' : '<option selected>—</option>'}${opts.map((o) => `<option value="${esc(o.v)}" ${o.sel ? 'selected' : ''}>${esc(o.l)}</option>`).join('')}</select></div>`;
    }
    if (me.memberships.length > 1 || (me.isPlatformAdmin && me.memberships.length)) {
      return `<div class="role-box"><label for="wsSwitch">Workspace</label><select id="wsSwitch">${me.isPlatformAdmin ? `<option value="platform" ${me.role === 'platform_admin' ? 'selected' : ''}>Innoclique Platform</option>` : ''}${me.memberships.map((m) => `<option value="${esc(m.tenantId)}" ${m.tenantId === me.tenant?.id ? 'selected' : ''}>${esc(m.tenantName)} · ${esc(m.roleLabel)}</option>`).join('')}</select></div>`;
    }
    return `<div class="role-box"><label>Workspace</label><div class="ws-name">${esc(me.tenant?.name || 'Innoclique Platform')}</div></div>`;
  };
  const link = ([label, href]) => `<a class="nav-btn ${isActive(href) ? 'active' : ''}" href="${href}"><span class="nav-left">${esc(label)}</span>${badgeFor(href)}</a>`;
  $('#sidebar').innerHTML = `
    <div class="brand-wrap"><img src="/logo.png" alt="Innoclique" class="brand-logo"><div class="brand-sub">AI Interview Platform · India</div></div>
    ${switcher()}
    <nav class="nav-group" aria-label="Primary navigation">${nav.main.map(link).join('')}</nav>
    ${nav.more.length ? `<div class="nav-section">More</div><nav class="nav-group" aria-label="More">${nav.more.map(link).join('')}</nav>` : ''}
    <div class="sidebar-foot">
      <div class="avatar">${esc(initials(me.user.name))}</div>
      <div class="foot-meta"><b>${esc(me.user.name)}</b><small>${esc(me.roleLabel || me.role)}</small></div>
      <button type="button" class="btn btn-sm" id="signOut" title="Sign out">Sign out</button>
    </div>`;
  $('#devSwitch')?.addEventListener('change', async (e) => {
    const [kind, id, tenant] = e.target.value.split(':');
    try {
      await post('/auth/dev-login', kind === 'c' ? { candidateId: id } : { userId: id, ...(tenant ? { tenantId: tenant } : {}) });
      leaveRoom('');
      await loadSession();
      resetCopilot();
      location.hash = homeRoute();
      route();
    } catch (err) { fail(err); }
  });
  $('#wsSwitch')?.addEventListener('change', async (e) => {
    try {
      await post('/auth/switch', e.target.value === 'platform' ? { platform: true } : { tenantId: e.target.value });
      await loadSession();
      resetCopilot();
      location.hash = homeRoute();
      route();
    } catch (err) { fail(err); }
  });
  $('#signOut').addEventListener('click', async () => {
    try { await post('/auth/logout', {}); } catch { /* ignore */ }
    session.me = null;
    location.hash = '#/login';
    showLogin();
  });
}

const counts = { queue: null, alerts: null };
function badgeFor(href) {
  if (href === '#/queue' && counts.queue) return `<span class="nav-count">${counts.queue}</span>`;
  if ((href === '#/alerts') && counts.alerts) return `<span class="nav-count">${counts.alerts}</span>`;
  return '';
}

async function updateAlertBadge() {
  if (!session.me || !isTenantStaff()) return;
  try {
    const a = await api('/alerts');
    counts.alerts = a.unread;
    const dot = $('#alertUnreadBadge');
    dot.textContent = a.unread > 99 ? '99+' : String(a.unread);
    dot.hidden = !a.unread;
  } catch { /* badge is best-effort */ }
}

function paintTopbar(crumb) {
  const staff = isTenantStaff();
  $('#crumb').textContent = crumb;
  $('#alertsTopBtn').hidden = !staff;
  $('#copilotToggleBtn').hidden = !staff;
  document.title = `${crumb} · Innoclique`;
}

/* ------------------------------------------------------------------ router */
async function route({ keepScroll = false } = {}) {
  const hash = location.hash || '';
  const { head, params, query } = parseHash(hash);
  if (head === 'invite-invalid') return showLogin('That interview link is invalid or has expired. Ask the hiring team to resend your invitation.');
  if (!session.me) return showLogin();
  if (!head || head === 'login') { location.replace(homeRoute()); return; }
  if (!ROUTES[head]) { location.replace(homeRoute()); return; }
  if (!allowed(head)) { toast('That page is not available for your role.', 'error'); location.replace(homeRoute()); return; }

  $('#authScreen').hidden = true;
  $('#appShell').hidden = false;
  document.body.classList.remove('nav-open');
  const seq = ++renderSeq;
  const content = $('#content');
  const scroll = keepScroll ? window.scrollY : 0;
  renderSidebar(head, hash);
  if (!keepScroll) content.innerHTML = '<div class="loading"><span class="spinner"></span> Loading…</div>';

  let view;
  try {
    view = await ROUTES[head][0]({ params, query });
  } catch (err) {
    if (seq !== renderSeq) return;
    if (err instanceof ApiError && err.status === 401) { session.me = null; return showLogin('Your session has ended. Please sign in again.'); }
    current?.view?.unmount?.(hash);
    current = { hash, view: null };
    content.innerHTML = `<div class="card error-card"><h2>${err.status === 404 ? 'Not found' : err.status === 403 ? 'Access denied' : 'Something went wrong'}</h2><p class="sub" style="margin:6px 0 12px">${esc(err.message)}</p><div class="btn-row"><button type="button" class="btn" id="retryBtn">Retry</button><a class="btn btn-primary" href="${homeRoute()}">Go home</a></div></div>`;
    $('#retryBtn').addEventListener('click', () => route());
    paintTopbar('Error');
    return;
  }
  if (seq !== renderSeq) { view?.unmount?.(location.hash); return; }
  if (current?.view && current.view !== view) current.view.unmount?.(hash);
  current = { hash, view };
  content.innerHTML = view.html;
  paintTopbar(view.crumb || 'Innoclique');
  window.scrollTo(0, scroll);
  try { await view.mount?.(content); } catch (err) { fail(err); }
  if (!['room'].includes(head)) updateAlertBadge().then(() => renderSidebar(head, hash));
  if (head === 'queue' || head === 'overview') refreshQueueCount(head, hash);
}

async function refreshQueueCount(head, hash) {
  if (!isTenantStaff()) return;
  try {
    const t = await api('/queue?filter=Open');
    counts.queue = t.length;
    renderSidebar(head, hash);
  } catch { /* best-effort */ }
}

boot();
