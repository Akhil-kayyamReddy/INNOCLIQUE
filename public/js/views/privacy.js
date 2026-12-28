import { noticeHtml } from './organization.js';
import { api, post, patch, esc, $, $$, fmtDateTime, confirmModal, busy, bindForm, openModal, closeModal, refresh, toast } from '../core.js';

const reasons = {retention_hold:'Required retention period',identity_review:'Identity needs further review',other:'Contact the organization for details'};
const states = {pending:'Awaiting review',withdrawn:'Withdrawn',declined:'Declined',processing:'Removing files',retry:'Cleanup needs attention',completed:'Erased'};
const state = s => `<span class="badge ${s==='completed'?'b-green':s==='retry'?'b-red':s==='pending'?'b-blue':'b-gray'}">${esc(states[s])}</span>`;
const retained = 'Restricted audit and consent records, financial records and backup copies may remain. External recipients manage their own copies.';
const scope = 'This removes the profile, applications, uploaded documents, interviews, recordings, transcripts, camera observations, feedback and reports for this organization, including merged profiles. Interview links will stop working.';

export function candidatePrivacy({policy,requests,voice,organization}) {
  const pending = requests.find(r=>r.status==='pending');
  return `<section class="card" id="privacy">
    <div class="card-head"><div><h2>Data & privacy</h2><p>How long this organization keeps your interview data</p></div></div>
    ${noticeHtml(organization,{retention:false})}
    <div class="privacy-periods">${[['Recordings',policy.recordings],['Transcripts & whiteboards',policy.transcripts],['Résumés & uploads',policy.resumes]]
      .map(([label,days])=>`<div><span class="sub">${label}</span><strong>${days} days</strong></div>`).join('')}</div>
    <p class="sub">File retention starts at upload. Transcript retention starts when the interview ends.</p>
    ${voice ? `<div class="privacy-section"><h3>Interview reminder calls</h3>
      <p class="sub">${voice.lastFour ? `Allow this organization to call your number ending in ${esc(voice.lastFour)} about an hour before scheduled interviews. Press 1 to confirm or 2 to request a callback. You can turn calls off here at any time.` : 'Ask your recruiter to add a valid international phone number to enable calls.'}</p>
      ${voice.lastFour ? `<button type="button" id="voicePreference" class="btn btn-sm" aria-pressed="${voice.enabled}">${voice.enabled?'Turn off reminder calls':'Allow reminder calls'}</button>` : ''}
    </div>` : ''}
    <div class="privacy-section"><h3>Request data erasure</h3>
      <p class="sub">An organization administrator will review your request. You can withdraw it before approval. ${scope} ${retained}</p>
      ${pending?'':'<button type="button" class="btn btn-danger" id="requestErasure">Request erasure</button>'}
    </div>
    ${requests.map(r=>`<div class="list-item"><div><b>Request ${esc(r.reference)}</b>
      <span class="sub">${esc(fmtDateTime(r.requestedAt))}${r.reason?' · '+esc(reasons[r.reason]):''}</span></div>
      <div class="btn-row">${state(r.status)}${r.status==='pending'?`<button class="btn btn-sm" data-withdraw="${esc(r.id)}">Withdraw</button>`:''}</div></div>`).join('')}
  </section>`;
}

export function mountCandidatePrivacy(root) {
  $('#voicePreference',root)?.addEventListener('click',e=>busy(e.currentTarget,async()=>{
    const enabled = $('#voicePreference',root).getAttribute('aria-pressed') !== 'true';
    await patch('/me/voice-reminders',{enabled});
    toast(enabled?'Reminder calls allowed':'Reminder calls turned off');
    refresh();
  }));
  $('#requestErasure',root)?.addEventListener('click',()=>{
    const box=openModal('Confirm your erasure request',`<form id="eraseRequest">
      <p class="sub">Use a new email code to verify this request. It expires in ten minutes. Your data stays available until approval.</p>
      <div class="field"><button class="btn" type="button" id="privacyCode">Send email code</button>
        <span class="sub" id="codeState" role="status"></span></div>
      <div class="field"><label for="eraseOtp">Email code</label><input class="input" id="eraseOtp" name="code" inputmode="numeric" autocomplete="one-time-code" required pattern="[0-9]{6}" maxlength="6"></div>
      <label class="check-row"><input type="checkbox" required name="consent"><span>I understand that erasure is permanent once approved.</span></label>
      <button type="submit" id="submitErasure" class="btn btn-danger">Submit request</button></form>`);
    $('#privacyCode',box).onclick=e=>busy(e.currentTarget,async()=>{
      const result=await post('/me/privacy/code');
      $('#codeState',box).textContent='Code sent to '+result.sentTo+(result.devCode?' · Dev code '+result.devCode:'');
      $('#eraseOtp',box).focus();
    });
    bindForm($('#eraseRequest',box),async d=>{
      const request=await post('/me/privacy/requests',{code:d.code,confirm:d.consent==='on'});
      closeModal();
      toast('Request '+request.reference+' sent for review');
      refresh();
    });
  });
  const withdraw=$('[data-withdraw]',root);
  if (withdraw) withdraw.onclick=()=>busy(withdraw,async()=>{
    if (!await confirmModal('Withdraw erasure request?', 'Your data will remain subject to the organization’s retention policy.', {confirmLabel:'Withdraw'})) return;
    await post('/me/privacy/requests/'+withdraw.dataset.withdraw+'/withdraw');
    toast('Request withdrawn');
    refresh();
  });
}

export function reviewPanel(rows) {
  return `<section id="privacyQueue" class="card">
    <div class="card-head"><div><h2>Candidate erasure requests</h2>
      <p>${rows.filter(r=>r.status==='pending').length} awaiting review · Verified by email</p></div>
      <button class="btn btn-sm" id="refreshPrivacy">Refresh</button></div>
    ${rows.map(r=>`<div class="list-item privacy-request"><div>
      <b>${esc(r.name || 'Request '+r.reference)}</b><span class="sub">${r.email?esc(r.email)+' · '+esc(r.reference)+' · ':''}${esc(fmtDateTime(r.requestedAt))}</span>
      ${r.completedAt?`<span class="sub">Completed ${esc(fmtDateTime(r.completedAt))} · ${r.inventory.interviews} interview${r.inventory.interviews===1?'':'s'} · ${r.inventory.documents+r.inventory.media} file${r.inventory.documents+r.inventory.media===1?'':'s'}</span>`:''}
      ${r.reason?`<span class="sub">${esc(reasons[r.reason])}</span>`:''}
      ${r.remaining?`<span class="sub">${r.remaining} file${r.remaining===1?'':'s'} remaining</span>`:''}
      </div><div class="btn-row">${state(r.status)}
      <button class="btn btn-sm" data-privacy-log="${esc(r.id)}">History</button>
      ${r.status==='pending'?`<button class="btn btn-sm" data-review="${esc(r.id)}">Review</button>`:''}
      ${r.status==='retry'?`<button class="btn btn-sm" data-retry="${esc(r.id)}">Retry cleanup</button>`:''}</div></div>`).join('')||'<p class="sub">No requests yet. Candidates can submit one from My Profile.</p>'}
    </section>`;
}

export function mountReviews(root,rows) {
  $('#refreshPrivacy',root).onclick=()=>refresh();
  for(const btn of $$('[data-privacy-log]',root)) btn.onclick=()=>{
    const row=rows.find(r=>r.id===btn.dataset.privacyLog);
    openModal('Request '+row.reference+' · History',`
      <div class="card-head">${state(row.status)}<span class="sub">Organization audit trail</span></div>
      ${row.history.map(event=>`<div class="list-item"><div>
        <b>${esc(event.summary)}</b><span class="sub">${esc(event.actor)} · ${esc(fmtDateTime(event.at))}</span>
      </div></div>`).join('')}
      ${row.status==='completed'?`<p class="sub">${retained}</p>`:''}`);
  };
  for(const btn of $$('[data-retry]',root)) btn.onclick=()=>busy(btn,async()=>{
    await post('/settings/privacy/'+btn.dataset.retry,{action:'retry'});
    toast('File cleanup queued');
    refresh();
  });
  for(const btn of $$('[data-review]',root)) btn.onclick=()=>busy(btn,async()=>{
    const row=rows.find(r=>r.id===btn.dataset.review);
    const url='/settings/privacy/'+row.id;
    const inventory=await api(url);
    const confirm='ERASE '+row.reference;
    const box=openModal('Review request '+row.reference,`<h3>${esc(row.name)} · ${esc(row.email)}</h3>
      <p class="sub">${scope} ${retained}</p>
      <div class="privacy-periods">${[['Profiles','profiles'],['Applications','applications'],['Documents','documents'],['Interviews','interviews'],['Media files','media'],['Transcript entries','segments'],['Camera observations','cameraEvents'],['Scorecards','scorecards']]
        .map(([label,key])=>`<div><span class="sub">${label}</span><strong>${inventory[key]}</strong></div>`).join('')}</div>
      ${inventory.upcoming?`<p class="sub">${inventory.upcoming} upcoming interview${inventory.upcoming===1?'':'s'} will be removed. Notify participants separately.</p>`:''}
      <form id="reviewRequest">
        <div class="field"><label for="decision">Review decision</label><select class="input" name="action" id="decision" required>
          <option value="">Choose a decision</option><option value="decline">Decline request</option>
          <option value="approve" ${inventory.live?'disabled':''}>Approve permanent erasure</option></select></div>
        ${inventory.live?'<p class="sub">Approval is unavailable while an interview is in progress.</p>':''}
        <fieldset class="privacy-action" id="declineErase" disabled hidden><div class="field">
          <label for="declineReason">Reason shown to candidate</label><select id="declineReason" name="reason" class="input" required>
          <option value="">Select a reason</option>${Object.entries(reasons).map(([k,v])=>`<option value="${k}">${esc(v)}</option>`).join('')}</select></div></fieldset>
        <fieldset class="privacy-action" id="approveErase" disabled hidden><div class="field">
          <label for="eraseConfirm">Type <b>${esc(confirm)}</b> to permanently erase this data</label>
          <input id="eraseConfirm" class="input" name="confirmation" autocomplete="off" required pattern="${esc(confirm)}"></div></fieldset>
        <button class="btn" type="submit" id="saveDecision" disabled>Save decision</button></form>`);
    $('#decision',box).onchange=e=>{
      const action=e.target.value;
      for(const [key,selector] of [['approve','#approveErase'],['decline','#declineErase']]){
        const field=$(selector,box);
        field.disabled=field.hidden=action!==key;
      }
      const save=$('#saveDecision',box);
      save.disabled=!action;
      save.classList.toggle('btn-danger',action==='approve');
      save.textContent=action==='approve'?'Permanently erase data':'Save decision';
    };
    bindForm($('#reviewRequest',box),async d=>{
      const result=await post(url,{...d,inventory});
      closeModal();
      toast(result.status==='processing'?'Profile removed. File cleanup queued.':'Request '+states[result.status].toLowerCase());
      refresh();
    });
  });
}
