import {api,put,esc,$,bindForm,toast,refresh} from '../core.js';

function link(url,label) {
  if (!url) return '';
  try {
    const dest=new URL(url);
    if (dest.protocol!=='https:' || dest.username || dest.password) return '';
    return `<a href="${esc(dest.href)}" target="_blank" rel="noopener noreferrer">${esc(label)} ↗</a>`;
  } catch { return ''; }
}

function identity({name,about,website,industry}) {
  return `<div class="org-identity">
    <h3>${esc(name)}</h3>
    ${industry?`<span class="sub">${esc(industry)}</span>`:''}
    ${about?`<p class="org-copy">${esc(about)}</p>`:''}
    ${link(website,website)}
  </div>`;
}

export function noticeHtml(organization,{retention=true}={}) {
  if (!organization) return '';
  const p=organization.policy;
  return `<div class="org-notice">
    ${identity({...organization,name:p.name})}
    ${p.privacyNotice?`<p class="org-copy">${esc(p.privacyNotice)}</p>`:''}
    ${retention?`<p class="sub">Retention in days · Recordings ${p.recordings} · Transcripts and boards ${p.transcripts} · Résumés and uploads ${p.resumes}</p>`:''}
    ${p.privacyEmail?`<p>Privacy contact · <a href="mailto:${esc(p.privacyEmail)}">${esc(p.privacyEmail)}</a></p>`:''}
    ${link(p.privacyUrl,'Read the privacy policy')}
  </div>`;
}

export async function publishedOrganization() {
  const org=await api('/organization');
  const p=org.policy;
  return {crumb:'Organization',html:`<div class="page-head"><div><h1>Organization</h1>
    <p>Candidate information and interview policies managed by your organization admin.</p></div>
    <span class="badge b-blue">Read only</span></div>
    <div class="grid-2">
      <section class="card"><div class="card-head"><h2>Candidate view</h2></div>${noticeHtml(org)}</section>
      <section class="card"><div class="card-head"><h2>Trust Center</h2></div>
        <div class="list-item">Recording and transcription <b>Required</b></div>
        <div class="list-item">Data processing <b>${p.requireDpdpConsent?'Required':'Optional'}</b></div>
        <div class="list-item">Camera motion check <b>${p.requireAntiSpoof?'Required':'Optional'}</b></div>
        <p class="sub">Candidates can request erasure under Data & privacy on their profile.</p>
      </section>
    </div>`};
}

const field=(name,label,value,max,type='text',extra='')=>`<div class="field"><label for="org-${name}">${label}</label>
  <input class="input" type="${type}" name="${name}" id="org-${name}" maxlength="${max}" value="${esc(value)}" ${extra}></div>`;

export async function profileTab(head) {
  const p=await api('/settings/organization');
  return {crumb:'Settings / Organization Profile',html:`${head}
    <div class="grid-2 org-layout">
      <form id="orgProfile" class="card">
        <div class="card-head"><div><h2>Organization profile</h2>
          <p>These details appear in the interview lobby and on candidate profiles.</p></div></div>
        ${field('name','Organization name',p.name,120,'text','minlength="2" required')}
        <div class="field-row">
          ${field('industry','Industry',p.industry,80)}
          ${field('website','Website',p.website,500,'url','placeholder="https://example.com"')}
        </div>
        <div class="field"><label for="org-about">About the organization</label>
          <textarea id="org-about" class="input" rows="4" maxlength="600" name="about" placeholder="Introduce your team to candidates">${esc(p.about)}</textarea></div>
        <div class="card-head org-divider"><div><h2>Billing details</h2><p>For new billing records. Hidden from the candidate view.</p></div></div>
        <div class="field-row">
          ${field('billingEmail','Billing email',p.billingEmail,254,'email')}
          ${field('gstin','GSTIN',p.gstin,15)}
        </div>
        <div class="btn-row"><button class="btn btn-primary" type="submit">Save profile</button>
          <button class="btn" type="reset">Reset</button></div>
      </form>
      <div>
        <section class="card"><div class="card-head"><h2>Candidate preview</h2></div>
          <div class="org-preview" id="orgPreview">${identity(p)}</div></section>
        <section class="card"><div class="card-head"><h2>Workspace</h2></div>
          <div class="list-item">Workspace ID <b>${esc(p.slug)}</b></div>
          <div class="list-item">Configured region <b>${esc(p.region)}</b></div>
          <p class="sub">Your workspace ID stays the same when you rename the organization.</p>
          <a class="btn btn-sm" href="#/settings?tab=trust">Open Trust Center →</a>
        </section>
      </div>
    </div>`,
    mount(root) {
      const form=$('#orgProfile',root);
      const redraw=()=>{ $('#orgPreview',root).innerHTML=identity(Object.fromEntries(new FormData(form))); };
      form.oninput=redraw;
      form.onreset=()=>queueMicrotask(redraw);
      bindForm(form,async d=>{
        await put('/settings/organization',{...d,revision:p.revision});
        toast('Organization profile saved');
        // Reload membership, workspace header and the demo directory after a rename.
        if (d.name.trim()!==p.name) location.reload();
        else refresh();
      });
    }};
}

export function trustFields(c) {
  return `<div class="card-head"><div><h2>Candidate privacy notice</h2>
    <p>Saved changes appear before consent in the interview lobby and under Data & privacy on candidate profiles.</p></div></div>
    <div class="field-row">
      ${field('privacyEmail','Privacy contact email',c.privacyEmail,254,'email')}
      ${field('privacyUrl','Privacy policy URL',c.privacyUrl,500,'url','placeholder="https://example.com/privacy"')}
    </div>
    <div class="field"><label for="org-notice">Message to candidates</label>
      <textarea class="input" id="org-notice" name="privacyNotice" rows="3" maxlength="1200" placeholder="Explain how your team uses interview information and who can answer questions.">${esc(c.privacyNotice)}</textarea></div>
    <div class="card-head org-divider"><div><h2>Privacy & retention</h2>
      <p>Choose 7 to 3,650 days. Shorter periods apply to existing files. Longer periods keep existing file deadlines.</p></div>
      <span class="badge b-blue">Configured region · ${esc(c.region)}</span></div>`;
}
