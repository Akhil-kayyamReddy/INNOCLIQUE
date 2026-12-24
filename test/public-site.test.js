import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {startTestServer,stopTestServer,Client,signIn} from './helpers.js';
import {estimate} from '../public/interviews/estimate.js';

let admin,recruiter,db;
const guest=new Client(), site='/api/public/interviews', send='/api/public/inquiries',
  inbox='/api/platform/inquiries', slots='/api/platform/demo-slots';
const input={name:'Mira Nair',email:'mira@example.org',company:'Sample Labs',purpose:'demo',message:'Show the interview room',consent:true,slotId:null};
const future=n=>new Date((Math.floor(Date.now()/1800000)+n)*1800000).toISOString();
before(async()=>{
  ({db}=await startTestServer());
  admin=await signIn('Morgan Hale');
  recruiter=await signIn('Jordan Lee');
});
after(stopTestServer);

test('the calculator uses monthly inputs, supports negative returns and handles zero costs',()=>{
  assert.deepEqual(estimate(100,30,10,600,5000),{hours:100/3,net:15000,roi:300});
  assert.equal(estimate(10,10,20,600,1000).net,-2000);
  assert.equal(estimate(10,10,0,600,0).roi,null);
  assert.equal(estimate(10,-1,0,600,0),null);
});

test('visitors see only published active plan fields and cannot administer sales',async()=>{
  assert.equal((await guest.get(inbox)).status,401);
  assert.equal((await recruiter.get(inbox)).status,403);
  assert.equal((await recruiter.post(slots,{startsAt:future(5)})).status,403);
  assert.deepEqual((await guest.get(site)).body.plans,[]);
  const plan=(await admin.get('/api/platform/plans')).body.plans[0];
  const path='/api/platform/plans/'+plan.id;
  assert.equal((await admin.patch(path,{published:true})).status,200);
  assert.deepEqual((await guest.get(site)).body.plans,[{name:plan.name,credits:plan.credits,monthlyInr:plan.priceInr}]);
  await admin.patch(path,{active:false});
  assert.deepEqual((await guest.get(site)).body.plans,[]);
});

test('only one visitor can reserve a slot, confirmation is staff-only and closing releases it',async()=>{
  const startsAt=future(8);
  assert.equal((await admin.post(slots,{startsAt:future(-1)})).status,400);
  assert.equal((await admin.post(slots,{startsAt:new Date(Date.parse(startsAt)+60000).toISOString()})).status,400);
  const created=await admin.post(slots,{startsAt});
  assert.equal(created.status,200);
  const slotId=created.body.id;
  assert.equal((await admin.post(slots,{startsAt})).status,409);
  assert.deepEqual((await guest.get(site)).body.slots,[{id:slotId,startsAt}]);
  const results=await Promise.all(['a','b'].map(name=>guest.post(send,{...input,slotId,email:name+'@example.org'})));
  assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);
  assert.deepEqual(results.find(r=>r.status===201).body,{received:true,reservedFor:startsAt});
  assert.deepEqual((await guest.get(site)).body.slots,[]);
  assert.equal((await admin.del(slots+'/'+slotId)).status,409);
  const entry=(await admin.get(inbox+'?status=new')).body.leads[0];
  assert.equal(entry.requestedTime,startsAt);
  assert.equal(await db.withTx({},q=>q.val('SELECT count(*) FROM sales_inquiries')),0);
  const path=inbox+'/'+entry.id;
  assert.equal((await recruiter.patch(path,{from:'new',status:'confirmed'})).status,403);
  assert.equal((await admin.patch(path,{from:'new',status:'confirmed'})).status,200);
  assert.equal((await admin.patch(path,{from:'new',status:'closed'})).status,409);
  assert.equal((await admin.del(path)).status,409);
  assert.equal((await admin.patch(path,{from:'confirmed',status:'closed'})).status,200);
  assert.equal((await guest.get(site)).body.slots.length,1);
  assert.equal((await admin.del(slots+'/'+slotId)).status,200);
  assert.equal((await guest.post(send,{...input,slotId})).status,409);
  assert.equal((await admin.del(path)).status,200);
});

test('contact and unscheduled demo inquiries require consent and cannot become confirmed bookings',async()=>{
  const contact={...input,purpose:'contact'};
  assert.equal((await guest.post(send,{...contact,consent:false})).status,400);
  assert.equal((await guest.post(send,{...contact,message:' '})).status,400);
  assert.equal((await guest.post(send,{...input,status:'confirmed'})).status,400);
  assert.equal((await guest.post(send,contact)).status,201);
  assert.equal((await guest.post(send,input)).status,201);
  assert.equal((await guest.post(send,input)).status,429);
  const list=await admin.get(inbox);
  assert.equal(list.body.count,2);
  const path=inbox+'/'+list.body.leads[0].id;
  assert.equal((await admin.patch(path,{from:'new',status:'confirmed'})).status,409);
  assert.equal((await admin.patch(path,{from:'new',status:'contacted'})).status,200);
  assert.equal((await admin.get(inbox+'?status=contacted')).body.count,1);
});
