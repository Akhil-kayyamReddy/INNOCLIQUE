// Duplicate candidates: the review page, the merge dialog, and the warning and
// merge history shown on a candidate profile.
import { api, post, esc, $, toast, fail, openModal, closeModal, bindForm, confirmModal, go, refresh, fmtDateTime, plural, role } from '../core.js';

/** Merging and dismissing are for organization admins and recruiters; AI operators can only look. */
export const canMerge = () => ['org_admin', 'recruiter'].includes(role());

const CONFIDENCE = { high: ['b-amber', 'Likely duplicate'], possible: ['b-gray', 'Possible duplicate'] };
const matchedOn = (p) => `Matched on ${p.reasons.join(' & ').toLowerCase()}`;
const appsLine = (c) => plural(c.applications.length, 'application');

const personBlock = (c, keep) => `
  <div class="dup-person${keep ? ' is-keep' : ''}">
    <div><a href="#/candidates/${esc(c.id)}"><b>${esc(c.name)}</b></a>${keep ? ' <span class="badge b-green">Suggested to keep</span>' : ''}</div>
    <span class="sub">${esc(c.email)}${c.phone ? ` · ${esc(c.phone)}` : ''}</span>
    <span class="sub">${esc([c.location, c.source && `Source: ${c.source.replace('_', ' ')}`, `Added ${fmtDateTime(c.createdAt, { time: false })}`].filter(Boolean).join(' · '))}</span>
    <ul class="dup-facts">
      ${c.applications.map((a) => `<li>${esc(a.jobTitle)} <span class="badge b-gray">${esc(a.stage)}</span></li>`).join('') || '<li class="sub">No applications</li>'}
    </ul>
    <span class="sub">${plural(c.interviewCount, 'interview')} · ${plural(c.documentCount, 'file')}</span>
  </div>`;

const actions = (i) => `<button type="button" class="btn btn-sm" data-dismiss="${i}">Not the Same Person</button><button type="button" class="btn btn-sm btn-primary" data-merge="${i}">Merge…</button>`;

const pairCard = (p, i, may) => {
  const [a, b] = p.candidates;
  const [cls, label] = CONFIDENCE[p.confidence];
  return `<div class="card">
    <div class="card-head"><div><h2>${a.name === b.name ? esc(a.name) : `${esc(a.name)} · ${esc(b.name)}`}</h2><p>${esc(matchedOn(p))}</p></div><span class="badge ${cls}">${label}</span></div>
    <div class="dup-grid">${personBlock(a, true)}${personBlock(b, false)}</div>
    ${may ? `<div class="btn-row" style="justify-content:flex-end;margin-top:12px">${actions(i)}</div>` : ''}
  </div>`;
};

/** Delegated Merge / Not-the-same-person buttons inside `el` (a node created by this render). */
function bindPairActions(el, pairs) {
  el?.addEventListener('click', async (e) => {
    const m = e.target.closest('[data-merge]');
    if (m) {
      const p = pairs[m.dataset.merge];
      return openMergeModal(p.candidates.map((c) => ({ id: c.id, name: c.name, email: c.email, detail: `${appsLine(c)} · ${plural(c.interviewCount, 'interview')}` })), p.suggestedPrimaryId);
    }
    const d = e.target.closest('[data-dismiss]');
    if (!d) return;
    const [a, b] = pairs[d.dataset.dismiss].candidates;
    if (!(await confirmModal('Not the same person?', `${a.name} (${a.email}) and ${b.name} (${b.email}) will no longer be suggested as duplicates.`, { confirmLabel: 'Mark as Different People' }))) return;
    try {
      await post('/candidates/duplicates/dismiss', { candidateIds: [a.id, b.id] });
      toast('Marked as different people');
      refresh();
    } catch (err) { fail(err); }
  });
}

export async function duplicatesPage() {
  const pairs = await api('/candidates/duplicates');
  const may = canMerge();
  return {
    crumb: 'Candidates / Possible Duplicates',
    html: `
      <div class="page-head">
        <div>
          <a class="btn btn-sm" href="#/candidates" style="margin-bottom:8px">← Back to Candidates</a>
          <h1>Possible Duplicates</h1>
          <p>Profiles that look like the same person: the same email (ignoring +tags and Gmail dots), the same last 10 phone digits, or the same full name. Merge them so interviews and history live in one place, or mark them as different people.</p>
        </div>
      </div>
      <div id="dupList">${pairs.map((p, i) => pairCard(p, i, may)).join('') || '<div class="card"><p class="sub">No likely duplicates right now.</p></div>'}</div>`,
    mount(root) { if (may) bindPairActions($('#dupList', root), pairs); }
  };
}

/** people: [{ id, name, email, detail }]; the chosen one is kept and the other merged into it. */
export function openMergeModal(people, suggestedId) {
  const box = openModal('Merge Candidate Profiles', `
    <form id="mergeForm">
      <p style="margin-bottom:10px;color:var(--copy)">Choose the profile to keep. The other one is merged into it.</p>
      ${people.map((c) => `<label class="merge-choice">
        <input type="radio" name="keep" value="${esc(c.id)}" ${c.id === suggestedId ? 'checked' : ''} required>
        <span><b>Keep ${esc(c.name)}</b><span class="sub">${esc(c.email)}${c.detail ? ` · ${esc(c.detail)}` : ''}</span></span>
      </label>`).join('')}
      <ul class="merge-notes">
        <li>Applications, interviews, scorecards and files move to the profile you keep.</li>
        <li>If both applied to the same job, the application further along the pipeline is kept.</li>
        <li>Empty details on the kept profile (phone, location, experience, resume summary) are filled from the other one.</li>
        <li>The other profile leaves every list; its history stays on the timeline. A merge can't be undone.</li>
      </ul>
      <div class="btn-row" style="justify-content:flex-end">
        <button type="button" class="btn" id="mergeCancel">Cancel</button>
        <button type="submit" class="btn btn-primary">Merge Profiles</button>
      </div>
    </form>`);
  $('#mergeCancel', box).addEventListener('click', closeModal);
  bindForm($('#mergeForm', box), async (d) => {
    const other = people.find((c) => c.id !== d.keep);
    const r = await post(`/candidates/${d.keep}/merge`, { duplicateId: other.id });
    closeModal();
    toast(r.mergedName === r.name ? `Duplicate profile merged into ${r.name}` : `${r.mergedName} merged into ${r.name}`);
    go(`#/candidates/${d.keep}`);
  });
}

/** "Merge Duplicate…" on a profile: pick any other candidate, then confirm which one to keep. */
export async function openMergePicker(c) {
  const list = await api('/candidates').catch(fail);
  if (!list) return;
  const others = list.filter((x) => x.id !== c.id);
  const box = openModal(`Merge a Duplicate of ${c.name}`, `
    <div class="field"><label for="mergeSearch">Find the other profile</label><input id="mergeSearch" type="search" class="input" placeholder="Name or email" autocomplete="off"></div>
    <div id="mergeOptions" class="merge-options"></div>`);
  const options = $('#mergeOptions', box);
  const render = (q = '') => {
    const hits = others.filter((x) => `${x.name} ${x.email}`.toLowerCase().includes(q)).slice(0, 8);
    options.innerHTML = hits.map((x) => `<button type="button" class="merge-option" data-pick="${esc(x.id)}">
      <span><b>${esc(x.name)}</b><span class="sub">${esc(x.email)} · ${esc(x.jobTitle || 'Unassigned')}</span></span><span class="btn btn-sm">Select</span>
    </button>`).join('') || '<p class="sub">No matching candidates.</p>';
  };
  render();
  $('#mergeSearch', box).addEventListener('input', (e) => render(e.target.value.trim().toLowerCase()));
  options.addEventListener('click', (e) => {
    const x = others.find((o) => o.id === e.target.closest('[data-pick]')?.dataset.pick);
    if (!x) return;
    openMergeModal([
      { id: c.id, name: c.name, email: c.email, detail: `${appsLine(c)} · ${plural(c.interviews.length, 'interview')}` },
      { id: x.id, name: x.name, email: x.email, detail: plural(x.applicationCount, 'application') }
    ], c.id);
  });
}

/** Warning card on a profile listing the likely duplicates of this candidate. */
export function profileDuplicates(c) {
  if (!c.duplicates.length) return '';
  const may = canMerge();
  return `<div class="card dup-warning">
    <div class="card-head"><div><h2>${c.duplicates.length === 1 ? 'Possible Duplicate' : `Possible Duplicates (${c.duplicates.length})`}</h2><p>These profiles look like the same person. Merge them so interviews and history stay in one place.</p></div></div>
    <div id="profileDups">${c.duplicates.map((p, i) => {
      const other = p.candidates.find((x) => x.id !== c.id);
      const [cls, label] = CONFIDENCE[p.confidence];
      return `<div class="list-item">
        <div><a href="#/candidates/${esc(other.id)}"><b>${esc(other.name)}</b></a> <span class="badge ${cls}">${label}</span>
          <span class="sub">${esc(other.email)} · ${esc(matchedOn(p))} · ${esc(other.applications.map((a) => `${a.jobTitle} (${a.stage})`).join(', ') || 'no applications')}</span></div>
        ${may ? `<div class="btn-row" style="flex-wrap:nowrap">${actions(i)}</div>` : ''}
      </div>`;
    }).join('')}</div>
  </div>`;
}

/** Profiles merged into this one. */
export function mergedProfilesCard(c) {
  if (!c.mergedProfiles.length) return '';
  return `<div class="card">
    <div class="card-head"><div><h2>Merged Profiles (${c.mergedProfiles.length})</h2><p>Duplicate profiles combined into this one. Their applications, interviews, files and history appear on this page.</p></div></div>
    ${c.mergedProfiles.map((m) => `<div class="list-item"><div><b>${esc(m.name)}</b><span class="sub">${esc(m.email)}</span></div><span class="sub">Merged ${esc(fmtDateTime(m.mergedAt))} by ${esc(m.mergedBy)}</span></div>`).join('')}
  </div>`;
}

export function mountProfileDuplicates(root, c) {
  if (canMerge()) bindPairActions($('#profileDups', root), c.duplicates);
}
