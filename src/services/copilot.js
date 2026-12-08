// Action Copilot: chat or voice commands that create jobs, add candidates,
// schedule interviews, work the queue, set availability, send messages and
// capture feedback. With ANTHROPIC_API_KEY, Claude picks tools (strict JSON
// schemas, tool_choice auto); otherwise a rules parser ported from the
// prototype maps the command to the same tools. Every tool runs through the
// normal services, so RBAC, validation, RLS and the audit trail all apply.
import Anthropic from '@anthropic-ai/sdk';
import { withTx } from '../db.js';
import { config } from '../config.js';
import { HttpError, DAYS, MODE_LABEL, ROUND_PRESETS, todayIn, ROLE_LABEL } from '../lib/util.js';
import { createJob, findJobByTitle } from './jobs.js';
import { addCandidate, findCandidate } from './candidates.js';
import { scheduleInterview, submitScorecard } from './interviews.js';
import { findTask, claimTask, handoffTask, completeTask } from './queue.js';
import { addWindow } from './experts.js';
import { sendManual } from './settings.js';
import { logUsage } from './ai.js';
import { ROLES, can } from '../auth.js';

/* ------------------------------------------------------------------ tool definitions */
const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const str = (description) => ({ type: 'string', description });

export const TOOLS = [
  {
    name: 'create_job',
    description: 'Create a job opening with interview rounds and auto-generated interview questions.',
    input_schema: obj({
      title: str('Job title, e.g. "DevOps Engineer"'), department: str('Department, e.g. "Engineering"'),
      round_setup: { type: 'string', enum: Object.keys(ROUND_PRESETS), description: 'Interview round setup' },
      description: str('One or two sentence job description; draft one from the title if the user gave none')
    })
  },
  {
    name: 'add_candidate',
    description: 'Add a candidate to a job pipeline (dedupes by email).',
    input_schema: obj({ name: str('Full name'), email: str('Email address'), job_title: str('Title of the job to add them to') })
  },
  {
    name: 'schedule_interview',
    description: 'Schedule an interview for an existing candidate. Resolve relative dates like "tomorrow" using today\'s date.',
    input_schema: obj({
      candidate_name: str('Candidate name as the user said it'),
      mode: { type: 'string', enum: Object.values(MODE_LABEL) },
      date: str('Date as YYYY-MM-DD'), time: str('24h time HH:MM in the organization timezone'),
      interviewer_name: str('Interviewer for Human 1:1 Video, or empty string to auto-assign')
    })
  },
  {
    name: 'claim_task',
    description: 'Claim an open task from the shared work queue for the current user.',
    input_schema: obj({ query: str('Words identifying the task (e.g. "scheduling conflict", a candidate name) or empty string for the next open task') })
  },
  {
    name: 'hand_off_task',
    description: 'Hand off one of the current user\'s claimed tasks to a teammate.',
    input_schema: obj({ to_name: str('Teammate name'), note: str('Short handoff note'), query: str('Words identifying the task, or empty string') })
  },
  { name: 'complete_my_tasks', description: 'Mark all tasks the current user has claimed as completed.', input_schema: obj({}) },
  {
    name: 'add_availability',
    description: 'Add a weekly availability window for interviews.',
    input_schema: obj({ day: { type: 'string', enum: DAYS }, start: str('HH:MM 24h'), end: str('HH:MM 24h') })
  },
  {
    name: 'open_interview_room',
    description: 'Open the interview room (pre-join lobby) for a candidate\'s next interview.',
    input_schema: obj({ candidate_name: str('Candidate name') })
  },
  {
    name: 'send_message',
    description: 'Send an email, SMS or WhatsApp message to a candidate.',
    input_schema: obj({ candidate_name: str('Candidate name'), channel: { type: 'string', enum: ['email', 'sms', 'whatsapp'] }, message: str('The message to send') })
  },
  {
    name: 'submit_feedback',
    description: 'Submit the current interviewer\'s post-interview scorecard for a candidate, from what the user said.',
    input_schema: obj({
      candidate_name: str('Candidate name'), score: { type: 'integer', description: '0-100' },
      verdict: { type: 'string', enum: ['Advance', 'Hold', 'Decline'] }, strengths: str('Strengths and evidence in the user\'s words'), gaps: str('Areas to develop, or empty string')
    })
  },
  {
    name: 'navigate',
    description: 'Open a screen in the app.',
    input_schema: obj({ view: { type: 'string', enum: ['Overview', 'Jobs', 'Candidates', 'Interviews', 'Work Queue', 'Reports', 'Availability', 'Alerts & Comms', 'Activity History', 'Settings & Team'] } })
  }
];

const VIEW_ROUTE = {
  Overview: '#/overview', Jobs: '#/jobs', Candidates: '#/candidates', Interviews: '#/interviews', 'Work Queue': '#/queue', Reports: '#/reports',
  Availability: '#/availability', 'Alerts & Comms': '#/alerts', 'Activity History': '#/history', 'Settings & Team': '#/settings'
};

/* ------------------------------------------------------------------ tool execution */
const clean = (s) => String(s || '').trim();

async function runTool(ctx, name, input) {
  return withTx(ctx, async (db) => {
    switch (name) {
      case 'create_job': {
        const r = await createJob(db, ctx, {
          title: clean(input.title) || 'Software Engineer', department: clean(input.department) || 'Engineering',
          roundType: ROUND_PRESETS[input.round_setup] ? input.round_setup : 'AI Voice + Human 1:1',
          description: clean(input.description).length >= 10 ? input.description : `${input.title} role in ${input.department || 'Engineering'}, drafted with Innoclique Copilot.`
        });
        return {
          summary: `Created the "${r.title}" role in ${r.department} (${r.roundType}) with ${r.questionCount} interview question${r.questionCount === 1 ? '' : 's'}.`,
          card: { title: r.title, sub: `${r.department} · ${r.roundType} · ${r.questionCount} questions`, btnLabel: 'Open Job', act: 'route', val: `#/jobs/${r.id}` },
          entity: ['job', r.id]
        };
      }
      case 'add_candidate': {
        const job = await findJobByTitle(db, input.job_title) || await db.one(`SELECT id, title FROM jobs WHERE status = 'open' ORDER BY created_at DESC LIMIT 1`);
        if (!job) throw new HttpError(400, 'Create a job first, then add candidates to it.');
        const r = await addCandidate(db, ctx, { name: clean(input.name), email: clean(input.email), jobId: job.id, source: 'copilot' });
        return {
          summary: `Added ${r.candidate.full_name} (${r.candidate.email}) to ${r.jobTitle} with a ${r.match}% AI profile match${r.reused ? ' (existing candidate record reused)' : ''}.`,
          card: { title: r.candidate.full_name, sub: `${r.jobTitle} · Shortlisted · ${r.match}% match`, btnLabel: 'View Candidate', act: 'route', val: `#/candidates/${r.candidate.id}` },
          entity: ['candidate', r.candidate.id]
        };
      }
      case 'schedule_interview': {
        const cand = await findCandidate(db, input.candidate_name);
        if (!cand) throw new HttpError(404, `I couldn't find a candidate called "${input.candidate_name}".`);
        const r = await scheduleInterview(db, ctx, {
          candidateId: cand.id, mode: input.mode, date: input.date, time: input.time, interviewerName: clean(input.interviewer_name) || undefined
        });
        const iv = r.interview;
        return {
          summary: `Scheduled ${/^[AEIOU]/.test(iv.mode) ? 'an' : 'a'} ${iv.mode} interview for ${iv.candidateName} (${iv.jobTitle}) on ${iv.date} at ${iv.time} ${iv.tz}${iv.interviewerUserId ? ` with ${iv.interviewer}` : ''}. The invitation is on its way.${r.warnings.length ? ` Note: ${r.warnings.join(' ')}` : ''}`,
          card: { title: `${iv.candidateName} · ${iv.mode}`, sub: `${iv.date} at ${iv.time} ${iv.tz} · ${iv.provider}`, btnLabel: 'Open Room', act: 'room', val: iv.id },
          entity: ['interview', iv.id]
        };
      }
      case 'claim_task': {
        const t = await findTask(db, ctx, { text: clean(input.query) });
        if (!t) return { summary: 'All open tasks in your queue are already claimed.' };
        await claimTask(db, ctx, t.id);
        return {
          summary: `Claimed "${t.title}". Your teammates now see you as the owner.`,
          card: { title: t.title, sub: `Owner: ${ctx.name} · ${t.detail || ''}`, btnLabel: 'Open Work Queue', act: 'route', val: '#/queue' },
          entity: ['work_queue', t.id]
        };
      }
      case 'hand_off_task': {
        const t = await findTask(db, ctx, { mine: true, text: clean(input.query) });
        if (!t) return { summary: 'You have no claimed tasks to hand off. Claim one first.' };
        const r = await handoffTask(db, ctx, t.id, { toName: clean(input.to_name), note: clean(input.note) || 'Handed off via Copilot' });
        return {
          summary: `Handed off "${t.title}" to ${r.to}, with the audit history preserved.`,
          card: { title: t.title, sub: `New owner: ${r.to}`, btnLabel: 'Open Work Queue', act: 'route', val: '#/queue' },
          entity: ['work_queue', t.id]
        };
      }
      case 'complete_my_tasks': {
        const mine = await db.many(`SELECT id, title FROM work_queue_tasks WHERE status = 'claimed' AND claimed_by_user_id = $1`, [ctx.userId]);
        if (!mine.length) return { summary: "You don't have any claimed tasks right now. Try \"Claim the scheduling conflict task\" first." };
        for (const t of mine) await completeTask(db, ctx, t.id, { note: 'Completed via Copilot' });
        return { summary: `Marked ${mine.length} task${mine.length === 1 ? '' : 's'} as completed.`, card: { title: mine.map((t) => t.title).join(' · '), sub: 'Completed', btnLabel: 'Open Work Queue', act: 'route', val: '#/queue' } };
      }
      case 'add_availability': {
        const r = await addWindow(db, ctx, { day: input.day, start: input.start, end: input.end });
        return { summary: `Added your weekly interview window: ${input.day}, ${input.start}–${input.end}.`, card: { title: `${input.day} ${input.start}–${input.end}`, sub: 'Weekly availability', btnLabel: 'Open Availability', act: 'route', val: '#/availability' }, entity: ['availability', r.id] };
      }
      case 'open_interview_room': {
        const cand = await findCandidate(db, input.candidate_name);
        const scope = can(ctx, ROLES.HIRING) ? 'TRUE' : 'i.interviewer_user_id = $2';
        const iv = await db.one(
          `SELECT i.id, c.full_name, i.interview_mode FROM interviews i JOIN candidates c ON c.id = i.candidate_id
           WHERE ($1::uuid IS NULL OR i.candidate_id = $1) AND ${scope} AND i.status IN ('scheduled','in_progress','reschedule_requested')
           ORDER BY i.scheduled_start_at LIMIT 1`,
          can(ctx, ROLES.HIRING) ? [cand?.id || null] : [cand?.id || null, ctx.userId]
        );
        if (!iv) return { summary: cand ? `${cand.full_name} has no upcoming interview.` : 'No upcoming interviews found.' };
        return { summary: `Opening the pre-join lobby for ${iv.full_name} (${MODE_LABEL[iv.interview_mode]}).`, action: { act: 'room', val: iv.id } };
      }
      case 'send_message': {
        const cand = await findCandidate(db, input.candidate_name);
        if (!cand) throw new HttpError(404, `I couldn't find a candidate called "${input.candidate_name}".`);
        const r = await sendManual(db, ctx, { channel: input.channel, candidateId: cand.id, message: clean(input.message) || 'A reminder about your upcoming interview.', subject: 'Interview update' });
        const label = { email: 'email', sms: 'SMS', whatsapp: 'WhatsApp message' }[input.channel];
        return {
          summary: `Queued an ${label} to ${cand.full_name} via ${r.provider}. You can follow delivery in the Delivery Log.`,
          card: { title: `${label} → ${cand.full_name}`, sub: r.provider, btnLabel: 'View Delivery Log', act: 'route', val: '#/alerts/log' },
          entity: ['comms', cand.id]
        };
      }
      case 'submit_feedback': {
        const cand = await findCandidate(db, input.candidate_name);
        if (!cand) throw new HttpError(404, `I couldn't find a candidate called "${input.candidate_name}".`);
        const scope = can(ctx, ROLES.HIRING) ? 'TRUE' : 'interviewer_user_id = $2';
        const iv = await db.one(
          `SELECT id FROM interviews WHERE candidate_id = $1 AND ${scope} AND status IN ('in_progress','completed','scheduled') ORDER BY (status = 'completed') DESC, scheduled_start_at DESC LIMIT 1`,
          can(ctx, ROLES.HIRING) ? [cand.id] : [cand.id, ctx.userId]
        );
        if (!iv) throw new HttpError(404, `${cand.full_name} has no interview you can score.`);
        await submitScorecard(db, ctx, iv.id, {
          score: Math.max(0, Math.min(100, Number(input.score) || 0)), verdict: input.verdict, strengths: clean(input.strengths) || 'See interviewer note.',
          gaps: clean(input.gaps), copilotAssisted: true, copilotPrompt: input._prompt
        });
        return {
          summary: `Saved post-interview feedback for ${cand.full_name} (${input.score}/100 · ${input.verdict}).`,
          card: { title: `${cand.full_name} · ${input.score}/100`, sub: `Verdict: ${input.verdict}`, btnLabel: 'View Report', act: 'route', val: `#/reports/${iv.id}` },
          entity: ['report', iv.id]
        };
      }
      case 'navigate':
        return { summary: `Opening ${input.view}.`, action: { act: 'route', val: VIEW_ROUTE[input.view] || '#/overview' } };
      default:
        throw new HttpError(400, `Unknown action ${name}`);
    }
  });
}

async function recordAction(ctx, sessionId, { prompt, intent, tool, status, summary, entity }) {
  await withTx(ctx, (db) => db.query(
    `INSERT INTO copilot_actions (tenant_id, session_id, user_id, prompt_text, resolved_intent, tool_called, target_entity_type, target_entity_id, execution_status, response_summary)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [ctx.tenantId, sessionId, ctx.userId, prompt.slice(0, 2000), intent, tool, entity?.[0] || null, entity?.[1] || null, status, String(summary || '').slice(0, 1000)]
  ));
}

async function execute(ctx, sessionId, prompt, name, input) {
  try {
    const r = await runTool(ctx, name, { ...input, _prompt: prompt });
    await recordAction(ctx, sessionId, { prompt, intent: name, tool: name, status: 'succeeded', summary: r.summary, entity: r.entity });
    return { ok: true, ...r };
  } catch (err) {
    const status = err.status === 403 ? 'rejected_rbac' : 'failed';
    const msg = err.status ? err.message : 'Something went wrong running that action.';
    if (!err.status) console.error('[copilot]', name, err);
    await recordAction(ctx, sessionId, { prompt, intent: name, tool: name, status, summary: msg }).catch(() => {});
    return { ok: false, summary: status === 'rejected_rbac' ? `Your role (${ROLE_LABEL[ctx.role]}) can't do that: ${msg}` : msg };
  }
}

/* ------------------------------------------------------------------ rules parser (prototype port) */
export function parseTime(text, fallback = '11:00') {
  const m24 = text.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  if (m24) return `${m24[1].padStart(2, '0')}:${m24[2]}`;
  const m12 = text.match(/\b(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(am|pm)\b/i);
  if (m12) {
    let h = parseInt(m12[1], 10);
    const ap = m12[3].toLowerCase();
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    return `${String(h).padStart(2, '0')}:${m12[2] || '00'}`;
  }
  // Bare "at 10" / "at 3": read as business hours (8-12 morning/noon, 1-7 afternoon).
  const bare = text.match(/\bat\s+(1[0-2]|0?[1-9])\b(?!\s*(?::|am|pm|%))/i);
  if (bare) {
    const h = parseInt(bare[1], 10);
    return `${String(h <= 7 ? h + 12 : h).padStart(2, '0')}:00`;
  }
  return fallback;
}

function parseDate(low, tz) {
  if (/\btoday\b/.test(low)) return todayIn(tz, 0);
  if (/\bday after tomorrow\b/.test(low)) return todayIn(tz, 2);
  if (/\btomorrow\b/.test(low)) return todayIn(tz, 1);
  const iso = low.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (iso) return iso[1];
  const day = DAYS.findIndex((d) => low.includes(d.toLowerCase()));
  if (day >= 0) {
    const todayDow = new Date(`${todayIn(tz, 0)}T00:00:00Z`).getUTCDay();
    return todayIn(tz, ((day - todayDow + 7) % 7) || 7);
  }
  return todayIn(tz, 1);
}

const modeFrom = (low) => (/avatar/.test(low) ? MODE_LABEL.ai_avatar : /voice/.test(low) ? MODE_LABEL.ai_voice : MODE_LABEL.human_video);

/** Returns [{ name, input }] tool calls, or [] when the command isn't understood. */
export function ruleIntent(text, tz = 'Asia/Kolkata') {
  const low = text.toLowerCase();
  if (/(create|add|new|open)\s+(a\s+|an\s+)?.*\b(job|role|opening|position)\b/i.test(text)) {
    const dept = text.match(/\bin\s+([A-Za-z &]+?)(?:\s+with|\s+for|$)/i);
    const title = text.replace(/^(please\s+)?(create|add|new|open)\s+(a\s+|an\s+)?/i, '').replace(/\s+in\s+[A-Za-z &]+.*/i, '')
      .replace(/\s+with\s+.*/i, '').replace(/\b(job|role|opening|position)\b/ig, '').trim() || 'Software Engineer';
    let setup = 'AI Voice + Human 1:1';
    if (/avatar/.test(low) && /human|1:1|video/.test(low)) setup = 'AI Avatar + Human 1:1';
    else if (/avatar/.test(low)) setup = 'AI Avatar';
    else if (/human|1:1/.test(low) && !/voice/.test(low)) setup = 'Human 1:1 Video';
    else if (/voice/.test(low) && !/human|1:1/.test(low)) setup = 'AI Voice';
    const department = dept ? dept[1].trim() : 'Engineering';
    return [{ name: 'create_job', input: { title, department, round_setup: setup, description: `${title} in ${department}. Drafted with Innoclique Copilot; structured screening with evidence-linked evaluation.` } }];
  }
  if (/(add|create|register)\s+(a\s+)?candidate\b/i.test(text)) {
    const email = (text.match(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/i) || [''])[0];
    const forM = text.match(/\bfor\s+(.+)$/i);
    const name = text.replace(/^(please\s+)?(add|create|register)\s+(a\s+)?candidate\s+/i, '').replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/i, '')
      .replace(/\bfor\s+.+$/i, '').replace(/[,\-]+/g, ' ').replace(/\s+/g, ' ').trim();
    return [{ name: 'add_candidate', input: { name, email, job_title: forM ? forM[1].trim() : '' } }];
  }
  if (/\b(schedule|book|set up)\b/i.test(text)) {
    // "Schedule an AI voice interview for Kabir …" or "Schedule Anika for tomorrow at 3pm"
    const END = String.raw`(?:\s+(?:for|on|at|today|tomorrow|this|next|with|via|using|an?|in)\b|[,.]|$)`;
    const DATE_WORD = /^(?:today|tomorrow|this|next|on|in|at|(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|\d+)\b/i;
    const forM = text.match(new RegExp(String.raw`\bfor\s+(.+?)${END}`, 'i'));
    const afterVerb = text.match(new RegExp(String.raw`\b(?:schedule|book|set up)\s+(?:an?\s+)?(?:(?:ai\s+(?:voice|avatar)|human|video|1:1)\s+)*(?:interview\s+)?(?:for\s+)?(.+?)${END}`, 'i'));
    const who = forM && !DATE_WORD.test(forM[1]) && !/^(an?|the)\s/i.test(forM[1]) ? forM[1] : afterVerb?.[1] && !DATE_WORD.test(afterVerb[1]) ? afterVerb[1] : null;
    const withM = text.match(/\bwith\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/);
    return [{ name: 'schedule_interview', input: { candidate_name: who ? who.trim() : text, mode: modeFrom(low), date: parseDate(low, tz), time: parseTime(text), interviewer_name: withM ? withM[1] : '' } }];
  }
  if (/\b(claim|take|pick up)\b/i.test(text)) {
    return [{ name: 'claim_task', input: { query: /conflict|schedul/.test(low) ? 'conflict' : /invite|invitation/.test(low) ? 'invite' : /feedback|scorecard/.test(low) ? 'scorecard' : '' } }];
  }
  if (/\b(hand off|handoff|hand over|assign|transfer)\b/i.test(text)) {
    const to = text.match(/\bto\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/) || text.match(/\bto\s+(\w+(?:\s+\w+)?)/i);
    const q = text.match(/hand\s*off\s+(.+?)\s+task/i);
    return [{ name: 'hand_off_task', input: { to_name: to ? to[1] : '', note: 'Handed off via Copilot', query: q ? q[1].replace(/^the\s+/i, '') : '' } }];
  }
  if (/\b(complete|resolve|close|finish)\b.*\b(task|queue)/i.test(text)) return [{ name: 'complete_my_tasks', input: {} }];
  if (/\b(availability|slot|window)\b/i.test(text) || /\bfree\b.*\b(on|every)\b/i.test(text)) {
    const day = DAYS.find((d) => low.includes(d.toLowerCase())) || 'Thursday';
    const times = text.match(/\b(?:[01]?\d|2[0-3]):[0-5]\d\b|\b(?:1[0-2]|0?[1-9])(?::[0-5]\d)?\s*(?:am|pm)\b/ig) || [];
    return [{ name: 'add_availability', input: { day, start: times[0] ? parseTime(times[0]) : '14:00', end: times[1] ? parseTime(times[1]) : '17:00' } }];
  }
  if (/\b(launch|open|join|start)\b.*\b(room|interview|call)\b/i.test(text)) {
    return [{ name: 'open_interview_room', input: { candidate_name: text.replace(/\b(launch|open|join|start|the|room|interview|call|for|'s)\b/gi, ' ').trim() } }];
  }
  if (/\b(send|notify|remind|message)\b.*\b(email|sms|whatsapp|reminder|message)/i.test(text)) {
    const channel = /whatsapp/.test(low) ? 'whatsapp' : /\bsms\b|text message/.test(low) ? 'sms' : 'email';
    const to = text.match(/\bto\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/) || text.match(/\b(?:remind|notify)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/);
    const msg = text.match(/["“](.+?)["”]/);
    return [{ name: 'send_message', input: { candidate_name: to ? to[1] : text, channel, message: msg ? msg[1] : 'This is a reminder about your upcoming Innoclique interview. Use the link in your invitation email to join.' } }];
  }
  if (/\b(feedback|scorecard|rate|evaluate|score)\b/i.test(text)) {
    const score = text.match(/\b(100|[1-9]?\d)\s*(?:\/\s*100|%|points?)?\b/);
    const forM = text.match(/\bfor\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/);
    return [{ name: 'submit_feedback', input: {
      candidate_name: forM ? forM[1] : text, score: score ? Number(score[1]) : 80,
      verdict: /decline|reject/.test(low) ? 'Decline' : /\bhold\b/.test(low) ? 'Hold' : 'Advance', strengths: text, gaps: ''
    } }];
  }
  if (/\b(history|audit|who did what|activity)\b/i.test(text)) return [{ name: 'navigate', input: { view: 'Activity History' } }];
  if (/\b(alert|notification)/i.test(text)) return [{ name: 'navigate', input: { view: 'Alerts & Comms' } }];
  return [];
}

/* ------------------------------------------------------------------ Claude tool loop */
let client = null;
const claude = () => (client ||= new Anthropic({ apiKey: config.ai.apiKey, maxRetries: 2, timeout: 60_000 }));

async function claudeLoop(ctx, sessionId, prompt, context) {
  const system = [
    'You are Innoclique Copilot, an action assistant inside an AI interview platform used by hiring teams in India.',
    'Use the tools to do what the user asks. Ask a short clarifying question instead of guessing when a required detail (like a candidate\'s email) is missing.',
    'Never invent candidates, jobs or teammates that are not in the context. After acting, reply in one or two plain sentences; the app shows action cards separately.',
    `Today is ${context.today} (${context.tz}). The user is ${ctx.name}, ${ROLE_LABEL[ctx.role]} at ${ctx.tenantName}.`,
    `Jobs: ${context.jobs.join('; ') || 'none'}.`,
    `Candidates: ${context.candidates.join('; ') || 'none'}.`,
    `Team: ${context.team.join('; ') || 'none'}.`
  ].join('\n');
  const tools = TOOLS.map((t) => ({ ...t, strict: true }));
  const messages = [{ role: 'user', content: prompt }];
  const results = [];
  for (let turn = 0; turn < 4; turn++) {
    const res = await claude().beta.messages.create({
      model: config.ai.model, max_tokens: 16000, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
      output_config: { effort: 'low' }, system, tools, tool_choice: { type: 'auto' }, messages
    });
    await withTx(ctx, (db) => logUsage(db, ctx.tenantId, res.usage)).catch(() => {});
    if (res.stop_reason === 'refusal') return { text: "I can't help with that request.", results };
    const calls = res.content.filter((b) => b.type === 'tool_use');
    const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    if (!calls.length) return { text, results };
    messages.push({ role: 'assistant', content: res.content });
    const toolResults = [];
    for (const c of calls) {
      const r = await execute(ctx, sessionId, prompt, c.name, c.input);
      results.push(r);
      toolResults.push({ type: 'tool_result', tool_use_id: c.id, content: r.summary, is_error: !r.ok });
    }
    messages.push({ role: 'user', content: toolResults });
  }
  return { text: results.at(-1)?.summary || 'Done.', results };
}

async function context(ctx) {
  return withTx(ctx, async (db) => {
    const tz = (await db.val('SELECT default_timezone FROM tenant_settings WHERE tenant_id = $1', [ctx.tenantId])) || 'Asia/Kolkata';
    const jobs = await db.many(`SELECT title, department FROM jobs WHERE status IN ('open','draft','paused') AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 30`);
    const cands = can(ctx, ROLES.HIRING)
      ? await db.many(`SELECT c.full_name, c.email FROM candidates c WHERE c.deleted_at IS NULL ORDER BY c.created_at DESC LIMIT 40`)
      : await db.many(`SELECT DISTINCT c.full_name, c.email FROM candidates c JOIN interviews i ON i.candidate_id = c.id WHERE i.interviewer_user_id = $1 LIMIT 40`, [ctx.userId]);
    const team = await db.many(`SELECT DISTINCT u.full_name, m.role FROM users u JOIN organization_memberships m ON m.user_id = u.id WHERE m.status = 'active'`);
    return {
      tz, today: `${todayIn(tz, 0)} (${DAYS[new Date(`${todayIn(tz, 0)}T00:00:00Z`).getUTCDay()]})`,
      jobs: jobs.map((j) => `${j.title} (${j.department})`), candidates: cands.map((c) => `${c.full_name} <${c.email}>`),
      team: team.map((t) => `${t.full_name} (${ROLE_LABEL[t.role]})`)
    };
  });
}

async function summary(ctx) {
  return withTx(ctx, async (db) => {
    const r = await db.one(
      `SELECT (SELECT COUNT(*) FROM jobs WHERE status = 'open')::int AS jobs, (SELECT COUNT(*) FROM candidates WHERE deleted_at IS NULL)::int AS candidates,
              (SELECT COUNT(*) FROM interviews WHERE status IN ('scheduled','in_progress'))::int AS scheduled,
              (SELECT COUNT(*) FROM work_queue_tasks WHERE status IN ('open','claimed'))::int AS tasks`
    );
    return `Right now you have ${r.jobs} open jobs, ${r.candidates} candidates, ${r.scheduled} scheduled interviews and ${r.tasks} open queue tasks. Try: "Create a Backend Lead job with AI Voice", "Schedule AI Voice interview for Kabir Mehta tomorrow at 3pm" or "Claim the scheduling conflict task".`;
  });
}

/** Entry point: returns { reply, cards, actions, engine }. */
export async function runCopilot(ctx, { text, channel = 'chat', sessionId = null }) {
  if (ctx.kind !== 'staff' || !ctx.tenantId) throw new HttpError(403, 'Copilot is available to organization members.');
  const prompt = String(text || '').trim().slice(0, 2000);
  if (!prompt) throw new HttpError(400, 'Type or say what you want to do.');
  const actx = { ...ctx, source: channel === 'voice' ? 'copilot_voice' : 'copilot_chat' };
  const sid = await withTx(ctx, async (db) => {
    if (sessionId) {
      const s = await db.one('UPDATE copilot_sessions SET last_active_at = NOW() WHERE id = $1 AND user_id = $2 RETURNING id', [sessionId, ctx.userId]);
      if (s) return s.id;
    }
    return (await db.one(`INSERT INTO copilot_sessions (tenant_id, user_id, input_channel) VALUES ($1,$2,$3) RETURNING id`, [ctx.tenantId, ctx.userId, channel === 'voice' ? 'voice' : 'chat'])).id;
  });

  let reply = '';
  let results = [];
  let engine = 'rules';
  if (config.ai.enabled) {
    try {
      const out = await claudeLoop(actx, sid, prompt, await context(ctx));
      reply = out.text;
      results = out.results;
      engine = 'claude';
    } catch (err) {
      if (!config.isTest) console.warn('[copilot] Claude unavailable, using rules:', err.message);
    }
  }
  if (engine === 'rules') {
    const tz = await withTx(ctx, (db) => db.val('SELECT default_timezone FROM tenant_settings WHERE tenant_id = $1', [ctx.tenantId])) || 'Asia/Kolkata';
    const calls = ruleIntent(prompt, tz);
    for (const c of calls) results.push(await execute(actx, sid, prompt, c.name, c.input));
    reply = results.length ? results.map((r) => r.summary).join(' ') : await summary(ctx);
    if (!results.length) await recordAction(actx, sid, { prompt, intent: 'status_summary', tool: null, status: 'succeeded', summary: reply });
  }
  if (!reply) reply = results.map((r) => r.summary).join(' ') || 'Done.';
  return {
    sessionId: sid, reply, engine,
    cards: results.filter((r) => r.ok && r.card).map((r) => r.card),
    actions: results.filter((r) => r.ok && r.action).map((r) => r.action),
    failed: results.some((r) => !r.ok)
  };
}
