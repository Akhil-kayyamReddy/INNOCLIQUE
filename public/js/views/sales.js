import {$,$$,api,post,patch,del,busy,confirmModal,esc,refresh,toast} from '../core.js';

const stamp=value=>esc(new Date(value).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'}));
const zone=Intl.DateTimeFormat().resolvedOptions().timeZone;
const url=(status,page=1)=>`#/platform/inquiries?status=${status}&page=${page}`;
const labels={all:'All',new:'New',contacted:'Contacted',confirmed:'Confirmed',closed:'Closed'};

function entry(item) {
  const {status,requestedTime}=item;
  const actions=[];
  if(status==='new') actions.push(['contacted','Mark contacted']);
  if(['new','contacted'].includes(status) && Date.parse(requestedTime)>Date.now()) actions.push(['confirmed','Confirm demo']);
  actions.push(status==='closed'?['remove','Delete']:['closed','Close inquiry']);
  return `<article class="sales-entry" data-lead="${item.id}">
    <div><span class="badge b-blue">${labels[status]}</span> <b>${item.purpose==='demo'?'Demo':'Contact'}</b>
      <span class="sub">${stamp(item.receivedAt)}</span></div>
    <div><b>${esc(item.name)} · ${esc(item.company)}</b>
      <span class="sub">${esc(item.email)}</span>
      ${requestedTime?`<p>${status==='closed'?'Original time':status==='confirmed'?'Confirmed':'Reserved'} · ${stamp(requestedTime)}</p>`:''}
      <p class="sales-note">${esc(item.message)}</p></div>
    <div class="btn-row">${actions.map(([action,label])=>`<button class="btn btn-sm" data-action="${action}">${label}</button>`).join('')}</div>
  </article>`;
}

export async function salesInbox({query}) {
  const {leads,slots,count,status,page}=await api('/platform/inquiries?'+query);
  return {crumb:'Demo inquiries',html:`
    <div class="page-head"><div><h1>Demo inquiries</h1><p>Website contacts and reserved demos · Times in ${esc(zone)}</p></div>
      <a class="btn" target="_blank" rel="noopener" href="/interviews/">View public site ↗</a></div>
    <section class="card">
      <div class="card-head"><div><h2>Demo availability</h2><p>Publish a 30-minute slot on the hour or half hour within the next 90 days.</p></div></div>
      <form id="addSlot" class="btn-row">
        <input type="datetime-local" name="time" aria-label="Demo start time" class="input" style="width:auto;max-width:100%" required>
        <button class="btn btn-primary">Publish time</button>
      </form>
      <div class="btn-row sales-times">${slots.map(s=>`<button class="btn btn-sm" data-withdraw="${s.id}" aria-label="Withdraw ${stamp(s.startsAt)}">${stamp(s.startsAt)} ×</button>`).join('')||'<span class="sub">No open slots. Visitors can still request a callback by email.</span>'}</div>
    </section>
    <section class="card"><div class="card-head"><div><h2>Inquiries (${count})</h2><p>Contact the visitor directly to verify their email and share joining details. Updating status sends no email.</p></div>
      <button class="btn btn-sm" id="inboxRefresh">Refresh</button></div>
      <div class="tabs">${Object.entries(labels).map(([s,label])=>`<a class="tab ${s===status?'active':''}" href="${url(s)}">${label}</a>`).join('')}</div>
      ${leads.map(entry).join('')||'<p class="sub">No inquiries here yet.</p>'}
      <div class="btn-row">${page>1?`<a class="btn" href="${url(status,page-1)}">Previous</a>`:''}
      ${page*25<count?`<a class="btn" href="${url(status,page+1)}">Next</a>`:''}</div>
    </section>`,
    mount(root) {
      $('#inboxRefresh',root).onclick=()=>refresh();
      $('#addSlot',root).onsubmit=e=>{
        e.preventDefault();
        const form=e.currentTarget;
        busy($('button',form),async()=>{
          await post('/platform/demo-slots',{startsAt:new Date(form.elements.time.value).toISOString()});
          toast('Time published');refresh();
        });
      };
      $$('[data-withdraw]',root).forEach(b=>b.onclick=()=>busy(b,async()=>{
        if(!await confirmModal('Withdraw this time?',b.textContent.slice(0,-2),{confirmLabel:'Withdraw'})) return;
        await del('/platform/demo-slots/'+b.dataset.withdraw);refresh();
      }));
      $$('[data-action]',root).forEach(b=>b.onclick=()=>busy(b,async()=>{
        const key=b.closest('[data-lead]').dataset.lead;
        const item=leads.find(x=>x.id===key), action=b.dataset.action;
        const path='/platform/inquiries/'+key;
        if(action==='remove'){
          if(!await confirmModal('Delete this inquiry?','This permanently removes the contact and message.',{confirmLabel:'Delete',danger:true})) return;
          await del(path);
        }else{
          if(action==='closed' && !await confirmModal('Close inquiry?',Date.parse(item.requestedTime)>Date.now()?'Notify the visitor first. This releases the time for another visitor.':'This moves the inquiry to Closed.',{confirmLabel:'Close inquiry'})) return;
          await patch(path,{from:item.status,status:action});
        }
        refresh();
      }));
    }};
}
