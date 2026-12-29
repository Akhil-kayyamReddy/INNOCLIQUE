import { $, api, post, esc, busy, fail, refresh } from '../core.js';

export const quickPanel = `<section class="card quick-panel" aria-label="Quick scheduling">
  <div class="card-head">
    <div><h2>Quick schedule</h2><p>Book the next round and queue invitations with one click, or customize the details.</p></div>
    <input type="search" id="quickSearch" class="input" maxlength="150" aria-label="Find an applicant to schedule" placeholder="Name, email or job">
  </div>
  <div id="quickRows" aria-live="polite"><span class="sub">Finding applicants…</span></div>
</section>`;

function timing(plan) {
  if (plan.manual) return 'Choose an interviewer';
  return plan.time ? `${plan.date} · ${plan.time} ${plan.timezone}` :
    `First opening in 7 days from ${plan.date} · ${plan.timezone}`;
}

export function quickActions(plan) {
  return `<div class="quick-actions" data-plan="${esc(plan.applicationId)}">
    <span class="sub">${esc(timing(plan))}${plan.underReview ? ' · Questions under review' : ''}</span>
    <div class="btn-row">
      ${plan.manual ? '' : `<button type="button" class="btn btn-sm btn-primary" data-book>${plan.time ? 'Schedule' : 'Book earliest'} &amp; invite</button>`}
      <button type="button" class="btn btn-sm" data-customize>${plan.manual ? 'Set up interview' : 'Customize'}</button>
    </div>
  </div>`;
}

export function bindQuick(root, openForm, showScheduled, initial = []) {
  const panel = $('#quickRows', root);
  const scope = panel || $('#jobApplicants', root);
  let plans = initial, revision = 0, timer, booking = false;
  const load = async (q, request) => {
    if (!panel.isConnected) return;
    try {
      const data = await api('/interviews/schedule-options?' + new URLSearchParams({q}));
      if (!panel.isConnected || request !== revision) return;
      plans = data;
      panel.innerHTML = data.map(plan => `<div class="quick-entry">
        <div><a href="#/candidates/${esc(plan.candidateId)}"><b>${esc(plan.name)}</b></a><span class="sub">${esc(plan.email)}</span></div>
        <div><b>${esc(plan.jobTitle)}</b><span class="sub">${esc(plan.round)} · ${esc(plan.mode)} · ${plan.duration} min</span></div>
        ${quickActions(plan)}
      </div>`).join('') || '<p class="sub">No matching applicants awaiting a round. Check existing bookings in <a href="#/interviews">Interviews</a>.</p>';
    } catch (err) {
      if (!panel.isConnected || request !== revision) return;
      panel.innerHTML = '<button class="btn btn-sm" type="button">Retry loading applicants</button>';
      $('button',panel).onclick = () => load(q,++revision);
      fail(err);
    }
  };
  if (panel) {
    const input = $('#quickSearch',root);
    input.oninput = () => {
      clearTimeout(timer);
      const request = ++revision;
      panel.textContent = 'Searching…';
      timer = setTimeout(() => load(input.value, request), 220);
    };
    load('',++revision);
  }
  scope?.addEventListener('click', e => {
    const button = e.target.closest('[data-plan] button');
    if (!button || booking) return;
    const plan = plans.find(p => p.applicationId === button.closest('[data-plan]').dataset.plan);
    if (!plan) return;
    if (button.hasAttribute('data-customize')) return busy(button, () => openForm(plan));
    busy(button, async () => {
      booking = true;
      button.textContent = 'Scheduling…';
      try {
        const result = await post('/interviews/quick', {applicationId:plan.applicationId, version:plan.version});
        if (!scope.isConnected) return;
        showScheduled(result);
        refresh();
      } finally { booking = false; }
    });
  });
}
