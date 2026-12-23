import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {startTestServer,stopTestServer,signIn,seedId,db,daysAhead,Client} from './helpers.js';

let admin,recruiter,host,other,avery,jobId,roundId;
const base='/api/interviews';
const sql=(q,args=[])=>db().withSystem(d=>d.many(q,args));
before(async()=>{
  await startTestServer();
  admin=await signIn('Isha Rao');
  recruiter=await signIn('Jordan Lee');
  host=await signIn('Avery Brooks');
  other=await signIn('Sam Iyer');
  avery=seedId('u-avery');
  jobId=seedId('job-2');
  roundId=seedId('job-2-r2');
});
after(stopTestServer);

const search=(candidateId,date,extra={})=>recruiter.get(base+'/slots?'+new URLSearchParams({candidateId,date,duration:60,roundId,...extra}));
async function invite(n) {
  const c=await recruiter.post('/api/candidates',{name:'Calendar Guest '+n,email:'calendar'+n+'@example.org',jobId});
  const body={candidateId:c.body.id,jobId,roundId,candidateChooses:true,date:daysAhead(28),interviewerUserId:avery};
  const r=await recruiter.post(base,body);
  assert.equal(r.status,200,JSON.stringify(r.body));
  const guest=new Client();
  const link=new URL(r.body.joinUrl).pathname;
  const opened=await guest.get(link);
  assert.match(opened.headers.get('location'),/interviews\?book=/);
  return {guest,id:r.body.interview.id,body,link};
}

test('initial invitation reserves no time, hides hosts, blocks early entry and finalizes only once',async()=>{
  const {id,guest,body}=await invite(1);
  const path=base+'/'+id;
  assert.equal((await recruiter.post(base,body)).status,409);
  const [inviteMail]=await sql("SELECT body,calendar_ics FROM notification_deliveries WHERE entity_id=$1 AND trigger_event='booking_invitation'",[id]);
  assert.match(inviteMail.body,/\/join\//);
  assert.equal(inviteMail.calendar_ics,null);
  assert.equal((await recruiter.post(base,{...body,candidateChooses:false,time:'08:00'})).status,409);
  assert.equal((await guest.get(path+'/calendar.ics')).status,409);
  assert.equal((await guest.get(path+'/room')).status,409);
  assert.equal((await other.get(path)).status,404);
  assert.equal((await (await signIn({candidate:'Maya Chen'})).get(path+'/available-times')).status,403);
  const rows=await sql('SELECT status,scheduled_start_at,provider_room_id FROM interviews WHERE id=$1',[id]);
  assert.deepEqual(rows,[{status:'invited',scheduled_start_at:null,provider_room_id:null}]);
  const {slots,version,initial}= (await guest.get(path+'/available-times')).body;
  assert.ok(initial && slots.length);
  assert.deepEqual(Object.keys(slots[0]).sort(),['date','time']);
  const select=()=>guest.post(path+'/available-times',{...slots[0],version});
  const bookings=await Promise.all([select(),select()]);
  assert.deepEqual(bookings.map(r=>r.status).sort(),[200,409],JSON.stringify(bookings.map(r=>r.body)));
  assert.equal((await guest.get(path)).body.statusCode,'scheduled');
  assert.equal((await guest.get(path+'/calendar.ics')).status,200);
  assert.equal((await sql('SELECT id FROM interview_assignments WHERE interview_id=$1',[id])).length,1);
  const mail=await sql('SELECT calendar_ics,body FROM notification_deliveries WHERE entity_id=$1 AND calendar_ics IS NOT NULL',[id]);
  assert.equal(mail.length,2);
  assert.equal(mail.filter(m=>m.body.includes('/#/room/'+id)).length,1);
  assert.equal(mail.filter(m=>m.body.includes('/join/')).length,1);
  assert.ok(mail.every(m=>!m.calendar_ics.includes('/join/')));
});

test('cancel revokes a pending invitation and simultaneous candidates cannot claim the same time',async()=>{
  const a=await invite(2), b=await invite(3);
  const select=async g=>{
    const path=base+'/'+g.id+'/available-times';
    const {slots,version}=(await g.guest.get(path)).body;
    return ()=>g.guest.post(path,{...slots[0],version});
  };
  const pickA=await select(a),pickB=await select(b);
  const result=await Promise.all([pickA(),pickB()]);
  assert.deepEqual(result.map(r=>r.status).sort(),[200,409]);
  const pending=result[0].status===409?a:b;
  assert.equal((await recruiter.post(base+'/'+pending.id+'/cancel',{})).status,200);
  assert.equal((await pending.guest.get(base+'/'+pending.id+'/available-times')).status,409);
  assert.match((await new Client().get(pending.link)).headers.get('location'),/invite-invalid/);
  assert.equal((await sql('SELECT id FROM notification_deliveries WHERE entity_id=$1 AND calendar_ics IS NOT NULL',[pending.id])).length,0);
});

test('OAuth callback checks the original user and isolates owner metadata',async t=>{
  process.env.GOOGLE_CLIENT_ID='test-client';
  process.env.GOOGLE_CLIENT_SECRET='test-secret';
  const original=globalThis.fetch;
  let exchanges=0;
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    if (String(url).startsWith('http://127.0.0.1:')) return original(url,init);
    assert.equal(String(url),'https://oauth2.googleapis.com/token');
    exchanges++;
    const payload=Buffer.from(JSON.stringify({email:'other@example.org'})).toString('base64url');
    return Response.json({access_token:'fixture',id_token:'mock.'+payload+'.mock',expires_in:3600});
  });
  const start=await host.get('/api/calendar/google/start');
  const params=new URL(start.headers.get('location')).searchParams;
  assert.match(params.get('scope'),/calendar\.freebusy/);
  const callback='/api/calendar/google/callback?code=mock&state='+params.get('state');
  assert.match((await recruiter.get(callback)).headers.get('location'),/calendar_error/);
  assert.equal(exchanges,0);
  assert.match((await host.get(callback)).headers.get('location'),/calendar=connected/);
  assert.equal(exchanges,1);
  assert.equal((await host.get('/api/availability')).body.calendar.account,'other@example.org');
  assert.equal((await recruiter.get('/api/availability?userId='+avery)).body.calendar.account,undefined);
  await host.post('/api/calendar/disconnect',{});
});

test('calendar refresh, redacted status, stale suggestions and provider failures',async t=>{
  const {encrypt}=await import('../src/lib/util.js');
  process.env.GOOGLE_CLIENT_ID='test-client';
  process.env.GOOGLE_CLIENT_SECRET='test-secret';
  const original=globalThis.fetch;
  let busy=[],failed=false,refreshes=0;
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    if (String(url).startsWith('http://127.0.0.1:')) return original(url,init);
    if (String(url)==='https://oauth2.googleapis.com/token') {
      refreshes++;
      return Response.json({access_token:'new-token',expires_in:3600});
    }
    assert.equal(String(url),'https://www.googleapis.com/calendar/v3/freeBusy');
    assert.equal(init.headers.Authorization,'Bearer new-token');
    return Response.json({calendars:{primary:failed?{errors:[{reason:'unknown'}]}:{busy}}});
  });
  await sql(`UPDATE calendar_connections SET status='connected',encrypted_access_token=$1,
    encrypted_refresh_token=$2,token_expires_at=now()-interval '5 minutes' WHERE user_id=$3`,[encrypt('old'),encrypt('refresh'),avery]);
  const check=await host.post('/api/calendar/sync',{});
  assert.equal(check.body.state,'checked');
  assert.equal(refreshes,1);
  assert.equal((await host.get('/api/availability')).body.calendar.lastCheckOk,true);
  assert.doesNotMatch(JSON.stringify((await recruiter.get('/api/availability?userId='+avery)).body),/northstar.example|new-token/);
  const candidateId=seedId('cand-5'), date=daysAhead(70);
  const searchAvery=()=>search(candidateId,date,{interviewerUserId:avery});
  const first=(await searchAvery()).body.slots[0];
  assert.equal(first.calendarChecked,true);
  const start=new Date(first.date+'T'+first.time+':00+05:30');
  busy=[{start:start.toISOString(),end:new Date(+start+3600000).toISOString()}];
  assert.ok(!(await searchAvery()).body.slots.some(s=>s.date===first.date && s.time===first.time));
  const data={candidateId,jobId,roundId,date:first.date,time:first.time,interviewerUserId:avery};
  assert.equal((await recruiter.post(base,{...data,matchedSlot:true})).status,409);
  assert.equal((await recruiter.post(base,data)).status,409);
  failed=true;
  assert.equal((await searchAvery()).status,409);
  assert.equal((await host.get('/api/availability')).body.calendar.lastCheckOk,false);
  assert.equal((await host.post('/api/calendar/sync',{})).body.state,'unavailable');
  assert.equal((await host.get('/api/availability')).body.calendar.lastCheckOk,false);
  await host.post('/api/calendar/disconnect',{});
  assert.equal((await searchAvery()).body.calendarChecked,false);
});

test('availability uses local window time and masks other organizations when excluding conflicts',async()=>{
  const date=daysAhead(105), candidate=seedId('cand-5');
  const lookup=()=>search(candidate,date,{interviewerUserId:avery});
  await sql("UPDATE availability_windows SET timezone='UTC' WHERE user_id=$1",[avery]);
  try {
    const first=(await lookup()).body.slots[0];
    assert.ok(['15:30','19:30','16:30'].includes(first.time));
    const start=first.date+'T'+first.time+':00+05:30';
    const [foreign]=await sql(`INSERT INTO interviews(tenant_id,application_id,job_id,candidate_id,interviewer_user_id,
      interview_mode,scheduled_start_at,scheduled_end_at,status) VALUES ($1,$2,$3,$4,$5,'human_video',$6::timestamptz,
      $6::timestamptz+interval '1 hour','scheduled') RETURNING id`,
      ['org-2','m-app-1','m-job-1','m-cand-1'].map(seedId).concat(avery,start));
    const result=(await lookup()).body;
    assert.ok(!result.slots.some(s=>s.date===first.date && s.time===first.time));
    assert.ok(!JSON.stringify(result).includes(foreign.id));
    assert.doesNotMatch(JSON.stringify(result),/Leela|Risk Analyst/);
  } finally {
    await sql("UPDATE availability_windows SET timezone='Asia/Kolkata' WHERE user_id=$1",[avery]);
  }
});

test('automatic assignment follows the tenant switch, round pool, active membership and weekly windows',async()=>{
  const candidateId=seedId('cand-5'),date=daysAhead(91);
  assert.equal((await search(candidateId,date)).status,409);
  await admin.patch('/api/settings/compliance',{autoSlotSelection:true});
  assert.equal((await other.get(base+'/scheduling')).body.enabled,false);
  assert.equal((await search(seedId('m-cand-1'),date)).status,404);
  const first=(await search(candidateId,date)).body.slots[0];
  assert.equal(first.interviewerUserId,avery);
  const data={candidateId,jobId,roundId,date:first.date,time:first.time};
  assert.equal((await recruiter.post(base,{...data,time:'03:00'})).status,409);
  const r=await recruiter.post(base,data);
  assert.equal(r.status,200,JSON.stringify(r.body));
  assert.equal(r.body.interview.interviewerUserId,avery);
  await sql("UPDATE job_rounds SET interviewer_pool='external' WHERE id=$1",[roundId]);
  assert.deepEqual((await search(candidateId,date)).body.slots,[]);
  await sql("UPDATE expert_profiles SET approval_status='approved' WHERE user_id=$1",[seedId('u-alex')]);
  assert.equal((await search(candidateId,date)).body.slots[0].interviewerUserId,seedId('u-alex'));
});
