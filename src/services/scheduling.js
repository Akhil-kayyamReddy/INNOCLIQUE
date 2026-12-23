import {z} from 'zod';
import {withCalendarTx} from '../db.js';
import {parse,conflict,notFound,badRequest,localParts,zonedToUtc} from '../lib/util.js';
import {calendarAvailability} from './experts.js';

const searchInput=z.object({
  candidateId:z.string().uuid(), interviewerUserId:z.string().uuid().optional(),roundId:z.string().uuid().optional(),
  date:z.iso.date(),duration:z.coerce.number().int().min(10).max(180)
});

export async function preferences(db,ctx) {
  return db.one(`SELECT auto_slot_selection AS enabled,default_timezone AS timezone
    FROM tenant_settings WHERE tenant_id=$1`,[ctx.tenantId]);
}

// A platform expert owns a shared connection. Use its owner's calendar policy
// only after checking membership. Neither tokens nor busy intervals reach the UI.
async function external(ctx,person,start,end) {
  return withCalendarTx(ctx.tenantId,person.id,tx=>calendarAvailability(tx,person.id,start,end));
}

export async function checkManual(db,ctx,id,start,end) {
  const person=await db.one(`SELECT user_id AS id,role FROM organization_memberships
    WHERE tenant_id=$1 AND user_id=$2 AND status='active'`,[ctx.tenantId,id]);
  if (!person) throw badRequest('Choose an active interviewer.');
  const result=await external(ctx,person,start,end);
  if (result.state==='unavailable') throw conflict('The interviewer calendar is unavailable. Reconnect it or choose another interviewer.');
  if (result.busy.some(b=>b.start<+end && b.end>+start)) throw conflict('The interviewer is busy on Google Calendar. Choose another time.');
}

// Search in absolute time. Evaluate weekly windows in their own local zones,
// then display results in the workspace zone. Suppress ambiguous round trips.
export async function matchSlots(db,ctx,input,{zone,at}={}) {
  const d=parse(searchInput,input);
  const settings=await preferences(db,ctx);
  if (!d.interviewerUserId && !settings.enabled) throw conflict('Automatic assignment is off. Select an interviewer first.');
  const timezone=zone || settings.timezone;
  const valid=await db.val(`SELECT 1 FROM candidates WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL AND erased_at IS NULL`,[d.candidateId,ctx.tenantId]);
  if (!valid) throw notFound('Candidate');
  const round=d.roundId && await db.one(`SELECT interviewer_pool FROM job_rounds
    WHERE id=$1 AND tenant_id=$2 AND interview_mode='human_video'`,[d.roundId,ctx.tenantId]);
  if (d.roundId && !round) throw badRequest('Choose a human interview round.');
  const role=({internal:'internal_interviewer',external:'external_expert'})[round?.interviewer_pool];
  const first=at || zonedToUtc(d.date,'00:00',timezone);
  const next=new Date(d.date+'T00:00:00Z');
  next.setUTCDate(next.getUTCDate()+7);
  const last=at ? new Date(+at+d.duration*60000) : zonedToUtc(next.toISOString().slice(0,10),'00:00',timezone);
  const people=await db.many(`SELECT u.id,u.full_name,m.role FROM users u
    JOIN organization_memberships m ON m.user_id=u.id AND m.tenant_id=$1
    WHERE m.status='active' AND u.status='active' AND u.deleted_at IS NULL
      AND ($2::uuid IS NULL OR u.id=$2)
      AND ($3::text IS NULL OR m.role=$3)
      AND (m.role='internal_interviewer' OR (m.role='external_expert' AND EXISTS (
        SELECT 1 FROM expert_profiles e WHERE e.user_id=u.id AND e.approval_status='approved')))
    ORDER BY u.id`,[ctx.tenantId,d.interviewerUserId||null,role||null]);
  if (d.interviewerUserId && !people.length) throw badRequest('Select an active interviewer or an approved expert.');
  const ids=people.map(p=>p.id);
  const openings=await db.many(`WITH blocks AS MATERIALIZED (
      SELECT * FROM interviewer_blocks($1::uuid[],$2::timestamptz,$3::timestamptz)
    ), times AS (
      SELECT t AS start,t+make_interval(mins=>$4) AS finish
      FROM generate_series($2::timestamptz,$3::timestamptz-make_interval(mins=>$4),interval '15 minutes') t
      WHERE t>now()
    )
    SELECT DISTINCT w.user_id AS host,t.start FROM availability_windows w CROSS JOIN times t
    WHERE w.user_id=ANY($1) AND w.is_active
      AND extract(dow FROM t.start AT TIME ZONE w.timezone)=w.day_of_week
      AND (t.start AT TIME ZONE w.timezone)::date=(t.finish AT TIME ZONE w.timezone)::date
      AND (t.start AT TIME ZONE w.timezone)::time>=w.start_time
      AND (t.finish AT TIME ZONE w.timezone)::time<=w.end_time
      AND (t.finish AT TIME ZONE w.timezone)-(t.start AT TIME ZONE w.timezone)=make_interval(mins=>$4)
      AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.host=w.user_id AND b.starts<t.finish AND b.ends>t.start)
      AND NOT EXISTS (SELECT 1 FROM interviews i WHERE i.candidate_id=$5 AND i.status IN ('scheduled','in_progress')
        AND i.scheduled_start_at<t.finish AND i.scheduled_end_at>t.start)
    ORDER BY t.start,host`,[ids,first,last,d.duration,d.candidateId]);
  const hosts=new Set(openings.map(o=>o.host));
  const calendars=new Map();
  // Fetch at most four calendars concurrently. One lookup per eligible host,
  // regardless of the number of candidate slots.
  const eligible=people.filter(p=>hosts.has(p.id));
  for(let i=0;i<eligible.length;i+=4) {
    await Promise.all(eligible.slice(i,i+4).map(async person=>{
      calendars.set(person.id,await external(ctx,person,first,last));
    }));
  }
  const unavailable=[...calendars.values()].filter(c=>c.state==='unavailable').length;
  if (unavailable && unavailable===eligible.length) throw conflict('The interviewer calendar is unavailable. Try again later or contact the hiring team.');
  const staff=new Map(people.map(p=>[p.id,p]));
  const choices=new Map();
  for (const row of openings) {
    const start=+row.start, cal=calendars.get(row.host);
    if (cal.state==='unavailable' || cal.busy.some(b=>b.start<start+d.duration*60000 && b.end>start)) continue;
    // For equal start times prefer internal interviewers, then stable ID order.
    const person=staff.get(row.host), prior=choices.get(start);
    if (prior && (prior.role==='internal_interviewer' || person.role!=='internal_interviewer')) continue;
    choices.set(start,person);
  }
  const slots=[];
  for (const [start,p] of choices) {
    const local=localParts(start,timezone);
    if (+zonedToUtc(local.date,local.time,timezone)!==start) continue;
    slots.push({...local,interviewerUserId:p.id,interviewer:p.full_name,calendarChecked:calendars.get(p.id).state==='checked'});
  }
  const primary=slots[0] || (people.length===1 ? {interviewer:people[0].full_name,interviewerUserId:people[0].id} : {});
  return {slots,timezone,unavailable,interviewer:primary.interviewer,interviewerUserId:primary.interviewerUserId,
    calendarChecked:primary.calendarChecked||false};
}
