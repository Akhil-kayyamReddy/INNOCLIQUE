import crypto from 'node:crypto';
import { z } from 'zod';
import { config } from '../config.js';
import { withSystem } from '../db.js';
import { HttpError, badRequest, conflict, forbidden, notFound, parse, sha256, safeEqual } from '../lib/util.js';
import { audit } from './events.js';

const purchase = z.object({
  type: z.enum(['plan','credits']),
  plan: z.string().trim().max(64).optional(),
  quantity: z.number().int().min(1).max(10000).optional(),
  coupon: z.string().trim().toUpperCase().max(60).default('')
}).strict();
const checkout = purchase.extend({ quoteId:z.string().length(64), requestKey:z.string().uuid() });
const paise = value => Math.round(value * 100);
const uuid = value => parse(z.string().uuid(),value);

function requireSandbox() {
  if (config.isProd || config.razorpay.mode === 'disabled') throw forbidden('Sandbox checkout is disabled.');
}

async function price(db,ctx,d) {
  const planChange = d.type === 'plan';
  if (planChange ? (!d.plan || d.quantity !== undefined) : (!d.quantity || d.plan !== undefined))
    throw badRequest('Select a plan or a credit quantity.');
  const plan = planChange
    ? await db.one('SELECT * FROM plans WHERE code=$1 AND is_active',[d.plan])
    : await db.one(`SELECT p.* FROM subscriptions s JOIN plans p ON p.id=s.plan_id
        WHERE s.tenant_id=$1 AND s.status IN ('active','trialing') AND s.current_period_end>NOW()
        ORDER BY s.created_at DESC LIMIT 1`,[ctx.tenantId]);
  if (!plan || plan.included_credits <= 0 || plan.monthly_price_inr <= 0)
    throw badRequest('This purchase requires a priced plan with included credits.');
  const coupon = d.coupon ? await db.one(`SELECT * FROM coupons WHERE code=$1 AND is_active
      AND (valid_until IS NULL OR valid_until>NOW()) AND redeemed_count+reserved_count<max_redemptions`,[d.coupon]) : null;
  if (d.coupon && !coupon) throw badRequest('Coupon is invalid, expired or fully allocated.');
  const credits = planChange ? plan.included_credits : d.quantity;
  const subtotal = planChange ? paise(plan.monthly_price_inr) : Math.round(paise(plan.monthly_price_inr)*credits/plan.included_credits);
  const discount = !coupon ? 0 : coupon.discount_type === 'percent'
    ? Math.round(subtotal*coupon.discount_value/100) : paise(coupon.discount_value);
  const gst = Math.round((subtotal-discount)*18/100);
  const total = subtotal-discount+gst;
  if (!Number.isSafeInteger(total) || total < 100 || total > 999999999999) throw badRequest('Choose a purchase between INR 1 and the invoice limit.');
  const q = {type:d.type,planId:plan.id,plan:plan.code,planName:plan.name,credits,coupon:d.coupon,couponId:coupon?.id || null,
    subtotal,discount,gst,total,mode:config.razorpay.mode};
  return {...q,quoteId:sha256(JSON.stringify([ctx.tenantId,q]))};
}

export async function quote(db,ctx,input) {
  requireSandbox();
  return price(db,ctx,parse(purchase,input));
}

async function paymentLink(path,options) {
  const {keyId,keySecret,enabled} = config.razorpay;
  if (!enabled || config.isProd) throw forbidden();
  const response = await fetch('https://api.razorpay.com/v1/payment_links/'+path,{
    ...options,redirect:'error',signal:AbortSignal.timeout(10000),
    headers:{'Content-Type':'application/json',Authorization:'Basic '+Buffer.from(keyId+':'+keySecret).toString('base64')},
  });
  if (!response.ok) throw new Error('Payment link unavailable');
  return response.json();
}

async function createLink(id,q) {
  const link = await paymentLink('',{method:'POST',
    body:JSON.stringify({amount:q.total,currency:'INR',reference_id:id,accept_partial:false,
      expire_by:Math.floor(Date.now()/1000)+3600,notify:{email:false,sms:false},reminder_enable:false,
      description:'Innoclique test checkout for '+q.credits+' credits'})
  });
  const url = new URL(link.short_url);
  if (url.protocol !== 'https:' || !['rzp.io','rzp.in','razorpay.com'].includes(url.hostname) ||
      !/^plink_[a-zA-Z0-9]+$/.test(link.id) || link.reference_id !== id ||
      link.amount !== q.total || link.currency !== 'INR') throw new Error('Unexpected payment link');
  return {id:link.id,url:url.href};
}

export const orderView = row => ({
  id:row.id,number:row.invoice_number,status:row.status,mode:row.checkout_mode,
  url:row.checkout_url,summary:row.checkout_details,total:paise(row.total_inr)
});

export async function startCheckout(db,ctx,input) {
  requireSandbox();
  const d = parse(checkout,input);
  const org = await db.one('SELECT id,name,gstin,billing_email FROM organizations WHERE id=$1 FOR UPDATE',[ctx.tenantId]);
  const existing = await db.one('SELECT * FROM invoices_inr WHERE request_key=$1',[d.requestKey]);
  if (existing) {
    if (existing.checkout_details.quoteId !== d.quoteId) throw conflict('The request key belongs to another checkout.');
    return orderView(existing);
  }
  if (await db.val("SELECT 1 FROM invoices_inr WHERE checkout_mode IS NOT NULL AND status='pending'"))
    throw conflict('Resolve the pending checkout before starting another one.');
  const q = await price(db,ctx,d);
  if (q.quoteId !== d.quoteId) throw conflict('The quote changed. Review the new price before confirming.');
  if (q.couponId) {
    const held = await db.one(`UPDATE coupons SET reserved_count=reserved_count+1 WHERE id=$1
      AND is_active AND (valid_until IS NULL OR valid_until>NOW())
      AND reserved_count+redeemed_count<max_redemptions RETURNING id`,[q.couponId]);
    if (!held) throw conflict('That coupon is no longer available.');
  }
  const id = crypto.randomUUID(), number = 'TEST-'+id.replaceAll('-','').toUpperCase();
  const details = {...q,organization:org.name,gstin:org.gstin,email:org.billing_email};
  const row = await db.one(`INSERT INTO invoices_inr
    (id,tenant_id,invoice_number,checkout_mode,request_key,checkout_details,coupon_id,subtotal_inr,discount_inr,gst_inr,total_inr)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [id,ctx.tenantId,number,q.mode,d.requestKey,details,q.couponId,q.subtotal/100,q.discount/100,q.gst/100,q.total/100]);
  if (q.mode === 'razorpay_test') {
    const link = await createLink(id,q).catch(()=>{throw new HttpError(502,'Could not create a Razorpay test link. Please try again.');});
    await db.query('UPDATE invoices_inr SET link_id=$2,checkout_url=$3 WHERE id=$1',[id,link.id,link.url]);
    row.checkout_url = link.url;
  }
  await audit(db,ctx,{entityType:'billing',entityId:id,action:'checkout_created',summary:'Started sandbox checkout '+number});
  return orderView(row);
}

// The row lock and immutable ledger entry make webhook retries and double clicks harmless.
async function settle(db,ctx,row,paid,paymentId) {
  if (row.status !== 'pending') return orderView(row);
  const q = row.checkout_details;
  if (row.coupon_id) await db.query(`UPDATE coupons SET reserved_count=reserved_count-1,
    redeemed_count=redeemed_count+$2 WHERE id=$1`,[row.coupon_id,paid ? 1 : 0]);
  if (paid) {
    if (q.type === 'plan') {
      await db.query("UPDATE subscriptions SET status='cancelled',updated_at=NOW() WHERE tenant_id=$1 AND status<>'cancelled'",[row.tenant_id]);
      await db.query(`INSERT INTO subscriptions(tenant_id,plan_id,status,current_period_start,current_period_end)
        VALUES ($1,$2,'active',NOW(),NOW()+interval '1 month')`,[row.tenant_id,q.planId]);
      await db.query('UPDATE organizations SET monthly_quota=$2 WHERE id=$1',[row.tenant_id,q.credits]);
    }
    await db.query(`INSERT INTO credit_ledger (tenant_id,credit_type,delta_credits,reason,reference_type,reference_id)
      VALUES ($1,'general',$2,$3,'sandbox_invoice',$4)`,
      [row.tenant_id,q.credits,'Test '+(q.type==='plan' ? q.planName+' plan' : 'credit purchase'),row.id]);
  }
  const result = await db.one(`UPDATE invoices_inr SET status=$2, closed_at=NOW(),
    paid_at=CASE WHEN $2='paid' THEN NOW() END,razorpay_payment_id=$3 WHERE id=$1 RETURNING *`,
    [row.id,paid?'paid':'failed',paymentId]);
  await audit(db,ctx,{tenantId:row.tenant_id,entityType:'billing',entityId:row.id,action:paid?'checkout_paid':'checkout_failed',
    summary:'Sandbox checkout '+row.invoice_number+' '+result.status});
  return orderView(result);
}

export async function simulate(db,ctx,id,input) {
  requireSandbox();
  if (config.razorpay.mode !== 'demo') throw forbidden();
  const {outcome} = parse(z.object({outcome:z.enum(['paid','failed'])}).strict(),input);
  const row = await db.one("SELECT * FROM invoices_inr WHERE id=$1 AND checkout_mode='demo' FOR UPDATE",[uuid(id)]);
  if (!row) throw notFound('Demo checkout');
  if (row.status !== 'pending' && row.status !== outcome) throw conflict('This checkout has already closed.');
  return settle(db,ctx,row,outcome==='paid',null);
}

async function syncLink(db,ctx,row,link,payment) {
  const paid = link.status === 'paid', amount = paise(row.total_inr);
  if (link.id !== row.link_id || link.reference_id !== row.id || link.amount !== amount || link.currency !== 'INR')
    throw badRequest('Payment link does not match checkout.');
  if (!['paid','expired','cancelled'].includes(link.status)) return orderView(row);
  if (paid && (link.amount_paid !== amount || payment?.status !== 'captured' ||
      payment.amount !== amount || payment.currency !== 'INR' || !/^pay_[a-zA-Z0-9]+$/.test(payment.id)))
    throw badRequest('Payment does not match checkout.');
  return settle(db,ctx,row,paid,paid ? payment.id : null);
}

// Recover a missed notification using the server's stored link ID, never a browser-supplied payment status.
export async function reconcile(db,ctx,id) {
  if (!config.razorpay.enabled) throw forbidden();
  const row = await db.one("SELECT * FROM invoices_inr WHERE id=$1 AND checkout_mode='razorpay_test' FOR UPDATE",[uuid(id)]);
  if (!row) throw notFound('Test checkout');
  if (row.status !== 'pending') return orderView(row);
  const link = await paymentLink(encodeURIComponent(row.link_id),{method:'GET'})
    .catch(()=>{ throw new HttpError(502,'Could not refresh the test payment. Please try again.'); });
  const captured = link.payments?.find(p=>p.status==='captured');
  return syncLink(db,ctx,row,link,captured && {...captured,id:captured.payment_id,currency:link.currency});
}

export async function webhook(req,res) {
  const cfg = config.razorpay;
  if (!cfg.enabled || config.isProd) throw notFound('Route');
  if (!Buffer.isBuffer(req.body)) throw badRequest('Expected JSON.');
  const signature = crypto.createHmac('sha256',cfg.webhookSecret).update(req.body).digest('hex');
  if (!safeEqual(signature,req.get('X-Razorpay-Signature') || '')) throw forbidden('Invalid signature.');
  let event;
  try { event = JSON.parse(req.body.toString('utf8')); } catch { throw badRequest('Invalid JSON.'); }
  if (!['payment_link.paid','payment_link.cancelled','payment_link.expired'].includes(event?.event)) return res.sendStatus(204);
  const link = event.payload?.payment_link?.entity, payment = event.payload?.payment?.entity;
  if (!link?.id || !link.reference_id) throw badRequest('Missing payment link.');
  await withSystem(async db=>{
    const row = await db.one("SELECT * FROM invoices_inr WHERE checkout_mode='razorpay_test' AND link_id=$1 FOR UPDATE",[link.id]);
    if (!row) return; // Other applications may use the same test account.
    if (link.status !== event.event.split('.')[1]) throw badRequest('Unexpected event status.');
    await syncLink(db,{source:'system'},row,link,payment);
  });
  res.sendStatus(204);
}

export async function invoice(db,ctx,id) {
  const row = await db.one('SELECT * FROM invoices_inr WHERE id=$1 AND tenant_id=$2',[uuid(id),ctx.tenantId]);
  if (!row) throw notFound('Invoice');
  const q = row.checkout_details;
  const org = await db.one('SELECT name,gstin,billing_email FROM organizations WHERE id=$1',[ctx.tenantId]);
  const money = n => 'INR '+Number(n).toFixed(2);
  const lines = ['INNOCLIQUE   |   '+row.invoice_number, q ? 'SANDBOX ONLY - No funds transferred' : 'Invoice summary',
    'For review only. Not a tax invoice.', '', 'Organization    '+(q?.organization || org.name),
    'Billing email   '+(q ? q.email || '-' : org.billing_email || '-'),
    'GSTIN           '+(q ? q.gstin || '-' : org.gstin || '-'),
    'Issued          '+row.issued_at.toISOString(), 'Payment status  '+row.status.toUpperCase(),
    'Paid            '+(row.paid_at?.toISOString() || '-'), 'Payment ID      '+(row.razorpay_payment_id || '-'), '',
    q ? (q.type==='plan' ? q.planName+' monthly plan' : 'Credit top-up')+' / '+q.credits+' interview credits' : 'Subscription',
    'Subtotal        '+money(row.subtotal_inr),'Discount        '+money(row.discount_inr)+(q?.coupon ? ' ('+q.coupon+')' : ''),
    'GST             '+money(row.gst_inr),'Total           '+money(row.total_inr)];
  return {mime:'text/plain',fileName:row.invoice_number+'.txt',body:lines.join('\n')+'\n'};
}

export async function payouts(db) {
  const rows = await db.many(`SELECT p.id,u.full_name AS expert,p.invoice_number AS invoice,p.status,
    p.amount_inr AS gross,p.net_payable_inr AS net,p.tds_inr AS tds,p.demo_reference AS reference
    FROM expert_payouts p JOIN expert_profiles e ON e.id=p.expert_id JOIN users u ON u.id=e.user_id
    ORDER BY p.status='paid',p.created_at DESC LIMIT 100`);
  return {rows,canSimulate:config.razorpay.mode==='demo'};
}

export async function reviewPayout(db,ctx,id,input) {
  if (config.isProd || config.razorpay.mode !== 'demo') throw forbidden();
  const {status} = parse(z.object({status:z.enum(['paid','failed','processing'])}).strict(),input);
  const row = await db.one('SELECT * FROM expert_payouts WHERE id=$1 FOR UPDATE',[uuid(id)]);
  if (!row) throw notFound('Payout');
  if (row.status===status) return {status};
  if (row.status==='paid' || (row.status==='failed' && status!=='processing')) throw conflict('This payout cannot make that transition.');
  if (paise(row.net_payable_inr)!==paise(row.amount_inr)-paise(row.tds_inr) || row.net_payable_inr<0)
    throw conflict('Review the payout totals before proceeding.');
  const reference = 'DEMO-'+crypto.randomUUID();
  await db.query(`UPDATE expert_payouts SET status=$2,paid_at=CASE WHEN $2='paid' THEN NOW() END,demo_reference=$3 WHERE id=$1`,[id,status,reference]);
  await db.query(`INSERT INTO payout_review_events(payout_id,reviewer_id,previous_status,new_status,reference)
    VALUES ($1,$2,$3,$4,$5)`,[id,ctx.userId,row.status,status,reference]);
  return {status,reference};
}
