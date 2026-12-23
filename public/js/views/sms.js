import {api,post,esc,$,$$,bindForm,refresh,toast,session,fmtDateTime,confirmModal} from '../core.js';

const path='/notifications/sms';
const intentNames={confirm:'Confirmed',cancel:'Cancellation requested',reschedule:'Rescheduling requested',
  question:'Needs review',callback:'Callback requested',time:'Time requested',join:'Join instructions',skipped:'Closed'};
const engineNames={claude:'Claude',keyword:'Keyword',rules:'Rules',staff:'Recruiter',template:'Template',limit:'Review limit'};
const label=key=>esc(engineNames[key]||key);
const bubble=(text,who,incoming=false,details='')=>`<div class="sms-bubble${incoming?' incoming':''}">
  <b>${esc(who)}</b><p>${esc(text)}</p>${details?`<small>${details}</small>`:''}</div>`;

export function assistantRule(reminder,control) {
  if (!reminder || !session.features.smsAssistant) return '';
  return `<section class="card">
    <div class="card-head"><div><h2>Two-way SMS</h2><p>Personalize one-hour reminders and process replies through Twilio.</p></div>
      <a class="btn btn-sm" href="#/alerts?tab=sms">SMS replies</a></div>
    ${control('smsAssistant','Personalize reminders and handle replies',
      'Claude can generate a preparation tip and interpret free-text replies. Redacted replies may be sent to Anthropic. Recruiters review changes to the interview.')}
    <p class="sub">${!reminder.sms?'Enable SMS for the 1-hour reminder in the table below. ':''}
      ${session.features.devLogin?'Demo uses templates and simulated replies.':session.features.ai?'Claude is configured.':'Without a Claude key, templates and keyword rules apply.'}</p>
  </section>`;
}

function simulation(result) {
  return `<section class="card">
    <div class="card-head"><div><h2>Try a candidate reply</h2><p>Sample interview · No SMS sent or tasks created</p></div><span class="badge b-amber">Simulation</span></div>
    <div class="sms-chat" id="demoMessages" aria-live="polite">
      ${bubble(result.reminder.body,'Senoryx reminder',false,'Template preview')}
    </div>
    <form id="smsPreview">
      <div class="field"><label for="candidateSms">Candidate reply</label>
        <input class="input" required maxlength="480" id="candidateSms" name="body" placeholder="Could we reschedule?"></div>
      <div class="btn-row">${['YES','What time is it?','Can we reschedule?','Call me','STOP'].map(text=>
        `<button type="button" class="btn btn-sm" data-example="${esc(text)}">${esc(text)}</button>`).join('')}</div>
      <button type="submit" class="btn btn-primary btn-sm" style="margin-top:14px">Simulate reply</button>
    </form>
  </section>`;
}

function thread(row) {
  const incoming=row.messages.filter(m=>m.status==='received').at(-1);
  const canReply=row.active && ['org_admin','recruiter'].includes(session.me.role);
  return `<details class="card sms-thread" data-thread="${esc(row.id)}">
    <summary><b>${esc(row.name)}</b> · •••• ${esc(row.digits)} · ${esc(row.job)}
      <span class="badge b-blue">${esc(incoming ? intentNames[incoming.intent]||'Processing' : row.status)}</span>
      <span class="sub">${esc(fmtDateTime(row.latest||row.at))} · Ref ${esc(row.reference)}</span></summary>
    <div class="sms-chat">
      ${bubble(row.body,'Reminder',false,label(row.engine)+' · '+esc(row.status))}
      ${row.messages.map(m=>{
        const received=m.status==='received';
        return bubble(m.body,received?'Candidate':m.engine==='staff'?'Recruiter':'Assistant',received,
          [esc(fmtDateTime(m.at)),label(m.engine),esc(received?intentNames[m.intent]||'Processing':m.status)].filter(Boolean).join(' · '));
      }).join('')}
    </div>
    ${canReply?`<form data-sms-reply="${esc(row.id)}">
      <div class="field"><label for="reply-${esc(row.id)}">Reply to ${esc(row.name)}</label>
      <textarea class="input" id="reply-${esc(row.id)}" name="body" required maxlength="480" rows="2"></textarea></div>
      <button type="submit" class="btn btn-primary btn-sm">${row.simulated?'Queue simulated SMS':'Send SMS'}</button>
    </form>`:'<p class="sub">Read only</p>'}
  </details>`;
}

export async function smsPanel() {
  const data=await api(path);
  const sample=data.preview?await post(path+'/preview'):null;
  return `<div class="${sample?'grid-2':''}">
    <div><section class="card"><div class="card-head"><div><h2>Reminder conversations</h2>
      <p>${data.claude?'Claude · '+esc(data.model):'Templates and keyword rules'} · Latest 40 reminders</p></div>
      <button type="button" id="reloadSms" class="btn btn-sm">Refresh</button></div>
      ${data.threads.length?'':'<p class="sub">No two-way reminders yet. Enable two-way SMS in Notification Rules to start a conversation.</p>'}
      <div class="btn-row" style="margin-top:14px"><a class="btn btn-sm" href="#/alerts?tab=rules">Notification Rules</a>
      <a class="btn btn-sm" href="#/queue">Work Queue</a></div>
    </section>${data.threads.map(thread).join('')}</div>
    ${sample?simulation(sample):''}
  </div>`;
}

export function mountSms(root) {
  $('#reloadSms',root)?.addEventListener('click',refresh);
  const form=$('#smsPreview',root);
  if (form) {
    $$('[data-example]',form).forEach(b=>b.onclick=()=>{
      $('#candidateSms',form).value=b.dataset.example;
      form.requestSubmit();
    });
    bindForm(form,async({body})=>{
      const r=await post(path+'/preview',{body});
      $('#demoMessages',root).innerHTML=bubble(r.reminder.body,'Senoryx reminder',false,'Template preview')+
        bubble(body,'Candidate',true)+bubble(r.reply,'Simulated response',false,esc(intentNames[r.intent]||r.intent))+
        (r.task?`<p class="sub">Recruiter task preview · ${esc(r.task)}</p>`:'');
    });
  }
  $$('[data-sms-reply]',root).forEach(f=>bindForm(f,async({body})=>{
    if (!await confirmModal('Queue this SMS?',body,{confirmLabel:'Queue message'})) return;
    await post(path+'/'+f.dataset.smsReply+'/reply',{body});
    toast('Reply queued');
    refresh();
  }));
}
