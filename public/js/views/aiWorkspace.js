import { api, put, post, $, $$, esc, bindForm, busy, toast, refresh, openModal, onModalClose, confirmModal, fmtDateTime, session } from '../core.js';

const path='/ai-workspace';
const money=value=>value==null?'Unpriced':Number(value).toLocaleString('en-IN',{style:'currency',currency:'INR',maximumFractionDigits:4});
const number=n=>Number(n).toLocaleString('en-IN',{maximumFractionDigits:2});
const modes={ai_voice:'AI Voice',ai_avatar:'AI Avatar',llm_inference:'Language model'};
const pages=[['usage','Usage & costs'],['voice','Voice library'],['connections','Keys & webhooks']];

function usagePanel({calls,usage}) {
  const count=mode=>calls.find(c=>c.mode===mode)?.calls || 0;
  const minutes=calls.reduce((n,c)=>n+c.seconds,0)/60;
  const cost=usage.reduce((n,r)=>n+(r.cost||0),0);
  const missing=usage.reduce((n,r)=>n+r.unrated,0);
  return `<div class="metrics">
    <div class="metric"><span>Voice interviews</span><strong>${count('ai_voice')}</strong><small>Completed</small></div>
    <div class="metric"><span>Avatar interviews</span><strong>${count('ai_avatar')}</strong><small>Completed</small></div>
    <div class="metric"><span>Interview minutes</span><strong>${number(minutes)}</strong><small>Voice and avatar</small></div>
    <div class="metric"><span>Estimated cost</span><strong>${usage.some(u=>u.cost!=null)?money(cost):'—'}</strong><small>${missing?missing+' unpriced entries excluded':'Priced usage only'}</small></div>
  </div>
  <section class="card">
    <div class="card-head"><div><h2>Usage by provider</h2><p>Last 30 days · Includes imported usage and language model requests outside interviews.</p></div>
      <a href="#/ai-workspace?tab=voice" class="btn btn-sm">Manage rates</a></div>
    <div class="table-wrap"><table><thead><tr><th>Service</th><th>Provider</th><th>Model or voice</th><th>Quantity</th><th>Estimated cost</th></tr></thead>
    <tbody>${usage.map(u=>`<tr><td>${esc(modes[u.service])}</td><td>${esc(u.provider)}</td><td>${esc(u.model||'—')}</td>
      <td>${number(u.quantity)} ${esc(u.unit.replaceAll('_',' '))}${u.quantity===1?'':'s'}</td><td>${money(u.cost)}${u.cost!=null && u.unrated?' (partial)':''}</td></tr>`).join('')||
      '<tr><td colspan="5">No usage recorded in the last 30 days.</td></tr>'}</tbody></table></div>
    <p class="sub">Interview totals count completed sessions. Cost estimates use logged rates and may differ from provider invoices.</p>
  </section>`;
}

function voicePanel({settings:s,voices}) {
  const rate=(label,key)=>`<div class="field"><label for="${key}">${label} · ₹ per minute</label>
    <input type="number" class="input" min="0" max="999999" step="0.0001" name="${key}" id="${key}" placeholder="Unpriced" value="${esc(s[key])}"></div>`;
  return `<form id="voiceSettings" class="card">
    <div class="card-head"><div><h2>Interviewer voice</h2><p>Select the default for this organization. Browser speech uses the closest installed voice for the selected locale. Local Windows speech keeps its system voice.</p></div></div>
    ${voices.map(v=>`<label class="list-item" style="cursor:pointer;justify-content:flex-start">
      <input type="radio" name="voiceId" value="${esc(v.id)}" required ${s.voiceId===v.id?'checked':''}>
      <span style="flex:1"><b>${esc(v.name)}</b><span class="sub">${esc(v.notes || v.provider)}</span></span>
      <span class="badge b-blue">${esc(v.locale)}</span></label>`).join('') || '<p>Ask the platform administrator to publish a voice.</p>'}
    <div class="privacy-section"><h3>Cost estimates</h3>
      <p class="sub">Rates apply to future completions. Leave a rate blank when the price is unknown.</p>
      <div class="grid-2">${rate('AI Voice','voiceRate')}${rate('AI Avatar','avatarRate')}</div>
    </div>
    <button class="btn btn-primary" type="submit" ${voices.length?'':'disabled'}>Save voice and rates</button>
  </form>`;
}

function connections({settings:s,hook,deliveries,targets,demo,platformKey,model}) {
  const action=(key,label)=>`<button type="button" data-hook="${key}" class="btn btn-sm">${label}</button>`;
  const simulation=hook?.url==='demo://post-call';
  return `<div class="grid-2">
    <section class="card"><div class="card-head"><div><h2>Interviewer API key</h2><p>Anthropic · ${esc(model)}</p></div>
      <span class="badge ${s.hasKey?'b-green':'b-gray'}">${s.hasKey?(demo?'Sample saved':'Key saved'):platformKey?'Platform key':'Rules engine'}</span></div>
      <p class="sub">${demo?'Preview uses a sample key. No live model request is made with it.':'An encrypted workspace key overrides the platform key for live AI interview turns. The saved value stays hidden.'}</p>
      ${s.keyUpdatedAt?`<p class="sub">Last changed ${esc(fmtDateTime(s.keyUpdatedAt))}</p>`:''}
      <form id="modelKey" class="privacy-section">
        ${demo?'':`<div class="field"><label for="keyValue">New API key</label><input id="keyValue" class="input" type="password" name="key" required minlength="20" maxlength="512" autocomplete="new-password"></div>`}
        <div class="btn-row"><button type="submit" class="btn btn-primary btn-sm">${s.hasKey?'Replace':'Save'} ${demo?'sample ':''}key</button>
        ${s.hasKey?'<button type="button" id="removeKey" class="btn btn-danger btn-sm">Remove key</button>':''}</div>
      </form>
    </section>
    <section class="card"><div class="card-head"><div><h2>Post-call webhook</h2><p>Send signed completion events for AI interviews.</p></div>
      <span class="badge ${hook?.active?'b-green':'b-gray'}">${hook?.active?simulation?'Simulated':'Enabled':hook?'Disabled':'Off'}</span></div>
      <p class="sub">Events include the interview ID, mode, duration and end time. Names, recordings and transcripts stay out of the payload.</p>
      ${hook?`<div class="privacy-section"><b style="overflow-wrap:anywhere">${esc(simulation?'Local simulation':hook.url)}</b>
        <p class="sub">Updated ${esc(fmtDateTime(hook.updatedAt))}</p>
        <div class="btn-row">${hook.active?action('test','Send test')+action('disable','Disable'):action('enable','Enable')}${action('rotate','Rotate signing key')}</div></div>`:''}
      ${targets.some(url=>url!==hook?.url)?`<form id="destination" class="privacy-section">
        <div class="field"><label for="targetUrl">Approved destination</label>
          <select id="targetUrl" name="url" class="input">${targets.filter(url=>url!==hook?.url).map(url=>`<option value="${esc(url)}">${esc(url==='demo://post-call'?'Local simulation':url)}</option>`).join('')}</select></div>
        <button class="btn btn-primary btn-sm" type="submit">${hook?'Change destination':'Connect webhook'}</button></form>`:
      targets.length?'':'<p class="sub">No destinations approved. Ask the deployment administrator to configure this organization’s HTTPS endpoint.</p>'}
    </section>
  </div>
  <section class="card"><div class="card-head"><div><h2>Recent deliveries</h2><p>Last 12 events · Tests use synthetic data.</p></div>
    <button class="btn btn-sm" id="refreshCalls">Refresh</button></div>
    <div class="table-wrap"><table><thead><tr><th>Time</th><th>Event</th><th>Status</th><th>HTTP</th><th>Next retry</th></tr></thead>
    <tbody>${deliveries.map(d=>`<tr><td>${esc(fmtDateTime(d.at))}</td><td>${esc(d.event)}</td><td><span class="badge ${d.status==='delivered'?'b-green':d.status==='dead_letter'?'b-red':'b-amber'}">${esc(d.status.replace('_',' '))}</span></td>
      <td>${esc(d.httpStatus||'—')}</td><td>${esc(fmtDateTime(d.retryAt))}</td></tr>`).join('')||'<tr><td colspan="5">No deliveries yet. Connect a destination and send a test.</td></tr>'}</tbody></table></div></section>`;
}

export async function aiWorkspace({query}) {
  const data=await api(path);
  const tab=pages.find(([id])=>id===query.get('tab'))?.[0] || 'usage';
  const hookAction=async(action,url)=>{
    if (['rotate','disable'].includes(action) || (action==='connect' && data.hook)) {
      if (!await confirmModal('Change webhook settings?','Pending retries will stop. Update your receiver if the signing key changes.')) return;
    }
    const {secret}=await post(path+'/webhook',{action,url});
    if (secret) {
      const box=openModal('Save your signing key',`<p>Copy this key now. You cannot view it again after closing this window.</p>
        <div class="field"><label for="signingKey">Signing key</label><input class="input" id="signingKey" readonly></div>`);
      const field=$('#signingKey',box);
      field.value=secret;
      field.select();
      onModalClose(()=>{field.value='';refresh();});
    } else {
      toast(action==='test'?'Test queued. Refresh to check delivery.':'Webhook updated');
      refresh();
    }
  };
  return {crumb:'AI Workspace',html:`
    <div class="page-head"><div><h1>AI Workspace</h1><p>${esc(session.me.tenant?.name)} · ${tab==='usage'?'Last 30 days':'Interview settings'}</p></div></div>
    <div class="tabs">${pages.map(([key,label])=>`<a class="tab ${key===tab?'active':''}" href="#/ai-workspace?tab=${key}">${label}</a>`).join('')}</div>
    ${tab==='usage'?usagePanel(data):tab==='voice'?voicePanel(data):connections(data)}`,
    mount(root) {
      const form=$('#voiceSettings',root);
      if (form) bindForm(form,async d=>{
        await put(path+'/preferences',{voiceId:d.voiceId,voiceRate:d.voiceRate===''?null:Number(d.voiceRate),avatarRate:d.avatarRate===''?null:Number(d.avatarRate)});
        toast('Voice and rates saved');
        refresh();
      });
      const keys=$('#modelKey',root);
      if (keys) bindForm(keys,async d=>{
        await put(path+'/key',{key:data.demo?'demo-interviewer-key':d.key});
        keys.reset();
        toast('Interviewer key saved');
        refresh();
      });
      $('#removeKey',root)?.addEventListener('click',e=>busy(e.currentTarget,async()=>{
        if (!await confirmModal('Remove this key?','Future turns will use the platform configuration.')) return;
        await put(path+'/key',{key:null});
        toast('Interviewer key removed');
        refresh();
      }));
      const target=$('#destination',root);
      if (target) bindForm(target,d=>hookAction('connect',d.url));
      $$('[data-hook]',root).forEach(b=>b.onclick=()=>busy(b,()=>hookAction(b.dataset.hook)));
      $('#refreshCalls',root)?.addEventListener('click',refresh);
    }};
}
