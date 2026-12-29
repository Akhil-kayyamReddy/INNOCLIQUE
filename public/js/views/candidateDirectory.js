import {
  $, api, bindForm, busy, closeModal, esc, fail, matchEngine, modeBadge,
  openModal, patch, plural, statusBadge, timelineCard, toast
} from '../core.js';

const pageOf = (page, pageSize, q) => api('/candidates?' + new URLSearchParams({page, pageSize, q}));
function when(iv) {
  if (iv.date) return `${iv.date} · ${iv.time} ${iv.tz}`;
  if (iv.deadline) return `Due ${iv.deadline.date} · ${iv.deadline.time} ${iv.tz}`;
  return iv.status === 'Invited' ? 'Awaiting booking' : 'No scheduled time';
}
const timeline = recent => timelineCard('Recent Candidate Pipeline Timeline',
  'Latest candidate actions, invitations, and interview events across all roles.', recent);

function rows(items, duplicates) {
  const flagged = new Set(duplicates.flatMap(pair => pair.candidates.map(c => c.id)));
  return items.map(c => `<tr data-candidate="${esc(c.id)}">
    <td data-label="Candidate"><a href="#/candidates/${esc(c.id)}"><b>${esc(c.name)}</b></a>
      ${flagged.has(c.id) ? '<span class="badge b-amber">Possible duplicate</span>' : ''}
      <span class="sub">${esc(c.email)}</span>
      <span class="sub directory-summary">${esc([c.location, c.experienceYears != null ? `${c.experienceYears} yrs` : null].filter(Boolean).join(' · ') || c.resume)}</span></td>
    <td data-label="Role">${esc(c.jobTitle || 'Unassigned')}${c.applicationCount > 1 ? `<span class="sub">+${c.applicationCount - 1} more</span>` : ''}</td>
    <td data-label="AI match"><span class="badge b-blue">${c.match == null ? '—' : esc(c.match)+'%'}</span>
      ${c.match == null ? '' : `<span class="sub">${esc(matchEngine(c.engine))}</span>`}</td>
    <td data-label="Stage">${statusBadge(c.stage)}</td>
    <td data-label="Latest interview">${c.latestInterview ? `${statusBadge(c.latestInterview.status)}
      <span class="sub">${esc(c.latestInterview.mode)}<br>${esc(when(c.latestInterview))}</span>
      <button class="directory-history" type="button" data-history aria-label="Interview history for ${esc(c.name)}">View history (${c.interviewCount})</button>`
      : '<span class="sub">No interviews</span>'}</td>
    <td data-label="Actions"><div class="btn-row">
      <button type="button" class="btn btn-sm" data-edit aria-label="Edit ${esc(c.name)}">Edit</button>
      <button type="button" class="btn btn-sm btn-primary" data-sched-cand="${esc(c.id)}">Schedule</button>
    </div></td>
  </tr>`).join('') || '<tr><td colspan="6">No matching candidates.</td></tr>';
}

function editProfile(c, afterSave) {
  const box = openModal('Edit candidate', `<form id="editCandidate">
    <div class="field"><label for="editName">Full name (required)</label>
      <input id="editName" class="input" name="name" required minlength="2" maxlength="120" value="${esc(c.name)}"></div>
    <div class="field"><label for="editEmail">Email (required)</label>
      <input id="editEmail" class="input" name="email" type="email" required maxlength="254" value="${esc(c.email)}"></div>
    <div id="emailChange" class="notice" hidden>
      <label><input type="checkbox" id="confirmContact"> I understand this signs the candidate out, resets verification and invalidates previous links. I will resend any upcoming invitations from Interviews.</label>
    </div>
    <div class="field"><label for="editPhone">Phone</label>
      <input id="editPhone" class="input" type="tel" name="phone" maxlength="32" value="${esc(c.phone)}" placeholder="+91 98765 43210"></div>
    <div class="field-row">
      <div class="field"><label for="editLocation">Location</label><input id="editLocation" class="input" name="location" maxlength="80" value="${esc(c.location)}"></div>
      <div class="field"><label for="editExperience">Years of experience</label><input id="editExperience" class="input" type="number" name="experienceYears" step="0.1" min="0" max="100" value="${esc(c.experienceYears)}"></div>
    </div>
    <p class="sub" role="alert" id="editError"></p>
    <div class="btn-row"><button type="button" class="btn" data-cancel>Cancel</button>
      <button class="btn btn-primary" type="submit">Save changes</button></div>
  </form>`);
  const form = $('#editCandidate', box), email = $('#editEmail', box), confirm = $('#confirmContact', box);
  const changedEmail = () => email.value.trim().toLowerCase() !== c.email.toLowerCase();
  email.oninput = () => {
    $('#emailChange', box).hidden = !changedEmail();
    confirm.required = changedEmail();
    confirm.checked = false;
  };
  $('[data-cancel]', box).onclick = closeModal;
  bindForm(form, async data => {
    if (changedEmail() && !confirm.checked) { email.oninput(); confirm.reportValidity(); return; }
    const changes = { version: c.version };
    for (const key of ['name','email','phone','location','experienceYears']) {
      const value = data[key].trim();
      if (value !== String(c[key] ?? '')) changes[key] = key === 'experienceYears' && value ? Number(value) : value || null;
    }
    try {
      const result = await patch(`/candidates/${c.id}`, changes);
      if (form.isConnected) closeModal();
      toast(result.changed.length ? 'Candidate updated' : 'No changes');
      await afterSave(result.needsInvite);
    } catch (err) {
      if (form.isConnected) $('#editError', form).textContent = err.message;
      else fail(err);
    }
  });
}

async function showHistory(id) {
  const c = await api(`/candidates/${id}/interviews`);
  openModal('Interview history · ' + c.name, `<div class="directory-rounds">
    ${c.interviews.map(iv => `<article class="list-item">
      <div><b>${esc(iv.jobTitle)}</b><span class="sub">${esc(iv.round || iv.mode)} · ${esc(iv.interviewer)}</span>
        <span class="sub">${esc(when(iv))}</span></div>
      <div>${modeBadge(iv.mode)} ${statusBadge(iv.status)}
        ${iv.status === 'Completed' ? `<a class="btn btn-sm" href="#/reports/${esc(iv.id)}">Report</a>` : ''}</div>
    </article>`).join('') || 'No interviews.'}</div>`, {wide:true});
}

export async function candidateDirectory({openScheduleModal, openAddCandidateModal, openImportModal}) {
  let [result, recent, duplicates] = await Promise.all([pageOf(1,10,''),api('/candidates/timeline'),api('/candidates/duplicates')]);
  let timer, sequence = 0;
  return {
    crumb: 'Candidates',
    html: `<div class="page-head">
      <div><h1>Candidates</h1><p>Manage profiles, review interview history and schedule rounds.</p></div>
      <div class="btn-row"><button type="button" class="btn" id="openImport">Import CSV</button>
        <button type="button" class="btn btn-primary" id="openAddCand">+ Add Candidate</button></div>
      </div>
      <div id="directoryDuplicates"></div>
      <div class="card notice" id="resendNotice" hidden>Previous links expired. Resend upcoming invitations in <a href="#/interviews">Interviews</a>.</div>
      <div class="card" id="candidateDirectory">
        <div class="search-bar"><input type="search" class="input" id="candSearch" maxlength="200" aria-label="Search candidates" placeholder="Search by name, email or role">
          <label>Rows <select id="candSize" class="input"><option>5</option><option selected>10</option><option>25</option><option>50</option></select></label>
        </div>
        <div class="table-wrap"><table><thead><tr><th>Candidate</th><th>Role</th><th>AI match</th><th>Stage</th><th>Latest interview</th><th>Actions</th></tr></thead>
          <tbody id="candRows"></tbody></table></div>
        <div class="btn-row directory-pages"><span class="sub" id="candRange" role="status"></span>
          <button class="btn btn-sm" type="button" id="candPrev">Previous</button>
          <button class="btn btn-sm" type="button" id="candNext">Next</button></div>
      </div><div id="directoryTimeline">${timeline(recent)}</div>`,
    mount(root) {
      const search = $('#candSearch', root), size = $('#candSize', root), body = $('#candRows', root);
      const prev = $('#candPrev', root), next = $('#candNext', root), range = $('#candRange', root);
      const notice = $('#resendNotice', root), banner = $('#directoryDuplicates', root);
      function paint() {
        const {page,pageSize,total,items} = result;
        const start = (page-1)*pageSize;
        banner.innerHTML = duplicates.length ? `<div class="card notice dup-banner"><span>${plural(duplicates.length,'possible duplicate profile')} found</span>
          <a class="btn btn-sm" href="#/candidates/duplicates">Review Duplicates</a></div>` : '';
        body.innerHTML = rows(items,duplicates);
        range.textContent = total ? `${start+1}–${start+items.length} of ${total} candidates` : '0 candidates';
        prev.disabled = page === 1;
        next.disabled = start+items.length >= total;
      }
      async function load(page, refreshExtras = false) {
        clearTimeout(timer);
        const request = ++sequence;
        prev.disabled = next.disabled = true;
        range.textContent = 'Loading…';
        try {
          const data = await Promise.all([pageOf(page,size.value,search.value),
            refreshExtras ? api('/candidates/timeline') : recent, refreshExtras ? api('/candidates/duplicates') : duplicates]);
          if (request !== sequence || !body.isConnected) return;
          [result,recent,duplicates] = data;
          if (refreshExtras) $('#directoryTimeline',root).innerHTML = timeline(recent);
          paint();
        } catch (err) {
          if (request !== sequence) return;
          range.textContent = 'Could not load candidates.';
          body.innerHTML = '<tr><td colspan="6"><button type="button" class="btn" data-retry>Retry</button></td></tr>';
          $('[data-retry]',body).onclick = () => load(page,true);
          fail(err);
        }
      }
      paint();
      $('#openAddCand',root).onclick = () => openAddCandidateModal();
      $('#openImport',root).onclick = () => openImportModal();
      search.oninput = () => {
        sequence++;
        clearTimeout(timer);
        prev.disabled = next.disabled = true;
        timer = setTimeout(() => load(1),220);
      };
      size.onchange = () => load(1);
      prev.onclick = () => load(result.page-1);
      next.onclick = () => load(result.page+1);
      body.onclick = e => {
        const row = e.target.closest('[data-candidate]');
        if (!row) return;
        const c = result.items.find(item => item.id === row.dataset.candidate);
        if (e.target.closest('[data-sched-cand]')) openScheduleModal({candidateId:c.id,jobId:c.jobId || undefined});
        if (e.target.closest('[data-history]')) busy(e.target, () => showHistory(c.id));
        if (e.target.closest('[data-edit]')) editProfile(c, needsInvite => {
          if (needsInvite) notice.hidden = false;
          return load(result.page,true);
        });
      };
    },
    unmount() { sequence++; clearTimeout(timer); }
  };
}
