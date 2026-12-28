import { $, $$, esc, put, toast } from './core.js';

// Keep a single editor alive across drawer switches. Only send a new revision
// after the previous write has completed, including edits made during a save.
export function noteEditor(id, questions, draft, tab) {
  const prompts = new Map(questions.map(q => [q.id, q.q]));
  const answers = new Map();
  for (const { id, prompt, text } of draft.evidence) {
    prompts.set(id, prompt);
    answers.set(id, text);
  }
  const panel = document.createElement('div');
  panel.className = 'private-notes';
  panel.innerHTML = `<div class="btn-row"><b>Only you can see these</b>
      <button type="button" class="btn btn-sm" id="saveNotes">Save</button></div>
    <p class="sub" id="noteStatus" role="status"></p>
    ${prompts.size ? `<div class="field"><label for="noteQuestion">Question</label>
      <select class="input" id="noteQuestion">${[...prompts.keys()].map((key,i) =>
        `<option value="${esc(key)}">Question ${i+1} of ${prompts.size}</option>`).join('')}</select>
      <label for="noteEvidence" id="notePrompt"></label>
      <textarea class="input" id="noteEvidence" rows="3" maxlength="2000" placeholder="What did the candidate demonstrate?"></textarea></div>` : ''}
    <div class="field"><label for="noteStrengths">Strengths</label>
      <textarea id="noteStrengths" class="input" rows="2" maxlength="5000"></textarea></div>
    <div class="field"><label for="noteGaps">Areas to explore</label>
      <textarea id="noteGaps" class="input" rows="2" maxlength="5000"></textarea></div>
    <p class="sub">Choose what to include in your scorecard after the call.</p>`;
  const question = $('#noteQuestion', panel), evidence = $('#noteEvidence', panel);
  const strengths = $('#noteStrengths', panel), gaps = $('#noteGaps', panel);
  strengths.value = draft.strengths;
  gaps.value = draft.gaps;
  if (question) {
    question.onchange = () => {
      $('#notePrompt', panel).textContent = prompts.get(question.value);
      evidence.value = answers.get(question.value) || '';
    };
    question.onchange();
  }
  let revision = draft.revision, dirty = false, timer, pending;
  function status(message, error = false) {
    $('#noteStatus', panel).textContent = message;
    tab.textContent = error ? 'Notes • Unsaved' : 'Notes';
  }
  status(revision ? 'Saved' : 'Saves automatically');
  async function write() {
    while (dirty) {
      dirty = false;
      status('Saving…');
      try {
        const result = await put(`/interviews/${id}/room/notes`, {
          revision, strengths: strengths.value, gaps: gaps.value,
          evidence: [...answers].filter(([, text]) => text.trim()).map(([id, text]) => ({ id, text }))
        });
        revision = result.revision;
        status('Saved');
      } catch (err) {
        dirty = true;
        status(`Unsaved. ${err.message}`, true);
        throw err;
      }
    }
  }
  function flush() {
    clearTimeout(timer);
    return pending ??= write().finally(() => { pending = null; });
  }
  const save = () => flush().catch(() => {}); // The panel displays the failure and retains edits.
  $('#saveNotes', panel).onclick = save;
  panel.addEventListener('input', e => {
    if (e.target === question) return;
    if (e.target === evidence) answers.set(question.value, evidence.value);
    dirty = true;
    status('Saving…');
    clearTimeout(timer);
    timer = setTimeout(save, 450);
  });
  const warn = e => {
    if (dirty || pending) { e.preventDefault(); e.returnValue = true; }
  };
  window.addEventListener('beforeunload', warn);
  return {
    panel, flush,
    destroy() {
      window.removeEventListener('beforeunload', warn);
      if (dirty) flush().catch(() => toast('Private notes could not be saved.'));
    }
  };
}

export function reviewNotes(notes) {
  if (!notes?.revision) return '';
  const rows = [
    ...notes.evidence.map(q => [q.prompt, q.text, 'fbStrengths']),
    ['Strengths', notes.strengths, 'fbStrengths'],
    ['Areas to explore', notes.gaps, 'fbGaps']
  ].filter(([,text]) => text.trim());
  if (!rows.length) return '';
  return `<section class="card note-review"><h2>Private interview notes</h2>
    <p class="sub">Only you can see these. Add selected observations to the scorecard below and edit before submitting. Submission deletes the private copy.</p>
    ${rows.map(([title, text, field]) => `<div class="list-item">
      <div><b>${esc(title)}</b><p>${esc(text)}</p></div>
      <button type="button" class="btn btn-sm" data-append="${field}">${field === 'fbStrengths' ? 'Add to evidence' : 'Add to areas to watch'}</button>
    </div>`).join('')}</section>`;
}

export function bindReview(root) {
  for (const button of $$('[data-append]', root)) {
    button.onclick = () => {
      const field = $('#' + button.dataset.append, root);
      const text = button.closest('.list-item').querySelector('p').textContent;
      const value = [field.value, text].filter(Boolean).join('\n');
      if (value.length > 5000) return toast('This would exceed 5,000 characters. Copy a shorter excerpt.');
      field.value = value;
      field.focus();
      field.setSelectionRange(value.length, value.length);
    };
  }
}
