// Question kit review: the per-round status panel on a job's page, and the page
// where a reviewer reads the questions, adds their own, and approves them or
// sends them back with a note.
import { api, post, esc, $, $$, toast, fail, openModal, closeModal, bindForm, busy, confirmModal, refresh, plural, session, isHiring, fmtDateTime } from '../core.js';

const ORIGIN_LABEL = { ai_generated: 'AI generated', question_bank: 'From question bank', manual: 'Manual', jd_parsed: 'From JD', expert_contributed: 'Expert contributed' };
const TYPES = ['technical', 'behavioral', 'system_design', 'coding', 'standard'];
/** A decision note being written when the page reloads after adding a question. */
let noteDraft = null;
const words = (t) => String(t || '').replace(/_/g, ' ');
const kitBadge = (status, label, changes = false) =>
  `<span class="badge ${changes ? 'b-red' : { approved: 'b-green', in_review: 'b-blue', expert_requested: 'b-amber' }[status] || 'b-gray'}">${esc(label)}</span>`;

/* ------------------------------------------------------------------ job page panel */
function kitNote(k) {
  const r = k.review;
  if (!k.questionCount) return 'No questions of its own. Interviews in this round use the job’s other questions.';
  if (k.status === 'in_review') return `With ${r?.reviewer || 'a reviewer'}${r?.requestedBy ? ` · asked by ${r.requestedBy}` : ''}`;
  if (k.status === 'expert_requested') return 'Waiting in the interviewers’ work queue';
  if (k.changesRequested) return `${r.reviewer}: ${r.decisionNote}`;
  if (k.status === 'approved') return r?.outcome === 'approved' ? `By ${r.reviewer}${r.decisionNote ? `: ${r.decisionNote}` : ''}. Changing the questions puts the kit back to draft.` : 'Changing the questions puts the kit back to draft.';
  if (r?.outcome === 'withdrawn') return 'The last review request was withdrawn';
  return r?.outcome === 'approved' ? 'Changed since it was last approved' : 'Not reviewed yet';
}

export function kitPanel(job) {
  if (!job.kits?.length) return '';
  return `
    <div class="kit-panel">
      ${job.kits.map((k) => {
    const open = ['expert_requested', 'in_review'].includes(k.status);
    return `
        <div class="kit-row">
          <div style="flex:1;min-width:200px"><b>${esc(k.roundTitle)}</b> ${k.questionCount ? kitBadge(k.status, k.label, k.changesRequested) : ''}
            <span class="sub">${k.questionCount ? `${plural(k.questionCount, 'question')} · ` : ''}${esc(kitNote(k))}</span></div>
          <div class="btn-row">
            ${open && k.review ? `<a class="btn btn-sm" href="#/kit-review/${esc(k.review.id)}">View Review</a><button type="button" class="btn btn-sm" data-kit-withdraw="${esc(k.review.id)}">Withdraw</button>` : ''}
            ${k.status === 'draft' && k.questionCount ? `<button type="button" class="btn btn-sm" data-kit-request="${esc(k.roundId)}">${k.review ? 'Request Review Again' : 'Request Review'}</button>` : ''}
          </div>
        </div>`;
  }).join('')}
    </div>`;
}

export function mountKitPanel(root, job) {
  $$('[data-kit-request]', root).forEach((b) => b.addEventListener('click', () => busy(b, () => openRequestModal(job, job.kits.find((k) => k.roundId === b.dataset.kitRequest)))));
  $$('[data-kit-withdraw]', root).forEach((b) => b.addEventListener('click', () => withdraw(b.dataset.kitWithdraw)));
}

async function withdraw(id) {
  if (!(await confirmModal('Withdraw this review?', 'The questions go back to draft and the task leaves the work queue. You can ask again later.', { confirmLabel: 'Withdraw' }))) return;
  try { await post(`/kit-reviews/${id}/withdraw`); toast('Review withdrawn'); refresh(); } catch (err) { fail(err); }
}

async function openRequestModal(job, kit) {
  const me = session.me.user.id;
  const people = (await api('/team')).filter((m) => m.status === 'Active' && m.userId !== me);
  const box = openModal('Request Question Review', `
    <form id="kitForm">
      <p class="sub" style="margin-bottom:10px">${esc(job.title)} · ${esc(kit.roundTitle)} · ${plural(kit.questionCount, 'question')}</p>
      <div class="field"><label for="kitReviewer">Reviewer</label><select id="kitReviewer" name="reviewerUserId" class="input">
        <option value="">Any interviewer (goes to their work queue)</option>
        ${people.map((m) => `<option value="${esc(m.userId)}">${esc(m.name)} · ${esc(m.role)}</option>`).join('')}</select></div>
      <div class="field"><label for="kitNote">What should they look at? (optional)</label><textarea id="kitNote" name="note" class="input" rows="3" maxlength="1000" placeholder="e.g. Are these hard enough for a senior role?"></textarea></div>
      <button type="submit" class="btn btn-primary" style="width:100%">Request Review</button>
    </form>`);
  bindForm($('#kitForm', box), async (d) => {
    await post(`/jobs/${job.id}/rounds/${kit.roundId}/review`, { ...(d.reviewerUserId ? { reviewerUserId: d.reviewerUserId } : {}), ...(d.note ? { note: d.note } : {}) });
    closeModal();
    toast('Review requested');
    refresh();
  });
}

/* ------------------------------------------------------------------ review page */
export async function kitReview({ params }) {
  const k = await api(`/kit-reviews/${encodeURIComponent(params[0] || '')}`);
  const status = k.open ? kitBadge(k.round.status, k.round.statusLabel) : kitBadge(k.outcome === 'approved' ? 'approved' : 'draft', k.outcomeLabel, k.outcome === 'changes_requested');
  const state = k.mine ? 'Read the questions, add any that are missing, then approve them or ask for changes.'
    : k.open ? (k.reviewer ? `${k.reviewer} is reviewing these questions.` : 'Nobody has picked this up yet.')
      : `${k.outcomeLabel}${k.reviewer ? ` by ${k.reviewer}` : ''} on ${fmtDateTime(k.decidedAt)}.`;
  return {
    crumb: 'Question Review',
    html: `
      <div class="page-head">
        <div>
          <a class="btn btn-sm" href="${isHiring() ? `#/jobs/${esc(k.job.id)}` : '#/queue'}" style="margin-bottom:8px">← Back to ${isHiring() ? 'Job' : 'Work Queue'}</a>
          <h1>${esc(k.job.title)}: ${esc(k.round.title)}</h1>
          <p>${esc(state)}</p>
        </div>
        <div class="btn-row">
          ${k.canClaim ? '<button type="button" class="btn btn-primary" id="kitClaim">Claim This Review</button>' : ''}
          ${k.canWithdraw ? '<button type="button" class="btn" id="kitWithdraw">Withdraw Request</button>' : ''}
        </div>
      </div>
      <div class="card">
        <div class="card-head"><div><h2>Request</h2><p>${k.requestedBy ? `Asked by ${esc(k.requestedBy)} · ` : ''}${esc(fmtDateTime(k.requestedAt))}${k.open && k.dueAt ? ` · due ${esc(fmtDateTime(k.dueAt))}` : ''}</p></div>${status}</div>
        ${k.requestNote ? `<p style="white-space:pre-wrap">${esc(k.requestNote)}</p>` : '<p class="sub">No note with this request.</p>'}
        ${!k.open && k.decisionNote ? `<p style="margin-top:10px;white-space:pre-wrap"><b>Reviewer’s note:</b> ${esc(k.decisionNote)}</p>` : ''}
        <details style="margin-top:12px"><summary style="cursor:pointer;font-weight:600">About the role</summary>
          ${k.job.skills.length ? `<p style="margin:8px 0">${k.job.skills.map((s) => `<span class="badge b-gray" style="margin:0 4px 4px 0">${esc(s)}</span>`).join('')}</p>` : ''}
          <p style="font-size:.9rem;color:var(--copy);line-height:1.6;white-space:pre-wrap">${esc(k.job.description)}</p></details>
      </div>
      <div class="card">
        <div class="card-head"><div><h2>Questions (${k.questions.length})</h2><p>${esc(k.round.duration)}-minute round.${k.open ? '' : ' Shown as they are now.'}</p></div>
          ${k.mine ? '<button type="button" class="btn btn-sm" id="kitAdd">+ Add Question</button>' : ''}</div>
        ${k.questions.map((q, i) => `
          <div class="list-item" style="align-items:flex-start"><div style="flex:1">
            <div style="font-weight:650;margin-bottom:4px">Q${i + 1}. ${esc(q.q)}</div>
            <div class="sub"><b>Sample answer:</b> ${esc(q.sample || '—')}</div>
            ${q.rubric ? `<div class="sub"><b>Rubric:</b> ${esc(q.rubric)}</div>` : ''}
            <div class="sub" style="margin-top:3px">${esc(words(q.type))} · ${esc(ORIGIN_LABEL[q.origin] || 'Manual')}</div>
          </div></div>`).join('') || '<p class="sub">There are no questions in this round any more.</p>'}
      </div>
      ${k.mine ? `
      <div class="card">
        <div class="card-head"><div><h2>Your Decision</h2><p>${k.requestedBy ? `${esc(k.requestedBy)} is told` : 'The hiring team is told'} either way.</p></div></div>
        <form id="kitDecision">
          <div class="field"><label for="decisionNote">Note (required when asking for changes)</label><textarea id="decisionNote" name="note" class="input" rows="3" maxlength="2000" placeholder="e.g. Q2 gives the answer away. Ask for a real example instead."></textarea></div>
          <div class="btn-row"><button type="button" class="btn btn-primary" data-decide="approve" ${k.questions.length ? '' : 'disabled'}>Approve Questions</button><button type="button" class="btn" data-decide="request_changes">Ask for Changes</button></div>
        </form>
      </div>` : ''}`,
    mount(root) {
      $('#kitClaim', root)?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
        await post(`/queue/${k.taskId}/claim`, {});
        toast('This review is yours now');
        refresh();
      }));
      $('#kitWithdraw', root)?.addEventListener('click', () => withdraw(k.id));
      $('#kitAdd', root)?.addEventListener('click', () => openAddModal(k));
      if (noteDraft?.id === k.id && $('#decisionNote', root)) $('#decisionNote', root).value = noteDraft.text;
      noteDraft = null;
      $('#kitDecision', root)?.addEventListener('submit', (e) => e.preventDefault());
      $$('[data-decide]', root).forEach((b) => b.addEventListener('click', () => {
        const note = $('#decisionNote', root).value.trim();
        if (b.dataset.decide === 'request_changes' && note.length < 3) {
          toast('Say what needs to change.', 'error');
          $('#decisionNote', root).focus();
          return;
        }
        busy(b, async () => {
          await post(`/kit-reviews/${k.id}/decision`, { decision: b.dataset.decide, version: k.version, ...(note ? { note } : {}) });
          toast(b.dataset.decide === 'approve' ? 'Questions approved' : 'Sent back with your note');
          refresh();
        });
      }));
    }
  };
}

function openAddModal(k) {
  // The page reloads after adding, so carry over a half-written decision note.
  const draft = $('#decisionNote')?.value || '';
  const box = openModal('Add a Question', `
    <form id="kitQForm">
      <div class="field"><label for="kqQ">Question</label><textarea id="kqQ" name="q" class="input" rows="2" required minlength="5" maxlength="2000"></textarea></div>
      <div class="field"><label for="kqS">Sample answer / rubric</label><textarea id="kqS" name="sample" class="input" rows="3" required minlength="3" maxlength="4000"></textarea></div>
      <div class="field"><label for="kqT">Type</label><select id="kqT" name="type" class="input">${TYPES.map((t) => `<option value="${t}">${words(t)}</option>`).join('')}</select></div>
      <button type="submit" class="btn btn-primary" style="width:100%">Add Question</button>
    </form>`);
  bindForm($('#kitQForm', box), async (d) => {
    await post(`/kit-reviews/${k.id}/questions`, d);
    closeModal();
    toast('Question added');
    if (draft) noteDraft = { id: k.id, text: draft };
    refresh();
  });
}
