import {$,$$,api,post,esc,busy,confirmModal,toast,fmtDateTime,statusBadge} from '../core.js';

const states={all:'All statuses',dead_letter:'Failed',retrying:'Retrying',pending:'Queued',delivered:'Delivered'};

export function deliveryPanel(data){
  return `<div class="card" id="atsDeliveries">
    <div class="card-head"><div><h2>Webhook deliveries</h2>
      <p>Automatic delivery stops after six attempts. Test events run once. Check the receiver before replaying a failed event.</p></div>
      <button class="btn btn-sm" data-load>Refresh</button></div>
    <div class="field-row">
      <label class="field">Delivery status<select class="input" id="deliveryStatus">
        ${Object.entries(states).map(([value,label])=>`<option value="${value}">${label}</option>`).join('')}</select></label>
      <label class="field">Webhook<select class="input" id="deliveryHook">
        <option value="">All webhooks</option>
        ${data.webhooks.map(w=>`<option value="${w.id}">${esc(w.url)}</option>`).join('')}</select></label>
    </div>
    <div data-results></div></div>`;
}

function destination(hook){
  try { return new URL(hook.url).host; } catch { return 'Unavailable'; }
}

export function mountDeliveries(root,initial){
  const box=$('#atsDeliveries',root), status=$('#deliveryStatus',box), hook=$('#deliveryHook',box);
  const output=$('[data-results]',box);
  let current=1,request=0;
  async function load(page=1){
    const token=++request;
    const params=new URLSearchParams({status:status.value,page});
    if(hook.value) params.set('hook',hook.value);
    output.innerHTML='<p class="sub" role="status">Loading deliveries…</p>';
    try{
      const next=await api('/settings/ats?'+params);
      if(token===request) draw(next);
    } catch(error){
      if(token===request) output.innerHTML=`<p role="alert">${esc(error.message)}</p>`;
    }
  }
  function draw(data){
    const {page,hasMore}=data.deliveryPage;
    current=page;
    const hooks=new Map(data.webhooks.map(w=>[w.id,w]));
    output.innerHTML=`<div class="table-wrap"><table>
      <thead><tr><th>Event / destination</th><th>Status</th><th>Attempts</th><th>Result</th><th>Recovery</th></tr></thead>
      <tbody>${data.deliveries.map(d=>`<tr>
        <td><code>${esc(d.event)}</code><span class="sub">${esc(destination(hooks.get(d.hookId)))} · ${esc(fmtDateTime(d.at))}</span>
          <details><summary>Delivery ID</summary><code>${d.id}</code></details></td>
        <td>${d.status==='dead_letter'?'<span class="badge b-red">Failed</span>':statusBadge(d.status)}
          ${d.nextRetryAt?`<span class="sub">Retry ${esc(fmtDateTime(d.nextRetryAt))}</span>`:''}</td>
        <td><span class="ats-attempt-label">Attempts · </span>${d.attempts}${d.replayCount?`<span class="sub">Replay ${d.replayCount}</span>`:''}</td>
        <td>${d.httpStatus?'HTTP '+d.httpStatus:'—'}<span class="sub" style="white-space:normal;overflow-wrap:anywhere;max-width:230px">${esc(d.response?.slice(0,120))}</span></td>
        <td>${d.status!=='dead_letter'?'':d.blocked?`<span class="sub">${esc(d.blocked)}</span>`:
          `<button class="btn btn-sm" data-replay="${d.id}">Replay</button>`}</td>
      </tr>`).join('')||'<tr><td colspan="5">No matching deliveries.</td></tr>'}</tbody>
    </table></div>
    <div class="btn-row"><button class="btn btn-sm" data-prev ${page===1?'disabled':''}>Previous</button>
      <span class="sub" role="status">Page ${page}</span><button class="btn btn-sm" data-next ${hasMore?'':'disabled'}>Next</button></div>`;
    $('[data-prev]',box).onclick=()=>load(page-1);
    $('[data-next]',box).onclick=()=>load(page+1);
    $$('[data-replay]',box).forEach(button=>button.onclick=()=>busy(button,async()=>{
      const d=data.deliveries.find(item=>item.id===button.dataset.replay);
      const message=`Send ${d.event} to ${destination(hooks.get(d.hookId))} again? The receiver should ignore duplicate delivery IDs. This starts a new retry cycle for ${d.id}.`;
      if(!await confirmModal('Replay failed delivery?',message,{confirmLabel:'Queue replay'})) return;
      try{
        await post('/settings/ats/deliveries/'+d.id+'/replay',{replayCount:d.replayCount});
        toast('Replay queued. Refresh to see the delivery result.');
      }finally{await load(current);}
    }));
  }
  hook.onchange=status.onchange=()=>load();
  $('[data-load]',box).onclick=()=>load(current);
  draw(initial);
}
