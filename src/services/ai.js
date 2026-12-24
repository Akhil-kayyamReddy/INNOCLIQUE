// AI features. When ANTHROPIC_API_KEY is set, Claude is used with JSON-schema
// structured output; otherwise (or on any API failure) deterministic heuristics
// keep every feature working. Each function returns { ..., engine: 'claude' | 'rules' }.
import Anthropic from '@anthropic-ai/sdk';
import { config } from '../config.js';
import { clamp } from '../lib/util.js';

let client = null;
const claude = () => (client ||= new Anthropic({ apiKey: config.ai.apiKey, maxRetries: 2, timeout: 90_000 }));

// Rough INR estimate for usage logs (Claude Opus 5.5 list price: $4 in / $20 out per MTok).
const USD_INR = Number(process.env.AI_USD_INR || 85);
const PRICE = { in: 4 / 1e6, out: 20 / 1e6 };

/** Logs token usage to ai_provider_usage_logs (best effort). */
export async function logUsage(db, tenantId, usage, interviewId = null) {
  if (!db || !tenantId || !usage) return;
  const rows = [['input_token', usage.input_tokens || 0, PRICE.in], ['output_token', usage.output_tokens || 0, PRICE.out]];
  for (const [unit, qty, price] of rows) {
    if (!qty) continue;
    await db.query(
      `INSERT INTO ai_provider_usage_logs (tenant_id, interview_id, service_category, provider_name, usage_unit, quantity, estimated_cost_inr, model_name)
       VALUES ($1,$2,'llm_inference','Anthropic',$3,$4,$5,$6)`,
      [tenantId, interviewId, unit, qty, Math.round(qty * price * USD_INR * 10000) / 10000, config.ai.model]
    );
  }
}

/** Shared request options: refusal fallback (server-side) + effort. */
function baseRequest({ system, effort = 'low', maxTokens = 16000 }) {
  return {
    model: config.ai.model,
    max_tokens: maxTokens,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system,
    output_config: { effort }
  };
}

/** One structured-output call. Throws on refusal / unparsable output so callers fall back. */
export async function structured({ system, prompt, schema, effort = 'low', db = null, tenantId = null, interviewId = null, apiKey, onUsage }) {
  const req = baseRequest({ system, effort });
  req.output_config.format = { type: 'json_schema', schema };
  const modelClient=apiKey ? new Anthropic({apiKey,maxRetries:2,timeout:90000}) : claude();
  const res = await modelClient.beta.messages.create({ ...req, messages: [{ role: 'user', content: prompt }] });
  if (onUsage) await onUsage(res.usage);
  else await logUsage(db, tenantId, res.usage, interviewId).catch(() => {});
  if (res.stop_reason === 'refusal') throw new Error('Model declined the request');
  const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  return JSON.parse(text);
}

const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });

async function tryClaude(fn, fallback, label, enabled=config.ai.enabled) {
  if (!enabled) return { ...(await fallback()), engine: 'rules' };
  try {
    return { ...(await fn()), engine: 'claude' };
  } catch (err) {
    if (!config.isTest) console.warn(`[ai] ${label} fell back to rules`);
    return { ...(await fallback()), engine: 'rules' };
  }
}

/* ------------------------------------------------------------------ skills */

/** Extracts canonical skills mentioned in free text using skills_taxonomy + skill_aliases. */
export async function extractSkills(db, text) {
  const t = ` ${String(text || '').toLowerCase().replace(/[^a-z0-9.+#/ ]+/g, ' ')} `;
  const rows = await db.many(
    `SELECT s.canonical_name AS name, s.canonical_name::text AS term FROM skills_taxonomy s
     UNION ALL SELECT s.canonical_name, a.alias::text FROM skill_aliases a JOIN skills_taxonomy s ON s.id = a.skill_id`
  );
  const found = new Set();
  for (const r of rows) {
    const term = r.term.toLowerCase();
    const re = new RegExp(`(^|[^a-z0-9])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`);
    if (re.test(t)) found.add(r.name);
  }
  return [...found];
}

/* ------------------------------------------------------------------ questions */
const Q_SCHEMA = obj({
  questions: {
    type: 'array',
    items: obj({
      question: { type: 'string' },
      sample_answer: { type: 'string', description: 'What a strong answer covers; used as the scoring rubric' },
      question_type: { type: 'string', enum: ['standard', 'technical', 'behavioral', 'coding', 'system_design', 'custom'] }
    })
  }
});

const TEMPLATE_QS = [
  ['Describe a production system or deliverable you owned as a {title}. What would you do differently today?', 'Clear ownership, architecture/approach reasoning, measurable outcomes, and honest reflection on trade-offs.', 'behavioral'],
  ['How do you handle ambiguity and tight timelines in {title} projects?', 'Structured prioritisation, stakeholder alignment, explicit risk management and communication cadence.', 'behavioral'],
  ['How would you ensure reliability and security for {title} deliverables?', 'Testing strategy, observability, least-privilege access, review process and rollback readiness.', 'technical'],
  ['Walk through a tough trade-off you made in {department} and how you validated the outcome.', 'Decision criteria, data used, alternatives considered, and how the result was measured.', 'behavioral']
];

export async function generateQuestions({ title, department = '', description = '', skills = [], count = 2, existing = [], db = null, tenantId = null }) {
  return tryClaude(async () => {
    const out = await structured({
      db, tenantId,
      system: 'You write structured interview questions for hiring teams in India. Questions must be job-relevant, unbiased, and answerable in 3–6 minutes. Never ask about age, religion, caste, marital status, health, or other protected characteristics.',
      prompt: `Role: ${title}\nDepartment: ${department}\nMust-have skills: ${skills.join(', ') || 'not specified'}\nJob description:\n${description}\n\nAlready in the kit (do not repeat):\n${existing.map((q) => `- ${q}`).join('\n') || '- none'}\n\nWrite ${count} new interview question(s), each with a concise sample answer / rubric describing what a strong answer covers.`,
      schema: Q_SCHEMA
    });
    return { questions: out.questions.slice(0, count).map((q) => ({ q: q.question, sample: q.sample_answer, type: q.question_type })) };
  }, () => {
    const seen = new Set(existing.map((s) => s.toLowerCase()));
    const pool = [
      ...skills.map((s) => [`Tell us about a time you applied ${s} to solve a real problem. What trade-offs did you make?`,
        `Concrete project context, depth of hands-on ${s} knowledge, trade-offs considered, and measurable results.`, 'technical']),
      ...TEMPLATE_QS
    ].map(([q, sample, type]) => ({ q: q.replace('{title}', title).replace('{department}', department || 'your team'), sample, type }))
      .filter((x) => !seen.has(x.q.toLowerCase()));
    return { questions: pool.slice(0, count) };
  }, 'generateQuestions');
}

/* ------------------------------------------------------------------ matching */
export async function matchCandidate(db, { mustHave = [], niceToHave = [], resumeText = '', jobTitle = '', assistance }) {
  const found = new Set(await extractSkills(db, resumeText));
  const must = mustHave.map((s) => s.toLowerCase());
  const nice = niceToHave.map((s) => s.toLowerCase());
  const relevant = new Set([...must,...nice]);
  const added = (assistance?.skills || []).filter(s=>relevant.has(s) && !found.has(s));
  for (const skill of added) found.add(skill);
  const matched = must.filter((s) => found.has(s));
  const niceMatched = nice.filter((s) => found.has(s));
  const yrs = Number((String(resumeText).match(/(\d{1,2})\s*\+?\s*(?:yrs|years)/i) || [])[1] || 0);
  const base = must.length ? 50 + 38 * (matched.length / must.length) : 70;
  const score = clamp(Math.round(base + (nice.length ? 6 * (niceMatched.length / nice.length) : 3) + Math.min(yrs, 8) * 0.75), 35, 98);
  const missing = must.filter((s) => !found.has(s));
  const rationale = must.length
    ? `Matched ${matched.length}/${must.length} must-have skills for ${jobTitle || 'the role'}${matched.length ? ` (${matched.join(', ')})` : ''}${missing.length ? `; not evidenced: ${missing.join(', ')}` : ''}${yrs ? `; ${yrs} yrs experience` : ''}.`
    : 'No must-have skills defined on the job; scored on general profile.';
  const detail = added.length ? ` Claude identified additional evidence for ${added.join(', ')}.` : '';
  return { score, rationale:rationale+detail, matched, missing, engine: assistance?.engine || 'rules' };
}

/* ------------------------------------------------------------------ feedback */
const FB_SCHEMA = obj({
  score: { type: 'integer', description: '0-100 overall' },
  verdict: { type: 'string', enum: ['Advance', 'Hold', 'Decline'] },
  strengths: { type: 'string', description: '1-3 short evidence-linked bullet sentences' },
  gaps: { type: 'string', description: 'Areas to probe next round, or "None noted."' }
});

function heuristicFeedback({ note = '', bookmarks = [], transcript = [], mode = 'interview' }) {
  const low = note.toLowerCase();
  const scoreM = note.match(/\b(100|[1-9]?\d)\b/);
  let verdict = 'Advance';
  if (/\b(decline|reject|no hire|not a fit)\b/.test(low)) verdict = 'Decline';
  else if (/\b(hold|maybe|borderline|unsure)\b/.test(low)) verdict = 'Hold';
  const candTurns = transcript.filter((t) => t.speaker_role === 'candidate');
  const avgWords = candTurns.length ? candTurns.reduce((s, t) => s + t.transcript_text.split(/\s+/).length, 0) / candTurns.length : 0;
  let score = scoreM ? clamp(Number(scoreM[1]), 0, 100) : verdict === 'Decline' ? 55 : verdict === 'Hold' ? 70 : 82;
  if (!scoreM && avgWords > 25) score += 4;
  const bm = bookmarks.length ? ` Bookmarked evidence: ${bookmarks.map((b) => b.note).join('; ')}.` : '';
  const strengths = note
    ? `From interviewer note: ${note.trim().replace(/\.$/, '')}.${bm}`
    : `Engaged ${candTurns.length || 'several'} times during the ${mode} session with structured answers${avgWords ? ` (avg ${Math.round(avgWords)} words per answer)` : ''}.${bm}`;
  const gaps = /\b(gap|weak|improve|cost|minor|lacks?|missing)\b/.test(low)
    ? 'Follow up on the gaps flagged in the interviewer note.'
    : 'Probe depth on edge cases and failure recovery in the next round.';
  return { score: clamp(score, 0, 100), verdict, strengths, gaps };
}

export async function draftFeedback({ candidateName, jobTitle, mode, questions = [], transcript = [], bookmarks = [], note = '', db = null, tenantId = null, interviewId = null }) {
  return tryClaude(async () => {
    const out = await structured({
      db, tenantId, interviewId, effort: 'medium',
      system: 'You help interviewers write fair, evidence-based scorecards. Base every claim on the transcript, bookmarks or interviewer note. Do not infer protected characteristics. The interviewer reviews and edits your draft before submitting.',
      prompt: `Candidate: ${candidateName}\nRole: ${jobTitle}\nFormat: ${mode}\n\nQuestions & rubrics:\n${questions.map((q, i) => `${i + 1}. ${q.question_text}\n   Rubric: ${q.sample_answer || '-'}`).join('\n') || '-'}\n\nTranscript:\n${transcript.map((t) => `${t.speaker_name || t.speaker_role}: ${t.transcript_text}`).join('\n') || '(no transcript captured)'}\n\nBookmarked moments:\n${bookmarks.map((b) => `- ${b.note}`).join('\n') || '-'}\n\nInterviewer quick note: ${note || '(none)'}\n\nDraft the scorecard. If the note states a score or verdict, use it.`,
      schema: FB_SCHEMA
    });
    return { ...out, score: clamp(out.score, 0, 100) };
  }, () => heuristicFeedback({ note, bookmarks, transcript, mode }), 'draftFeedback');
}

/* ------------------------------------------------------------------ AI interviewer */
const TURN_SCHEMA = obj({
  say: { type: 'string', description: 'What the AI interviewer says next (1-3 sentences, spoken aloud)' },
  move_to_next_question: { type: 'boolean' },
  interview_complete: { type: 'boolean' }
});

/**
 * Next utterance for AI Voice / Avatar interviews. state: { questionIndex, followUps }.
 * The rules engine asks each kit question once, in order.
 */
export async function interviewerTurn({ jobTitle, candidateName, questions, transcript, state, db = null, tenantId = null, interviewId = null, apiKey, onUsage }) {
  const idx = state.questionIndex ?? -1;
  const rulesTurn = () => {
    const next = idx + 1;
    if (next >= questions.length) {
      return { say: `Thank you, ${candidateName.split(' ')[0]}. That completes this screening — the hiring team will review your responses and be in touch.`, questionIndex: next, done: true };
    }
    const lead = next === 0 ? `Hi ${candidateName.split(' ')[0]}, I'm the Senoryx AI interviewer for the ${jobTitle} role. Let's begin. ` : 'Thank you. ';
    return { say: lead + questions[next].question_text, questionIndex: next, done: false };
  };
  const offlineTurn = () => {
    const latest = transcript.at(-1);
    if (idx < 0 || !questions[idx] || state.followUps || latest?.speaker_role !== 'candidate') return rulesTurn();
    const answer = latest.transcript_text.trim();
    const question = questions[idx].question_text;
    let say;
    if (/^(pass|skip|next|i (do not|don't) know)\b/i.test(answer)) return rulesTurn();
    if (/\b(team|together|we)\b/i.test(answer)) say = 'Which part did you handle personally, and what changed as a result?';
    else if (/\d+\s*(%|percent|milliseconds|seconds|hours|days|users)\b/i.test(answer) || /\d%/.test(answer))
      say = 'How did you measure that result, and what was the baseline?';
    else if (answer.split(/\s+/).length < 12) {
      if (/\b(api|tenant|security|access|authentication)\b/i.test(question)) say = 'Can you walk me through an example and explain how you would test that the access rules work?';
      else if (/\b(performance|scale|latency|load)\b/i.test(question)) say = 'Which metric would you monitor first, and how would you test the change under load?';
      else say = 'Could you give a specific example of how you would apply that in the ' + jobTitle + ' role?';
    }
    return say ? {say, questionIndex:idx, followUps:1, done:false} : rulesTurn();
  };
  if (idx < 0) return { ...offlineTurn(), engine: 'rules' };
  return tryClaude(async () => {
    const current = questions[idx];
    const out = await structured({
      db, tenantId, interviewId, apiKey, onUsage,
      system: 'You are a professional, warm AI interviewer conducting a structured screening. Ask one thing at a time. You may ask at most one short follow-up per question when the answer is vague; otherwise move on. Never give feedback on correctness, never reveal rubrics, never ask about protected characteristics.',
      prompt: `Role: ${jobTitle}\nCandidate: ${candidateName}\nCurrent question (${idx + 1}/${questions.length}): ${current?.question_text}\nRubric (private): ${current?.sample_answer || '-'}\nFollow-ups already asked for this question: ${state.followUps || 0}\nNext question if moving on: ${questions[idx + 1]?.question_text || '(none — wrap up the interview)'}\n\nRecent transcript:\n${transcript.slice(-6).map((t) => `${t.speaker_name || t.speaker_role}: ${t.transcript_text}`).join('\n')}`,
      schema: TURN_SCHEMA
    });
    const follow = !out.move_to_next_question && !out.interview_complete && (state.followUps || 0) < 1;
    if (follow) return { say: out.say, questionIndex: idx, followUps: (state.followUps || 0) + 1, done: false };
    const r = rulesTurn();
    if (out.interview_complete || r.done) return { say: out.say, questionIndex: questions.length, done: true };
    return { say: out.say, questionIndex: r.questionIndex, followUps: 0, done: false };
  }, offlineTurn, 'interviewerTurn', Boolean(apiKey || config.ai.enabled));
}

/* ------------------------------------------------------------------ post-interview report */
const REPORT_SCHEMA = obj({
  overall_score: { type: 'integer' },
  summary: { type: 'string' },
  strengths: { type: 'array', items: { type: 'string' } },
  weaknesses: { type: 'array', items: { type: 'string' } },
  recommended_actions: { type: 'array', items: { type: 'string' } },
  skill_scores: { type: 'array', items: obj({ skill: { type: 'string' }, score: { type: 'integer' } }) }
});

export async function generateInterviewReport({ answeredCount, jobTitle, candidateName, skills = [], questions = [], transcript = [], db = null, tenantId = null, interviewId = null }) {
  return tryClaude(async () => {
    const out = await structured({
      db, tenantId, interviewId, effort: 'medium',
      system: 'You evaluate interview transcripts against the provided rubrics to support (not replace) a human hiring decision. Be specific and cite what the candidate said. If the transcript is too short to judge, say so and score conservatively.',
      prompt: `Role: ${jobTitle}\nCandidate: ${candidateName}\nSkills to score: ${skills.join(', ') || 'communication, problem solving'}\n\nQuestions & rubrics:\n${questions.map((q, i) => `${i + 1}. ${q.question_text}\n   Rubric: ${q.sample_answer || '-'}`).join('\n')}\n\nTranscript:\n${transcript.map((t) => `${t.speaker_name || t.speaker_role}: ${t.transcript_text}`).join('\n') || '(empty)'}`,
      schema: REPORT_SCHEMA
    });
    return {
      overallScore: clamp(out.overall_score, 0, 100), summary: out.summary, strengths: out.strengths, weaknesses: out.weaknesses,
      actions: out.recommended_actions, skillScores: Object.fromEntries(out.skill_scores.map((s) => [s.skill, clamp(s.score, 0, 100)]))
    };
  }, () => {
    const answers = transcript.filter((t) => t.speaker_role === 'candidate');
    const words = answers.reduce((s, t) => s + t.transcript_text.split(/\s+/).length, 0);
    const answerText = answers.map((a) => a.transcript_text.toLowerCase()).join(' ');
    // Rubric keyword coverage: share of distinctive rubric words that appear in the answers.
    const rubricWords = [...new Set(questions.flatMap((q) => String(q.sample_answer || '').toLowerCase().match(/[a-z]{6,}/g) || []))];
    const coverage = rubricWords.length ? rubricWords.filter((w) => answerText.includes(w)).length / rubricWords.length : 0;
    const answered = Math.min(answeredCount ?? answers.length, answers.length, questions.length || answers.length);
    const completion = questions.length ? answered / questions.length : answers.length ? 1 : 0;
    const score = answers.length ? clamp(Math.round(45 + 30 * completion + 20 * coverage + Math.min(words / 60, 5)), 0, 100) : 0;
    return {
      overallScore: score,
      summary: answers.length
        ? `${candidateName} answered ${answered} of ${questions.length || answered} questions (${words} words total). Rubric keyword coverage ${Math.round(coverage * 100)}%. Automated estimate — review the transcript before deciding.`
        : 'No candidate answers were captured, so no score was produced.',
      strengths: answers.length ? [...(completion === 1 ? ['Completed the screening'] : []), ...(coverage > 0.3 ? ['Answers touched several rubric points'] : [])] : [],
      weaknesses: completion < 1 ? ['Not all questions were answered'] : coverage < 0.2 ? ['Answers covered few rubric points'] : [],
      actions: [score >= 70 ? 'Review transcript and consider advancing' : 'Review transcript before deciding'],
      skillScores: Object.fromEntries(skills.slice(0, 5).map((s) => [s, answerText.includes(s.toLowerCase()) ? clamp(score + 5, 0, 100) : clamp(score - 10, 0, 100)]))
    };
  }, 'generateInterviewReport');
}
