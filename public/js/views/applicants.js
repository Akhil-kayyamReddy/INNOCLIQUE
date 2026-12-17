import { $, $$, esc, openModal, onModalClose, refresh, uploadFile, DOC_ACCEPT, fmtSize, toast } from '../core.js';

export function compareCandidates(applications) {
  const box = openModal('Compare candidates', `
    <div class="field-row">
      <label class="field">Stage<select class="input" id="filterStage"><option value="">All stages</option>
        ${[...new Set(applications.map(a => a.stage))].map(s => '<option>' + esc(s) + '</option>').join('')}</select></label>
      <label class="field">Minimum match (%)<input id="filterScore" type="number" class="input" min="0" max="100" value="0"></label>
      <label class="field">Order by<select class="input" id="orderBy"><option value="rank">Interview rank</option><option value="match">Profile match</option></select></label>
    </div>
    <p class="sub">Select up to four people. Review the evidence before making a decision.</p>
    <div id="people" class="btn-row" style="max-height:155px;overflow:auto;margin:12px 0"></div>
    <div class="table-wrap" id="comparison"></div>`, {wide:true});
  const selected = new Set();
  function render(reset = false) {
    const stage = $('#filterStage',box).value;
    const minimum = Number($('#filterScore',box).value);
    const people = applications.filter(a => (!stage || a.stage === stage) && (!minimum || Number(a.match) >= minimum))
      .sort((a,b) => $('#orderBy',box).value === 'match' ? (b.match ?? -1) - (a.match ?? -1)
        : (a.scoreboard.rank ?? Infinity) - (b.scoreboard.rank ?? Infinity));
    if (reset) { selected.clear(); people.slice(0,3).forEach(a => selected.add(a.id)); }
    $('#people',box).innerHTML = people.map(a => `<label class="btn btn-sm">
      <input type="checkbox" value="${esc(a.id)}" ${selected.has(a.id) ? 'checked' : selected.size >= 4 ? 'disabled' : ''}> ${esc(a.candidate.name)}</label>`).join('') || 'No matching candidates.';
    const list = people.filter(a => selected.has(a.id));
    const rows = [
      ['Stage', a => a.stage], ['Profile match', a => a.match == null ? null : a.match + '%'],
      ['Match details', a => a.matchRationale], ['Interview rank', a => a.scoreboard.rank],
      ['Rounds completed', a => a.scoreboard.rounds ?? 0], ['Weighted score', a => a.scoreboard.total],
      ['Verdict', a => a.scoreboard.verdict], ['Latest interview', a => a.interview?.status]
    ];
    $('#comparison',box).innerHTML = list.length ? `<table><thead><tr><th>Measure</th>${list.map(a => '<th>'+esc(a.candidate.name)+'</th>').join('')}</tr></thead>
      <tbody>${rows.map(([key,value]) => '<tr><th>'+key+'</th>'+list.map(a => '<td style="white-space:normal;min-width:140px">'+esc(value(a) ?? '—')+'</td>').join('')+'</tr>').join('')}</tbody></table>` : '';
  }
  $('#people',box).onchange = ({target}) => { if (target.checked) selected.add(target.value); else selected.delete(target.value); render(); };
  $$('#filterStage,#filterScore,#orderBy',box).forEach(el => el.oninput = () => render(true));
  render(true);
}

export function bulkResumes(applications) {
  const box = openModal('Upload résumés', `<p>Choose up to 25 files and confirm the candidate for each one. Each uploaded résumé becomes the primary document and updates the profile match.</p>
    <label class="field">PDF, Word or text · up to 5 MB each<input type="file" multiple id="resumeFiles" accept="${DOC_ACCEPT}" class="input"></label>
    <div id="resumeMatches"></div><p id="batchStatus" class="sub" role="status"></p>
    <button id="startBatch" class="btn btn-primary" disabled>Upload selected</button>`, {wide:true});
  const picker = $('#resumeFiles',box), output = $('#resumeMatches',box), status = $('#batchStatus',box), submit = $('#startBatch',box);
  let rows = [], closed = false, changed = false;
  onModalClose(() => { closed = true; if (changed) refresh(); });
  const options = applications.map(a => `<option value="${esc(a.candidate.id)}">${esc(a.candidate.name)} · ${esc(a.candidate.email)}</option>`).join('');
  picker.onchange = () => {
    const files = [...picker.files];
    submit.disabled = true;
    output.replaceChildren();
    status.textContent = '';
    if (files.length > 25) { status.textContent = 'Choose at most 25 files at a time.'; return; }
    rows = files.map(file => {
      const row = document.createElement('div');
      row.className = 'field';
      row.innerHTML = `<label>${esc(file.name)} · ${fmtSize(file.size)}<select class="input"><option value="">Skip this file</option>${options}</select></label><span class="sub"></span>`;
      output.append(row);
      const person = $('select',row), note = $('span',row);
      if (!file.size || file.size > 5242880) { person.disabled = true; note.textContent = 'Choose a nonempty file up to 5 MB.'; }
      return {file, person, note, done:false};
    });
    submit.disabled = !files.length;
  };
  submit.onclick = async () => {
    const ready = rows.filter(r => r.person.value && !r.done);
    if (!ready.length) return toast('Choose the candidate for each file you want to upload.', 'error');
    const ids = rows.map(r => r.person.value).filter(Boolean);
    if (new Set(ids).size !== ids.length) return toast('Choose only one résumé per candidate.', 'error');
    submit.disabled = picker.disabled = true;
    const active = rows.filter(r => !r.person.disabled);
    active.forEach(r => r.person.disabled = true);
    for (const row of ready) {
      if (closed) break;
      row.note.textContent = 'Uploading…';
      try {
        await uploadFile('/candidates/'+row.person.value+'/documents?type=resume', row.file);
        row.done = changed = true;
        row.note.textContent = 'Uploaded';
        if (closed) refresh();
      } catch (err) { row.note.textContent = err.message; }
    }
    active.forEach(r => r.person.disabled = r.done);
    status.textContent = rows.filter(r => r.done).length + ' of ' + rows.length + ' uploaded. Close to refresh the job.';
    picker.disabled = false;
    submit.disabled = !rows.some(r => !r.person.disabled);
  };
}
