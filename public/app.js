// Senoryx web app entry: session bootstrap, sign-in screen, app shell
// (sidebar, topbar, alerts badge, Copilot) and the hash router.
import {
  api, post, esc, $, $$, toast, fail, closeModal, session, initials, ROLE_NAV, homeRoute, role, isTenantStaff, ApiError
} from './js/core.js';
import { showExpertSignup } from './js/expert-signup.js';
import * as hiring from './js/views/hiring.js';
import { hiringAnalytics } from './js/views/hiringAnalytics.js';
import { publishedOrganization } from './js/views/organization.js';
import * as admin from './js/views/admin.js';
import { aiWorkspace } from './js/views/aiWorkspace.js';
import { questionBank } from './js/views/bank.js';
import { platformJobs } from './js/views/jobsConsole.js';
import { salesInbox } from './js/views/sales.js';
import { kitReview } from './js/views/kitReview.js';
import { practice } from './js/avatar.js';
import { room, leaveRoom } from './js/room.js';
import { initCopilot, toggleCopilot, resetCopilot } from './js/copilot.js';

const H = ['org_admin', 'recruiter', 'ai_operator'];
const I = ['internal_interviewer', 'external_expert'];
const STAFF = [...H, ...I];

/** route head -> [view, roles allowed] */
const ROUTES = {
  overview: [hiring.overview, [...H, 'platform_admin']],
  analytics: [hiringAnalytics, ['org_admin','recruiter']],
  jobs: [hiring.jobs, H],
  candidates: [hiring.candidates, H],
  'ai-interviews': [args => hiring.interviews({ ...args, aiOnly: true }), ['ai_operator']],
  'ai-workspace': [aiWorkspace, ['ai_operator','org_admin']],
  interviews: [hiring.interviews, [...STAFF, 'candidate']],
  'avatar-practice': [practice, ['candidate', 'ai_operator']],
  room: [room, [...STAFF, 'candidate']],
  queue: [hiring.queue, STAFF],
  'kit-review': [kitReview, STAFF],
  reports: [hiring.reports, STAFF],
  settings: [admin.settings, ['org_admin']],
  organization: [publishedOrganization, ['org_admin','recruiter']],
  alerts: [admin.alerts, STAFF],
  history: [admin.history, H],
  'question-bank': [questionBank, [...H, 'platform_admin']],
  availability: [admin.availability, [...STAFF, 'expert_applicant']],
  expert: [admin.expert, ['external_expert','expert_applicant']],
  earnings: [admin.earnings, ['external_expert']],
  profile: [admin.profile, ['candidate']],
  'platform/inquiries': [salesInbox, ['platform_admin']],
  'platform/orgs': [admin.platformOrgs, ['platform_admin']],
  'platform/plans': [admin.platformPlans, ['platform_admin']],
  'platform/ai': [admin.platformAi, ['platform_admin']],
  'platform/experts': [admin.platformExperts, ['platform_admin']],
  'platform/jobs': [platformJobs, ['platform_admin']]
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
  counts = {};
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
  setInterval(() => { const { head } = parseHash(); if (head && head !== 'room') refreshCounts(head, location.hash); }, 60_000);
}

function showFatal(err) {
  document.body.innerHTML = `<div class="auth-wrap"><div class="auth-card"><img src="/brand/senoryx-wordmark-reverse.png" alt="Senoryx" class="auth-logo"><h1>We could not reach the server</h1><p class="sub" style="margin:8px 0 14px">${esc(err.message)}</p><button class="btn btn-primary" id="fatalRetry">Retry</button></div></div>`;
  document.getElementById('fatalRetry').addEventListener('click', () => location.reload());
}

/* ------------------------------------------------------------------ sign-in */
function showLogin(note = '') {
  leaveRoom('');
  resetCopilot();
  $('#appShell').hidden = true;
  const wrap = $('#authScreen');
  wrap.hidden = false;
  document.title = (parseHash().head === 'apply-expert' ? 'Expert application' : 'Sign in') + ' · Senoryx';
  if (session.features.expertSignup && parseHash().head === 'apply-expert') {
    return showExpertSignup(wrap,afterSignIn);
  }
  const dev = session.dev;
  const groups = {};
  for (const u of dev?.users || []) (groups[u.tenant_name || 'Senoryx Platform'] ||= []).push(u);
  const directory = Object.entries(groups).sort(([,a],[,b])=>b.length-a.length);
  wrap.innerHTML = `
    <div class="entry">
      <header class="entry-header"><div class="entry-inner">
        <a href="https://senoryx.com/" aria-label="Senoryx home"><img src="/brand/senoryx-wordmark-reverse.png" alt="Senoryx" class="brand-logo"></a>
        ${session.features.expertSignup ? '<a class="btn" href="#/apply-expert">Become an expert <span aria-hidden="true">↗</span></a>' : ''}
      </div></header>
      <section class="entry-hero"><div class="entry-inner">
        <div class="entry-copy">
          <span class="eyebrow">Senoryx interview platform</span>
          <h1>One workspace for<br><span class="highlight">every interview.</span></h1>
          <p>Prepare questions, run live or AI-led interviews and review candidate responses with your team.</p>
          <div class="btn-row">
            <a href="/interviews/" class="btn entry-jump">Explore the platform & book a demo ↗</a>
            ${dev ? '<button class="btn entry-jump" type="button" id="jumpToRoles">Explore demo roles <span aria-hidden="true">↓</span></button>' : ''}
          </div>
        </div>
        <div class="auth-card">
        <h2>Sign in</h2>
        <p class="sub" style="margin:6px 0 20px">We'll send a one-time code to your work email.</p>
        ${note ? `<p class="auth-note">${esc(note)}</p>` : ''}
        <form id="loginForm">
          <div class="field"><label for="loginEmail">Work email</label><input id="loginEmail" name="email" type="email" class="input" required autocomplete="email"></div>
          <div class="field" id="codeField" hidden><label for="loginCode">6-digit code</label><input id="loginCode" name="code" class="input" inputmode="numeric" maxlength="6" autocomplete="one-time-code"><span class="sub" id="codeNote"></span></div>
          <button type="submit" class="btn btn-primary" style="width:100%" id="loginBtn">Email me a code</button>
        </form>
        <p class="invite-tip"><b>Joining as a candidate?</b> Open the interview link in your invitation email.</p>
        </div>
      </div></section>
      ${dev ? `<section class="dev-card entry-inner" id="demoRoles" tabindex="-1">
        <div class="demo-head"><h2>Preview a role</h2><span class="eyebrow">Development only</span></div>
        <p class="sub">Choose a demo account to explore its workspace.</p>
        <div class="dev-directory">
        ${directory.map(([org, users]) => `<div class="dev-group"><b>${esc(org)}</b>${users.map((u) => `<button type="button" class="dev-user" data-dev-user="${esc(u.id)}" data-dev-tenant="${esc(u.tenant_id || '')}"><span class="avatar sm">${esc(initials(u.name))}</span><span>${esc(u.name)}<small>${esc(ROLE_LABEL[u.role] || u.role)}</small></span></button>`).join('')}</div>`).join('')}
        ${dev.candidates?.length ? `<div class="dev-group"><b>Candidates</b>${dev.candidates.map((c) => `<button type="button" class="dev-user" data-dev-cand="${esc(c.id)}"><span class="avatar sm">${esc(initials(c.name))}</span><span>${esc(c.name)}<small>Candidate · ${esc(c.tenant_name)}</small></span></button>`).join('')}</div>` : ''}
        </div>
      </section>` : ''}
    </div>`;
  $('#jumpToRoles',wrap)?.addEventListener('click',()=>{
    const roles = $('#demoRoles',wrap);
    roles.focus({preventScroll:true});
    roles.scrollIntoView({block:'start'});
  });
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
  const primary = session.features.aiWorkspace ? nav.main : nav.main.filter(([,url])=>url!=='#/ai-workspace');
  const isActive = (href) => {
    const h = parseHash(href).head;
    return h === activeHead || (activeHash === href);
  };
  const switcher = () => {
    if (me.role === 'expert_applicant') return '<div class="role-box"><label>Workspace</label><div class="ws-name">My expert application</div></div>';
    if (session.dev) {
      const groups = PREVIEW_GROUPS.map(([label, roles]) => {
        const options = roles.filter(r => previewTarget(r)).map(r =>
          `<option value="${r}" ${r === me.role ? 'selected' : ''}>${esc(ROLE_LABEL[r])}</option>`
        ).join('');
        return options ? `<optgroup label="${esc(label)}">${options}</optgroup>` : '';
      }).join('');
      const people = previewPeople(me.role);
      const profiles = people.length > 1 ? `<label for="previewPerson">Preview as</label>
        <select id="previewPerson">${people.map(p => `<option value="${esc(p.id)}" ${p.id === me.user.id && p.tenant_id === me.tenant?.id ? 'selected' : ''}>${esc(p.name)}${people.some(other => other.tenant_id !== p.tenant_id) ? ' · ' + esc(p.tenant_name) : ''}</option>`).join('')}</select>` : '';
      return `<div class="role-box"><label for="roleSelect">Preview Role</label><select id="roleSelect">${groups}</select>
        ${profiles}<small class="preview-context">${esc(me.tenant?.name || 'Senoryx Platform')} · Demo</small></div>`;
    }
    if (me.memberships.length > 1 || (me.isPlatformAdmin && me.memberships.length)) {
      return `<div class="role-box"><label for="wsSwitch">Workspace</label><select id="wsSwitch">${me.isPlatformAdmin ? `<option value="platform" ${me.role === 'platform_admin' ? 'selected' : ''}>Senoryx Platform</option>` : ''}${me.memberships.map((m) => `<option value="${esc(m.tenantId)}" ${m.tenantId === me.tenant?.id ? 'selected' : ''}>${esc(m.tenantName)} · ${esc(m.roleLabel)}</option>`).join('')}</select></div>`;
    }
    return `<div class="role-box"><label>Workspace</label><div class="ws-name">${esc(me.tenant?.name || 'Senoryx Platform')}</div></div>`;
  };
  const link = ([label, href]) => `<a class="nav-btn ${isActive(href) ? 'active' : ''}" href="${href}"><span class="nav-left">${esc(label)}</span>${badgeFor(href)}</a>`;
  $('#sidebar').innerHTML = `
    <div class="brand-wrap"><img src="/brand/senoryx-wordmark-reverse.png" alt="Senoryx" class="brand-logo"><div class="brand-sub">Interview platform</div></div>
    ${switcher()}
      <nav class="nav-group" aria-label="Primary navigation">${primary.map(link).join('')}</nav>
    ${nav.more.length ? `<div class="nav-section">More</div><nav class="nav-group" aria-label="More">${nav.more.map(link).join('')}</nav>` : ''}
    <div class="sidebar-foot">
      <div class="avatar">${esc(initials(me.user.name))}</div>
      <div class="foot-meta"><b>${esc(me.user.name)}</b><small>${esc(me.roleLabel || me.role)}</small></div>
      <button type="button" class="btn btn-sm" id="signOut" title="Sign out">Sign out</button>
    </div>`;
  $('#roleSelect')?.addEventListener('change', (e) => {
    const t = previewTarget(e.target.value);
    if (t) devSwitch(t);
  });
  $('#previewPerson')?.addEventListener('change', e => {
    const person = previewPeople(me.role)[e.target.selectedIndex];
    if (person) devSwitch(previewBody(person, me.role));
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

/** Dev sign-in as another demo user, then land on `hash` if they may open it (else their home). */
let switching = false;
async function devSwitch(body, hash = null, message = '') {
  if (switching) return;
  switching = true;
  const previous = session.me;
  const ui = $('#appShell');
  ui.inert = true;
  ui.setAttribute('aria-busy', 'true');
  closeModal();
  ++renderSeq;
  try {
    await post('/auth/dev-login', body);
    leaveRoom('');
    await loadSession();
    resetCopilot();
    const head = hash && parseHash(hash).head;
    const target = head && allowed(head) ? hash : homeRoute();
    if (location.hash === target) await route();
    else location.replace(target);
    if (message) toast(message);
  } catch (err) {
    if (session.me === previous) {
      try { await loadSession(); } catch { return location.reload(); }
    }
    if (session.me) { location.replace(homeRoute()); await route(); }
    else showLogin();
    fail(err);
  } finally {
    switching = false;
    ui.inert = false;
    ui.removeAttribute('aria-busy');
  }
}
// Views (e.g. the work queue's "Acting as" switch) ask for a dev sign-in through this event.
window.addEventListener('ic:dev-login', (e) => devSwitch(e.detail.body, e.detail.hash, e.detail.toast));

const ROLE_LABEL = {
  platform_admin: 'Platform Superadmin', org_admin: 'Organization Admin',
  recruiter: 'Recruiter', internal_interviewer: 'Internal Interviewer',
  external_expert: 'External Expert', candidate: 'Candidate', ai_operator: 'AI Operator'
};

// Display order only. Keep the extra AI workspace separate from the six core roles.
const PREVIEW_GROUPS = [
  ['Administration', ['platform_admin', 'org_admin']],
  ['Hiring & interviews', ['recruiter', 'internal_interviewer', 'external_expert', 'candidate']],
  ['AI workspace', ['ai_operator']]
];

function previewPeople(r) {
  return r === 'candidate' ? session.dev.candidates : session.dev.users.filter(u => u.role === r);
}

function previewBody(person, r) {
  if (r === 'candidate') return { candidateId: person.id };
  return { userId: person.id, ...(person.tenant_id ? { tenantId: person.tenant_id } : {}) };
}

/** Dev sign-in body for a role: the current user if they hold it, else the first demo user (same workspace first). */
function previewTarget(r) {
  const dev = session.dev;
  const me = session.me;
  if (!dev) return null;
  const tenant = me?.tenant?.id || null;
  const users = previewPeople(r);
  const u = users.find((x) => x.id === me?.user.id) || users.find((x) => (x.tenant_id || null) === tenant) || users[0];
  return u ? previewBody(u, r) : null;
}

let counts = {};
const COUNT_KEY = { '#/jobs': 'jobs', '#/candidates': 'candidates', '#/interviews': 'interviews', '#/queue': 'queue', '#/alerts': 'alerts' };
function badgeFor(href) {
  const n = counts[COUNT_KEY[href]];
  // Jobs / Candidates / Interviews always show their count (as in the prototype); queue and alerts only when non-zero.
  if (n == null || (!n && (href === '#/queue' || href === '#/alerts'))) return '';
  return `<span class="nav-count">${n > 99 ? '99+' : n}</span>`;
}

async function refreshCounts(head, hash) {
  if (!session.me || !isTenantStaff()) { counts = {}; return; }
  try {
    const viewer = session.me;
    const next = await api('/nav-counts');
    if (switching || session.me !== viewer || location.hash !== hash) return;
    counts = next;
    const dot = $('#alertUnreadBadge');
    dot.textContent = counts.alerts > 99 ? '99+' : String(counts.alerts || 0);
    dot.hidden = !counts.alerts;
    for (const link of $$('#sidebar a.nav-btn')) {
      link.querySelector('.nav-count')?.remove();
      link.insertAdjacentHTML('beforeend', badgeFor(link.getAttribute('href')));
    }
  } catch { /* badges are best-effort */ }
}

function paintTopbar(crumb) {
  const staff = isTenantStaff();
  $('#crumb').textContent = crumb;
  $('#alertsTopBtn').hidden = !staff;
  $('#alertsTopBtn').classList.toggle('active', parseHash().head === 'alerts');
  $('#copilotToggleBtn').hidden = !staff;
  document.title = `${crumb} · Senoryx`;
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
  delete content.dataset.route;
  if (!keepScroll) content.innerHTML = '<div class="loading"><span class="spinner"></span> Loading…</div>';

  let view;
  try {
    view = await ROUTES[head][0]({ params, query });
  } catch (err) {
    if (seq !== renderSeq) return;
    if (err instanceof ApiError && err.status === 401) { session.me = null; return showLogin('Your session has ended. Please sign in again.'); }
    if (err instanceof ApiError && err.body?.mergedInto) {
      toast('That profile was merged — showing the combined profile.');
      location.replace(`#/candidates/${err.body.mergedInto}`);
      return;
    }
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
  paintTopbar(view.crumb || 'Senoryx');
  window.scrollTo(0, scroll);
  try { await view.mount?.(content); } catch (err) { fail(err); }
  if (seq === renderSeq) {
    content.dataset.route = hash;
    if (head !== 'room') refreshCounts(head, hash);
  }
}

boot();
