// Job labels: coloured chips, the "Manage Labels" dialog and per-job label picker.
import { api, post, patch, put, del, esc, $, $$, toast, fail, openModal, closeModal, confirmModal, refresh, plural } from '../core.js';

const COLOR_NAMES = {
  '#0B6EFD': 'Blue', '#16A34A': 'Green', '#D97706': 'Amber', '#DC2626': 'Red',
  '#7C3AED': 'Violet', '#0891B2': 'Teal', '#DB2777': 'Pink', '#475569': 'Slate'
};
const safeColor = (c) => (/^#[0-9A-Fa-f]{6}$/.test(c || '') ? c : '#475569');

export const labelChip = (l) => `<span class="badge label-chip" style="--lc:${safeColor(l.color)}">${esc(l.name)}</span>`;
export const labelChips = (labels = []) => (labels.length ? `<span class="label-chips">${labels.map(labelChip).join('')}</span>` : '');

const colorSelect = (colors, value, attrs = '') => `<select class="input input-sm" ${attrs}>${colors.map((c) =>
  `<option value="${c}" ${c === value ? 'selected' : ''}>${COLOR_NAMES[c] || c}</option>`).join('')}</select>`;

/** Create, rename, recolour and delete the organization's labels. */
export async function openManageLabels() {
  const { labels, colors } = await api('/job-labels');
  const row = (l) => `
    <div class="list-item" data-label-row="${esc(l.id)}" style="gap:8px">
      <span class="label-swatch" style="background:${safeColor(l.color)}"></span>
      <input class="input input-sm" data-label-name value="${esc(l.name)}" maxlength="40" aria-label="Label name" style="flex:1;min-width:0">
      ${colorSelect(colors, l.color, 'data-label-color aria-label="Label colour"')}
      <span class="sub" style="white-space:nowrap;min-width:52px">${plural(l.jobs, 'job')}</span>
      <button type="button" class="btn btn-sm" data-label-save>Save</button>
      <button type="button" class="btn btn-sm btn-danger" data-label-del>Delete</button>
    </div>`;
  const box = openModal('Manage Job Labels', `
    <form id="newLabel" class="search-bar" style="align-items:center">
      <input name="name" class="input" placeholder="New label, e.g. Campus 2027" maxlength="40" required style="flex:1">
      ${colorSelect(colors, colors[0], 'name="color" aria-label="Colour"')}
      <button type="submit" class="btn btn-primary">+ Add Label</button>
    </form>
    <div id="labelRows">${labels.map(row).join('') || '<p class="sub">No labels yet. Add one above, then tag jobs from their page.</p>'}</div>`, { wide: true });
  $('#newLabel', box).addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    try {
      await post('/job-labels', { name: f.name.value, color: f.color.value });
      toast(`Label “${f.name.value.trim()}” added`);
      closeModal(); refresh(); openManageLabels();
    } catch (err) { fail(err); }
  });
  $('#labelRows', box).addEventListener('click', async (e) => {
    const r = e.target.closest('[data-label-row]');
    if (!r) return;
    const id = r.dataset.labelRow;
    try {
      if (e.target.closest('[data-label-save]')) {
        const l = await patch(`/job-labels/${id}`, { name: $('[data-label-name]', r).value, color: $('[data-label-color]', r).value });
        $('.label-swatch', r).style.background = safeColor(l.color);
        refresh(); // the page behind the dialog re-renders; the dialog stays open
        toast('Label saved');
      } else if (e.target.closest('[data-label-del]')) {
        const name = $('[data-label-name]', r).value;
        if (!(await confirmModal('Delete label?', `“${name}” will be removed from every job that carries it. The jobs themselves are not changed.`, { confirmLabel: 'Delete', danger: true }))) return openManageLabels();
        await del(`/job-labels/${id}`);
        toast('Label deleted');
        refresh(); openManageLabels();
      }
    } catch (err) { fail(err); }
  });
}

/** Pick which labels a job carries (and create a new one on the spot). */
export async function openJobLabels(job) {
  const { labels, colors } = await api('/job-labels');
  const current = new Set((job.labels || []).map((l) => l.id));
  const item = (l, checked) => `
    <label class="check-row" style="align-items:center;cursor:pointer;margin-bottom:6px">
      <input type="checkbox" name="labelIds" value="${esc(l.id)}" ${checked ? 'checked' : ''}> ${labelChip(l)}
      <span class="sub" style="margin-left:auto">${plural(l.jobs ?? 0, 'job')}</span>
    </label>`;
  const box = openModal(`Labels · ${job.title}`, `
    <form id="jobLabelsForm">
      <div id="jobLabelList">${labels.map((l) => item(l, current.has(l.id))).join('') || '<p class="sub" id="noLabels">No labels yet. Create the first one below.</p>'}</div>
      <div class="search-bar" style="margin-top:10px;align-items:center">
        <input id="quickLabel" class="input" placeholder="New label" maxlength="40" style="flex:1">
        ${colorSelect(colors, colors[0], 'id="quickColor" aria-label="Colour"')}
        <button type="button" class="btn" id="quickAdd">Create &amp; Apply</button>
      </div>
      <button type="submit" class="btn btn-primary" style="width:100%">Save Labels</button>
    </form>`);
  $('#quickAdd', box).addEventListener('click', async () => {
    try {
      const l = await post('/job-labels', { name: $('#quickLabel', box).value, color: $('#quickColor', box).value });
      $('#noLabels', box)?.remove();
      $('#jobLabelList', box).insertAdjacentHTML('beforeend', item(l, true));
      $('#quickLabel', box).value = '';
    } catch (err) { fail(err); }
  });
  $('#quickLabel', box).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#quickAdd', box).click(); } });
  $('#jobLabelsForm', box).addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const ids = $$('input[name=labelIds]:checked', box).map((i) => i.value);
      await put(`/jobs/${job.id}/labels`, { labelIds: ids });
      closeModal();
      toast(ids.length ? `Labels saved (${ids.length})` : 'Labels cleared');
      refresh();
    } catch (err) { fail(err); }
  });
}
