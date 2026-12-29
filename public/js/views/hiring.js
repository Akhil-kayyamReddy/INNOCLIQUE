// Hiring-team screens: overview, jobs, candidates, interviews, work queue and
// reports, plus their modals. Markup and classes follow the prototype.
import {
  api, post, patch, del, esc, $, $$, toast, fail, openModal, closeModal, bindForm, busy, confirmModal, go, refresh,
  modeBadge, statusBadge, timelineCard, fmtDateTime, fmtMs, plural, session, isHiring, isCandidate,
  INTERVIEWER_ROLES, uploadFile, fmtSize, DOC_ACCEPT, RESUME_ACCEPT, matchEngine, resumeNotice
} from '../core.js';
import { compareCandidates, bulkResumes } from './applicants.js';
import { candidateDirectory } from './candidateDirectory.js';
import { bindQuick, quickActions, quickPanel } from './quickScheduling.js';
import { ratingReport } from '../skill-ratings.js';
import { sourceField, sourceEditor } from './hiringAnalytics.js';
import { openBankPicker } from './bank.js';
import { kitPanel, mountKitPanel } from './kitReview.js';
import { labelChip, labelChips, openManageLabels, openJobLabels } from './labels.js';
import { duplicatesPage, canMerge, openMergePicker, profileDuplicates, mergedProfilesCard, mountProfileDuplicates } from './duplicates.js';

const STAGES = ['applied', 'shortlisted', 'screening', 'interview', 'reviewed', 'offer', 'hired', 'rejected', 'withdrawn'];
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const ROUND_TYPES = ['AI Voice + Human 1:1', 'AI Avatar + Human 1:1', 'AI Voice', 'AI Avatar', 'Human 1:1 Video'];
const ORIGIN_LABEL = { ai_generated: 'AI generated', question_bank: 'From question bank', manual: 'Manual', jd_parsed: 'From JD', expert_contributed: 'Expert contributed' };
/** Toast text after a resume upload: the re-scored matches, or why there were none. */
const uploadMessage = (r, prefix = 'Uploaded') => {
  if (r.noText) return `${prefix} ${r.document.fileName}, but no readable text was found (scanned image?). The match was not changed.`;
  const changes = r.rescored.map((x) => `${x.jobTitle} ${x.before ?? '—'}% → ${x.after}%`);
  return `${prefix} ${r.document.fileName}${changes.length ? ` · match re-scored: ${changes.join(', ')}` : ''}`;
};
const DOC_TYPE_OPTIONS = [['resume', 'Resume'], ['portfolio', 'Portfolio'], ['id_proof', 'ID proof'], ['other', 'Other']];
const isEndedStatus = (code) => ['completed', 'cancelled', 'no_show', 'failed'].includes(code);
/** Statuses in which an assigned interviewer can still accept or decline (matches the API). */
const AWAITING_CALL = ['invited', 'scheduled', 'reschedule_requested'];

/* ================================================================== overview */
export async function overview() {
  const o = await api('/overview');
  if (o.platform) return platformOverview(o);
  const m = o.metrics;
  const maxStage = Math.max(1, ...o.pipeline.map((p) => p.count));
  return {
    crumb: 'Overview',
    html: `
      <div class="page-head">
        <div><h1>Hiring Overview</h1><p>Live snapshot across jobs, candidates, VideoSDK interview rooms, and shared queue.</p></div>
        <div class="btn-row">
          <a class="btn" href="#/queue">Open Work Queue (${m.openTasks})</a>
          ${isHiring() ? '<button type="button" class="btn btn-primary" id="homeSchedule">Schedule interview</button>' : ''}
          <button type="button" class="btn btn-primary" id="quickCreateJob">+ Create Job</button>
        </div>
      </div>
      <div class="metrics">
        <a class="metric" href="#/jobs"><span>Open Jobs</span><strong>${m.open_jobs}</strong><small>${m.jobs} total role${m.jobs === 1 ? '' : 's'}</small></a>
        <a class="metric" href="#/candidates"><span>Candidates</span><strong>${m.candidates}</strong><small>Active pipeline</small></a>
        <a class="metric" href="#/interviews"><span>Scheduled Interviews</span><strong>${m.scheduled}</strong><small>AI Voice, Avatar & Human</small></a>
        <a class="metric" href="#/queue"><span>Open Queue Tasks</span><strong>${m.openTasks}</strong><small>Shared team queue</small></a>
      </div>
      ${isHiring() ? quickPanel : ''}
      <div class="grid-2">
        <div class="card">
          <div class="card-head">
            <div><h2>Upcoming Interviews</h2><p>Click Launch Room to preview the unified VideoSDK experience.</p></div>
            <a class="btn btn-sm" href="#/interviews">View all</a>
          </div>
          <div class="table-wrap"><table>
            <thead><tr><th>Candidate</th><th>Format</th><th>Schedule</th><th>Action</th></tr></thead>
            <tbody>${o.upcoming.map((i) => `<tr>
              <td><b>${esc(i.candidateName)}</b><span class="sub">${esc(i.jobTitle)}</span></td>
              <td>${modeBadge(i.mode)}</td>
              <td>${esc(i.date)} · ${esc(i.time)}</td>
              <td><a class="btn btn-sm btn-primary" href="#/room/${esc(i.id)}">Launch Room</a></td>
            </tr>`).join('') || '<tr><td colspan="4">No scheduled interviews.</td></tr>'}</tbody>
          </table></div>
        </div>
        <div>
          <div class="card">
            <div class="card-head"><h2>Candidate Pipeline</h2>${['org_admin','recruiter'].includes(session.me.role)?'<a href="#/analytics">Hiring Analytics →</a>':''}</div>
            ${o.pipeline.map((p) => `<div class="bar-row"><span>${esc(p.stage)}</span><div class="bar-track"><div class="bar-fill" style="width:${Math.round((p.count / maxStage) * 100)}%"></div></div><b>${p.count}</b></div>`).join('') || '<p class="sub">No candidates yet.</p>'}
          </div>
          <div class="card">
            <div class="card-head"><div><h2>Shared Queue · Needs Attention</h2></div><a class="btn btn-sm" href="#/queue">Manage</a></div>
            ${o.tasks.map((t) => `<div class="list-item">
              <div><b>${esc(t.title)}</b><span class="sub">${esc(t.detail)}</span></div>
              <span class="badge ${t.owner ? 'b-blue' : 'b-amber'}">${esc(t.owner || 'Unclaimed')}</span>
            </div>`).join('') || '<p class="sub">All queue tasks resolved.</p>'}
          </div>
        </div>
      </div>`,
    mount(root) {
      $('#quickCreateJob', root).addEventListener('click', openCreateJobModal);
      $('#homeSchedule',root)?.addEventListener('click', e => busy(e.currentTarget, () => openScheduleModal()));
      if (isHiring()) bindQuick(root, openScheduleModal, showScheduled);
    }
  };
}

function platformOverview(o) {
  return {
    crumb: 'Overview',
    html: `
      <div class="page-head">
        <div><h1>Platform Superadmin Overview</h1><p>Multi-tenant operations hosted in India (ap-south-1).</p></div>
        <a class="btn btn-primary" href="#/platform/orgs?new=1">Provision Organization</a>
      </div>
      <div class="metrics">
        <a class="metric" href="#/platform/orgs"><span>Active Tenants</span><strong>${o.metrics.tenants}</strong><small>Isolated tenant partitions</small></a>
        <a class="metric" href="#/platform/orgs"><span>Monthly Interviews</span><strong>${o.metrics.monthInterviews}</strong><small>Launch target: ~500/mo</small></a>
        <a class="metric" href="#/platform/plans"><span>Billing Currency</span><strong>INR (₹)</strong><small>GST invoices in INR</small></a>
        <a class="metric" href="#/platform/ai"><span>Media Provider</span><strong>VideoSDK</strong><small>Unified Voice / Avatar / 1:1</small></a>
      </div>
      <div class="card">
        <div class="card-head"><div><h2>Customer Organizations</h2><p>Strict tenant data & media isolation, enforced by PostgreSQL row-level security.</p></div></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Organization</th><th>Region</th><th>Monthly Usage</th><th>Status</th></tr></thead>
          <tbody>${o.orgs.map((g) => `<tr><td><b>${esc(g.name)}</b><span class="sub">${esc(g.plan || '—')} plan</span></td><td>${esc(g.region)}</td><td>${g.monthInterviews} interviews</td><td>${statusBadge(g.status)}</td></tr>`).join('') || '<tr><td colspan="4">No organizations yet.</td></tr>'}</tbody>
        </table></div>
      </div>`
  };
}

/* ================================================================== jobs */
export async function jobs({ params, query }) {
  if (params[0]) return jobDetail(params[0]);
  const [list, { labels }] = await Promise.all([api('/jobs'), api('/job-labels')]);
  let label = labels.some((l) => l.id === query.get('label')) ? query.get('label') : '';
  const rows = (items) => items.map((j) => `<tr>
    <td><b>${esc(j.title)}</b><span class="sub">${esc(j.department)} · Benchmark ${j.benchmark}%</span>${labelChips(j.labels)}</td>
    <td><span class="badge b-blue">${esc(j.roundType)}</span></td>
    <td>${plural(j.questionCount, 'question')}</td>
    <td>${plural(j.candidateCount, 'candidate')}</td>
    <td>${statusBadge(j.status)}</td>
    <td><div class="btn-row"><a class="btn btn-sm" href="#/jobs/${esc(j.id)}">Open</a>
      ${j.status === 'Open' ? `<button type="button" class="btn btn-sm" data-schedule-job="${esc(j.id)}">Schedule</button>` : ''}</div></td>
  </tr>`).join('') || '<tr><td colspan="6">No jobs match your search.</td></tr>';
  return {
    crumb: 'Jobs',
    html: `
      <div class="page-head">
        <div><h1>Jobs & AI Question Setup</h1><p>Create roles manually or from a JD file, auto-generate questions and sample answers, and pick interview rounds.</p></div>
        <div class="btn-row">
          <button type="button" class="btn" id="jobsSchedule">Schedule interview</button>
          <button type="button" class="btn btn-primary" id="openCreateJob">+ Create Job</button>
        </div>
      </div>
      <div class="search-bar">
        <input type="search" class="input" id="jobSearch" placeholder="Search jobs by title or department..." style="min-width:260px">
        <label class="inline-label">Label: <select id="jobLabel" class="input"><option value="">All jobs</option>${labels.map((l) => `<option value="${esc(l.id)}" ${l.id === label ? 'selected' : ''}>${esc(l.name)} (${l.jobs})</option>`).join('')}</select></label>
        <button type="button" class="btn" id="manageLabels">Manage Labels</button>
      </div>
      <div class="card"><div class="table-wrap"><table>
        <thead><tr><th>Role</th><th>Round Setup</th><th>Questions</th><th>Candidates</th><th>Status</th><th></th></tr></thead>
        <tbody id="jobRows">${rows(list.filter((j) => !label || j.labels.some((l) => l.id === label)))}</tbody>
      </table></div></div>
      ${quickPanel}`,
    mount(root) {
      bindQuick(root, openScheduleModal, showScheduled);
      $('#jobsSchedule',root).onclick = e => busy(e.currentTarget, () => openScheduleModal());
      $('#jobRows',root).onclick = e => {
        const button = e.target.closest('[data-schedule-job]');
        if (button) busy(button, () => openScheduleModal({jobId:button.dataset.scheduleJob}));
      };
      $('#openCreateJob', root).addEventListener('click', openCreateJobModal);
      $('#manageLabels', root).addEventListener('click', (e) => busy(e.currentTarget, openManageLabels));
      const apply = () => {
        const q = $('#jobSearch', root).value.toLowerCase();
        const shown = list.filter((j) => `${j.title} ${j.department}`.toLowerCase().includes(q) && (!label || j.labels.some((l) => l.id === label)));
        $('#jobRows', root).innerHTML = rows(shown) || '<tr><td colspan="6">No jobs match these filters.</td></tr>';
      };
      $('#jobSearch', root).addEventListener('input', apply);
      $('#jobLabel', root).addEventListener('change', (e) => {
        label = e.target.value;
        history.replaceState(null, '', `#/jobs${label ? `?label=${encodeURIComponent(label)}` : ''}`);
        apply();
      });
    }
  };
}

async function jobDetail(id) {
  const [job, plans] = await Promise.all([api(`/jobs/${id}`),api(`/interviews/schedule-options?view=job&jobId=${encodeURIComponent(id)}`)]);
  const byApp = new Map(plans.map(plan => [plan.applicationId,plan]));
  const appRow = (a) => {
    const plan = byApp.get(a.id);
    const iv = a.interview;
    const live = iv && ['Scheduled', 'In progress', 'Reschedule requested', 'Invited'].includes(iv.status);
    return `<tr>
      <td><a href="#/candidates/${esc(a.candidate.id)}"><b>${esc(a.candidate.name)}</b></a><span class="sub">${esc(a.candidate.email)}</span></td>
      <td><span class="badge b-blue" title="${esc(a.matchRationale || '')}">${a.match ?? '—'}% match</span><span class="sub">${esc(matchEngine(a.engine))}</span></td>
      <td><select class="input input-sm" data-stage-app="${esc(a.id)}">${STAGES.map((s) => `<option value="${s}" ${cap(s) === a.stage ? 'selected' : ''}>${cap(s)}</option>`).join('')}</select></td>
      <td>${iv ? `<div>${modeBadge(iv.mode)}<span class="sub" style="margin-top:3px">${iv.date ? `${esc(iv.date)} · ${esc(iv.time)} ${esc(iv.tz)} · ${esc(iv.interviewer)}` : "No time reserved"} (${esc(iv.status)})</span></div>` : '<span class="sub">Not scheduled yet</span>'}</td>
      <td>${a.scoreboard?.total != null && a.scoreboard.rounds > 0 ? `<b>#${a.scoreboard.rank ?? '—'}</b> · ${Math.round(a.scoreboard.total)}<span class="sub">${esc(a.scoreboard.verdict || '')}</span>` : '<span class="sub">—</span>'}</td>
      <td>${live && !iv.date ? '<a class="btn btn-sm" href="#/interviews">Manage invitation</a>' : live
        ? `<div class="btn-row"><a class="btn btn-sm btn-primary" href="#/room/${esc(iv.id)}">Launch Room</a><button type="button" class="btn btn-sm" data-resched="${esc(iv.id)}">Reschedule</button></div>`
        : plan ? `<b>${esc(plan.round)} · ${esc(plan.mode)}</b>${quickActions(plan)}`
        : job.status === 'Open' ? `<button type="button" class="btn btn-sm" data-sched-cand="${esc(a.candidate.id)}">Schedule Round</button>` : '—'}</td>
    </tr>`;
  };
  return {
    crumb: `Jobs / ${job.title}`,
    html: `
      <div class="page-head">
        <div>
          <a class="btn btn-sm" href="#/jobs" style="margin-bottom:8px">← Back to Jobs</a>
          <h1>${esc(job.title)}</h1>
          <p>${esc(job.department)} · ${esc(job.roundType)} · Benchmark ${job.benchmark}/100 · ${plural(job.positions, 'open position')}</p>
          <div class="label-chips" style="margin-top:8px">${job.labels.map(labelChip).join('')}<button type="button" class="btn btn-sm" id="editLabels">${job.labels.length ? 'Edit Labels' : '+ Add Labels'}</button></div>
        </div>
        <div class="btn-row">
          <select class="input" id="jobStatus" aria-label="Job status">${['draft', 'open', 'paused', 'filled', 'closed'].map((s) => `<option value="${s}" ${cap(s) === job.status ? 'selected' : ''}>${cap(s)}</option>`).join('')}</select>
          <button type="button" class="btn" id="bulkResumes">Import résumés</button>
          <button type="button" class="btn" id="importToJob">Import CSV</button>
          <button type="button" class="btn btn-primary" id="addCandToJob">+ Add Candidate</button>
        </div>
      </div>
      <div class="card">
        <div class="card-head">
          <div><h2>Role Description</h2><p>${esc(job.department)} · Target Benchmark ${job.benchmark}% · ${esc(job.roundType)}</p></div>
          ${statusBadge(job.status)}
        </div>
        ${job.mustHaveSkills?.length ? `<p style="margin-bottom:8px">${job.mustHaveSkills.map((s) => `<span class="badge b-gray" style="margin:0 4px 4px 0">${esc(s)}</span>`).join('')}</p>` : ''}
        <p style="font-size:.9rem;color:var(--copy);line-height:1.6;white-space:pre-wrap">${esc(job.description)}</p>
        ${job.rounds.length ? `<p class="sub" style="margin-top:10px"><b>Rounds:</b> ${job.rounds.map((r) => `${esc(r.order)}. ${esc(r.title)} (${esc(r.modeLabel)}, ${r.duration} min, pass ${r.passingScore})`).join(' → ')}</p>` : ''}
        <div class="btn-row" style="margin-top:12px;align-items:center">
          <b class="sub" style="margin:0">JD files:</b>
          ${job.documents.map((d) => `<span class="doc-chip"><a href="/api/jobs/${esc(job.id)}/documents/${esc(d.id)}" download title="${esc(fmtSize(d.size))}${d.uploadedBy ? ` · ${esc(d.uploadedBy)}` : ''}">${esc(d.fileName)}</a><button type="button" data-del-jd="${esc(d.id)}" aria-label="Remove ${esc(d.fileName)}">×</button></span>`).join('') || '<span class="sub" style="margin:0">None attached</span>'}
          <label class="btn btn-sm" for="jdAttach" style="cursor:pointer">Attach JD File</label>
          <input type="file" id="jdAttach" accept="${DOC_ACCEPT}" hidden>
        </div>
      </div>
      <div class="card">
        <div class="card-head"><div><h2>Candidates & Interview Schedules (${job.applications.length})</h2><p>Track each candidate's pipeline stage, scheduled VideoSDK round and weighted scoreboard rank.</p></div><button class="btn btn-sm" id="compareApplicants" ${job.applications.length > 1 ? '' : 'disabled'}>Compare candidates</button></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Candidate</th><th>AI Match</th><th>Stage</th><th>Interview Schedule</th><th>Scoreboard</th><th>Action</th></tr></thead>
          <tbody id="jobApplicants">${job.applications.map(appRow).join('') || '<tr><td colspan="6">No candidates attached yet.</td></tr>'}</tbody>
        </table></div>
      </div>
      <div class="card">
        <div class="card-head">
          <div><h2>Interview Questions & AI Rubrics (${job.questions.length})</h2><p>Auto-generated or custom questions used in AI Voice/Avatar screening and Human 1:1 rooms.</p></div>
          <div class="btn-row">
            <button type="button" class="btn btn-sm" id="addQ">+ Add Question</button>
            <button type="button" class="btn btn-sm" id="bankQ">From Question Bank</button>
            <button type="button" class="btn btn-sm btn-primary" id="genQ">✧ Generate AI Question</button>
          </div>
        </div>
        ${kitPanel(job)}
        ${job.questions.map((q, i) => `
          <div class="list-item" style="align-items:flex-start">
            <div style="flex:1">
              <div style="font-weight:650;margin-bottom:4px">Q${i + 1}. ${esc(q.q)}</div>
              <div class="sub"><b>Sample answer / rubric:</b> ${esc(q.sample)}</div>
              <div class="sub" style="margin-top:3px">${esc(q.roundTitle)} · ${esc((q.type || '').replace(/_/g, ' '))} · ${ORIGIN_LABEL[q.origin] || 'Manual'}</div>
            </div>
            <div class="btn-row" style="flex-wrap:nowrap">
              ${q.inBank ? '' : `<button type="button" class="btn btn-sm" data-save-bank="${esc(q.id)}" title="Reuse this question in other jobs">Save to Bank</button>`}
              <button type="button" class="btn btn-sm btn-danger" data-del-q="${esc(q.id)}" aria-label="Remove question">Remove</button>
            </div>
          </div>`).join('') || '<p class="sub">No questions yet. Generate one with AI or add your own.</p>'}
      </div>
      ${timelineCard('Job Activity Timeline', 'Chronological history of who did what on this role.', job.timeline)}`,
    mount(root) {
      $('#addCandToJob', root).addEventListener('click', () => openAddCandidateModal(job.id));
      $('#editLabels', root).addEventListener('click', (e) => busy(e.currentTarget, () => openJobLabels(job)));
      $('#jdAttach', root).addEventListener('change', async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        try { await uploadFile(`/jobs/${job.id}/documents`, file); toast(`Attached ${file.name}`); refresh(); } catch (err) { fail(err); e.target.value = ''; }
      });
      $$('[data-del-jd]', root).forEach((b) => b.addEventListener('click', async () => {
        if (!(await confirmModal('Remove JD file?', 'The file is deleted. The job description text on this page is not changed.', { confirmLabel: 'Remove', danger: true }))) return;
        try { await del(`/jobs/${job.id}/documents/${b.dataset.delJd}`); toast('JD file removed'); refresh(); } catch (err) { fail(err); }
      }));
      $('#bulkResumes', root).onclick = () => bulkResumes(job);
      $('#compareApplicants', root).onclick = () => compareCandidates(job.applications);
      $('#importToJob', root).addEventListener('click', () => openImportModal(job.id));
      $('#jobStatus', root).addEventListener('change', async (e) => {
        try { await patch(`/jobs/${job.id}`, { status: e.target.value }); toast(`Job marked ${e.target.value}`); refresh(); } catch (err) { fail(err); }
      });
      $$('[data-stage-app]', root).forEach((sel) => sel.addEventListener('change', async () => {
        try { await post(`/applications/${sel.dataset.stageApp}/stage`, { stage: sel.value }); toast('Stage updated'); } catch (err) { fail(err); refresh(); }
      }));
      bindQuick(root, openScheduleModal, showScheduled, plans);
      $$('[data-sched-cand]', root).forEach((b) => b.addEventListener('click', () => openScheduleModal({ candidateId: b.dataset.schedCand, jobId: job.id })));
      $$('[data-resched]', root).forEach((b) => b.addEventListener('click', () => openRescheduleModal(b.dataset.resched)));
      $('#genQ', root).addEventListener('click', (e) => busy(e.currentTarget, async () => {
        e.currentTarget.textContent = 'Generating…';
        const r = await post(`/jobs/${job.id}/questions/generate`, { count: 1 });
        toast(`Added ${plural(r.added, 'question')} (${r.questionEngine === 'claude' ? 'Claude' : 'rules engine'})`);
        refresh();
      }));
      $('#addQ', root).addEventListener('click', () => {
        const box = openModal('Add Interview Question', `
          <form id="qForm">
            <div class="field"><label>Round</label><select name="roundId" class="input">${job.rounds.map((r) => `<option value="${esc(r.id)}">${esc(r.title)}</option>`).join('')}</select></div>
            <div class="field"><label>Question</label><textarea name="q" class="input" rows="2" required minlength="5"></textarea></div>
            <div class="field"><label>Sample answer / rubric</label><textarea name="sample" class="input" rows="3" required minlength="3"></textarea></div>
            <div class="field"><label>Type</label><select name="type" class="input">${['technical', 'behavioral', 'system_design', 'coding', 'standard'].map((t) => `<option value="${t}">${t.replace('_', ' ')}</option>`).join('')}</select></div>
            <button type="submit" class="btn btn-primary" style="width:100%">Add Question</button>
          </form>`);
        bindForm($('#qForm', box), async (d) => { await post(`/jobs/${job.id}/questions`, d); closeModal(); toast('Question added'); refresh(); });
      });
      mountKitPanel(root, job);
      $('#bankQ', root).addEventListener('click', (e) => busy(e.currentTarget, () => openBankPicker(job)));
      $$('[data-save-bank]', root).forEach((b) => b.addEventListener('click', () => busy(b, async () => {
        await post(`/jobs/${job.id}/questions/${b.dataset.saveBank}/save-to-bank`);
        toast('Saved to your question bank');
        refresh();
      })));
      $$('[data-del-q]', root).forEach((b) => b.addEventListener('click', async () => {
        if (!(await confirmModal('Remove question?', 'This question will no longer be asked in new interviews.', { confirmLabel: 'Remove', danger: true }))) return;
        try { await del(`/jobs/${job.id}/questions/${b.dataset.delQ}`); toast('Question removed'); refresh(); } catch (err) { fail(err); }
      }));
    }
  };
}

export function openCreateJobModal() {
  const box = openModal('Create Job & AI Questions', `
    <form id="createJobForm">
      <div class="field-row">
        <div class="field"><label>Job Title</label><input name="title" class="input" placeholder="e.g. Backend Engineer" required minlength="2"></div>
        <div class="field"><label>Department</label><input name="department" class="input" placeholder="e.g. Engineering" required></div>
      </div>
      <div class="field-row">
        <div class="field"><label>Interview Rounds</label><select name="roundType" class="input">${ROUND_TYPES.map((r) => `<option>${r}</option>`).join('')}</select></div>
        <div class="field"><label>Score Benchmark (%)</label><input name="benchmark" type="number" class="input" value="75" min="1" max="100" required></div>
      </div>
      <div class="field-row">
        <div class="field"><label>Open Positions</label><input name="positions" type="number" class="input" value="1" min="1" max="500"></div>
        <div class="field"><label>Work Mode</label><select name="workMode" class="input"><option value="">—</option><option value="onsite">Onsite</option><option value="hybrid">Hybrid</option><option value="remote">Remote</option></select></div>
      </div>
      <div class="field">
        <label for="jdFile">Upload JD File (PDF, Word or text) or Paste Job Description</label>
        <input type="file" id="jdFile" accept="${DOC_ACCEPT}" class="input" style="margin-bottom:6px">
        <span class="sub" id="jdFileNote" style="margin-bottom:6px"></span>
        <textarea name="description" id="jdDesc" class="input" rows="4" placeholder="Paste the job description..." required minlength="10"></textarea>
      </div>
      <div class="btn-row" style="margin-bottom:12px"><button type="button" class="btn btn-sm" id="previewQ">✧ Auto-Generate AI Questions & Sample Answers</button></div>
      <div id="previewArea" style="margin-bottom:12px"></div>
      <button type="submit" class="btn btn-primary" style="width:100%">Save Job</button>
    </form>`, { wide: true });
  let preview = null;
  let jdFile = null;
  $('#jdFile', box).addEventListener('change', async (e) => {
    const f = e.target.files[0];
    jdFile = null;
    $('#jdFileNote', box).textContent = '';
    if (!f) return;
    $('#jdFileNote', box).textContent = 'Reading file…';
    try {
      const jd = await uploadFile('/jobs/parse-jd', f);
      const form = $('#createJobForm', box);
      if (!form.title.value.trim() && jd.title) form.title.value = jd.title;
      $('#jdDesc', box).value = jd.description;
      jdFile = f;
      preview = null;
      $('#previewArea', box).innerHTML = '';
      $('#jdFileNote', box).textContent = `Read ${jd.description.length.toLocaleString('en-IN')} characters from ${jd.fileName}${jd.skills.length ? ` · skills: ${jd.skills.join(', ')}` : ''}. The file is attached to the job when you save.`;
    } catch (err) {
      e.target.value = '';
      $('#jdFileNote', box).textContent = '';
      fail(err);
    }
  });
  $('#previewQ', box).addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const f = Object.fromEntries(new FormData($('#createJobForm', box)));
    if (!f.title.trim()) return toast('Enter a job title first.', 'error');
    e.currentTarget.textContent = 'Generating…';
    preview = await post('/jobs/preview-questions', { title: f.title, department: f.department, description: f.description });
    $('#previewArea', box).innerHTML = `
      <span class="badge b-green">${plural(preview.questions.length, 'question')} · ${preview.engine === 'claude' ? 'Claude' : 'rules engine'}</span>
      ${preview.skills?.length ? `<span class="sub" style="margin-top:4px">Detected skills: ${esc(preview.skills.join(', '))}</span>` : ''}
      ${preview.questions.map((q, i) => `<div class="list-item" style="display:block"><b>Q${i + 1}. ${esc(q.q)}</b><span class="sub">${esc(q.sample)}</span></div>`).join('')}`;
  }));
  bindForm($('#createJobForm', box), async (d) => {
    const body = { title: d.title, department: d.department, roundType: d.roundType, benchmark: Number(d.benchmark), positions: Number(d.positions || 1), description: d.description };
    if (d.workMode) body.workMode = d.workMode;
    if (preview) { body.questions = preview.questions; body.mustHaveSkills = preview.skills; body.generateQuestions = false; }
    const job = await post('/jobs', body);
    let attachNote = '';
    if (jdFile) {
      try { await uploadFile(`/jobs/${job.id}/documents`, jdFile); attachNote = ' · JD file attached'; } catch (err) { attachNote = ` · JD file not attached: ${err.message}`; }
    }
    closeModal();
    toast(`Job created with ${plural(job.questions?.length || job.questionCount || 0, 'question')}${attachNote}`);
    go(`#/jobs/${job.id}`);
  });
}

/* ================================================================== candidates */
export async function candidates({ params }) {
  if (params[0] === 'duplicates') return duplicatesPage();
  if (params[0]) return candidateDetail(params[0]);
  return candidateDirectory({ openScheduleModal, openAddCandidateModal, openImportModal });
}

async function candidateDetail(id) {
  const c = await api(`/candidates/${id}`);
  return {
    crumb: `Candidates / ${c.name}`,
    html: `
      <div class="page-head">
        <div>
          <a class="btn btn-sm" href="#/candidates" style="margin-bottom:8px">← Back to Candidates</a>
          <h1>${esc(c.name)}</h1>
          <p>${esc(c.email)}${c.phone ? ` · ${esc(c.phone)}` : ''} · ${esc(c.jobTitle || 'Unassigned role')} · AI Match ${c.match ?? '—'}%</p>
        </div>
        <div class="btn-row">
          ${canMerge() ? '<button type="button" class="btn" id="mergeCand">Merge Duplicate…</button>' : ''}
          <button type="button" class="btn" id="sendComms">Send Email / SMS</button>
          <button type="button" class="btn btn-primary" id="schedCand">+ Schedule Round</button>
        </div>
      </div>
      ${profileDuplicates(c)}
      <div class="grid-2">
        <div class="card">
          <div class="card-head"><div><h2>Profile & Resume Summary</h2><p>${esc(c.location || '')}${c.experienceYears != null ? ` · ${c.experienceYears} yrs` : ''} · Original entry via ${esc((c.source || 'manual').replace('_', ' '))}</p></div><div class="btn-row">${c.stage ? `<span class="badge b-blue">${esc(c.stage)}</span>` : ''}${c.otpVerified ? '<span class="badge b-green">OTP Verified</span>' : ''}</div></div>
          <p style="font-size:.88rem;color:var(--copy);white-space:pre-wrap">${esc(c.resume || 'No resume summary yet.')}</p>
        </div>
        <div class="card">
          <div class="card-head"><div><h2>Applications (${c.applications.length})</h2></div></div>
          ${c.applications.map((a) => `<div class="list-item">
            <div><a href="#/jobs/${esc(a.jobId)}"><b>${esc(a.jobTitle)}</b></a><span class="sub">${esc(matchEngine(a.engine))}</span><span class="sub">${esc(a.rationale || '')}</span>
              ${['org_admin','recruiter'].includes(session.me.role)?sourceEditor(a):''}</div>
            <div class="btn-row"><span class="badge b-blue">${a.match ?? '—'}%</span>
              <select class="input input-sm" data-stage-app="${esc(a.id)}">${STAGES.map((s) => `<option value="${s}" ${cap(s) === a.stage ? 'selected' : ''}>${cap(s)}</option>`).join('')}</select></div>
          </div>`).join('')}
        </div>
      </div>
      <div class="card">
        <div class="card-head"><div><h2>Interview Schedules (${c.interviews.length})</h2></div></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Format</th><th>Role</th><th>Date & Time</th><th>Interviewer</th><th>Status</th><th>Action</th></tr></thead>
          <tbody>${c.interviews.map((i) => `<tr>
            <td>${modeBadge(i.mode)}</td><td>${esc(i.jobTitle)}</td>
            <td>${i.date ? `${esc(i.date)} · ${esc(i.time)} ${esc(i.tz)}` : "No time reserved"}</td><td>${esc(i.interviewer)}</td><td>${statusBadge(i.status)}</td>
            <td><div class="btn-row">${i.status === 'Completed' || i.hasScorecard ? `<a class="btn btn-sm" href="#/reports/${esc(i.id)}">View Evidence</a>` : ''}${i.date && !/complet|cancel/i.test(i.status) ? `<a class="btn btn-sm btn-primary" href="#/room/${esc(i.id)}">Launch Room</a>` : ''}</div></td>
          </tr>`).join('') || '<tr><td colspan="6">No interviews scheduled yet.</td></tr>'}</tbody>
        </table></div>
      </div>
      <div class="card">
        <div class="card-head">
          <div><h2>Resume & Documents (${c.documents.length})</h2><p>PDF, DOCX or text up to 5 MB. Résumés also support JPG and PNG scans. ${esc(resumeNotice())}</p></div>
          <div class="btn-row" style="flex-wrap:nowrap">
            <select id="docType" class="input input-sm" aria-label="Document type">${DOC_TYPE_OPTIONS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select>
            <label class="btn btn-sm btn-primary" for="docFile" style="cursor:pointer">Upload File</label>
            <input type="file" id="docFile" accept="${RESUME_ACCEPT}" hidden>
          </div>
        </div>
        ${c.documents.map((d) => `
          <div class="list-item" style="align-items:flex-start">
            <div style="flex:1;min-width:0">
              <b>${esc(d.fileName)}</b> ${d.primary ? '<span class="badge b-green">Primary resume</span>' : `<span class="badge b-gray">${esc(d.typeLabel)}</span>`}
              ${d.ocrPages ? `<span class="badge b-blue">OCR · ${plural(d.ocrPages,'page')}</span>` : ''}
              ${d.primary ? `<button class="btn btn-sm" type="button" data-rematch="${esc(d.id)}">Recheck résumé</button>` : ''}
              <span class="sub">${esc(fmtSize(d.size))} · uploaded ${esc(fmtDateTime(d.uploadedAt))}${d.uploadedBy ? ` by ${esc(d.uploadedBy)}` : ''}${d.expiresAt ? ` · kept until ${esc(fmtDateTime(d.expiresAt, { time: false }))}` : ''}</span>
              ${d.textChars ? `<details class="doc-details"><summary>Extracted text (${d.textChars.toLocaleString('en-IN')} characters)</summary><pre class="doc-text">${esc(d.textPreview)}${d.textChars > d.textPreview.length ? '\n…' : ''}</pre></details>` : '<span class="sub">No readable text (scanned image?).</span>'}
            </div>
            <div class="btn-row" style="flex-wrap:nowrap">
              <a class="btn btn-sm" href="/api/candidates/${esc(c.id)}/documents/${esc(d.id)}" download>Download</a>
              <button type="button" class="btn btn-sm btn-danger" data-del-doc="${esc(d.id)}">Delete</button>
            </div>
          </div>`).join('') || '<p class="sub">No files yet. Upload a resume to score it against the job automatically.</p>'}
      </div>
      ${c.scorecards.length ? `<div class="card">
        <div class="card-head"><div><h2>Scorecards (${c.scorecards.length})</h2></div></div>
        ${c.scorecards.map((s) => `<div class="list-item"><div><b>Score: ${s.score}/100 · ${esc(s.verdict)}</b><span class="sub">${esc(s.jobTitle)} · ${esc(fmtDateTime(s.at))}${s.antiSpoof ? ` · ${esc(s.antiSpoof)}` : ''}</span></div>${s.interviewId ? `<a class="btn btn-sm" href="#/reports/${esc(s.interviewId)}">View Evidence</a>` : ''}</div>`).join('')}
      </div>` : ''}
      ${mergedProfilesCard(c)}
      ${timelineCard('Candidate Timeline & History', `Complete chronological timeline of invites, OTP/consent, interviews, and actions for ${c.name}.`, c.timeline)}`,
    mount(root) {
      $('#schedCand', root).addEventListener('click', () => openScheduleModal({ candidateId: c.id, jobId: c.jobId }));
      $('#sendComms', root).addEventListener('click', () => openSendCommsModal({ candidateId: c.id }));
      $('#mergeCand', root)?.addEventListener('click', () => openMergePicker(c));
      mountProfileDuplicates(root, c);
      $$('[data-stage-app]', root).forEach((sel) => sel.addEventListener('change', async () => {
        try { await post(`/applications/${sel.dataset.stageApp}/stage`, { stage: sel.value }); toast('Stage updated'); refresh(); } catch (err) { fail(err); refresh(); }
      }));
      $$('[data-source-app]',root).forEach(sel=>sel.onchange=async()=>{
        sel.disabled=true;
        try {
          await patch(`/applications/${sel.dataset.sourceApp}/source`,{acquisitionSource:sel.value || null});
          toast('Recruiting source updated');
        } catch (err) { fail(err); }
        finally { refresh(); }
      });
      $('#docType',root).onchange = e => { $('#docFile',root).accept = e.target.value==='resume' ? RESUME_ACCEPT : DOC_ACCEPT; };
      $$('[data-rematch]',root).forEach(b=>b.onclick=()=>busy(b,async()=>{
        const r=await post(`/candidates/${c.id}/documents/${b.dataset.rematch}/rematch`);
        toast(`Rechecked ${plural(r.rescored.length,'application')} · ${matchEngine(r.rescored[0]?.engine)}`);
        refresh();
      }));
      $('#docFile', root).addEventListener('change', async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        const label = $('label[for=docFile]', root);
        label.textContent = 'Uploading…';
        try {
          const r = await uploadFile(`/candidates/${c.id}/documents?type=${$('#docType', root).value}`, file);
          toast(uploadMessage(r), r.noText ? 'error' : 'info');
          refresh();
        } catch (err) { fail(err); label.textContent = 'Upload File'; e.target.value = ''; }
      });
      $$('[data-del-doc]', root).forEach((b) => b.addEventListener('click', async () => {
        if (!(await confirmModal('Delete file?', 'The file and its extracted text are deleted permanently. Match scores are not changed.', { confirmLabel: 'Delete', danger: true }))) return;
        try { await del(`/candidates/${c.id}/documents/${b.dataset.delDoc}`); toast('File deleted'); refresh(); } catch (err) { fail(err); }
      }));
    }
  };
}

export async function openAddCandidateModal(presetJobId = '') {
  const jobsList = await api('/jobs').catch(fail);
  if (!jobsList) return;
  if (!jobsList.length) return toast('Create a job first.', 'error');
  const box = openModal('Add Candidate', `
    <form id="addCandForm">
      <div class="field-row">
        <div class="field"><label>Full Name</label><input name="name" class="input" required minlength="2"></div>
        <div class="field"><label>Email</label><input name="email" type="email" class="input" required></div>
      </div>
      <div class="field-row">
        <div class="field"><label>Phone (optional)</label><input name="phone" class="input" placeholder="+91…"></div>
        <div class="field"><label>Location (optional)</label><input name="location" class="input"></div>
      </div>
      <div class="field"><label>Job Role</label><select name="jobId" class="input">${jobsList.map((j) => `<option value="${esc(j.id)}" ${j.id === presetJobId ? 'selected' : ''}>${esc(j.title)}</option>`).join('')}</select></div>
      ${sourceField()}
      <div class="field"><label>Resume Summary</label><textarea name="resume" class="input" rows="3" placeholder="e.g. 5 yrs React & AWS · Bengaluru"></textarea></div>
      <div class="field"><label for="candResume">Resume File (optional · PDF, DOCX, text, JPG or PNG up to 5 MB)</label><input type="file" id="candResume" name="resumeFile" accept="${RESUME_ACCEPT}" class="input"><small>${esc(resumeNotice())}</small></div>
      <button type="submit" class="btn btn-primary" style="width:100%">Add Candidate</button>
    </form>`);
  bindForm($('#addCandForm', box), async (d) => {
    const body = { name: d.name, email: d.email, jobId: d.jobId, resume: d.resume || '' };
    if (d.phone) body.phone = d.phone;
    if (d.location) body.location = d.location;
    if (d.acquisitionSource) body.acquisitionSource = d.acquisitionSource;
    const r = await post('/candidates', body);
    const added = r.reused ? `${r.name} already existed — linked to ${r.jobTitle}` : `${r.name} added`;
    const file = d.resumeFile;
    if (file && file.size) {
      $('#addCandForm [type=submit]', box).textContent = 'Reading resume…';
      try {
        const up = await uploadFile(`/candidates/${r.id}/documents?type=resume`, file);
        closeModal();
        toast(uploadMessage(up, `${added} · resume`), up.noText ? 'error' : 'info');
      } catch (err) {
        closeModal();
        toast(`${added}, but the resume upload failed: ${err.message}`, 'error');
      }
      return refresh();
    }
    closeModal();
    toast(`${added} · ${r.match}% match`);
    refresh();
  });
}

export async function openImportModal(presetJobId = '') {
  const jobsList = await api('/jobs').catch(fail);
  if (!jobsList) return;
  const box = openModal('Import Candidates from CSV', `
    <form id="importForm">
      <div class="field"><label>Job Role</label><select name="jobId" class="input">${jobsList.map((j) => `<option value="${esc(j.id)}" ${j.id === presetJobId ? 'selected' : ''}>${esc(j.title)}</option>`).join('')}</select></div>
      <div class="field">
        <label>CSV file or pasted rows (name, email, phone, resume summary)</label>
        <input type="file" id="csvFile" accept=".csv,text/csv" class="input" style="margin-bottom:6px">
        <textarea name="csv" id="csvText" class="input" rows="6" placeholder="name,email,phone,resume&#10;Asha Iyer,asha@example.in,+919800000001,6 yrs Python" required></textarea>
      </div>
      ${sourceField(true)}
      <div id="importResult"></div>
      <button type="submit" class="btn btn-primary" style="width:100%">Import</button>
    </form>`, { wide: true });
  let fileName = 'pasted.csv';
  $('#csvFile', box).addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    fileName = f.name;
    $('#csvText', box).value = await f.text();
  });
  bindForm($('#importForm', box), async (d) => {
    const r = await post('/candidates/import', { jobId: d.jobId, csv: d.csv, fileName, acquisitionSource:d.acquisitionSource || undefined });
    const c = r;
    $('#importResult', box).innerHTML = `
      <div class="card" style="margin-bottom:12px">
        <b>Import finished</b>
        <p class="sub">${c.created || 0} created · ${c.reused || 0} linked to existing · ${c.duplicate_skipped || 0} duplicates skipped · ${c.invalid_row || 0} invalid</p>
        ${(r.rows || []).filter((x) => x.error).slice(0, 8).map((x) => `<span class="sub" style="color:var(--danger)">Row ${x.row}${x.name ? ` (${esc(x.name)})` : ''}: ${esc(x.error)}</span>`).join('')}
      </div>`;
    toast('Import complete');
    refresh();
  });
}

/* ================================================================== interviews */
export async function interviews({ query, aiOnly = false }) {
  const filter = query.get('status') || 'All';
  const all = await api(`/interviews?status=${encodeURIComponent(filter)}`);
  const list = aiOnly ? all.filter(i => ['ai_voice', 'ai_avatar'].includes(i.modeCode)) : all;
  const cand = isCandidate();
  const hiring = isHiring();
  const me = session.me?.user?.id;
  const title = aiOnly ? 'AI Interviews' : cand ? 'My Interviews' : hiring ? 'Interviews & Scheduling' : 'Assigned Interviews';
  // Interviews waiting for this person to accept or decline.
  const awaitingMe = (i) => i.assignment?.status === 'pending' && i.interviewerUserId === me && AWAITING_CALL.includes(i.statusCode);
  const mine = list.filter(awaitingMe);
  const unstaffed = hiring ? list.filter((i) => i.needsInterviewer) : [];
  const interviewerCell = (i) => {
    const a = i.assignment;
    if (i.needsInterviewer) {
      return `<span class="badge b-red">Needs interviewer</span>${a?.status === 'declined' ? `<span class="sub">${esc(a.interviewerName)} declined${a.declineReason ? `: ${esc(a.declineReason)}` : ''}</span>` : ''}`;
    }
    const response = a && AWAITING_CALL.includes(i.statusCode) && (a.status === 'pending' ? (awaitingMe(i) ? 'Waiting for your response' : 'Awaiting response') : a.status === 'accepted' ? 'Accepted' : '');
    return `${esc(i.interviewer)}${response ? `<span class="sub">${esc(response)}</span>` : ''}`;
  };
  const actions = (i) => {
    const ended = isEndedStatus(i.statusCode);
    const out = [];
    if (i.bookingFrom) {
      if (ended) return '';
      if (cand) return `<button type="button" class="btn btn-sm btn-primary" data-self-time="${esc(i.id)}">Choose a time</button>`;
      return hiring ? `<button type="button" class="btn btn-sm" data-manage="${esc(i.id)}">Manage invitation</button>` : '';
    }
    if (awaitingMe(i)) {
      out.push(`<button type="button" class="btn btn-sm btn-primary" data-accept="${esc(i.id)}">Accept</button>`);
      out.push(`<button type="button" class="btn btn-sm" data-decline="${esc(i.id)}">Decline</button>`);
    }
    if (hiring && i.needsInterviewer) out.push(`<button type="button" class="btn btn-sm btn-primary" data-assign="${esc(i.id)}">Assign Interviewer</button>`);
    if (!ended) out.push(`<a class="btn btn-sm ${awaitingMe(i) || i.needsInterviewer ? '' : 'btn-primary'}" href="#/room/${esc(i.id)}">${cand ? 'Join Room' : 'Launch Room'}</a>`);
    if (cand && i.allowSlotChange && ['scheduled','invited'].includes(i.statusCode) && Date.parse(i.startAt)>Date.now())
      out.push(`<button type="button" class="btn btn-sm" data-self-time="${esc(i.id)}">Choose another slot</button>`);
    if (cand && ['scheduled', 'invited'].includes(i.statusCode)) out.push(`<button type="button" class="btn btn-sm" data-req-resched="${esc(i.id)}">Request New Time</button>`);
    if (cand && i.statusCode === 'completed') out.push(`<a class="btn btn-sm" href="#/room/${esc(i.id)}">Rate Experience</a>`);
    // Feedback once the call has happened (a scorecard on a scheduled interview would close it).
    if (!cand && (i.statusCode === 'completed' || (i.statusCode === 'in_progress' && i.modeCode === 'human_video'))) out.push(`<a class="btn btn-sm" href="#/room/${esc(i.id)}/feedback">${i.hasMyScorecard ? 'Edit Feedback' : 'Give Feedback'}</a>`);
    if (!cand && i.statusCode === 'completed') out.push(`<a class="btn btn-sm" href="#/reports/${esc(i.id)}">View Evidence</a>`);
    if (!ended) out.push(`<a href="/api/interviews/${esc(i.id)}/calendar.ics" download class="btn btn-sm">Calendar</a>`);
    if (hiring && !ended) out.push(`<button type="button" class="btn btn-sm" data-manage="${esc(i.id)}">Manage ▾</button>`);
    return out.join('');
  };
  return {
    crumb: aiOnly ? title : hiring ? 'Interviews' : title,
    html: `
      <div class="page-head">
        <div><h1>${esc(title)}</h1><p>${aiOnly ? 'Review voice and avatar interviews, follow active sessions and inspect completed reports.' : cand ? 'Join on time from this page or your invite link. You will verify your email and give consent before entering.' : 'Unified VideoSDK rooms for AI Voice, AI Avatar, and Human 1:1 interviews.'}</p></div>
        ${hiring ? '<button type="button" class="btn btn-primary" id="openSchedule">+ Schedule Interview</button>' : ''}
      </div>
      ${mine.length ? `<div class="card notice dup-banner"><span>${plural(mine.length, 'interview')} ${mine.length === 1 ? 'is' : 'are'} waiting for your response. Accept to confirm, or decline so the hiring team can find someone else.</span></div>` : ''}
      ${unstaffed.length ? `<div class="card notice dup-banner"><span>${plural(unstaffed.length, 'interview')} ${unstaffed.length === 1 ? 'needs' : 'need'} a new interviewer after a decline. The candidate has not been told; the time is kept until you change it.</span></div>` : ''}
      <div class="tabs">${['All', 'Scheduled', 'Completed', 'Cancelled'].map((t) => `<a class="tab ${filter === t ? 'active' : ''}" href="#/${aiOnly ? 'ai-interviews' : 'interviews'}?status=${t}">${t}</a>`).join('')}</div>
      <div class="card"><div class="table-wrap"><table>
        <thead><tr><th>${cand ? 'Role' : 'Candidate & Role'}</th><th>Format</th><th>Date & Time</th><th>Interviewer</th><th>Status</th><th>Action</th></tr></thead>
        <tbody>${list.map((i) => `<tr>
          <td>${cand ? `<b>${esc(i.jobTitle)}</b><span class="sub">${esc(i.roundTitle || '')}</span>` : `<b>${hiring ? `<a href="#/candidates/${esc(i.candidateId)}">${esc(i.candidateName)}</a>` : esc(i.candidateName)}</b><span class="sub">${esc(i.jobTitle)} · ${esc(i.roundTitle || '')}</span>`}</td>
          <td>${modeBadge(i.mode)}</td>
          <td>${i.bookingFrom ? `Week of ${esc(i.bookingFrom)}<span class="sub">No time reserved</span>` : `${esc(i.date)} · ${esc(i.time)} ${esc(i.tz)}`}${i.deadline && i.modeCode !== 'human_video' && !isEndedStatus(i.statusCode) ? `<span class="sub">Complete by ${esc(fmtDateTime(i.deadline))}</span>` : ''}</td>
          <td>${interviewerCell(i)}</td>
          <td>${statusBadge(i.status)}</td>
          <td><div class="btn-row">${actions(i)}</div></td>
        </tr>`).join('') || '<tr><td colspan="6">No interviews in this filter.</td></tr>'}</tbody>
      </table></div></div>`,
    mount(root) {
      $('#openSchedule', root)?.addEventListener('click', () => openScheduleModal({}));
      $$('[data-self-time]',root).forEach(b => b.onclick = () => busy(b, async () => {
        const path = '/interviews/' + b.dataset.selfTime + '/available-times';
        const {slots,version,timezone,initial} = await api(path);
        if (!slots.length) return toast(initial ? 'No openings this week. Contact your recruiter for another week.' : 'No openings this week. Use Request New Time to contact the recruiter.');
        const box = openModal(initial ? 'Choose a time' : 'Choose another slot', `<form id="chooseTime"><p>${initial ? 'Confirm an available time to book your interview and receive a calendar invitation.' : 'The interview can be moved once. Confirming sends a new invitation and releases your previous time.'}</p>
          <label class="field">Available times · ${esc(timezone)}<select class="input" name="slot" required>
          ${slots.map((s,n) => `<option value="${n}">${esc(s.date)} · ${esc(s.time)}</option>`).join('')}</select></label>
          <button type="submit" class="btn btn-primary">${initial ? 'Confirm interview' : 'Confirm new time'}</button></form>`);
        bindForm($('#chooseTime',box), async d => {
          await post(path,{...slots[Number(d.slot)],version});
          closeModal(); toast(initial ? 'Interview booked. Check your calendar invitation.' : 'Interview moved. Check your new invitation.');
          if (query.has('book')) location.hash = '#/interviews';
          else refresh();
        });
      }));
      if (cand && query.has('book')) $$('[data-self-time]',root).find(b => b.dataset.selfTime === query.get('book'))?.click();
      $$('[data-req-resched]', root).forEach((b) => b.addEventListener('click', () => openRequestRescheduleModal(b.dataset.reqResched)));
      $$('[data-manage]', root).forEach((b) => b.addEventListener('click', () => openManageModal(list.find((i) => i.id === b.dataset.manage))));
      $$('[data-assign]', root).forEach((b) => b.addEventListener('click', () => openRescheduleModal(b.dataset.assign)));
      $$('[data-accept]', root).forEach((b) => b.addEventListener('click', (e) => busy(e.currentTarget, async () => {
        await post(`/interviews/${b.dataset.accept}/accept`);
        toast('Interview accepted');
        refresh();
      })));
      $$('[data-decline]', root).forEach((b) => b.addEventListener('click', () => openDeclineModal(list.find((i) => i.id === b.dataset.decline))));
    }
  };
}

function openDeclineModal(i) {
  if (!i) return;
  const box = openModal('Decline Interview', `
    <form id="declineForm">
      <p class="sub" style="margin-bottom:10px">${esc(i.candidateName)} · ${esc(i.jobTitle)} · ${esc(i.date)} ${esc(i.time)} ${esc(i.tz)}</p>
      <div class="field"><label for="declineReason">Why can't you take it? (seen by the hiring team, not the candidate)</label>
        <textarea id="declineReason" name="reason" class="input" rows="3" required minlength="3" maxlength="500" placeholder="e.g. On leave that week"></textarea></div>
      <p class="sub" style="margin-bottom:12px">You'll be taken off this interview and the hiring team will assign someone else.</p>
      <button type="submit" class="btn btn-danger" style="width:100%">Decline Interview</button>
    </form>`);
  bindForm($('#declineForm', box), async (d) => {
    await post(`/interviews/${i.id}/decline`, d);
    closeModal();
    toast('Declined. The hiring team has been told.');
    refresh();
  });
}

/** Reschedule / resend / cancel for one interview, kept out of the table row. */
function openManageModal(i) {
  if (!i) return;
  const box = openModal('Manage Interview', `
    <div class="list-item" style="margin-bottom:12px"><div><b>${esc(i.candidateName)}</b><span class="sub">${esc(i.jobTitle)} · ${esc(i.mode)} · ${i.bookingFrom ? `Week of ${esc(i.bookingFrom)}` : `${esc(i.date)} · ${esc(i.time)} ${esc(i.tz)} · ${esc(i.interviewer)}`}</span></div>${statusBadge(i.status)}</div>
    <div class="manage-list">
      <button type="button" class="btn" data-m="resched"><b>${i.needsInterviewer ? 'Assign Interviewer' : 'Reschedule'}</b><span class="sub">${i.needsInterviewer ? 'Choose who takes this interview, and change the time if you need to.' : 'Pick a new slot; the candidate and interviewer get updated invites.'}</span></button>
      ${i.statusCode !== 'in_progress' ? '<button type="button" class="btn" data-m="resend"><b>Resend Invite</b><span class="sub">Send the join link again on the enabled channels.</span></button>' : ''}
      <button type="button" class="btn btn-danger" data-m="cancel"><b>Cancel Interview</b><span class="sub">Notifies everyone and closes the room.</span></button>
    </div>`);
  if (i.bookingFrom) {
    $('[data-m="resched"]', box).remove();
    $('[data-m="cancel"] b', box).textContent = 'Cancel invitation';
    $('[data-m="cancel"] .sub', box).textContent = 'Stop the candidate from choosing a time.';
    $('[data-m="resend"] .sub', box).textContent = 'Send the scheduling link again.';
  }
  $('[data-m="resched"]', box)?.addEventListener('click', () => { closeModal(); openRescheduleModal(i.id); });
  $('[data-m="resend"]', box)?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const r = await post(`/interviews/${i.id}/resend-invite`, {});
    closeModal();
    toast(`Invite re-sent${r.channels?.length ? ` via ${r.channels.join(', ')}` : ''}`);
  }));
  $('[data-m="cancel"]', box).addEventListener('click', async () => {
    const ok = await confirmModal('Cancel interview?', i.bookingFrom ? 'The candidate will no longer be able to book a time.' : 'The candidate and interviewer are notified and the room is closed.', { confirmLabel: 'Cancel Interview', danger: true, withReason: true });
    if (!ok) return;
    try { await post(`/interviews/${i.id}/cancel`, { reason: ok.reason || undefined }); toast('Interview cancelled'); refresh(); } catch (err) { fail(err); }
  });
}

async function interviewerOptions(selectedId, { empty = 'Auto-assign', declinedId = null } = {}) {
  const team = await api('/team');
  const people = team.filter((m) => INTERVIEWER_ROLES.includes(m.roleCode) && m.status === 'Active');
  return `<option value="">${esc(empty)}</option>${people.map((m) => `<option value="${esc(m.userId)}" ${m.userId === selectedId ? 'selected' : ''}>${esc(m.name)} · ${esc(m.role)}${m.userId === declinedId ? ' (declined)' : ''}</option>`).join('')}`;
}

export async function openScheduleModal({ candidateId = '', jobId = '' } = {}) {
  let choices, jobsList, ivOpts, prefs;
  try {
    const filters = new URLSearchParams({view:'form'});
    if (jobId) filters.set('jobId',jobId);
    [choices, jobsList, prefs] = await Promise.all([
      api('/interviews/schedule-options?' + filters), api('/jobs'), api('/interviews/scheduling')
    ]);
    ivOpts = await interviewerOptions(null, {empty:prefs.enabled ? 'Auto-assign available interviewer' : 'Select interviewer'});
  } catch (err) { return fail(err); }
  const cands = [...new Map(choices.map(c => [c.candidateId,c])).values()]
    .sort((a,b) => a.name.localeCompare(b.name) || a.email.localeCompare(b.email));
  if (!cands.length || (candidateId && !cands.some(c => c.candidateId === candidateId))) {
    const owner = candidateId ? await api(`/candidates/${candidateId}/interviews`) : null;
    const box = openModal('Schedule interview', `<p>${owner ? esc(owner.name) + ' has no eligible application here.' : 'No available applicants for this selection.'}</p>
      <p class="sub">Check for an existing interview or invitation, or add a candidate to an open job.</p>
      <div class="btn-row"><a href="#/interviews" class="btn">View interviews</a>
      ${!owner ? '<button class="btn btn-primary" id="scheduleAdd">Add candidate</button>' : ''}</div>`);
    $('a',box).onclick = closeModal;
    $('#scheduleAdd',box)?.addEventListener('click', () => openAddCandidateModal(jobId));
    return;
  }
  const box = openModal('Schedule Interview', `
    <form id="schedForm">
      <div class="field-row">
        <div class="field"><label for="scheduleCandidate">Candidate</label><select id="scheduleCandidate" name="candidateId" required class="input">
          <option value="">Select a candidate</option>${cands.map(c => `<option value="${esc(c.candidateId)}" ${c.candidateId === candidateId ? 'selected' : ''}>${esc(c.name)} · ${esc(c.email)}</option>`).join('')}</select></div>
        <div class="field"><label for="scheduleJob">Job</label><select id="scheduleJob" required name="jobId" class="input"></select></div>
      </div>
      <div class="field-row">
        <div class="field"><label for="roundSel">Round & Interview Format</label><select name="roundId" class="input" id="roundSel"></select></div>
        <div class="field" id="ivField"><label for="scheduleHost">Interviewer</label><select id="scheduleHost" name="interviewerUserId" class="input">${ivOpts}</select></div>
      </div>
      <div class="field-row">
        <div class="field"><label id="dateLabel" for="scheduleDate">Date</label><input id="scheduleDate" name="date" type="date" class="input" value="${esc(choices[0].date)}" required></div>
        <div class="field" id="timeField"><label>Time (${esc(prefs.timezone)})</label><input name="time" type="time" class="input" value="11:30" required></div>
      </div>
      <div class="field" id="deadlineBox"><label for="deadlineInput">Complete by (${esc(prefs.timezone)})</label><input type="datetime-local" name="deadline" id="deadlineInput" class="input"><small>Leave blank for 48 hours after the scheduled end.</small></div>
      <div id="slotBox" style="margin-bottom:12px">
        <div class="field"><label for="scheduleChoice">Booking method</label>
          <select class="input" id="scheduleChoice" name="bookingMode"><option value="book">Book a time</option><option value="invite">Let candidate choose</option></select>
          ${prefs.enabled ? '' : '<small>Select an interviewer above. Admins can enable automatic assignment in Trust Center.</small>'}</div>
        <div id="bookingTools">
          <div class="btn-row"><button id="earliest" type="button" class="btn btn-sm">Use earliest opening</button><button id="slotSearch" type="button" class="btn btn-sm">Find available times</button></div>
          <div id="slotList"></div>
          <p id="slotInfo" class="sub" role="status"></p>
          <label class="check-row"><input type="checkbox" name="allowSlotChange">Allow one time change within seven days of the original date</label>
        </div>
      </div>
      <p class="sub" id="roundHint" style="margin-bottom:12px"></p>
      <button type="submit" class="btn btn-primary" style="width:100%">Schedule & Send Invite</button>
    </form>`, {wide:true});
  const form = $('#schedForm', box);
  const candSel = form.candidateId;
  const jobSel = form.jobId;
  const selection = () => choices.find(c => c.candidateId === candSel.value && c.jobId === jobSel.value);
  const fillRounds = () => {
    const j = jobsList.find((x) => x.id === jobSel.value);
    $('#roundSel', box).innerHTML = (j?.rounds || []).map((r) => `<option value="${esc(r.id)}" data-mode="${esc(r.mode)}" data-dur="${r.duration}">${esc(r.order)}. ${esc(r.title)} · ${esc(r.modeLabel)}</option>`).join('');
    const plan = selection();
    if (plan?.roundId) form.roundId.value = plan.roundId;
    form.interviewerUserId.value = '';
    form.bookingMode.value = 'book';
    form.deadline.value = '';
    form.allowSlotChange.checked = false;
    onRound();
  };
  const onRound = () => {
    const opt = $('#roundSel', box).selectedOptions[0];
    const human = opt?.dataset.mode === 'human_video';
    $('#deadlineBox', box).hidden = human;
    $('#deadlineInput', box).disabled = human;
    $('#slotBox', box).hidden = !human;
    $('#ivField', box).style.display = human ? '' : 'none';
    form.interviewerUserId.disabled = !human;
    form.interviewerUserId.required = human && !prefs.enabled;
    const invite = human && form.bookingMode.value === 'invite';
    $('#timeField', box).hidden = invite;
    form.time.disabled = invite;
    $('#dateLabel', box).textContent = invite ? 'Week starting' : 'Date';
    $('#bookingTools', box).hidden = invite;
    const submit = $('[type=submit]', box);
    submit.disabled = !opt || !selection();
    submit.textContent = invite ? 'Send scheduling link' : 'Schedule & Send Invite';
    $('#roundHint', box).textContent = !candSel.value ? 'Select an applicant to see their job and next round.' : !opt ? 'This job has no rounds.' : invite
      ? `The candidate can pick a ${opt.dataset.dur}-minute opening within seven days of this date (${prefs.timezone}). Calendar invites follow confirmation.`
      : human ? `${opt.dataset.dur}-minute video call. Search checks seven days of weekly hours, existing bookings and connected calendars.`
      : `${opt.dataset.dur}-minute AI interview. The candidate can start any time from the scheduled slot until the completion deadline.`;
  };
  let search = 0, matched = false;
  const clearSlots = () => {
    search++; matched = false;
    $('#slotInfo', box).textContent = '';
    $('#slotList', box).replaceChildren();
  };
  form.bookingMode.onchange = onRound;
  form.addEventListener('change', e => {
    if (e.target !== form.allowSlotChange && !e.target.closest('#slotList')) clearSlots();
  });
  const find = button => busy(button, async () => {
    if (!form.interviewerUserId.reportValidity() || !form.elements.date.reportValidity()) return;
    clearSlots();
    const request = search;
    const query = new URLSearchParams({candidateId:candSel.value,date:form.elements.date.value,
      roundId:form.roundId.value,duration:form.roundId.selectedOptions[0].dataset.dur});
    if (form.interviewerUserId.value) query.set('interviewerUserId',form.interviewerUserId.value);
    const r = await api('/interviews/slots?' + query);
    if (search !== request) return;
    const info = $('#slotInfo', box);
    const skipped = r.unavailable ? ` Skipped ${r.unavailable} unavailable calendars.` : '';
    if (!r.slots.length) {
      info.textContent = 'No openings this week. Try another date or interviewer.' + skipped;
      return;
    }
    const pick = slot => {
      form.elements.date.value = slot.date;
      form.time.value = slot.time;
      form.interviewerUserId.value = slot.interviewerUserId;
      matched = true;
      info.textContent = slot.interviewer + (slot.calendarChecked ? ' · Google Calendar checked.' : ' · Weekly hours and existing bookings checked.') + skipped;
    };
    if (button.id === 'earliest') return pick(r.slots[0]);
    const select = document.createElement('select');
    select.className = 'input';
    select.setAttribute('aria-label', 'Available times');
    select.add(new Option(`Choose from ${r.slots.length} openings · ${r.timezone}`, ''));
    r.slots.forEach((s,n) => select.add(new Option(`${s.date} · ${s.time} · ${s.interviewer}`,n)));
    select.options[0].disabled = true;
    select.onchange = () => pick(r.slots[Number(select.value)]);
    $('#slotList', box).append(select);
    info.textContent = skipped;
  });
  for (const button of $$('#slotSearch, #earliest', box)) button.onclick = () => find(button);
  const fillJobs = () => {
    const apps = choices.filter(c => c.candidateId === candSel.value);
    const options = apps.map(c => new Option(c.jobTitle,c.jobId));
    if (!apps.length) options.push(new Option(choices[0].jobId === jobId ? choices[0].jobTitle : 'Select candidate first',jobId));
    jobSel.replaceChildren(...options);
    fillRounds();
  };
  candSel.addEventListener('change', fillJobs);
  jobSel.addEventListener('change', fillRounds);
  $('#roundSel', box).addEventListener('change', onRound);
  fillJobs();
  bindForm(form, async (d) => {
    const human = $('#roundSel', box).selectedOptions[0]?.dataset.mode === 'human_video';
    const body = { applicationId: selection().applicationId, candidateId: d.candidateId, jobId: d.jobId, roundId: d.roundId, date: d.date, time: d.time };
    if (human && d.bookingMode === 'invite') body.candidateChooses = true;
    else if (human) {
      body.allowSlotChange = Boolean(d.allowSlotChange);
      body.matchedSlot = matched;
    }
    if (!human && d.deadline) body.deadline = d.deadline;
    if (human && d.interviewerUserId) body.interviewerUserId = d.interviewerUserId;
    const r = await post('/interviews', body);
    showScheduled(r);
    refresh();
  });
}

function showScheduled(r) {
  const iv = r.interview;
  const box = openModal(iv.bookingFrom ? 'Scheduling invitation created' : 'Interview Scheduled', iv.bookingFrom ? `
    <p><b>${esc(iv.candidateName)}</b> can choose a ${esc(iv.bookingMinutes)}-minute opening during the week starting ${esc(iv.bookingFrom)} (${esc(iv.timezone)}).</p>
    <p class="sub">${r.channels?.includes('email') ? 'Scheduling email queued.' : 'Email is off. Share the private link with this candidate.'} No time is reserved until confirmation.</p>
    <div class="field"><label for="joinUrl">Private candidate scheduling link</label>
      <div class="btn-row"><input class="input" id="joinUrl" value="${esc(r.joinUrl)}" readonly style="flex:1"><button type="button" class="btn btn-sm" id="copyJoin">Copy</button></div></div>
    <button type="button" class="btn btn-primary" data-close>Done</button>` : `
    <p style="margin-bottom:10px"><b>${esc(iv.candidateName)}</b> · ${esc(iv.mode)} · ${esc(iv.date)} ${esc(iv.time)} ${esc(iv.tz)} · ${esc(iv.interviewer)}</p>
    ${(r.warnings || []).map((w) => `<p class="sub" style="color:var(--amber);background:var(--amber-soft);padding:6px 8px;border-radius:8px;margin-bottom:8px">⚠ ${esc(w)}</p>`).join('')}
    <div class="field"><label for="joinUrl">Candidate join link</label>
      <span class="sub">${r.channels?.length ? 'Invitation queued via ' + esc(r.channels.join(', ')) + '.' : 'No delivery channel queued. Share this private link with the candidate.'}</span>
      <div class="btn-row"><input class="input" id="joinUrl" value="${esc(r.joinUrl || '')}" readonly style="flex:1"><button type="button" class="btn btn-sm" id="copyJoin">Copy</button></div></div>
    <p class="sub" style="margin-bottom:12px">The link signs the candidate in to this interview only. They verify a one-time code sent to their email before joining.</p>
    <div class="btn-row" style="justify-content:flex-end"><a class="btn" href="#/interviews" data-close>Done</a><a class="btn btn-primary" href="#/room/${esc(iv.id)}" data-close>Open Room</a></div>`);
  $('#copyJoin', box).addEventListener('click', () => navigator.clipboard?.writeText($('#joinUrl', box).value).then(() => toast('Link copied')));
  $$('[data-close]', box).forEach((a) => a.addEventListener('click', () => closeModal()));
}

export async function openRescheduleModal(interviewId) {
  let iv, ivOpts;
  try { iv = await api(`/interviews/${interviewId}`); } catch (err) { return fail(err); }
  const assigning = Boolean(iv.needsInterviewer);
  const declined = iv.assignment?.status === 'declined' ? iv.assignment : null;
  try {
    ivOpts = await interviewerOptions(iv.interviewerUserId, { empty: assigning ? 'Choose an interviewer' : 'Keep current interviewer', declinedId: declined?.interviewerUserId });
  } catch (err) { return fail(err); }
  const box = openModal(assigning ? 'Assign Interviewer' : 'Reschedule Interview', `
    <form id="reschedForm">
      <p class="sub" style="margin-bottom:10px">${esc(iv.candidateName)} · ${esc(iv.mode)} · currently ${esc(iv.date)} ${esc(iv.time)} ${esc(iv.tz)}</p>
      ${declined && assigning ? `<p class="sub" style="color:var(--danger);background:var(--danger-soft);padding:6px 8px;border-radius:8px;margin-bottom:10px">${esc(declined.interviewerName)} declined${declined.declineReason ? `: ${esc(declined.declineReason)}` : ''}</p>` : ''}
      ${iv.modeCode === 'human_video' ? `<div class="field"><label>Interviewer</label><select name="interviewerUserId" class="input" ${assigning ? 'required' : ''}>${ivOpts}</select></div>` : ''}
      <div class="field-row">
        <div class="field"><label>${assigning ? 'Date' : 'New Date'}</label><input name="date" type="date" class="input" value="${esc(iv.date)}" required></div>
        <div class="field"><label>${assigning ? 'Time' : 'New Time'} (${esc(iv.tz)})</label><input name="time" type="time" class="input" value="${esc(iv.time)}" required></div>
      </div>
      ${iv.modeCode !== 'human_video' ? `<div class="field"><label>Complete by (${esc(iv.tz)})</label><input name="deadline" type="datetime-local" class="input"><small>Leave blank to keep the same time allowance after the interview.</small></div>` : ''}
      <div class="field"><label>Reason (shared with the candidate if the time changes)</label><input name="reason" class="input" maxlength="500"></div>
      ${iv.modeCode === 'human_video' ? '<p class="sub" style="margin-bottom:12px">The interviewer is asked to accept a new assignment or a new time.</p>' : ''}
      <button type="submit" class="btn btn-primary" style="width:100%">${assigning ? 'Assign & Notify' : 'Reschedule & Notify'}</button>
    </form>`);
  bindForm($('#reschedForm', box), async (d) => {
    const body = { date: d.date, time: d.time };
    if (d.deadline) body.deadline = d.deadline;
    if (d.interviewerUserId) body.interviewerUserId = d.interviewerUserId;
    if (d.reason) body.reason = d.reason;
    await post(`/interviews/${interviewId}/reschedule`, body);
    closeModal();
    toast(assigning ? 'Interviewer assigned and asked to accept' : 'Interview rescheduled and participants notified');
    refresh();
  });
}

function openRequestRescheduleModal(interviewId) {
  const box = openModal('Request a New Time', `
    <form id="reqForm">
      <div class="field"><label>Why do you need a new time?</label><textarea name="reason" class="input" rows="2" maxlength="500" required></textarea></div>
      <div class="field"><label>Times that work for you</label><input name="preferred" class="input" maxlength="200" placeholder="e.g. Thu or Fri after 4pm"></div>
      <button type="submit" class="btn btn-primary" style="width:100%">Send Request</button>
    </form>`);
  bindForm($('#reqForm', box), async (d) => {
    await post(`/interviews/${interviewId}/request-reschedule`, d);
    closeModal();
    toast('Request sent — the hiring team will confirm a new time.');
    refresh();
  });
}

/* ================================================================== work queue */
export async function queue({ query }) {
  const filter = query.get('filter') || 'Open';
  const list = await api(`/queue?filter=${encodeURIComponent(filter)}`);
  const me = session.me.user.id;
  const actors = actingAsUsers();
  return {
    crumb: 'Work Queue',
    html: `
      <div class="page-head">
        <div><h1>Shared Interview Work Queue</h1><p>Tenant-isolated operational queue — claim atomically, resolve, or hand off with full audit history.</p></div>
        ${actors.length > 1 ? `
          <div class="btn-row">
            <label for="actorSelect" style="font-size:.8rem;color:var(--muted);font-weight:600">Acting as:</label>
            <select id="actorSelect" class="input">${actors.map((u) => `<option value="${esc(u.id)}" ${u.id === me ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}</select>
          </div>` : ''}
      </div>
      <div class="tabs">${['Open', 'Mine', 'Completed', 'All'].map((f) => `<a class="tab ${filter === f ? 'active' : ''}" href="#/queue?filter=${f}">${f}</a>`).join('')}</div>
      <div class="card">
        ${list.map((t) => {
          const mine = t.ownerId === me;
          const links = [t.candidateId && isHiring() ? `<a href="#/candidates/${esc(t.candidateId)}">Candidate</a>` : '', t.interviewId ? `<a href="#/room/${esc(t.interviewId)}${t.categoryCode === 'overdue_feedback' ? '/feedback' : ''}">${t.categoryCode === 'overdue_feedback' ? 'Give feedback' : 'Interview'}</a>` : '', t.jobId && isHiring() ? `<a href="#/jobs/${esc(t.jobId)}">Job</a>` : '', t.kitReviewId && (isHiring() || mine || (!t.owner && !t.done)) ? `<a href="#/kit-review/${esc(t.kitReviewId)}">Questions</a>` : ''].filter(Boolean).join(' · ');
          return `
          <div class="list-item" style="align-items:flex-start">
            <div style="flex:1;min-width:220px">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <b>${esc(t.title)}</b>
                <span class="badge b-gray">${esc(t.category)}</span>
                <span class="badge ${t.done ? 'b-green' : t.owner ? 'b-blue' : 'b-amber'}">${t.done ? 'Completed' : esc(t.owner || 'Unclaimed')}</span>
                ${t.overdue && !t.done ? '<span class="badge b-red">Overdue</span>' : ''}
              </div>
              <span class="sub">${esc(t.detail)} · Due ${esc(t.due || '—')} · Team: ${esc(t.team)}${links ? ` · ${links}` : ''}</span>
              <details style="margin-top:6px;font-size:.78rem;color:var(--muted)">
                <summary style="cursor:pointer;font-weight:600">Audit history (${t.history.length})</summary>
                <ul style="margin:4px 0 0 18px;padding:0">${t.history.map((h) => `<li>${esc(h)}</li>`).join('')}</ul>
              </details>
            </div>
            <div class="btn-row">
              ${t.done ? '' : !t.owner ? `<button type="button" class="btn btn-sm btn-primary" data-qact="claim" data-qid="${esc(t.id)}">Claim</button>` : mine ? `
                ${t.kitReviewId ? `<a class="btn btn-sm btn-primary" href="#/kit-review/${esc(t.kitReviewId)}">Open Review</a>` : `<button type="button" class="btn btn-sm btn-primary" data-qact="complete" data-qid="${esc(t.id)}">Complete</button>`}
                <button type="button" class="btn btn-sm" data-qact="handoff" data-qid="${esc(t.id)}">Hand Off</button>
                <button type="button" class="btn btn-sm" data-qact="release" data-qid="${esc(t.id)}">Release</button>` : `<span class="sub">Claimed by ${esc(t.owner)}</span>`}
            </div>
          </div>`;
        }).join('') || '<p class="sub">No tasks in this view.</p>'}
      </div>`,
    mount(root) {
      $('#actorSelect', root)?.addEventListener('change', (e) => {
        const u = actors.find((x) => x.id === e.target.value);
        // Dev sign-in as the chosen teammate, staying on this queue view.
        window.dispatchEvent(new CustomEvent('ic:dev-login', { detail: { body: { userId: u.id, tenantId: u.tenant_id }, hash: location.hash, toast: `Now acting as ${u.name}` } }));
      });
      $$('[data-qact]', root).forEach((b) => b.addEventListener('click', () => {
        const id = b.dataset.qid;
        if (b.dataset.qact === 'handoff') return openHandoffModal(id);
        return busy(b, async () => {
          await post(`/queue/${id}/${b.dataset.qact}`, {});
          toast({ claim: 'Task claimed — it is yours now', release: 'Task released back to the queue', complete: 'Task completed' }[b.dataset.qact]);
          refresh();
        });
      }));
    }
  };
}

/** Dev builds only: the workspace's own staff, for the prototype's "Acting as" switch. */
function actingAsUsers() {
  const me = session.me;
  if (!session.dev || !me.tenant) return [];
  const users = session.dev.users.filter((u) => u.tenant_id === me.tenant.id && ['recruiter', 'org_admin', 'internal_interviewer', 'ai_operator'].includes(u.role));
  return users.some((u) => u.id === me.user.id) ? users : [];
}

async function openHandoffModal(taskId) {
  const team = await api('/team').catch(fail);
  if (!team) return;
  const me = session.me.user.id;
  const box = openModal('Hand Off Task', `
    <form id="handoffForm">
      <div class="field"><label>Hand off to a teammate</label><select name="toUserId" class="input"><option value="">— or choose a team below —</option>${team.filter((m) => m.userId !== me && m.status === 'Active').map((m) => `<option value="${esc(m.userId)}">${esc(m.name)} · ${esc(m.role)}</option>`).join('')}</select></div>
      <div class="field"><label>…or return it to a team queue</label><select name="toTeam" class="input"><option value="">—</option><option value="recruiter">Recruiters</option><option value="interviewer">Interviewers</option><option value="org_admin">Admins</option><option value="shared">Shared</option></select></div>
      <div class="field"><label>Handoff note</label><textarea name="note" class="input" rows="3" required placeholder="What has been done and what is left?"></textarea></div>
      <button type="submit" class="btn btn-primary" style="width:100%">Hand Off</button>
    </form>`);
  bindForm($('#handoffForm', box), async (d) => {
    if (!d.toUserId && !d.toTeam) throw new Error('Choose a teammate or a team.');
    const body = { note: d.note };
    if (d.toUserId) body.toUserId = d.toUserId; else body.toTeam = d.toTeam;
    await post(`/queue/${taskId}/handoff`, body);
    closeModal();
    toast('Task handed off');
    refresh();
  });
}

/* ================================================================== reports */
export async function reports({ params, query }) {
  if (params[0]) return reportDetail(params[0]);
  const jobId = query.get('jobId') || '';
  const list = await api(`/reports${jobId ? `?jobId=${encodeURIComponent(jobId)}` : ''}`);
  const jobsList = isHiring() ? await api('/jobs') : [];
  return {
    crumb: 'Reports',
    html: `
      <div class="page-head">
        <div><h1>Reports & Candidate Leaderboard</h1><p>Evidence-linked scorecards, AI anti-spoof signals, recordings, and transcripts.</p></div>
        ${jobsList.length ? `<select class="input" id="repJob"><option value="">All jobs</option>${jobsList.map((j) => `<option value="${esc(j.id)}" ${j.id === jobId ? 'selected' : ''}>${esc(j.title)}</option>`).join('')}</select>` : ''}
      </div>
      <div class="card"><div class="table-wrap"><table>
        <thead><tr><th>Rank</th><th>Candidate</th><th>Role</th><th>Score</th><th>AI Report</th><th>Anti-Spoof</th><th>Verdict</th><th></th></tr></thead>
        <tbody>${list.map((r) => `<tr>
          <td><b>${r.jobRank ? `#${r.jobRank}` : '—'}</b></td>
          <td><b>${esc(r.candidateName)}</b><span class="sub">${esc(r.date)}</span></td>
          <td>${esc(r.jobTitle)}<span class="sub">${esc(r.mode)}</span></td>
          <td><span class="badge b-blue">${r.score ?? '—'} / 100</span><span class="sub">${r.scoreSource === 'human' ? `${plural(r.scorecards, 'scorecard')}` : 'AI only'} · benchmark ${r.benchmark}</span></td>
          <td>${r.aiScore != null ? `${r.aiScore}/100` : '<span class="sub">—</span>'}</td>
          <td>${r.antiSpoof ? `<span class="badge ${r.antiSpoof.status === 'verified' ? 'b-green' : r.antiSpoof.status === 'flagged' ? 'b-red' : 'b-gray'}" title="${esc(r.antiSpoof.label)}${r.antiSpoof.simulated ? ' — simulated, no liveness provider configured' : ''}">${esc(cap(r.antiSpoof.status))}</span>` : '<span class="sub">—</span>'}</td>
          <td>${statusBadge(r.verdict || 'Pending')}</td>
          <td><a class="btn btn-sm" href="#/reports/${esc(r.interviewId)}">View Evidence</a></td>
        </tr>`).join('') || '<tr><td colspan="8">Reports appear here after an interview is completed and scored.</td></tr>'}</tbody>
      </table></div></div>`,
    mount(root) {
      $('#repJob', root)?.addEventListener('change', (e) => go(`#/reports${e.target.value ? `?jobId=${e.target.value}` : ''}`));
    }
  };
}

async function reportDetail(id) {
  const r = await api(`/reports/${id}`);
  const ai = r.aiReport;
  const spoof = r.antiSpoof;
  const cameraLabels={one_face:'One face in view',no_face:'No face detected',multiple_faces:'Multiple faces detected',
    camera_off:'Camera off',stalled:'Video paused or stalled',unavailable:'Camera check unavailable',stopped:'Candidate stopped checks'};
  return {
    crumb: `Reports / ${r.candidateName}`,
    html: `
      <div class="page-head">
        <div>
          <a class="btn btn-sm" href="#/reports" style="margin-bottom:8px">← All Scorecards</a>
          <h1>${esc(r.candidateName)} · Evidence Report</h1>
          <p>${esc(r.jobTitle)} · ${esc(r.interview.roundTitle || r.interview.mode)} · ${esc(r.interview.date)} ${esc(r.interview.time)} ${esc(r.interview.tz)} · Human-reviewed decision support</p>
        </div>
        <div class="btn-row">
          ${isHiring() ? `<a class="btn" href="#/candidates/${esc(r.candidateId)}">Candidate</a>` : ''}
          ${r.transcript.length ? `<a class="btn" href="/api/reports/${esc(id)}/transcript.vtt" download>Download captions (.vtt)</a>` : ''}
          <a class="btn btn-primary" href="/api/reports/${esc(id)}/export.txt" download>Export Report (.txt)</a>
        </div>
      </div>
      <div class="metrics" style="grid-template-columns:repeat(4,minmax(0,1fr))">
        <div class="metric static"><span>Overall Score</span><strong>${r.score ?? '—'} / 100</strong><small>Benchmark ${r.benchmark}</small></div>
        <div class="metric static"><span>Recommendation</span><strong>${esc(r.verdict || 'Pending')}</strong><small>${r.scorecards.length ? `${plural(r.scorecards.length, 'scorecard')}` : 'Awaiting human review'}</small></div>
        <div class="metric static"><span>Job Scoreboard</span><strong>${r.scoreboard?.rank ? `#${r.scoreboard.rank}` : '—'}</strong><small>${r.scoreboard?.weighted != null ? `Weighted ${Math.round(r.scoreboard.weighted)} · ${plural(r.scoreboard.rounds || 0, 'round')}` : 'Not ranked yet'}</small></div>
        <div class="metric static"><span>AI Anti-Spoof Check</span>${r.motion ? `<small>Camera motion: ${esc(r.motion)} · browser observation only</small>` : ''}<strong style="font-size:1.05rem;color:${spoof?.status === 'flagged' ? 'var(--danger)' : 'var(--ok)'}">${esc(spoof ? cap(spoof.status) : 'Not run')}</strong><small>${esc(spoof?.label || 'No signal recorded')}</small></div>
      </div>
      ${r.cameraEvents?.length?`<section class="card" id="cameraTimeline">
        <div class="card-head"><div><h2>In-call camera observations</h2>
          <p>Optional browser checks · Times from interview start. Lighting and device issues can affect detection. These observations cannot establish identity or misconduct and do not affect scores.</p></div></div>
        <div style="max-height:245px;overflow:auto" tabindex="0" aria-label="Camera observations">
          ${r.cameraEvents.map(e=>`<div class="list-item"><span class="badge b-gray">${fmtMs(e.atMs)}</span>
            <span style="flex:1">${esc(cameraLabels[e.state] || e.state)}</span>
            <time class="sub">${esc(fmtDateTime(e.observedAt))}</time></div>`).join('')}
        </div>
      </section>`:''}
      <div class="grid-2">
        <div>
          ${r.scorecards.map((s) => `<div class="card">
            <div class="card-head"><div><h2>Scorecard · ${esc(s.reviewer)}</h2><p>${esc((s.reviewerRole || '').replace(/_/g, ' '))} · ${esc(fmtDateTime(s.submittedAt))}${s.copilotAssisted ? ' · Copilot-assisted' : ''}</p></div><span class="badge b-blue">${s.score}/100 · ${esc(s.verdict)}</span></div>
            <p style="margin-bottom:8px;white-space:pre-wrap"><b>Strengths:</b> ${esc(s.strengths)}</p>
            ${s.gaps ? `<p style="white-space:pre-wrap"><b>Areas to develop:</b> ${esc(s.gaps)}</p>` : ''}
            ${ratingReport(s.criteria)}
          </div>`).join('') || '<div class="card"><div class="card-head"><h2>Structured Feedback</h2></div><p class="sub">No human scorecard yet.</p></div>'}
          ${ai ? `<div class="card">
            <div class="card-head"><div><h2>AI Interview Report</h2><p>${esc(ai.model)} · ${esc(fmtDateTime(ai.generatedAt))} · advisory only</p></div><span class="badge b-amber">${ai.score}/100</span></div>
            <p style="margin-bottom:10px">${esc(ai.summary)}</p>
            ${ai.strengths?.length ? `<p><b>Strengths</b></p><ul style="margin:4px 0 10px 18px;padding:0">${ai.strengths.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
            ${ai.weaknesses?.length ? `<p><b>Gaps</b></p><ul style="margin:4px 0 10px 18px;padding:0">${ai.weaknesses.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
            ${ai.actions?.length ? `<p><b>Suggested next steps</b></p><ul style="margin:4px 0 10px 18px;padding:0">${ai.actions.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
            ${Object.entries(ai.skills || {}).map(([k, v]) => `<div class="bar-row"><span style="text-transform:capitalize">${esc(k)}</span><div class="bar-track"><div class="bar-fill" style="width:${Number(v) || 0}%"></div></div><b>${Number(v) || 0}</b></div>`).join('')}
          </div>` : ''}
        </div>
        <div>
          <div class="card">
            ${r.media.filter(m => m.type === 'video_recording').map((m,n) => `<details class="recorded-clip"><summary>Recording ${n+1} · ${esc(fmtDateTime(m.at))}</summary>
              <video controls playsinline preload="none" style="width:100%;background:#101827" src="/api/media/${esc(m.id)}"></video>
              <p class="sub">Browser capture · Expires ${esc(fmtDateTime(m.retentionUntil))}</p></details>`).join('')}
            <div class="card-head"><h2>Transcript (${r.transcript.length})</h2><span class="badge b-blue">${r.media?.some((m) => /recording|audio|video/.test(m.type)) ? 'Browser recording' : 'Live captions'}</span></div>
            <div style="max-height:420px;overflow:auto">${r.transcript.map((t) => `<div class="list-item" style="display:block"><b>${esc(t.name)}</b> <span class="sub" style="display:inline">${fmtMs(t.atMs)}</span><div style="font-size:.86rem;color:var(--copy)">${esc(t.text)}</div></div>`).join('') || '<p class="sub">No transcript captured.</p>'}</div>
          </div>
          <div class="card">
            <div class="card-head"><h2>Bookmarked Evidence (${r.bookmarks.length})</h2></div>
            ${r.bookmarks.map((b) => `<div class="list-item" style="display:block"><span class="sub">${fmtMs(b.atMs)} · ${esc(b.by)}</span><div style="font-size:.86rem">${esc(b.note)}</div>${b.mediaId ? `<img src="/api/media/${esc(b.mediaId)}" alt="Whiteboard snapshot" class="evidence-img">` : ''}</div>`).join('') || '<p class="sub">No bookmarks.</p>'}
          </div>
          <div class="card">
            <div class="card-head"><h2>Consent & Candidate Feedback</h2></div>
            ${r.consents.map((c) => `<div class="list-item"><div><b>${esc(c.type.replace(/_/g, ' '))}</b><span class="sub">${esc(c.policy)} · ${esc(fmtDateTime(c.at))}</span></div>${c.granted ? '<span class="badge b-green">Granted</span>' : '<span class="badge b-red">Declined</span>'}</div>`).join('') || '<p class="sub">No consent records.</p>'}
            ${r.candidateFeedback ? `<p class="sub" style="margin-top:10px">Candidate rated the experience <b>${r.candidateFeedback.experience}/5</b>${r.candidateFeedback.audioVideo ? `, audio/video ${r.candidateFeedback.audioVideo}/5` : ''}${r.candidateFeedback.comments ? ` — “${esc(r.candidateFeedback.comments)}”` : ''}</p>` : ''}
          </div>
        </div>
      </div>
      ${timelineCard('Interview & Report Timeline', 'Verification, consent, room activity, scorecards and AI report generation.', r.timeline)}`
  };
}

/* ================================================================== comms modal (shared) */
export async function openSendCommsModal({ candidateId = '' } = {}) {
  const cands = await api('/candidates').catch(fail);
  if (!cands) return;
  const box = openModal('Send Email / SMS / WhatsApp', `
    <form id="commsForm">
      <div class="field-row">
        <div class="field"><label>Channel</label><select name="channel" class="input"><option value="email">Email (AWS SES)</option><option value="sms">SMS (Twilio)</option><option value="whatsapp">WhatsApp (Twilio)</option></select></div>
        <div class="field"><label>Candidate</label><select name="candidateId" class="input"><option value="">— type a recipient instead —</option>${cands.map((c) => `<option value="${esc(c.id)}" ${c.id === candidateId ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>
      </div>
      <div class="field"><label>Recipient (email or phone, if no candidate selected)</label><input name="to" class="input"></div>
      <div class="field"><label>Subject (email)</label><input name="subject" class="input" maxlength="200"></div>
      <div class="field"><label>Message</label><textarea name="message" class="input" rows="4" required minlength="2"></textarea></div>
      <p class="sub" style="margin-bottom:10px">${session.features.email ? '' : 'Email is not configured on this server: messages are written to the dev outbox and logged, not delivered. '}${session.features.sms ? '' : 'SMS/WhatsApp need Twilio credentials.'}</p>
      <button type="submit" class="btn btn-primary" style="width:100%">Send</button>
    </form>`);
  bindForm($('#commsForm', box), async (d) => {
    const body = { channel: d.channel, message: d.message };
    if (d.candidateId) body.candidateId = d.candidateId; else body.to = d.to;
    if (d.subject) body.subject = d.subject;
    const r = await post('/notifications/send', body);
    closeModal();
    toast(`Message queued via ${r.provider}. Track it in Alerts & Comms → Delivery Log.`);
  });
}
