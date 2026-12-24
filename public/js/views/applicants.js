import { $, $$, esc, openModal, onModalClose, refresh, uploadFile, RESUME_ACCEPT, fmtSize, post, matchEngine, resumeNotice } from '../core.js';
import { sourceField } from './hiringAnalytics.js';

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

export function bulkResumes(job) {
  const base = '/jobs/' + job.id + '/resumes';
  const box = openModal('Import résumés', `
    <div class="resume-batch">
      <p><b>${esc(job.title)}</b> · Review each profile before importing. New applications start at Applied.</p>
      <p class="sub">${esc(resumeNotice())}</p>
      <div class="field-row">
        <div class="field"><label for="resumeFiles">Up to 25 files · 5 MB each</label>
          <input type="file" multiple id="resumeFiles" accept="${RESUME_ACCEPT}" class="input">
          <small>PDF, DOCX, text, JPG or PNG · English OCR for up to 6 scanned pages</small></div>
        ${sourceField(true)}
      </div>
      <div id="resumeMatches"></div>
      <div class="resume-actions"><span id="batchStatus" class="sub" role="status">Choose files to preview matches.</span>
        <button type="button" id="startBatch" class="btn btn-primary" disabled>Import selected</button></div>
    </div>`, {wide:true});
  const picker = $('#resumeFiles',box), output = $('#resumeMatches',box), status = $('#batchStatus',box);
  const source = $('#acquisitionSource',box), submit = $('#startBatch',box);
  const applicants = new Map(job.applications.map(a=>[a.candidate.id,a.candidate]));
  const options = document.createDocumentFragment();
  for (const p of applicants.values()) options.append(new Option(p.name+' · '+p.email,p.id));
  let rows = [], closed = false, running = false, changed = false;
  onModalClose(() => {
    closed = true;
    picker.value = '';
    output.replaceChildren();
    if (changed) refresh();
  });

  function update() {
    const imported = rows.filter(r=>r.done).length;
    const ready = rows.filter(r=>!r.done && r.profile);
    const emails = new Set(rows.filter(r=>r.done).map(r=>r.profile.email));
    let duplicate = false;
    for (const r of ready) {
      if (emails.has(r.profile.email)) duplicate = true;
      emails.add(r.profile.email);
    }
    const pending = rows.some(r=>r.checking);
    const attention = rows.filter(r=>!r.done && !r.profile && !r.skipped).length;
    const skipped = rows.filter(r=>r.skipped).length;
    submit.disabled = running || pending || !ready.length || duplicate;
    submit.textContent = ready.length ? `Import ${ready.length} selected` : 'Import selected';
    status.textContent = duplicate ? 'Choose only one résumé for each email address.' :
      pending ? 'Checking profiles…' :
      [imported && imported+' imported',ready.length && ready.length+' ready',attention && attention+' to review',
       skipped && skipped+' skipped'].filter(Boolean).join(' · ') || 'Choose files to preview matches.';
  }

  function fields(r, data) {
    const {el} = r;
    const select = $('[data-person]',el), name = $('[data-name]',el), email = $('[data-email]',el);
    const note = $('[data-note]',el);
    select.append(options.cloneNode(true));
    const profiles = new Map();
    function include(p) {
      if (!applicants.has(p.id) && !profiles.has(p.id)) select.add(new Option(p.name+' · '+p.email,p.id),3);
      profiles.set(p.id,p);
    }
    if (data.existing) include(data.existing);

    name.value = data.name;
    email.value = data.email;
    select.value = data.existing || data.noText ? '' : 'new';
    $('option[value=new]',select).disabled = data.noText;
    $('[data-match]',el).textContent = data.noText ? 'No text' : data.match+'% match';
    $('[data-engine]',el).textContent = matchEngine(data.engine);
    if (data.evidence?.length) {
      $('[data-evidence]',el).hidden = false;
      $('[data-evidence] ul',el).innerHTML = data.evidence.map(hit =>
        `<li><b>${esc(hit.skill)}</b> · “${esc(hit.quote)}”</li>`).join('');
    }
    const review = $('[data-reviewed]',el);
    if (data.ocrPages) {
      $('[data-ocr]',el).hidden = false;
      $('[data-ocr] summary',el).textContent = `Review OCR text · ${data.ocrPages} scanned ${data.ocrPages===1?'page':'pages'}`;
      $('[data-ocr] pre',el).textContent = data.ocrPreview;
      review.onchange = show;
    }
    $('[data-reason]',el).textContent = data.rationale || 'No readable text. Attach to an existing application without rescoring, or choose a text-based file.';

    let lookup = 0;
    function show() {
      lookup++;
      r.checking = false;
      r.profile = null;
      r.skipped = select.value === 'skip';
      const create = select.value === 'new';
      $('[data-details]',el).hidden = !create;
      note.textContent = '';
      if (create) {
        const address = email.value.trim().toLowerCase();
        if (!address || !email.validity.valid || name.value.trim().length < 2) {
          note.textContent = data.multipleEmails && !address ? 'Several emails found. Enter the candidate’s email.' : 'Enter a full name and valid email to include this file.';
        } else if (data.existing?.email.toLowerCase() === address) {
          note.textContent = 'This email belongs to '+data.existing.name+'. Select that profile above or correct the email.';
        } else {
          r.profile = {name:name.value.trim(),email:address,candidateId:null,primaryId:null};
        }
      } else if (select.value && !r.skipped) {
        const p = profiles.get(select.value) || applicants.get(select.value);
        if (p.primaryId === undefined) {
          check(p.email,lookup,p.id);
        } else if (data.noText && !p.inJob) {
          note.textContent = 'Choose someone already on this job for a file without text.';
        } else {
          r.profile = {name:p.name,email:p.email.toLowerCase(),candidateId:p.id,primaryId:p.primaryId};
          note.textContent = (p.inJob ? '' : 'Adds this person to the job. ') +
            (p.primaryId ? 'Replaces the primary résumé. ' : 'Sets the primary résumé. ') +
            (data.noText ? 'Scores stay unchanged.' : 'Recalculates matches across their applications.');
        }
      } else if (!r.skipped) {
        note.textContent = data.existing ? data.existing.email+' belongs to '+data.existing.name+'. Select the profile to confirm.' : 'Select a candidate or skip this file.';
      }
      if (data.ocrPages && r.profile) {
        if (review.checked) r.profile.scanReviewed = true;
        else r.profile = null;
      }
      update();
    }

    async function check(address,request,expectedId) {
      r.checking = true;
      r.profile = null;
      update();
      try {
        const {existing} = await post(base+'/lookup',{email:address});
        if (closed || request!==lookup) return;
        if (existing) include(existing);
        if (expectedId && existing?.id!==expectedId) throw new Error('Profile changed. Reopen this job to refresh the list.');
        if (!expectedId) {
          data.existing = existing;
          data.email = address;
          select.value = existing || data.noText ? '' : 'new';
          email.value = address;
        }
        show();
      } catch (err) {
        if (request!==lookup || closed) return;
        r.checking = false;
        note.textContent = err.message;
        update();
      }
    }
    select.onchange = name.oninput = email.oninput = show;
    // Resolve edited addresses before saving. The server also checks the
    // profile and primary document at the point of import.
    r.corrected = () => !r.profile.candidateId && r.profile.email !== data.email;
    r.recheck = () => check(r.profile.email,++lookup);
    show();
  }
  picker.onchange = async () => {
    const files = [...picker.files];
    rows = [];
    output.replaceChildren();
    submit.disabled = true;
    if (files.length > 25) {
      status.textContent = 'Choose at most 25 files at a time.';
      picker.value = '';
      return;
    }
    picker.disabled = running = true;
    for (const file of files) {
      if (closed) return;
      const el = document.createElement('section');
      el.className = 'resume-entry';
      el.innerHTML = `<div class="resume-head"><b>${esc(file.name)}</b><span class="sub">${fmtSize(file.size)}</span>
          <span class="sub" data-engine></span><span class="badge b-blue" data-match>Reading…</span></div>
        <p data-reason class="sub"></p>
        <div data-editor hidden>
          <details data-evidence hidden><summary>Review Claude’s skill evidence</summary><ul></ul></details>
          <div data-ocr hidden>
            <details open><summary></summary><pre class="doc-text"></pre></details>
            <label class="check-row"><input type="checkbox" data-reviewed>I checked the recognized text and contact details.</label>
          </div>
          <label class="field">Import as<select class="input" data-person>
            <option value="">Choose a profile</option><option value="new">New candidate</option><option value="skip">Skip this file</option>
          </select></label>
          <div data-details class="field-row">
            <label class="field">Full name<input data-name class="input" maxlength="120" autocomplete="off" required></label>
            <label class="field">Email<input type="email" data-email class="input" maxlength="254" autocomplete="off" required></label>
          </div>
        </div><p data-note class="sub"></p>`;
      const row = {file,el,done:false};
      rows.push(row);
      output.append(el);
      status.textContent = `Reading ${rows.length} of ${files.length}…`;
      try {
        if (!file.size || file.size > 5242880) throw new Error('Choose a nonempty file up to 5 MB.');
        const data = await uploadFile(base+'/preview',file);
        if (closed) return;
        $('[data-editor]',el).hidden = false;
        fields(row,data);
      } catch (err) {
        $('[data-match]',el).textContent = 'Skipped';
        $('[data-note]',el).textContent = err.message;
        row.skipped = true;
      }
    }
    picker.disabled = running = false;
    update();
  };

  submit.onclick = async () => {
    const ready = rows.filter(r=>r.profile && !r.done);
    if (!ready.length || submit.disabled) return;
    running = picker.disabled = source.disabled = submit.disabled = true;
    output.inert = true;
    for (const row of ready) {
      if (closed) break;
      if (row.corrected()) {
        await row.recheck();
        if (closed) return;
        if (!row.profile) continue;
      }
      const note = $('[data-note]',row.el);
      note.textContent = 'Importing…';
      status.textContent = 'Importing '+row.file.name;
      try {
        const data = {...row.profile,acquisitionSource:source.value || undefined};
        const result = await uploadFile(base+'/import',row.file,{'X-Resume-Profile':encodeURIComponent(JSON.stringify(data))});
        row.done = changed = true;
        if (closed) { refresh(); return; }
        const label = {updated:'Résumé updated',created:'Candidate added',linked:'Application added'}[result.action];
        $('[data-editor]',row.el).hidden = true;
        const score = $('[data-match]',row.el);
        score.className = 'badge b-green';
        score.textContent = result.noText ? 'Saved' : result.match+'% match';
        $('[data-engine]',row.el).textContent = matchEngine(result.engine);
        $('[data-reason]',row.el).textContent = result.rationale;
        note.textContent = label+' · '+row.profile.name;
        row.el.classList.add('resume-done');
      } catch (err) {
        if (closed) return;
        if (err.status===409) await row.recheck();
        else note.textContent = err.message;
      }
    }
    if (closed) return;
    output.inert = false;
    running = picker.disabled = source.disabled = false;
    update();
  };
}
