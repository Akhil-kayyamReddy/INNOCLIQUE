import { $, $$, esc, toast } from './core.js';

const categories = {
  technical: 'Technical', communication: 'Communication', behavioral: 'Behavioral',
  problem_solving: 'Problem solving', role_fit: 'Role fit'
};

export function ratingEditor(skills) {
  const suggested = [...new Set(skills.map(s => s.trim()).filter(s => s && s.length <= 120))];
  return `<section class="rating-editor" aria-labelledby="ratingsTitle">
    <h2 id="ratingsTitle">5. Skill ratings <span class="sub">(optional)</span></h2>
    <p class="sub">Rate only what you observed. Technical, behavioral and communication ratings feed the leaderboard. Your overall score stays separate.</p>
    <div class="btn-row rating-actions">
      ${suggested.map(s => `<button type="button" class="btn btn-sm" data-skill="${esc(s)}">+ ${esc(s)}</button>`).join('')}
      <button type="button" class="btn btn-sm" id="addRating">+ Custom skill</button>
    </div>
    <div id="ratingRows"></div>
  </section>`;
}

const key = name => name.trim().toLowerCase().replace(/\s+/g, ' ');

export function bindRatings(root, existing) {
  const list = $('#ratingRows', root);
  const rows = () => $$('.rating-row', list);
  const suggestions = $$('[data-skill]', root);
  function validate() {
    const used = new Set();
    for (const input of $$('.rating-name', list)) {
      const name = key(input.value);
      input.setCustomValidity(!name ? 'Enter a skill.' : used.has(name) ? 'Rate this skill only once.' : '');
      used.add(name);
    }
    for (const button of suggestions) button.disabled = used.has(key(button.dataset.skill));
  }
  function add(item = {}, focus = true) {
    if (focus && list.children.length >= 30) return toast('You can rate up to 30 skills.');
    const row = document.createElement('fieldset');
    row.className = 'rating-row';
    row.innerHTML = `<legend>Skill rating</legend>
      <label>Skill<input class="input rating-name" required maxlength="120" placeholder="Skill name"></label>
      <label>Category<select class="input rating-category" required>
        <option value="">Select category</option>
        ${Object.entries(categories).map(([value,label]) => `<option value="${value}">${label}</option>`).join('')}
      </select></label>
      <label>Score / 100<input class="input rating-score" type="number" min="0" max="100" step="0.01" required placeholder="0–100"></label>
      <label class="rating-detail">Supporting evidence (optional)
        <textarea class="input rating-evidence" maxlength="2000" rows="2" placeholder="What did the candidate demonstrate?"></textarea>
      </label>
      <button type="button" class="btn btn-sm">Remove</button>`;
    const name = $('.rating-name', row), category = $('.rating-category', row);
    name.value = item.name || '';
    category.value = item.category || '';
    $('.rating-score', row).value = item.score ?? '';
    $('.rating-evidence', row).value = item.evidence || '';
    $('button', row).onclick = () => {
      row.remove();
      validate();
      $('#addRating', root).focus();
    };
    list.append(row);
    if (focus) {
      validate();
      (name.value ? category : name).focus();
    }
  }
  existing.forEach(item => add(item, false));
  validate();
  list.addEventListener('input', validate);
  for (const button of suggestions) button.onclick = () => add({ name: button.dataset.skill });
  $('#addRating', root).onclick = () => add();
  return () => rows().map(row => ({
    name: $('.rating-name', row).value.trim(),
    category: $('.rating-category', row).value,
    score: $('.rating-score', row).valueAsNumber,
    evidence: $('.rating-evidence', row).value.trim()
  }));
}

export function ratingReport(criteria) {
  if (!criteria?.length) return '';
  return `<section class="rating-report"><h3>Skill ratings</h3>
    ${criteria.map(c => `<div class="rated-skill">
      <div><b>${esc(c.name)}</b><span class="sub">${esc(categories[c.category])}</span></div>
      <strong>${esc(c.score)} / 100</strong>
      <div class="bar-track" aria-hidden="true"><div class="bar-fill" style="width:${Number(c.score)}%"></div></div>
      ${c.evidence ? `<p>${esc(c.evidence)}</p>` : ''}
    </div>`).join('')}
  </section>`;
}
