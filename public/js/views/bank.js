// Question bank: reusable interview questions (platform standard + the
// organization's own), and the picker that adds them to a job's kit.
import { api, post, patch, esc, $, $$, toast, fail, openModal, closeModal, bindForm, confirmModal, go, refresh, plural, session } from '../core.js';

const DIFF_TONE = { easy: 'b-green', medium: 'b-amber', hard: 'b-red' };
const typeLabel = (t) => t.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

function meta(q, { matched = [] } = {}) {
  return `<div class="btn-row" style="gap:6px;margin-top:6px;flex-wrap:wrap">
    <span class="badge ${q.scope === 'platform' ? 'b-gray' : 'b-blue'}">${esc(q.scopeLabel)}</span>
    <span class="badge b-gray">${esc(q.typeLabel)}</span>
    <span class="badge ${DIFF_TONE[q.difficulty] || 'b-gray'}">${esc(typeLabel(q.difficulty))}</span>
    <span class="badge b-gray">~${q.minutes} min</span>
    ${q.skills.map((s) => `<span class="badge ${matched.includes(s) ? 'b-green' : 'b-gray'}" ${matched.includes(s) ? 'title="Matches a must-have skill of this job"' : ''}>${esc(s)}</span>`).join('')}
  </div>`;
}

function questionForm(types, q = null) {
  const v = q || { question: '', sampleAnswer: '', rubric: '', type: 'technical', difficulty: 'medium', minutes: 5, skills: [] };
  return `
    <form id="bankForm">
      <div class="field"><label for="bq">Question</label><textarea id="bq" name="question" class="input" rows="2" required minlength="10" maxlength="2000">${esc(v.question)}</textarea></div>
      <div class="field"><label for="bs">Sample answer — what a strong answer covers</label><textarea id="bs" name="sampleAnswer" class="input" rows="3" required minlength="10" maxlength="4000">${esc(v.sampleAnswer)}</textarea></div>
      <div class="field"><label for="br">Scoring rubric (optional)</label><textarea id="br" name="rubric" class="input" rows="2" maxlength="4000" placeholder="e.g. 1 = no structure · 3 = sound approach · 5 = trade-offs and metrics">${esc(v.rubric)}</textarea></div>
      <div class="grid-2">
        <div class="field"><label for="bt">Type</label><select id="bt" name="type" class="input">${types.map((t) => `<option value="${t.value}" ${t.value === v.type ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}</select></div>
        <div class="field"><label for="bd">Difficulty</label><select id="bd" name="difficulty" class="input">${['easy', 'medium', 'hard'].map((d) => `<option value="${d}" ${d === v.difficulty ? 'selected' : ''}>${typeLabel(d)}</option>`).join('')}</select></div>
      </div>
      <div class="grid-2">
        <div class="field"><label for="bk">Skills (comma-separated)</label><input id="bk" name="skills" class="input" value="${esc(v.skills.join(', '))}" placeholder="node.js, system design"></div>
        <div class="field"><label for="bm">Expected minutes</label><input id="bm" name="minutes" type="number" min="1" max="60" class="input" value="${v.minutes}"></div>
      </div>
      <button type="submit" class="btn btn-primary" style="width:100%">${q ? 'Save Changes' : 'Add to Question Bank'}</button>
    </form>`;
}

const formBody = (d) => ({
  ...d, minutes: Number(d.minutes) || 5,
  skills: String(d.skills || '').split(',').map((s) => s.trim()).filter(Boolean)
});

function openQuestionModal(types, q = null) {
  const box = openModal(q ? 'Edit Bank Question' : 'Add Question to Bank', questionForm(types, q));
  bindForm($('#bankForm', box), async (d) => {
    if (q) await patch(`/question-bank/${q.id}`, formBody(d));
    else await post('/question-bank', formBody(d));
    closeModal();
    toast(q ? 'Question updated' : 'Question added to the bank');
    refresh();
  });
}

/* ================================================================== page */
export async function questionBank({ query }) {
  const type = query.get('type') || '';
  const scope = query.get('scope') || '';
  const archived = query.get('archived') === '1';
  const qs = new URLSearchParams({ ...(type ? { type } : {}), ...(scope ? { scope } : {}), ...(archived ? { archived: '1' } : {}) });
  const b = await api(`/question-bank?${qs}`);
  const platform = b.canManagePlatform;
  const item = (q) => `
    <div class="list-item" style="align-items:flex-start;${q.active ? '' : 'opacity:.6'}" data-bank-item="${esc(q.id)}">
      <div style="flex:1;min-width:0">
        <div style="font-weight:650;margin-bottom:4px">${esc(q.question)}</div>
        <div class="sub"><b>Sample answer:</b> ${esc(q.sampleAnswer)}</div>
        ${q.rubric ? `<div class="sub" style="margin-top:3px"><b>Rubric:</b> ${esc(q.rubric)}</div>` : ''}
        ${meta(q)}
        <div class="sub" style="margin-top:6px">${q.usedIn ? `Used in ${plural(q.usedIn, 'job')}` : 'Not used in a job yet'}${q.author ? ` · Added by ${esc(q.author)}` : ''}${q.active ? '' : ' · <b>Archived</b>'}</div>
      </div>
      ${q.editable ? `<div class="btn-row" style="flex-wrap:nowrap">
        <button type="button" class="btn btn-sm" data-edit-bank="${esc(q.id)}">Edit</button>
        ${q.active
          ? `<button type="button" class="btn btn-sm btn-danger" data-archive-bank="${esc(q.id)}">Archive</button>`
          : `<button type="button" class="btn btn-sm" data-restore-bank="${esc(q.id)}">Restore</button>`}
      </div>` : '<span class="badge b-gray" title="Curated by the Innoclique platform team">Read-only</span>'}
    </div>`;
  const list = b.questions;
  const filtered = (term) => list.filter((q) => `${q.question} ${q.sampleAnswer} ${q.skills.join(' ')}`.toLowerCase().includes(term));
  return {
    crumb: 'Question Bank',
    html: `
      <div class="page-head">
        <div><h1>Question Bank</h1><p>${platform
          ? 'Platform standard interview questions with sample answers and rubrics, shared read-only with every organization.'
          : 'Reusable interview questions with sample answers and rubrics. Add them to any job\'s kit; platform standard questions are shared by Innoclique.'}</p></div>
        <button type="button" class="btn btn-primary" id="addBankQ">+ Add Question</button>
      </div>
      <div class="metrics" style="grid-template-columns:repeat(${platform ? 2 : 3},minmax(0,1fr))">
        ${platform ? '' : `<div class="metric static"><span>Your custom questions</span><strong>${b.counts.tenant}</strong><small>Visible to your workspace only</small></div>`}
        <div class="metric static"><span>Platform standard</span><strong>${b.counts.platform}</strong><small>${platform ? 'Shared with every organization' : 'Curated by Innoclique · read-only'}</small></div>
        <div class="metric static"><span>Archived</span><strong>${b.counts.archived}</strong><small>Hidden from job suggestions</small></div>
      </div>
      <div class="search-bar">
        <input type="search" class="input" id="bankSearch" placeholder="Search questions, answers or skills..." style="min-width:260px">
        <label class="inline-label">Type: <select id="bankType" class="input"><option value="">All</option>${b.types.map((t) => `<option value="${t.value}" ${t.value === type ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}</select></label>
        ${platform ? '' : `<label class="inline-label">Source: <select id="bankScope" class="input"><option value="">All</option><option value="tenant" ${scope === 'tenant' ? 'selected' : ''}>Custom</option><option value="platform" ${scope === 'platform' ? 'selected' : ''}>Platform standard</option></select></label>`}
        <label class="inline-label"><input type="checkbox" id="bankArchived" ${archived ? 'checked' : ''}> Show archived</label>
      </div>
      <div class="card">
        <div class="card-head"><div><h2>Questions (<span id="bankCount">${list.length}</span>)</h2><p>Skill tags drive the suggestions shown on each job's interview kit.</p></div></div>
        <div id="bankList">${list.map(item).join('') || '<p class="sub">No questions match these filters.</p>'}</div>
      </div>`,
    mount(root) {
      const apply = () => {
        const p = new URLSearchParams();
        if ($('#bankType', root).value) p.set('type', $('#bankType', root).value);
        if ($('#bankScope', root)?.value) p.set('scope', $('#bankScope', root).value);
        if ($('#bankArchived', root).checked) p.set('archived', '1');
        go(`#/question-bank${p.toString() ? `?${p}` : ''}`);
      };
      $('#bankType', root).addEventListener('change', apply);
      $('#bankScope', root)?.addEventListener('change', apply);
      $('#bankArchived', root).addEventListener('change', apply);
      $('#bankSearch', root).addEventListener('input', (e) => {
        const shown = filtered(e.target.value.trim().toLowerCase());
        $('#bankList', root).innerHTML = shown.map(item).join('') || '<p class="sub">No questions match your search.</p>';
        $('#bankCount', root).textContent = shown.length;
      });
      $('#addBankQ', root).addEventListener('click', () => openQuestionModal(b.types));
      // Delegate on the list (re-created each render), not on the persistent root.
      $('#bankList', root).addEventListener('click', async (e) => {
        const t = e.target.closest('[data-edit-bank],[data-archive-bank],[data-restore-bank]');
        if (!t) return;
        const id = t.dataset.editBank || t.dataset.archiveBank || t.dataset.restoreBank;
        const q = list.find((x) => x.id === id);
        if (t.dataset.editBank) return openQuestionModal(b.types, q);
        if (t.dataset.archiveBank && !(await confirmModal('Archive question?', 'It will no longer be suggested for jobs. Jobs that already use it keep their copy.', { confirmLabel: 'Archive', danger: true }))) return;
        try {
          await patch(`/question-bank/${id}`, { active: Boolean(t.dataset.restoreBank) });
          toast(t.dataset.restoreBank ? 'Question restored' : 'Question archived');
          refresh();
        } catch (err) { fail(err); }
      });
    }
  };
}

/* ================================================================== job picker */
export async function openBankPicker(job) {
  const s = await api(`/jobs/${job.id}/bank-suggestions`);
  const row = (q) => `
    <label class="check-row" style="cursor:pointer">
      <input type="checkbox" name="ids" value="${esc(q.id)}">
      <span style="flex:1;min-width:0">
        <b style="display:block;margin-bottom:3px">${esc(q.question)}</b>
        <span class="sub">${esc(q.sampleAnswer)}</span>
        ${meta(q, { matched: q.matchedSkills })}
      </span>
    </label>`;
  const box = openModal(`Add from Question Bank · ${job.title}`, `
    <form id="pickForm">
      <p class="sub" style="margin-bottom:10px">Best matches for this job's must-have skills come first${s.job.skills.length ? ` (${esc(s.job.skills.join(', '))})` : ''}. Questions already in the kit are hidden.</p>
      <div class="search-bar">
        <input type="search" class="input" id="pickSearch" placeholder="Filter questions..." style="flex:1">
        ${job.rounds.length > 1 ? `<select name="roundId" class="input" aria-label="Round">${job.rounds.map((r) => `<option value="${esc(r.id)}">${esc(r.title)}</option>`).join('')}</select>` : ''}
      </div>
      <div id="pickList" style="max-height:52vh;overflow:auto">${s.questions.map(row).join('') || '<p class="sub">Every bank question is already in this kit. Add more on the Question Bank page.</p>'}</div>
      <button type="submit" class="btn btn-primary" id="pickSubmit" style="width:100%;margin-top:10px" disabled>Select questions to add</button>
    </form>`, { wide: true });
  const form = $('#pickForm', box);
  const sync = () => {
    const n = $$('input[name=ids]:checked', form).length;
    $('#pickSubmit', box).disabled = n === 0;
    $('#pickSubmit', box).textContent = n ? `Add ${plural(n, 'question')} to the kit` : 'Select questions to add';
  };
  form.addEventListener('change', sync);
  $('#pickSearch', box).addEventListener('input', (e) => {
    const term = e.target.value.trim().toLowerCase();
    $$('#pickList .check-row', box).forEach((el) => { el.style.display = el.textContent.toLowerCase().includes(term) ? '' : 'none'; });
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#pickSubmit', box);
    btn.disabled = true;
    try {
      const ids = $$('input[name=ids]:checked', form).map((i) => i.value);
      const roundId = form.roundId?.value;
      const r = await post(`/jobs/${job.id}/questions/from-bank`, { ids, ...(roundId ? { roundId } : {}) });
      closeModal();
      toast(`Added ${plural(r.added, 'question')} from the bank${r.skipped ? ` (${r.skipped} already in the kit)` : ''}`);
      refresh();
    } catch (err) { fail(err); sync(); }
  });
}

/** True when the signed-in user may open the question bank. */
export const canUseBank = () => ['org_admin', 'recruiter', 'ai_operator', 'platform_admin'].includes(session.me?.role);
