import {z} from 'zod';
import {badRequest,conflict,forbidden,notFound,parse} from '../lib/util.js';

const id=z.string().uuid();
const label=z.string().trim().min(2).max(120).regex(/^[^\p{Cc}]+$/u);
const inquiry=z.object({
  name:label, company:label, email:z.string().trim().toLowerCase().max(254).email(),
  message:z.string().trim().max(1500).regex(/^[^\u0000]+$|^$/),
  purpose:z.enum(['contact','demo']), slotId:id.nullable(), consent:z.literal(true)
}).strict();
const admin=ctx=>{if(ctx.role!=='platform_admin') throw forbidden();};
const available=`SELECT s.id,s.starts_at AS "startsAt" FROM demo_slots s
  WHERE s.starts_at>now() AND NOT EXISTS (SELECT 1 FROM sales_inquiries i WHERE i.slot_id=s.id)
  ORDER BY s.starts_at`;

// These two operations run with system access. Return only public fields.
export async function catalog(db) {
  const plans=await db.many(`SELECT name,monthly_price_inr AS "monthlyInr",included_credits AS credits
    FROM plans WHERE is_active AND public_listing ORDER BY monthly_price_inr,name`);
  return {plans,slots:await db.many(available)};
}

export async function submitInquiry(db,input) {
  const d=parse(inquiry,input);
  if (d.purpose==='contact' && (d.slotId || !d.message)) throw badRequest('Write a message for the team.');
  let time=null;
  if (d.slotId) {
    time=await db.val('SELECT starts_at FROM demo_slots WHERE id=$1 AND starts_at>now() FOR UPDATE',[d.slotId]);
    if(!time) throw conflict('That time is unavailable. Choose another time.');
  }
  const saved=await db.val(`INSERT INTO sales_inquiries(full_name,company,email,message,purpose,slot_id,requested_time)
    VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (slot_id) DO NOTHING RETURNING id`,
    [d.name,d.company,d.email,d.message,d.purpose,d.slotId,time]);
  if(!saved) throw conflict('That time was just reserved. Choose another time.');
  return {received:true, reservedFor:time};
}

export async function inbox(db,ctx,query) {
  admin(ctx);
  const {page,status}=parse(z.object({page:z.coerce.number().int().min(1).max(100000).default(1),
    status:z.enum(['new','contacted','confirmed','closed','all']).default('all')}),query);
  const where=`WHERE ($1='all' OR status=$1)`;
  const count=await db.val(`SELECT count(*) FROM sales_inquiries ${where}`,[status]);
  const leads=await db.many(`SELECT id, full_name AS name,company,email,message,purpose,status,
    requested_time AS "requestedTime", consent_at AS "receivedAt" FROM sales_inquiries ${where}
    ORDER BY consent_at DESC,id LIMIT 25 OFFSET $2`,[status,(page-1)*25]);
  return {leads,count,page,status,slots:await db.many(available)};
}

export async function publishSlot(db,ctx,input) {
  admin(ctx);
  const {startsAt}=parse(z.object({startsAt:z.string().datetime()}).strict(),input);
  const t=Date.parse(startsAt);
  if(!Number.isFinite(t) || t%1800000 || t<=Date.now() || t>Date.now()+90*86400000)
    throw badRequest('Choose a future half-hour slot within 90 days.');
  const slot=await db.one(`INSERT INTO demo_slots(starts_at,created_by) VALUES ($1,$2)
    ON CONFLICT DO NOTHING RETURNING id,starts_at AS "startsAt"`,[startsAt,ctx.userId]);
  if(!slot) throw conflict('This time is already published or reserved.');
  return slot;
}

export async function withdrawSlot(db,ctx,key) {
  admin(ctx);
  const slot=await db.val('SELECT id FROM demo_slots WHERE id=$1 FOR UPDATE',[parse(id,key)]);
  if(!slot) throw notFound('Time slot');
  const deleted=await db.val(`DELETE FROM demo_slots WHERE id=$1 AND NOT EXISTS
    (SELECT 1 FROM sales_inquiries WHERE slot_id=$1) RETURNING id`,[slot]);
  if(!deleted) throw conflict('This time is reserved. Check the inquiry first.');
}

export async function updateInquiry(db,ctx,key,input) {
  admin(ctx);
  const {from,status}=parse(z.object({from:z.enum(['new','contacted','confirmed']),
    status:z.enum(['contacted','confirmed','closed'])}).strict(),input);
  const allowed={new:['contacted','confirmed','closed'],contacted:['confirmed','closed'],confirmed:['closed']};
  if(!allowed[from].includes(status)) throw badRequest('Invalid status change.');
  // Closing a reservation releases its time while preserving the original request.
  const changed=await db.val(`UPDATE sales_inquiries SET status=$3,updated_by=$4,updated_at=now(),
    slot_id=CASE WHEN $3='closed' THEN NULL ELSE slot_id END
    WHERE id=$1 AND status=$2 AND ($3<>'confirmed' OR (slot_id IS NOT NULL AND requested_time>now()))
    RETURNING id`,[parse(id,key),from,status,ctx.userId]);
  if(!changed) throw conflict('Refresh the inbox. The status changed or the slot is unavailable.');
}

export async function removeInquiry(db,ctx,key) {
  admin(ctx);
  const deleted=await db.val("DELETE FROM sales_inquiries WHERE id=$1 AND status='closed' RETURNING id",[parse(id,key)]);
  if(!deleted) throw conflict('Only closed inquiries can be removed.');
}
