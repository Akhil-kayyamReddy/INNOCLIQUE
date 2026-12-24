import {estimate} from './estimate.js';
import {api,post,esc} from '../js/core.js';

const $=s=>document.querySelector(s);
const formats=new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR',maximumFractionDigits:2,minimumFractionDigits:0});
const money=n=>formats.format(n);
const rounds=[
  ['Engineering · Voice screening','How did you find the cause of a slow API response?','Review a timestamped transcript alongside the scorecard and recording.'],
  ['Operations · Avatar screening','What did you do when a delivery slipped behind schedule?','An animated interviewer presents questions and listens as candidates respond.'],
  ['Design · Live video','Can you sketch how a new user would join a team?','Work through a problem together on the whiteboard and capture feedback in the room.']
];
const modes=[...document.querySelectorAll('.modes button')];
function preview(i){
  modes.forEach((b,j)=>b.setAttribute('aria-pressed',String(i===j)));
  $('.panel-top span:last-child').textContent='0'+(i+1)+' / 03';
  const [label,question,feature]=rounds[i];
  $('#round').textContent=label;
  $('blockquote').textContent='“'+question+'”';
  $('#feature').textContent=feature;
  const wave=Array.from({length:57},(_,j)=>`<i style="height:${8+90*Math.pow(Math.sin(Math.PI*j/56),1.6)*Math.abs(Math.cos(j*.39)*Math.sin(j*1.8))}%"></i>`).join('');
  const person='<circle cx="0" cy="-15" r="16"/><path d="M-29 29C-29 -4 29 -4 29 29"/>';
  $('.visual').innerHTML=i===0?wave:`<svg viewBox="0 0 200 100" fill="none" stroke="currentColor" stroke-width="2.5">
    ${i===1?`<g transform="translate(100 50)">${person}<circle r="43"/><circle r="49" opacity=".4"/></g>`:
    [-1,1].map(n=>`<g transform="translate(${100+45*n} 50)"><rect x="-41" y="-42" width="82" height="84" rx="12"/>${person}</g>`).join('')}</svg>`;
}
modes.forEach((b,i)=>b.onclick=()=>preview(i));
preview(0);

const calc=$('#assumptions');
function calculate(){
  const result=calc.checkValidity()?estimate(...['count','before','after','hourly','cost'].map(k=>calc.elements[k].valueAsNumber)):null;
  $('#net').textContent=result?money(result.net):'—';
  $('#hours').textContent=result?result.hours.toFixed(1):'—';
  $('#return').textContent=result?.roi!=null?result.roi.toFixed(1)+'%':'—';
  $('#math').textContent=result?'Net savings equal hours saved × hourly cost minus platform cost. ROI divides net savings by cost.'+
    (result.roi==null?' Enter a cost above zero for ROI.':''):'Fill in all five fields with values in range.';
}
calc.oninput=calculate;
calc.onsubmit=e=>e.preventDefault();
calculate();

const form=$('#inquiry'), fields=form.elements, notice=$('#notice');
const date=t=>new Date(t).toLocaleString(undefined,{dateStyle:'full',timeStyle:'short'});
$('#zone').textContent='· '+Intl.DateTimeFormat().resolvedOptions().timeZone;
function purpose(){
  const demo=fields.purpose.value==='demo';
  $('#when').hidden=!demo;
  fields.message.required=!demo;
  $('button[type="submit"]').textContent=demo?(fields.slotId.value?'Reserve this time':'Request a demo'):'Send question';
}
fields.purpose.onchange=fields.slotId.onchange=purpose;
document.querySelectorAll('[data-purpose]').forEach(link=>link.onclick=()=>{
  fields.purpose.value=link.dataset.purpose;
  form.hidden=false;notice.textContent='';purpose();
});

async function load(){
  const plans=$('#plans');
  const selected=fields.slotId.value;
  try{
    const data=await api('/public/interviews');
    $('#demoNotice').hidden=!data.preview;
    plans.innerHTML=data.plans.map((p,i)=>`<article>
      <h3>${esc(p.name)}</h3><strong>${p.monthlyInr?money(p.monthlyInr):'Contact us'}</strong>
      <p>${p.monthlyInr?'Per month · ':''}${p.credits.toLocaleString('en-IN')} credits included</p>
      ${p.monthlyInr?`<a class="text-link" href="#roi" data-plan="${i}">Use this cost in calculator ↓</a>`:''}
    </article>`).join('')||'<p>Monthly plans are priced in INR. Tell us your interview volume for a quote.</p>';
    plans.querySelectorAll('[data-plan]').forEach(a=>a.onclick=()=>{
      calc.elements.cost.value=data.plans[Number(a.dataset.plan)].monthlyInr;
      calculate();
    });
    fields.slotId.replaceChildren(new Option('Arrange a time by email',''));
    for(const s of data.slots) fields.slotId.add(new Option(date(s.startsAt),s.id));
    if(data.slots.some(s=>s.id===selected)) fields.slotId.value=selected;
  }catch{
    plans.textContent='Pricing and demo times are unavailable. Please try again or send a question.';
    fields.slotId.replaceChildren(new Option('Arrange a time by email',''));
  }
  purpose();
}
load();

form.onsubmit=async event=>{
  event.preventDefault();
  const values=Object.fromEntries(new FormData(form));
  values.consent=fields.consent.checked;
  values.slotId=values.purpose==='demo' && values.slotId || null;
  const controls=[...form.elements];
  controls.forEach(c=>c.disabled=true);
  notice.textContent='Sending…';
  try {
    const saved=await post('/public/inquiries',values);
    form.reset();form.hidden=true;
    notice.textContent=saved.reservedFor?'Reserved for '+date(saved.reservedFor)+'. Please wait for the team to confirm by email and share meeting details.':'Request received. The team can now follow up by email.';
    await load();
  } catch(err){
    notice.textContent=err.message;
    if(err.status===409) await load();
  } finally {
    controls.forEach(c=>c.disabled=false);
    notice.focus();
  }
};
