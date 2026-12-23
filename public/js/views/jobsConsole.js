// Platform console for background jobs: queue health, failed jobs (replay or
// dismiss, one at a time or in bulk) and jobs waiting to retry.
import { api, post, esc, $, $$, toast, fail, openModal, confirmModal, go, refresh, busy, fmtDateTime, plural } from '../core.js';

const STATES = [['open', 'Open'], ['replayed', 'Replayed'], ['dismissed', 'Dismissed'], ['all', 'All']];
const TYPES = [
  ['send_notification', 'Send notification'], ['process_sms_reply','Process SMS reply'], ['interview_reminder_1h', '1-hour interview reminder'], ['generate_ai_report', 'Generate AI report'],
  ['refresh_job_scoreboard', 'Refresh job scoreboard'], ['deliver_ats_webhook', 'Deliver ATS webhook'], ['dpdp_retention_sweep', 'DPDP retention sweep'],
  ['generate_ai_questions', 'Generate AI questions'], ['parse_jd_file', 'Parse JD file'], ['bulk_csv_import', 'CSV import'],
  ['ingest_videosdk_media', 'Ingest recording'], ['index_rag_embedding', 'Index Copilot embedding']
];
const waiting = (n, sec) => (!n ? 'None waiting' : sec == null ? 'Scheduled for later'
  : `Oldest due ${sec < 60 ? `${sec}s` : sec < 3600 ? `${Math.round(sec / 60)} min` : `${Math.round(sec / 3600)} h`} ago`);
const JOB_STATUS = { queued: 'b-blue', running: 'b-blue', retrying: 'b-amber', completed: 'b-green', dead_letter: 'b-red', deleted: 'b-gray' };

function outcome(d) {
  if (d.state === 'replayed') {
    return `<span class="sub">Replayed ${esc(fmtDateTime(d.replayedAt))}${d.replayedBy ? ` by ${esc(d.replayedBy)}` : ''}</span>
      <span class="badge ${JOB_STATUS[d.jobStatus] || 'b-gray'}">Job ${esc(d.jobStatus.replace('_', ' '))}</span>`;
  }
  if (d.state === 'dismissed') {
    return `<span class="sub">Dismissed ${esc(fmtDateTime(d.dismissedAt))}${d.dismissedBy ? ` by ${esc(d.dismissedBy)}` : ''}${d.note ? ` · ${esc(d.note)}` : ''}</span>`;
  }
  return `<div class="btn-row" style="flex-wrap:nowrap"><button type="button" class="btn btn-sm" data-dismiss="${esc(d.id)}">Dismiss</button><button type="button" class="btn btn-sm btn-primary" data-replay="${esc(d.id)}">Replay</button></div>`;
}

export async function platformJobs({ query }) {
  const status = STATES.some(([k]) => k === query.get('status')) ? query.get('status') : 'open';
  const type = TYPES.some(([k]) => k === query.get('type')) ? query.get('type') : '';
  const qs = new URLSearchParams({ status, ...(type ? { type } : {}) });
  const [o, failed] = await Promise.all([api('/platform/jobs'), api(`/platform/jobs/failed?${qs}`)]);
  const c = o.counts;
  const href = (s) => `#/platform/jobs?${new URLSearchParams({ status: s, ...(type ? { type } : {}) })}`;
  const open = failed.filter((d) => d.state === 'open');
  return {
    crumb: 'Background Jobs',
    html: `
      <div class="page-head"><div><h1>Background Jobs</h1><p>Queue health across every organization. Jobs retry with backoff; after their last attempt they land here, where you can replay or dismiss them.</p></div></div>
      <div class="metrics" style="grid-template-columns:repeat(5,minmax(0,1fr))">
        <div class="metric static"><span>Queued</span><strong>${c.queued}</strong><small>${esc(waiting(c.queued, c.oldest_queued_sec))}</small></div>
        <div class="metric static"><span>Running</span><strong>${c.running}</strong><small>Claimed by a worker</small></div>
        <div class="metric static"><span>Waiting to retry</span><strong>${c.retrying}</strong><small>Backing off after an error</small></div>
        <div class="metric static"><span>Failed</span><strong ${c.failed ? 'style="color:var(--danger)"' : ''}>${c.failed}</strong><small>Need a replay or dismissal</small></div>
        <div class="metric static"><span>Completed (24 h)</span><strong>${c.completed_24h}</strong><small>Finished successfully</small></div>
      </div>
      <div class="card">
        <div class="card-head">
          <div><h2>Failed Jobs</h2><p>Each gave up after its last attempt. Replaying puts the job back on the queue with fresh attempts; dismissing records that it should not run again.</p></div>
          <select id="jobType" class="input input-sm" aria-label="Job type" style="max-width:240px">
            <option value="">All job types</option>${TYPES.map(([k, l]) => `<option value="${k}" ${k === type ? 'selected' : ''}>${esc(l)}</option>`).join('')}
          </select>
        </div>
        <div class="tabs">${STATES.map(([k, l]) => `<a class="tab ${k === status ? 'active' : ''}" href="${href(k)}">${esc(l)}</a>`).join('')}</div>
        ${open.length ? `<div class="btn-row bulk-bar"><label class="check-inline"><input type="checkbox" id="pickAll"> Select all open</label>
          <button type="button" class="btn btn-sm" id="bulkDismiss" disabled>Dismiss Selected</button>
          <button type="button" class="btn btn-sm btn-primary" id="bulkReplay" disabled>Replay Selected</button></div>` : ''}
        <div class="table-wrap"><table id="failedTable">
          <thead><tr><th></th><th>Job</th><th>Organization</th><th>Error</th><th>Failed</th><th></th></tr></thead>
          <tbody>${failed.map((d) => `<tr>
            <td>${d.state === 'open' ? `<input type="checkbox" data-pick="${esc(d.id)}" aria-label="Select ${esc(d.label)}">` : ''}</td>
            <td><b>${esc(d.label)}</b><span class="sub">${esc(d.about || '—')}</span></td>
            <td>${esc(d.org)}</td>
            <td class="job-error"><code>${esc(d.error)}</code> <button type="button" class="link-btn" data-details="${esc(d.id)}">Details</button></td>
            <td><span class="sub" style="font-size:.84rem;color:inherit">${esc(fmtDateTime(d.failedAt))}</span>${d.attempts ? `<span class="sub">${plural(d.maxAttempts, 'attempt')}</span>` : ''}</td>
            <td>${outcome(d)}</td>
          </tr>`).join('') || `<tr><td colspan="6">${status === 'open' ? 'No failed jobs. Everything that gave up has been handled.' : 'Nothing here.'}</td></tr>`}</tbody>
        </table></div>
      </div>
      <div class="card">
        <div class="card-head"><div><h2>Waiting to Retry (${o.retrying.length})</h2><p>Jobs that hit an error and will try again automatically. Run one now once the cause is fixed.</p></div></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Job</th><th>Organization</th><th>Attempt</th><th>Next try</th><th>Last error</th><th></th></tr></thead>
          <tbody>${o.retrying.map((j) => `<tr>
            <td><b>${esc(j.label)}</b><span class="sub">${esc(j.about || '—')}</span></td><td>${esc(j.org)}</td>
            <td>${j.attempts} of ${j.maxAttempts}</td><td>${esc(fmtDateTime(j.nextRunAt))}</td>
            <td class="job-error"><code>${esc(j.error)}</code></td>
            <td><button type="button" class="btn btn-sm" data-run-now="${esc(j.id)}">Run Now</button></td>
          </tr>`).join('') || '<tr><td colspan="6">No jobs are waiting to retry.</td></tr>'}</tbody>
        </table></div>
      </div>
      <div class="card">
        <div class="card-head"><div><h2>By Job Type</h2><p>Completed in the last 24 hours, and everything pending, retrying or failed now.</p></div></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Job type</th><th>Completed (24 h)</th><th>Pending</th><th>Retrying</th><th>Failed</th></tr></thead>
          <tbody>${o.byType.map((t) => `<tr><td>${esc(t.label)}</td><td>${t.completed}</td><td>${t.pending}</td><td>${t.retrying}</td><td>${t.failed ? `<a href="#/platform/jobs?status=open&type=${esc(t.type)}"><span class="badge b-red">${t.failed}</span></a>` : '0'}</td></tr>`).join('') || '<tr><td colspan="5">No jobs yet.</td></tr>'}</tbody>
        </table></div>
      </div>`,
    mount(root) {
      $('#jobType', root).addEventListener('change', (e) => {
        const p = new URLSearchParams({ status, ...(e.target.value ? { type: e.target.value } : {}) });
        go(`#/platform/jobs?${p}`);
      });
      const table = $('#failedTable', root);
      const picked = () => $$('[data-pick]:checked', table).map((x) => x.dataset.pick);
      const sync = () => {
        const n = picked().length;
        for (const id of ['bulkReplay', 'bulkDismiss']) { const b = $(`#${id}`, root); if (b) b.disabled = !n; }
        const all = $('#pickAll', root);
        if (all) all.checked = n > 0 && n === $$('[data-pick]', table).length;
      };
      const replay = async (ids, btn) => busy(btn, async () => {
        const r = await post('/platform/jobs/failed/replay', { ids });
        toast(`${plural(r.replayed, 'job')} back on the queue${r.skipped ? ` · ${r.skipped} skipped` : ''}`);
        refresh();
      });
      const dismiss = async (ids) => {
        const ok = await confirmModal(ids.length === 1 ? 'Dismiss failed job?' : `Dismiss ${ids.length} failed jobs?`,
          'They stay in the list under Dismissed and will not run again. Add a note for whoever looks next.', { confirmLabel: 'Dismiss', withReason: true });
        if (!ok) return;
        try {
          const r = await post('/platform/jobs/failed/dismiss', { ids, ...(ok.reason.trim() ? { note: ok.reason.trim() } : {}) });
          toast(`${plural(r.dismissed, 'job')} dismissed`);
          refresh();
        } catch (err) { fail(err); }
      };
      table.addEventListener('change', (e) => { if (e.target.matches('[data-pick]')) sync(); });
      table.addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        if (b.dataset.replay) replay([b.dataset.replay], b);
        else if (b.dataset.dismiss) dismiss([b.dataset.dismiss]);
        else if (b.dataset.details) {
          const d = failed.find((x) => x.id === b.dataset.details);
          openModal(`${d.label} · ${d.org}`, `
            <p class="sub" style="margin-bottom:8px">Failed ${esc(fmtDateTime(d.failedAt))}${d.about ? ` · ${esc(d.about)}` : ''} · original job ${esc(d.jobStatus.replace('_', ' '))}</p>
            <h3 class="modal-sub">Error</h3><pre class="doc-text">${esc(d.errorStack)}</pre>
            <h3 class="modal-sub">Payload</h3><pre class="doc-text">${esc(JSON.stringify(d.payload, null, 2))}</pre>`, { wide: true });
        }
      });
      $('#pickAll', root)?.addEventListener('change', (e) => { $$('[data-pick]', table).forEach((x) => { x.checked = e.target.checked; }); sync(); });
      $('#bulkReplay', root)?.addEventListener('click', (e) => replay(picked(), e.currentTarget));
      $('#bulkDismiss', root)?.addEventListener('click', () => dismiss(picked()));
      $$('[data-run-now]', root).forEach((b) => b.addEventListener('click', () => busy(b, async () => {
        await post(`/platform/jobs/${b.dataset.runNow}/run-now`);
        toast('Queued to run now');
        setTimeout(refresh, 1500);
      })));
    }
  };
}
