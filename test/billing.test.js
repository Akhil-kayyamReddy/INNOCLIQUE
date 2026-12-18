import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHmac } from 'node:crypto';
import { startTestServer,stopTestServer,signIn,Client,db } from './helpers.js';

let isha,sam,morgan,alex,jordan;
before(async()=>{
  await startTestServer();
  [isha,sam,morgan,alex,jordan]=await Promise.all(['Isha Rao','Sam Iyer','Morgan Hale','Alex Morgan','Jordan Lee'].map(name=>signIn(name)));
});
after(stopTestServer);
const path='/api/billing';
const read=async(c=isha)=>(await c.get(path)).body;
const top={type:'credits',quantity:10,coupon:'launch10'};
const quote=(c,d)=>c.post(path+'/quote',d);
const checkout=(c,body)=>c.post(path+'/checkout',body);
const pay=(c,id,outcome='paid')=>c.post(path+'/checkout/'+id+'/simulate',{outcome});
const ok=r=>{assert.equal(r.status,200,JSON.stringify(r.body));return r.body;};
async function order(c,d) {
  const q=ok(await quote(c,d));
  return {...d,quoteId:q.quoteId,requestKey:randomUUID()};
}

test('checkout computes prices on the server and applies credits, coupon and invoice exactly once',async()=>{
  const initial=await read();
  assert.equal((await quote(jordan,top)).status,403);
  assert.equal((await quote(morgan,top)).status,403);
  for (const d of [{...top,total:1},{...top,quantity:0},{...top,coupon:'NOPE'},{...top,plan:'launch'}])
    assert.equal((await quote(isha,d)).status,400);
  const q=ok(await quote(isha,top));
  assert.deepEqual([q.subtotal,q.discount,q.gst,q.total],[150000,15000,24300,159300]);
  const input=await order(isha,top);
  assert.equal((await checkout(isha,{...input,quantity:11})).status,409);
  const [a,b]=(await Promise.all([checkout(isha,input),checkout(isha,input)])).map(ok);
  assert.equal(a.id,b.id);
  assert.equal((await read()).pending.id,a.id);
  assert.equal((await read()).credits.balance,initial.credits.balance);
  assert.equal((await pay(sam,a.id)).status,404);
  assert.equal((await pay(jordan,a.id)).status,403);
  assert.equal((await checkout(isha,{...input,requestKey:randomUUID()})).status,409);
  const settled=(await Promise.all([pay(isha,a.id),pay(isha,a.id)])).map(ok);
  assert.ok(settled.every(r=>r.status==='paid'));
  assert.equal((await pay(isha,a.id,'failed')).status,409);
  assert.equal((await read()).credits.balance,initial.credits.balance+10);
  const inv = path+'/invoices/'+a.id;
  assert.equal((await sam.get(inv)).status,404);
  assert.equal((await jordan.get(inv)).status,403);
  const receipt = await isha.get(inv);
  assert.match(ok(receipt),/INR 1593.00/);
  assert.match(receipt.body,/SANDBOX ONLY/);
  assert.match(receipt.headers.get('cache-control'),/no-store/);
  assert.equal((await morgan.get('/api/platform/plans')).body.coupons[0].used,1);
});

test('last coupon slot is reserved across tenants and released on failed checkout',async()=>{
  await db().withSystem(d=>d.query("INSERT INTO coupons(code,discount_type,discount_value,max_redemptions) VALUES('LAST','fixed_inr',10,1)"));
  const d={...top,coupon:'LAST'};
  const orders=await Promise.all([order(isha,d),order(sam,d)]);
  const clients=[isha,sam];
  const attempts=await Promise.all(clients.map((c,i)=>checkout(c,orders[i])));
  assert.equal(attempts.filter(r=>r.status===200).length,1);
  const i=attempts.findIndex(r=>r.status===200);
  assert.ok([400,409].includes(attempts[1-i].status));
  assert.equal(ok(await pay(clients[i],attempts[i].body.id,'failed')).status,'failed');
  const retry=ok(await checkout(clients[1-i],orders[1-i]));
  ok(await pay(clients[1-i],retry.id));
  assert.equal((await quote(isha,d)).status,400);
});

test('only a settled plan purchase switches subscription, quota and credits',async()=>{
  const before=await read(), plan={type:'plan',plan:'enterprise'};
  const first=ok(await checkout(isha,await order(isha,plan)));
  ok(await pay(isha,first.id,'failed'));
  assert.equal((await read()).plan.code,'launch');
  const second=ok(await checkout(isha,await order(isha,plan)));
  ok(await pay(isha,second.id));
  const changed=await read();
  assert.equal(changed.plan.code,'enterprise');
  assert.equal(changed.credits.balance,before.credits.balance+1500);
  assert.equal(await db().withSystem(d=>d.val("SELECT monthly_quota FROM organizations WHERE slug='northstar'")),1500);
});

test('Razorpay test link verifies raw signatures, amount, tenant reference, captured status and duplicate delivery',async()=>{
  const {config}=await import('../src/config.js');
  const cfg=config.razorpay, original=globalThis.fetch;
  const anon=new Client(), url=path+'/razorpay/webhook';
  try {
    process.env.BILLING_MODE='razorpay_test';
    Object.assign(cfg,{keyId:'rzp_live_fixture',keySecret:'fixture',webhookSecret:'fixture-webhook'});
    assert.equal((await quote(isha,top)).status,403);
    cfg.keyId='rzp_test_fixture';
    let link, lookup, sequence=0;
    globalThis.fetch=async (target,opts)=>{
      if (!String(target).startsWith('https://api.razorpay.com/')) return original(target,opts);
      if (opts.method==='GET') {
        assert.equal(target,'https://api.razorpay.com/v1/payment_links/'+link.id);
        return Response.json(lookup);
      }
      assert.equal(target,'https://api.razorpay.com/v1/payment_links/');
      const d=JSON.parse(opts.body);
      assert.equal(d.accept_partial,false);
      assert.equal(d.notify.email,false);
      link={...d,id:'plink_Test'+(++sequence),short_url:'https://rzp.io/test'};
      return Response.json(link);
    };
    const initial=await read();
    const row=ok(await checkout(isha,await order(isha,top)));
    assert.equal(row.url,link.short_url);
    assert.equal((await pay(isha,row.id)).status,403);
    const send=(replace={},payment={},secret=cfg.webhookSecret)=>{
      const raw=JSON.stringify({event:'payment_link.paid',payload:{
        payment_link:{entity:{...link,amount_paid:link.amount,status:'paid',...replace}},
        payment:{entity:{id:'pay_Test1',amount:link.amount,status:'captured',currency:'INR',...payment}}
      }},null,2);
      const signature=createHmac('sha256',secret).update(raw).digest('hex');
      return anon.request('POST',url,{raw,headers:{'Content-Type':'application/json','X-Razorpay-Signature':signature}});
    };
    assert.equal((await send({}, {}, 'bogus')).status,403);
    assert.equal((await send({reference_id:randomUUID()})).status,400);
    assert.equal((await send({amount_paid:23})).status,400);
    assert.equal((await send({}, {status:'authorized'})).status,400);
    assert.equal((await read()).credits.balance,initial.credits.balance);
    assert.equal((await send()).status,204);
    assert.equal((await send()).status,204);
    assert.equal((await read()).credits.balance,initial.credits.balance+10);
    assert.equal((await read()).pending,null);
    const missed=ok(await checkout(isha,await order(isha,top)));
    const refresh=path+'/checkout/'+missed.id+'/refresh';
    lookup={...link,status:'paid',amount_paid:link.amount,payments:[{status:'captured',amount:link.amount,payment_id:'pay_Missed'}]};
    assert.equal((await sam.post(refresh,{})).status,404);
    assert.equal(ok(await isha.post(refresh,{})).status,'paid');
    assert.equal(ok(await isha.post(refresh,{})).status,'paid');
    assert.equal((await read()).credits.balance,initial.credits.balance+20);
    const expired=ok(await checkout(isha,await order(isha,top)));
    lookup={...link,status:'expired',amount_paid:0};
    assert.equal(ok(await isha.post(path+'/checkout/'+expired.id+'/refresh',{})).status,'failed');
    assert.equal((await read()).credits.balance,initial.credits.balance+20);
  } finally {
    globalThis.fetch=original;
    process.env.BILLING_MODE='demo';
    Object.assign(cfg,{keyId:'',keySecret:'',webhookSecret:''});
  }
});

test('only platform administrators can simulate payout failure, retry and settlement',async()=>{
  const url='/api/platform/payouts';
  const p=ok(await morgan.get(url)).rows.find(x=>x.status==='processing');
  const change=(c,status)=>c.post(url+'/'+p.id+'/simulate',{status});
  assert.equal((await isha.get(url)).status,403);
  assert.equal((await change(alex,'paid')).status,403);
  ok(await change(morgan,'failed'));
  assert.equal((await change(morgan,'paid')).status,409);
  ok(await change(morgan,'processing'));
  const paid=ok(await change(morgan,'paid'));
  ok(await change(morgan,'paid'));
  assert.equal((await change(morgan,'failed')).status,409);
  const receipt=ok(await alex.get('/api/expert/earnings/'+p.invoice+'/invoice.txt'));
  assert.ok(receipt.includes(paid.reference));
  assert.equal(await db().withSystem(d=>d.val('SELECT count(*) FROM payout_review_events WHERE payout_id=$1',[p.id])),3);
});
