import {api, post, $, $$, esc, openModal, closeModal, bindForm, busy, confirmModal, refresh, toast, statusBadge} from '../core.js';

export const amount = value => Number(value).toLocaleString('en-IN',{style:'currency',currency:'INR'});
const cost = n => amount(n / 100);
const summary = q => q.type === 'plan' ? q.planName+' · '+q.credits+' credits' : q.credits+' additional credits';

export function checkoutPanel(b) {
  const row = b.pending;
  if (b.mode === 'disabled') return '<div class="card notice">Online purchases are disabled. Contact support for billing changes.</div>';
  if (!row) return `<div class="card">
    <div class="card-head"><div><h2>Test checkout</h2><p>Use a coupon or try another plan. No money will move.</p></div>
    <button type="button" class="btn btn-primary" id="buyCredits">Add credits</button></div>
    <div class="billing-plans">${b.plans.map(p=>`<div class="billing-plan">
      <div><b>${esc(p.name)}</b> ${p.code===b.plan?.code ? '<span class="badge b-blue">Current</span>':''}
      <span class="sub">${p.credits} credits · ${amount(p.priceInr)} / month before tax</span></div>
      <button class="btn btn-sm" data-buy-plan="${esc(p.code)}">${p.code===b.plan?.code?'Renew':'Switch plan'}</button>
    </div>`).join('')}</div>
    </div>`;
  return `<div class="card"><div class="card-head"><div><h2>Pending test checkout</h2>
    <p>${esc(summary(row.summary))} · ${cost(row.total)} including tax</p></div>${statusBadge('Pending')}</div>
    <div class="btn-row">
      ${row.mode!==b.mode ? '<span>Restore the original checkout mode to complete this purchase.</span>' :
      row.mode==='demo' ? '<button class="btn btn-primary" data-outcome="paid">Simulate payment</button><button class="btn" data-outcome="failed">Simulate failure</button>' :
      `<a class="btn btn-primary" href="${esc(row.url)}" target="_blank" rel="noopener noreferrer">Open Razorpay test checkout</a><span class="sub">Refresh to check the payment with Razorpay.</span>`}
      <button class="btn" id="checkOrder">Refresh status</button></div>
    </div>`;
}

function review(q,input) {
  const requestKey=crypto.randomUUID();
  const box=openModal('Review test checkout',`
    <p>${esc(summary(q))}</p>
    <div class="billing-review">
      <div><span>Subtotal</span><b>${cost(q.subtotal)}</b></div>
      <div><span>Discount ${esc(q.coupon)}</span><b>−${cost(q.discount)}</b></div>
      <div><span>Estimated GST (18%)</span><b>${cost(q.gst)}</b></div>
      <div><strong>Test total</strong><strong>${cost(q.total)}</strong></div>
    </div>
    <p class="sub">${q.type==='plan'?'Payment starts a new one-month term immediately. Unused credits carry over. No automatic renewal or prorated refund.':'This adds credits without changing your current plan or period.'}</p>
    <p class="sub">Sandbox only. No real charge will be made.</p>
    <div class="btn-row" style="margin-top:16px"><button class="btn" id="editPurchase">Edit</button>
      <button class="btn btn-primary" id="startCheckout">${q.mode==='demo'?'Create test order':'Create Razorpay test link'}</button></div>`);
  $('#editPurchase',box).onclick=()=>purchase(input);
  const btn=$('#startCheckout',box);
  btn.onclick=()=>busy(btn,async()=>{
    await post('/billing/checkout',{...input,quoteId:q.quoteId,requestKey});
    if (btn.isConnected) closeModal();
    refresh();
  });
}

function purchase(input) {
  const plan=input.type==='plan';
  const box=openModal(plan?'Start a new monthly term':'Add interview credits',`
    <form id="purchaseForm">
      ${plan?`<p class="sub">Review the price and included credits for ${esc(input.plan)} before checkout.</p>`:
        `<div class="field"><label for="quantity">Interview credits</label>
        <input class="input" id="quantity" name="quantity" required type="number" min="1" max="10000" value="${input.quantity || 10}">
        <small>Priced using the current plan’s monthly price divided by included credits.</small></div>`}
      <div class="field"><label for="coupon">Coupon (optional)</label><input class="input" id="coupon" name="coupon" maxlength="60" value="${esc(input.coupon || '')}"></div>
      <button type="submit" class="btn btn-primary">Review price</button>
    </form>`);
  const form=$('#purchaseForm',box);
  bindForm(form,async d=>{
    const body={...input,coupon:d.coupon.trim()};
    if (!plan) body.quantity=Number(d.quantity);
    const q=await post('/billing/quote',body);
    if (form.isConnected) review(q,body);
  });
}

export function mountCheckout(root,b) {
  $('#buyCredits',root)?.addEventListener('click',()=>purchase({type:'credits'}));
  $$('[data-buy-plan]',root).forEach(btn=>btn.onclick=()=>purchase({type:'plan',plan:btn.dataset.buyPlan}));
  $('#checkOrder',root)?.addEventListener('click',e=>busy(e.currentTarget,async()=>{
    if (b.mode==='razorpay_test' && b.pending?.mode===b.mode) {
      const order=await post('/billing/checkout/'+b.pending.id+'/refresh',{});
      toast('Test checkout status · '+order.status);
    }
    refresh();
  }));
  $$('[data-outcome]',root).forEach(btn=>btn.onclick=()=>busy(btn,async()=>{
    const result=await post('/billing/checkout/'+b.pending.id+'/simulate',{outcome:btn.dataset.outcome});
    toast(result.status==='paid'?'Test payment completed. Credits added.':'Test order closed. No credits added.');
    refresh();
  }));
}

export function payoutPanel(p) {
  return `<div class="card"><div class="card-head"><div><h2>Expert payouts</h2>
    <p>${p.canSimulate?'Simulate settlement or failure. These actions never transfer money.':'Settlement controls are disabled.'}</p></div></div>
    <div class="table-wrap"><table>
    <thead><tr><th>Expert / invoice</th><th>Fee</th><th>TDS</th><th>Net payable</th><th>Status</th><th>Review</th></tr></thead>
    <tbody>${p.rows.map(r=>`<tr><td><b>${esc(r.expert)}</b><span class="sub">${esc(r.invoice)}</span></td>
      <td>${amount(r.gross)}</td><td>${amount(r.tds)}</td><td>${amount(r.net)}</td>
      <td>${statusBadge(r.status)}${r.reference?'<span class="sub">Simulated</span>':''}</td>
      <td><div class="btn-row">${p.canSimulate && r.status!=='paid' ?
        (r.status==='processing'?[['paid','Simulate paid'],['failed','Fail']]:[['processing','Retry']]).map(([status,label])=>
          `<button class="btn btn-sm" data-payout="${esc(r.id)}" data-status="${status}">${label}</button>`).join('') : '—'}</div></td></tr>`).join('') ||
        '<tr><td colspan="6">No payouts recorded.</td></tr>'}</tbody></table></div></div>`;
}

export function mountPayouts(root,p) {
  $$('[data-payout]',root).forEach(btn=>btn.onclick=()=>busy(btn,async()=>{
    const row=p.rows.find(r=>r.id===btn.dataset.payout);
    const status=btn.dataset.status;
    if (!await confirmModal('Simulate payout',row.expert+' · '+row.invoice+' · '+amount(row.net)+'. Set status to '+status+'? No money will be sent.')) return;
    await post('/platform/payouts/'+row.id+'/simulate',{status});
    toast('Test payout updated');
    refresh();
  }));
}
