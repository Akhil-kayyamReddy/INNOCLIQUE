// Seeds demo data that mirrors the original clickable prototype, stored in the
// real schema. Two tenants are created so tenant isolation can be exercised.
// Usage: node scripts/seed.js on an empty local demo database. Only the test target can be reseeded.
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { config } from '../src/config.js';
import { zonedToUtc, todayIn, encrypt, sha256 } from '../src/lib/util.js';
import { refreshJobScoreboard } from '../src/services/scoreboard.js';

/** Deterministic UUID from a readable key, so seed rows have stable ids. */
export const sid = (key) => {
  const h = crypto.createHash('md5').update(`innoclique-seed:${key}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

// Fixed development credentials printed at the end of seeding (dev only).
export const DEV_ATS_KEY = 'ik_dev_northstar_0123456789abcdef';
export const DEV_INVITE_TOKENS = { 'int-1': 'dev-invite-maya-chen', 'int-2': 'dev-invite-aarav', 'int-3': 'dev-invite-rohan' };
export const DEV_WEBHOOK_SECRET = 'whsec_dev_northstar';

const IST = 'Asia/Kolkata';
const at = (dayOffset, time) => zonedToUtc(todayIn(IST, dayOffset), time, IST);

export async function seed({ url = config.migrationDatabaseUrl, log = console.log } = {}) {
  if (config.isProd) throw new Error('Seeding is disabled in production.');
  const target = new URL(url);
  if (!['localhost', '127.0.0.1', '[::1]', 'db'].includes(target.hostname) ||
      !/^\/innoclique(?:_dev|_test)?$/.test(target.pathname) || [...target.searchParams.keys()].some(k => !['sslmode'].includes(k))) {
    throw new Error('Demo seeding requires a local innoclique, innoclique_dev or innoclique_test database.');
  }
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const q = (sql, params) => client.query(sql, params);
  const ins = async (table, row) => {
    const keys = Object.keys(row);
    // JSONB columns are named *_json (plus recommended_actions); TEXT[] columns take JS arrays as-is.
    const isJson = (k) => k.endsWith('_json') || k === 'recommended_actions';
    const vals = keys.map((k) => (isJson(k) && row[k] !== null ? JSON.stringify(row[k]) : row[k]));
    await q(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`, vals);
  };

  try {
    await q('BEGIN');
    if (!config.isTest || target.pathname !== '/innoclique_test') {
      const { rows } = await q("SELECT EXISTS (SELECT 1 FROM organizations UNION ALL SELECT 1 FROM users) AS populated");
      if (rows[0].populated) throw new Error('Refusing to overwrite a populated database. Use a fresh disposable development database.');
    } else {
      const { rows: tables } = await q(`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename <> 'schema_migrations'`);
      await q(`TRUNCATE ${tables.map(t => '"' + t.tablename.replaceAll('"','""') + '"').join(', ')} CASCADE`);
    }

    /* ---------------- platform catalogs ---------------- */
    const voices = [
      ['voice-mira', 'Mira (Indian English · Low Latency)', 'videosdk-tts', 'mira-en-in', 'en-IN', 'Warm, concise, low latency'],
      ['voice-arjun', 'Arjun (Indian English · Formal)', 'videosdk-tts', 'arjun-en-in', 'en-IN', 'Formal panel tone'],
      ['voice-rhea', 'Rhea (Global English · Warm)', 'videosdk-tts', 'rhea-en', 'en-GB', 'Friendly, global accent']
    ];
    for (const [k, name, provider, pv, locale, notes] of voices) {
      await ins('ai_voice_profiles', { id: sid(k), name, provider, provider_voice_id: pv, locale, style_notes: notes, is_platform_default: k === 'voice-mira' });
    }

    await ins('plans', { id: sid('plan-launch'), code: 'launch', name: 'Launch', monthly_price_inr: 75000, included_credits: 500,
      features_json: { ai_voice: true, ai_avatar: true, human_video: true, ats_api: true, max_seats: 15 } });
    await ins('plans', { id: sid('plan-enterprise'), code: 'enterprise', name: 'Enterprise', monthly_price_inr: 200000, included_credits: 1500,
      features_json: { ai_voice: true, ai_avatar: true, human_video: true, ats_api: true, sso: true, max_seats: 200 } });
    await ins('coupons', { id: sid('coupon-launch10'), code: 'LAUNCH10', discount_type: 'percent', discount_value: 10, max_redemptions: 100 });

    const skills = [
      ['node.js', 'Backend', ['node', 'nodejs']], ['typescript', 'Backend', ['ts']], ['javascript', 'Frontend', ['js']],
      ['react', 'Frontend', ['reactjs', 'react.js']], ['next.js', 'Frontend', ['nextjs']], ['aws', 'Cloud', ['amazon web services']],
      ['aws lambda', 'Cloud', ['lambda', 'serverless']], ['dynamodb', 'Cloud', []], ['postgresql', 'Backend', ['postgres', 'psql']],
      ['sql', 'Analytics', []], ['python', 'Analytics', []], ['looker', 'Analytics', []], ['tableau', 'Analytics', []],
      ['funnel analytics', 'Analytics', ['funnel analysis']], ['experimentation', 'Analytics', ['a/b testing', 'ab testing']],
      ['product design', 'Design', []], ['design systems', 'Design', ['design system']], ['ux research', 'Design', ['user research']],
      ['figma', 'Design', []], ['kubernetes', 'Cloud', ['k8s']], ['docker', 'Cloud', []], ['system design', 'Backend', []],
      ['b2b saas', 'Domain', ['enterprise saas', 'saas']], ['bi reporting', 'Analytics', ['business intelligence', 'bi']]
    ];
    for (const [name, category, aliases] of skills) {
      await ins('skills_taxonomy', { id: sid(`skill-${name}`), canonical_name: name, category });
      for (const a of aliases) await ins('skill_aliases', { alias: a, skill_id: sid(`skill-${name}`) });
    }
    await q(`UPDATE skills_taxonomy SET parent_skill_id = $1 WHERE id = $2`, [sid('skill-aws'), sid('skill-aws lambda')]);
    await q(`UPDATE skills_taxonomy SET parent_skill_id = $1 WHERE id = $2`, [sid('skill-aws'), sid('skill-dynamodb')]);

    const standardQs = [
      ['standard', 'easy', ['communication'], 'Walk us through your background and why this role interests you.', 'Clear, relevant narrative tied to the role; specific motivations.'],
      ['behavioral', 'medium', ['ownership'], 'Tell us about a time you disagreed with a stakeholder and how it was resolved.', 'Uses STAR structure, shows empathy, data-backed reasoning and a constructive outcome.'],
      ['system_design', 'hard', ['system design', 'aws'], 'Design a multi-tenant interview scheduling service that prevents double-booking.', 'Discusses tenant isolation, exclusion constraints or locking, idempotency, time zones and notifications.'],
      ['technical', 'medium', ['sql'], 'How would you find duplicate candidate records across email and phone in SQL?', 'Normalisation (case, E.164), GROUP BY / window functions, handling NULLs, merge strategy.']
    ];
    for (const [i, [type, diff, tags, text, sample]] of standardQs.entries()) {
      await ins('question_bank', { id: sid(`qb-std-${i}`), tenant_id: null, scope: 'platform_standard', question_type: type, difficulty: diff,
        skill_tags: tags, question_text: text, sample_answer: sample });
    }

    // Platform default notification templates ({{placeholders}} rendered by services/notify.js).
    const tpl = [
      ['candidate_invite', 'email', 'Your {{interview_mode}} interview for {{job_title}}', 'Hi {{candidate_name}},\n\nYou are invited to a {{interview_mode}} interview for {{job_title}} at {{org_name}} on {{start_local}}.\n\nJoin here: {{join_url}}\nYou will receive a one-time code to verify your email before entering the room.\n\n— {{org_name}} Hiring Team'],
      ['candidate_invite', 'sms', null, '{{org_name}}: {{interview_mode}} interview for {{job_title}} on {{start_local}}. Join: {{join_url}}'],
      ['candidate_invite', 'whatsapp', null, 'Hi {{candidate_name}} 👋 Your {{interview_mode}} interview for *{{job_title}}* is on {{start_local}}. Join: {{join_url}}'],
      ['reminder_1h', 'email', 'Reminder: interview in 1 hour — {{job_title}}', 'Hi {{candidate_name}},\n\nYour {{interview_mode}} interview starts at {{start_local}}. Please join 5 minutes early: {{join_url}}'],
      ['reminder_1h', 'sms', null, 'Reminder: your {{org_name}} interview starts at {{start_local}}. Join: {{join_url}}'],
      ['reminder_1h', 'whatsapp', null, '⏰ Reminder: your interview for *{{job_title}}* starts at {{start_local}}. Join: {{join_url}}'],
      ['scheduling_conflict', 'email', 'Scheduling conflict: {{subject}}', '{{detail}}'],
      ['overdue_feedback', 'email', 'Feedback overdue: {{subject}}', '{{detail}}'],
      ['scorecard_ready', 'email', 'Scorecard ready: {{candidate_name}} · {{job_title}}', '{{detail}}'],
      ['invite_bounced', 'email', 'Invitation bounced: {{candidate_name}}', '{{detail}}'],
      ['invite_bounced', 'sms', null, '{{org_name}}: we could not reach you by email. Your interview link: {{join_url}}'],
      ['otp', 'email', 'Your Senoryx verification code', 'Your one-time code is {{code}}. It expires in 10 minutes. If you did not request it, ignore this email.'],
      ['otp', 'sms', null, 'Senoryx code: {{code}} (expires in 10 min)'],
      ['team_invite', 'email', "You've been invited to {{org_name}} on Senoryx", 'Hi {{name}},\n\n{{inviter}} invited you to join {{org_name}} as {{role}}.\nSign in with this email address at {{login_url}}.']
    ];
    for (const [i, [trigger, channel, subject, body]] of tpl.entries()) {
      await ins('notification_templates', { id: sid(`tpl-${i}`), tenant_id: null, trigger_event: trigger, channel, subject_template: subject, body_template: body });
    }

    /* ---------------- tenants ---------------- */
    const T1 = sid('org-1');
    const T2 = sid('org-2');
    await ins('organizations', { id: T1, name: 'Northstar Tech India', slug: 'northstar', industry: 'Software', billing_email: 'billing@northstar.example', gstin: '27ABCDE1234F1Z5', monthly_quota: 500 });
    await ins('organizations', { id: T2, name: 'Meridian FinServe', slug: 'meridian', industry: 'Financial Services', billing_email: 'billing@meridian.example', monthly_quota: 500 });
    for (const t of [T1, T2]) {
      await ins('tenant_settings', { tenant_id: t, retention_days: 90, default_voice_profile_id: sid('voice-mira') });
      const rules = [
        ['candidate_invite', true, true, true, true], ['reminder_1h', true, true, true, true],
        ['scheduling_conflict', true, false, false, true], ['overdue_feedback', true, false, false, true],
        ['scorecard_ready', true, false, false, true], ['invite_bounced', false, true, false, true]
      ];
      for (const [trigger, email, sms, wa, inApp] of rules) {
        await ins('notification_rules', { tenant_id: t, trigger_event: trigger, email_enabled: email, sms_enabled: sms, whatsapp_enabled: wa, in_app_enabled: inApp });
      }
    }
    const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1, 9);
    await ins('subscriptions', { tenant_id: T1, plan_id: sid('plan-launch'), status: 'active', current_period_start: monthStart,
      current_period_end: new Date(monthStart.getFullYear(), monthStart.getMonth() + 1, 1) });
    await ins('subscriptions', { tenant_id: T2, plan_id: sid('plan-enterprise'), status: 'active', current_period_start: monthStart,
      current_period_end: new Date(monthStart.getFullYear(), monthStart.getMonth() + 1, 1) });
    await ins('credit_ledger', { tenant_id: T1, credit_type: 'general', delta_credits: 500, reason: 'Monthly plan credits (Launch)', reference_type: 'subscription', created_at: monthStart });
    await ins('credit_ledger', { tenant_id: T1, credit_type: 'general', delta_credits: -311, reason: 'Interviews consumed this period (aggregate import)', reference_type: 'usage_import', created_at: monthStart });
    await ins('credit_ledger', { tenant_id: T2, credit_type: 'general', delta_credits: 1500, reason: 'Monthly plan credits (Enterprise)', reference_type: 'subscription', created_at: monthStart });
    await ins('credit_ledger', { tenant_id: T2, credit_type: 'general', delta_credits: -184, reason: 'Interviews consumed this period (aggregate import)', reference_type: 'usage_import', created_at: monthStart });
    await ins('invoices_inr', { tenant_id: T1, invoice_number: 'INV-NS-2026-11', subtotal_inr: 75000, gst_inr: 13500, total_inr: 88500, status: 'paid',
      issued_at: new Date(monthStart.getTime() - 30 * 86400000), paid_at: new Date(monthStart.getTime() - 28 * 86400000) });
    await ins('invoices_inr', { tenant_id: T1, invoice_number: 'INV-NS-2026-12', subtotal_inr: 75000, gst_inr: 13500, total_inr: 88500, status: 'paid', issued_at: monthStart, paid_at: monthStart });

    /* ---------------- users & memberships ---------------- */
    const users = [
      ['u-isha', 'Isha Rao', 'isha.rao@northstar.example', '+919800000001', T1, 'org_admin'],
      ['u-jordan', 'Jordan Lee', 'jordan.lee@northstar.example', '+919800000002', T1, 'recruiter'],
      ['u-priya', 'Priya Shah', 'priya.shah@northstar.example', '+919800000003', T1, 'recruiter'],
      ['u-operator', 'Nila Patel', 'nila.patel@northstar.example', null, T1, 'ai_operator'],
      ['u-avery', 'Avery Brooks', 'avery.brooks@northstar.example', '+919800000004', T1, 'internal_interviewer'],
      ['u-alex', 'Alex Morgan', 'alex.morgan@experts.example', '+919800000005', T1, 'external_expert'],
      ['u-morgan', 'Morgan Hale', 'morgan.hale@innoclique.example', null, null, null],
      ['u-sam', 'Sam Iyer', 'sam.iyer@meridian.example', '+919800000006', T2, 'org_admin']
    ];
    for (const [k, name, email, phone, tenant, role] of users) {
      await ins('users', { id: sid(k), email, full_name: name, phone_e164: phone, is_platform_admin: k === 'u-morgan', last_login_at: new Date() });
      if (tenant) {
        await ins('organization_memberships', { tenant_id: tenant, user_id: sid(k), role, status: 'active', accepted_at: monthStart,
          invited_by: k === 'u-isha' || k === 'u-sam' ? null : sid('u-isha') });
      }
    }
    const U = (k) => sid(k);

    /* ---------------- jobs, rounds, questions ---------------- */
    const jobs = [
      { k: 'job-1', title: 'Senior Full-Stack Engineer', department: 'Engineering', specialty: 'Full-Stack', benchmark: 75, positions: 2,
        rounds: [['ai_voice', 'AI Screening', 30, null], ['human_video', 'Human 1:1 Technical', 60, 'internal']],
        jd: 'Build multi-tenant AWS Serverless APIs and React frontends with strong focus on performance, security, and clean architecture.',
        skills: ['node.js', 'typescript', 'aws lambda', 'react', 'postgresql'], nice: ['dynamodb', 'system design'],
        qs: [
          ['How would you isolate tenant data in an AWS Serverless REST API?', 'Use Cognito tenant claims in Lambda authorizers, partition keys prefixed by tenantId, and S3 bucket policies with tenant prefixes.', 'system_design'],
          ['Walk through a latency bottleneck you diagnosed in production.', 'Look for structured tracing (CloudWatch/X-Ray), root-cause isolation, and measurable before/after metrics.', 'technical']
        ] },
      { k: 'job-2', title: 'Product Designer', department: 'Design', specialty: 'Product Design', benchmark: 78, positions: 1,
        rounds: [['ai_avatar', 'AI Avatar Screening', 30, null], ['human_video', 'Human 1:1 Design Review', 60, 'internal']],
        jd: 'Design simple, accessible enterprise hiring workflows, interview rooms, and recruiter reporting dashboards.',
        skills: ['product design', 'design systems', 'ux research', 'figma'], nice: ['b2b saas'],
        qs: [
          ['Tell us about a complex enterprise workflow you simplified.', 'Strong answers quantify reduced clicks/errors and explain trade-offs made with engineering.', 'behavioral'],
          ['How do you design consent and trust signals for AI-assisted tools?', 'Clear pre-action disclosure, explicit opt-in, and transparent human-in-the-loop review.', 'technical']
        ] },
      { k: 'job-3', title: 'Data Analyst', department: 'Analytics', specialty: 'Analytics', benchmark: 70, positions: 2,
        rounds: [['ai_voice', 'AI Voice Screening', 30, null]],
        jd: 'Analyze hiring conversion funnels, interview duration metrics, and SLA compliance across customer organizations.',
        skills: ['sql', 'python', 'looker', 'funnel analytics'], nice: ['experimentation'],
        qs: [
          ['How do you validate data quality before building an executive funnel report?', 'Check deduplication keys, timezone alignment, null handling, and reconciliation against source events.', 'technical']
        ] }
    ];
    for (const j of jobs) {
      await ins('jobs', { id: sid(j.k), tenant_id: T1, title: j.title, department: j.department, specialty: j.specialty, location: 'Bengaluru',
        work_mode: 'hybrid', positions_target: j.positions, benchmark_score: j.benchmark, jd_raw_text: j.jd, must_have_skills: j.skills,
        nice_to_have_skills: j.nice, jd_parsed_json: { skills: j.skills }, status: 'open', hiring_manager_id: U('u-isha'), created_by: U('u-jordan'),
        created_at: at(0, j.k === 'job-2' ? '09:30' : j.k === 'job-1' ? '09:50' : '09:00') });
      await ins('job_scoreboard_configs', { job_id: sid(j.k), tenant_id: T1, min_pass_score: j.benchmark });
      for (const [i, [mode, title, dur, pool]] of j.rounds.entries()) {
        await ins('job_rounds', { id: sid(`${j.k}-r${i + 1}`), tenant_id: T1, job_id: sid(j.k), round_order: i + 1, title, interview_mode: mode,
          interviewer_pool: pool, duration_minutes: dur, kit_status: j.k === 'job-2' && i === 0 ? 'in_review' : 'approved' });
      }
      for (const [i, [text, sample, type]] of j.qs.entries()) {
        await ins('job_round_questions', { tenant_id: T1, job_id: sid(j.k), round_id: sid(`${j.k}-r1`), question_order: i + 1, question_type: type,
          source_origin: 'ai_generated', question_text: text, sample_answer: sample });
      }
      for (const s of j.skills) {
        await ins('entity_skill_links', { tenant_id: T1, entity_type: 'job', entity_id: sid(j.k), skill_id: sid(`skill-${s}`), requirement_level: 'must_have' });
      }
    }
    await ins('job_labels', { id: sid('label-urgent'), tenant_id: T1, label_name: 'Urgent', color_hex: '#DC2626' });
    await ins('job_labels', { id: sid('label-remote'), tenant_id: T1, label_name: 'Remote-friendly', color_hex: '#0891B2' });
    for (const [label, job] of [['label-urgent', 'job-1'], ['label-remote', 'job-1'], ['label-remote', 'job-3']]) {
      await ins('job_label_links', { tenant_id: T1, job_id: sid(job), label_id: sid(label) });
    }
    await ins('question_bank', { id: sid('qb-ns-1'), tenant_id: T1, scope: 'tenant_custom', question_type: 'technical', difficulty: 'medium',
      skill_tags: ['aws lambda', 'node.js'], question_text: 'How do you keep cold starts low for latency-sensitive Lambda APIs?',
      sample_answer: 'Provisioned concurrency, smaller bundles, lazy init, keep-alive connections, and measuring p95/p99.', created_by: U('u-jordan') });

    /* ---------------- candidates & applications ---------------- */
    const cands = [
      ['cand-1', 'Maya Chen', 'maya.chen@example.in', '+919811100001', 'job-2', 'interview', 91, '6 yrs Product Design · Enterprise SaaS & Design Systems · Bengaluru', 6, 'Bengaluru'],
      ['cand-2', 'Aarav Kulkarni', 'aarav.k@example.in', '+919811141209', 'job-1', 'interview', 88, '7 yrs Node.js, TypeScript, AWS Lambda, DynamoDB · Hyderabad', 7, 'Hyderabad'],
      ['cand-3', 'Anika Shah', 'anika.shah@example.in', '+919811100003', 'job-3', 'reviewed', 84, '4 yrs SQL, Python, Looker, Funnel Analytics · Pune', 4, 'Pune'],
      ['cand-4', 'Rohan Verma', 'rohan.v@example.in', '+919711188214', 'job-1', 'interview', 86, '5 yrs React, Next.js, AWS Serverless · Mumbai', 5, 'Mumbai'],
      ['cand-5', 'Priya Nair', 'priya.nair@example.in', null, 'job-2', 'shortlisted', 82, '5 yrs UX Research & B2B Workflows · Chennai', 5, 'Chennai'],
      ['cand-6', 'Kabir Mehta', 'kabir.m@example.in', null, 'job-3', 'applied', 76, '3 yrs BI Reporting & Experimentation · Delhi NCR', 3, 'Delhi NCR']
    ];
    for (const [n, [k, name, email, phone, job, stage, match, resume, yrs, loc]] of cands.entries()) {
      // Staggered so the list shows them in prototype order (newest first).
      await ins('candidates', { id: sid(k), tenant_id: T1, full_name: name, email, phone_e164: phone, ats_source: 'manual', current_location: loc, created_at: at(0, `09:${String(35 - n).padStart(2, '0')}`),
        total_experience_yrs: yrs, resume_summary: resume, parsed_profile_json: { summary: resume }, created_by: U('u-jordan'), otp_verified: k === 'cand-3' });
      await ins('applications', { id: sid(`app-${k}`), tenant_id: T1, job_id: sid(job), candidate_id: sid(k), stage, ai_match_score: match,
        ai_match_rationale: `Skill overlap between resume and ${job === 'job-1' ? 'Full-Stack' : job === 'job-2' ? 'Product Design' : 'Analytics'} requirements.`,
        source: 'manual', acquisition_source: ['referral','job_board','referral','outreach','careers_site','job_board'][n],
        current_round_id: sid(`${job}-r1`) });
    }
    // A likely duplicate for the merge demo: Priya applied again through a CSV import with a +tag address.
    await ins('candidates', { id: sid('cand-7'), tenant_id: T1, full_name: 'Priya Nair', email: 'priya.nair+jobs@example.in', phone_e164: '+919840012345',
      ats_source: 'csv_import', current_location: 'Chennai', created_at: at(0, '09:29'), total_experience_yrs: 5,
      resume_summary: 'UX Research, usability testing & service design · Chennai', parsed_profile_json: { summary: 'UX Research' }, created_by: U('u-jordan') });
    await ins('applications', { id: sid('app-cand-7'), tenant_id: T1, job_id: sid('job-2'), candidate_id: sid('cand-7'), stage: 'applied', ai_match_score: 79,
      ai_match_rationale: 'Skill overlap between resume and Product Design requirements.', source: 'csv_import', current_round_id: sid('job-2-r1') });

    /* ---------------- interviews ---------------- */
    const ivs = [
      ['int-1', 'cand-1', 'job-2', 'job-2-r2', 'human_video', 0, '11:00', 60, 'u-avery', 'scheduled'],
      ['int-2', 'cand-2', 'job-1', 'job-1-r1', 'ai_voice', 0, '14:30', 30, null, 'scheduled'],
      ['int-3', 'cand-4', 'job-1', 'job-1-r1', 'ai_avatar', 1, '10:30', 30, null, 'scheduled'], // AI Avatar as in the prototype
      ['int-4', 'cand-3', 'job-3', 'job-3-r1', 'ai_voice', -1, '16:00', 30, null, 'completed']
    ];
    for (const [k, cand, job, round, mode, day, time, dur, interviewer, status] of ivs) {
      const start = at(day, time);
      const end = new Date(start.getTime() + dur * 60000);
      await ins('interviews', { id: sid(k), tenant_id: T1, application_id: sid(`app-${cand}`), job_id: sid(job), round_id: sid(round), candidate_id: sid(cand),
        interviewer_user_id: interviewer ? U(interviewer) : null, interview_mode: mode, provider_room_id: `local-${k}`,
        scheduled_start_at: start, scheduled_end_at: end, completion_deadline_at: mode === 'human_video' ? null : new Date(end.getTime() + 2 * 86400000),
        status, created_by: U('u-jordan'),
        actual_started_at: status === 'completed' ? start : null, actual_ended_at: status === 'completed' ? new Date(start.getTime() + 24 * 60000) : null,
        duration_seconds: status === 'completed' ? 24 * 60 : null, ended_by_role: status === 'completed' ? 'ai_agent' : null });
      await ins('interview_participants', { id: sid(`${k}-p-cand`), tenant_id: T1, interview_id: sid(k), participant_type: 'candidate', candidate_id: sid(cand),
        room_role: 'candidate', can_end_for_all: false, ...(() => { const tok = DEV_INVITE_TOKENS[k] || crypto.randomBytes(24).toString('base64url'); return { invite_token_hash: sha256(tok), invite_token_enc: encrypt(tok) }; })(),
        joined_at: status === 'completed' ? start : null, left_at: status === 'completed' ? end : null });
      if (interviewer) {
        await ins('interview_participants', { id: sid(`${k}-p-host`), tenant_id: T1, interview_id: sid(k), participant_type: 'interviewer', user_id: U(interviewer),
          room_role: 'host', can_end_for_all: true });
        // Left pending so Avery's Assigned Interviews shows Accept / Decline.
        await ins('interview_assignments', { tenant_id: T1, interview_id: sid(k), interviewer_user_id: U(interviewer), status: 'pending' });
      } else {
        await ins('interview_participants', { id: sid(`${k}-p-ai`), tenant_id: T1, interview_id: sid(k), participant_type: 'ai_agent', room_role: 'ai_agent', can_end_for_all: true });
      }
    }

    // Completed AI screening for Anika Shah: transcript, anti-spoof, AI report, scorecard.
    const I4 = sid('int-4');
    await ins('consent_records', { tenant_id: T1, subject_type: 'candidate', subject_id: sid('cand-3'), interview_id: I4, consent_type: 'recording_transcription', policy_version: '2026-01', granted: true, recorded_at: at(-1, '15:58') });
    await ins('consent_records', { tenant_id: T1, subject_type: 'candidate', subject_id: sid('cand-3'), interview_id: I4, consent_type: 'ai_face_anti_spoof', policy_version: '2026-01', granted: true, recorded_at: at(-1, '15:58') });
    await ins('consent_records', { tenant_id: T1, subject_type: 'candidate', subject_id: sid('cand-3'), interview_id: I4, consent_type: 'data_processing_dpdp', policy_version: '2026-01', granted: true, recorded_at: at(-1, '15:58') });
    await ins('interview_device_checks', { tenant_id: T1, interview_id: I4, participant_id: sid('int-4-p-cand'), camera_ok: true, microphone_ok: true, latency_ms: 28, browser_info: 'Chrome 131 / macOS' });
    await ins('anti_spoof_events', { tenant_id: T1, interview_id: I4, candidate_id: sid('cand-3'), provider: 'videosdk', liveness_score: 98, face_match_score: 96, is_spoof_detected: false, captured_at: at(-1, '16:01') });
    const seg = [
      ['ai_agent', 'Senoryx AI Voice', 'How do you validate funnel data before sharing with leadership?'],
      ['candidate', 'Anika Shah', 'I start by reconciling unique candidate IDs against raw event timestamps and checking timezone normalization across regions.'],
      ['ai_agent', 'Senoryx AI Voice', 'How would you alert on a sudden drop in interview completion rate?'],
      ['candidate', 'Anika Shah', 'I would compare against a rolling baseline per tenant and alert when it falls beyond two standard deviations, with a runbook link.']
    ];
    for (const [i, [role, name, text]] of seg.entries()) {
      await ins('interview_transcript_segments', { tenant_id: T1, interview_id: I4, sequence_no: i + 1, speaker_role: role, speaker_name: name,
        start_ms: i * 45000, end_ms: i * 45000 + 30000, transcript_text: text, confidence: 0.94 });
    }
    await ins('ai_interview_reports', { tenant_id: T1, interview_id: I4, model_name: 'seed-data', overall_ai_score: 86,
      skill_scores_json: { sql: 88, 'funnel analytics': 90, python: 78, communication: 85 },
      performance_json: { talk_ratio: 0.62, avg_answer_seconds: 41 },
      summary_text: 'Clear SQL/funnel decomposition and strong examples of reconciling source-of-truth metrics.',
      strengths_json: ['Reconciles metrics against source events', 'Timezone-aware analysis'],
      weaknesses_json: ['Limited depth on automated anomaly alerting'], recommended_actions: ['Advance to hiring manager review'],
      anti_spoof_summary: 'Verified (98% liveness · No flags)', generated_at: at(-1, '16:30') });
    await ins('scorecards', { id: sid('rep-1'), tenant_id: T1, interview_id: I4, application_id: sid('app-cand-3'), job_id: sid('job-3'), candidate_id: sid('cand-3'),
      reviewer_user_id: U('u-jordan'), overall_score: 86, recommendation: 'advance',
      strengths: 'Clear SQL/funnel decomposition and strong examples of reconciling source-of-truth metrics.',
      areas_to_develop: 'Could go deeper on automated anomaly alerting in cloud pipelines.', copilot_assisted: true,
      human_reviewed_by: U('u-jordan'), human_reviewed_at: at(-1, '17:00'), submitted_at: at(-1, '17:00') });
    await ins('candidate_room_feedback', { tenant_id: T1, interview_id: I4, candidate_id: sid('cand-3'), experience_rating: 5, audio_video_rating: 5, comments: 'Smooth experience.' });
    await ins('credit_ledger', { tenant_id: T1, credit_type: 'ai_voice', delta_credits: -1, reason: 'AI Voice interview completed', reference_type: 'interview', reference_id: I4, created_at: at(-1, '16:30') });

    /* ---------------- work queue ---------------- */
    const tasks = [
      ['tsk-1', 'recruiter', 'scheduling_conflict', 'Resolve scheduling conflict', 'Maya Chen · Product Designer (11:00 IST)', 'job-2', 'cand-1', 'int-1', 0, null,
        [['created', null, 'Flagged automatically by calendar check']]],
      ['tsk-2', 'recruiter', 'failed_invitation', 'Retry failed candidate invite', 'Rohan Verma · Senior Full-Stack Engineer', 'job-1', 'cand-4', 'int-3', 0, 'u-jordan',
        [['created', null, 'Email delivery bounced'], ['claimed', 'u-jordan', 'Claimed by Jordan Lee']]],
      ['tsk-3', 'interviewer', 'overdue_feedback', 'Complete interviewer scorecard', 'Aarav Kulkarni · Technical Round', 'job-1', 'cand-2', 'int-2', 1, 'u-avery',
        [['created', null, 'Assigned to Avery Brooks'], ['claimed', 'u-avery', 'Claimed by Avery Brooks']]]
    ];
    for (const [k, team, cat, title, detail, job, cand, iv, due, owner, events] of tasks) {
      await ins('work_queue_tasks', { id: sid(k), tenant_id: T1, queue_team: team, category: cat, title, detail, job_id: sid(job), candidate_id: sid(cand),
        interview_id: sid(iv), status: owner ? 'claimed' : 'open', claimed_by_user_id: owner ? U(owner) : null, claimed_at: owner ? at(0, '10:42') : null,
        due_at: at(due, '18:00'), created_at: at(0, '10:00') });
      for (const [i, [type, actor, note]] of events.entries()) {
        await ins('work_queue_events', { tenant_id: T1, task_id: sid(k), event_type: type, actor_user_id: actor ? U(actor) : null, note, created_at: at(0, `10:${10 + i * 20}`) });
      }
    }

    // Product Designer's screening questions are with Avery for review (question kit review demo).
    await ins('work_queue_tasks', { id: sid('tsk-4'), tenant_id: T1, queue_team: 'interviewer', category: 'question_review', title: 'Review interview questions',
      detail: 'Product Designer · AI Avatar Screening · 2 questions', job_id: sid('job-2'), status: 'claimed', claimed_by_user_id: U('u-avery'), claimed_at: at(0, '10:05'),
      due_at: at(2, '18:00'), created_at: at(0, '10:05') });
    await ins('work_queue_events', { tenant_id: T1, task_id: sid('tsk-4'), event_type: 'created', note: 'Requested by Jordan Lee: Are these right for a senior designer?', created_at: at(0, '10:05') });
    await ins('job_kit_reviews', { id: sid('kit-1'), tenant_id: T1, job_id: sid('job-2'), round_id: sid('job-2-r1'), task_id: sid('tsk-4'), requested_by: U('u-jordan'),
      request_note: 'Are these right for a senior designer?', requested_at: at(0, '10:05') });

    /* ---------------- availability, calendar, expert ---------------- */
    for (const [i, [day, s, e]] of [[1, '10:00', '13:00'], [3, '14:00', '17:00'], [5, '11:00', '13:00']].entries()) {
      await ins('availability_windows', { id: sid(`av-avery-${i}`), tenant_id: T1, user_id: U('u-avery'), day_of_week: day, start_time: s, end_time: e });
    }
    for (const [i, [day, s, e]] of [[2, '18:00', '21:00'], [6, '10:00', '13:00']].entries()) {
      await ins('availability_windows', { id: sid(`av-alex-${i}`), tenant_id: null, user_id: U('u-alex'), day_of_week: day, start_time: s, end_time: e });
    }
    await ins('calendar_connections', { tenant_id: T1, user_id: U('u-avery'), provider: 'google', external_account_id: 'avery.brooks@northstar.example',
      primary_calendar_id: 'primary', encrypted_access_token: 'revoked', status: 'disconnected' });
    await ins('expert_profiles', { id: sid('exp-alex'), user_id: U('u-alex'), headline: 'Staff Engineer · Distributed Systems', years_experience: 11,
      primary_skills: ['system design', 'aws', 'node.js'], onboarding_step: 3, approval_status: 'in_review', payout_rate_inr: 2400,
      bank_account_encrypted: encrypt('XXXXXX4821'), ifsc_code: 'HDFC0001234', pan_encrypted: encrypt('ABCDE1234F') });
    await ins('expert_kyc_documents', { expert_id: sid('exp-alex'), doc_type: 'pan', s3_bucket: 'local', s3_key: 'seed/kyc/alex-pan.pdf', verification_status: 'verified', reviewed_by: U('u-morgan'), reviewed_at: monthStart });
    const payouts = [
      ['INV-2048', 'Senior Full-Stack Panel', 'paid', -2], ['INV-2047', 'Backend Panel', 'paid', -3], ['INV-2046', 'System Design Panel', 'paid', -4],
      ['INV-2045', 'Platform Panel', 'paid', -5], ['INV-2044', 'API Design Panel', 'paid', -6], ['INV-2043', 'Cloud Panel', 'paid', -6],
      ['INV-2042', 'Product Design Review', 'processing', -1], ['INV-2041', 'Senior Full-Stack Panel', 'processing', 0]
    ];
    for (const [inv, description, status, day] of payouts) {
      const when = new Date(Math.max(at(day, '12:00').getTime(), monthStart.getTime() + 3600000));
      await ins('expert_payouts', { expert_id: sid('exp-alex'), invoice_number: inv, description, amount_inr: 2400, tds_inr: 240, net_payable_inr: 2160, status,
        paid_at: status === 'paid' ? when : null, created_at: when });
    }

    /* ---------------- alerts, comms, ATS ---------------- */
    const alerts = [
      ['critical', 'Scheduling conflict flagged', 'Maya Chen · Product Designer (11:00 IST) overlaps with panel calendar.', 'interview', 'int-1', '10:50'],
      ['info', 'Candidate Email OTP & DPDP Consent verified', 'Anika Shah completed AI Voice screening with 98% anti-spoof liveness.', 'interview', 'int-4', '10:35'],
      ['warning', 'Invitation delivery bounced — SMS fallback queued', 'Rohan Verma email bounced; Twilio SMS & WhatsApp retry ready in Work Queue.', 'candidate', 'cand-4', '10:12']
    ];
    for (const [sev, title, detail, et, ek, time] of alerts) {
      await ins('alerts', { tenant_id: T1, severity: sev, title, detail, entity_type: et, entity_id: sid(ek), created_at: at(0, time) });
    }
    const deliveries = [
      ['candidate_invite', 'email', 'aws_ses', 'maya.chen@example.in', 'cand-1', 'Human 1:1 Video Invite + Calendar Link', 'delivered', '09:30'],
      ['reminder_1h', 'whatsapp', 'twilio', '+919811141209', 'cand-2', 'AI Voice Screening 1-Hour Reminder', 'delivered', '10:00'],
      ['candidate_invite', 'email', 'aws_ses', 'rohan.v@example.in', 'cand-4', 'AI Avatar Interview Link', 'bounced', '10:10'],
      ['invite_bounced', 'sms', 'twilio', '+919711188214', 'cand-4', 'OTP & AI Avatar Interview Link', 'delivered', '10:15']
    ];
    for (const [trigger, ch, provider, to, ck, subject, status, time] of deliveries) {
      await ins('notification_deliveries', { tenant_id: T1, trigger_event: trigger, channel: ch, provider, recipient_address: to, entity_type: 'candidate',
        entity_id: sid(ck), subject, body: subject, status, sent_at: at(0, time), delivered_at: status === 'delivered' ? at(0, time) : null,
        error_detail: status === 'bounced' ? 'Hard bounce: mailbox does not exist' : null, created_at: at(0, time) });
    }
    /* ---------------- background jobs: two that gave up, one waiting to retry ---------------- */
    // The reminder's mail relay timed out five times; replaying it from the console sends it (dev outbox).
    await ins('notification_deliveries', { id: sid('dlv-failed'), tenant_id: T1, trigger_event: 'reminder_1h', channel: 'email', provider: 'dev_outbox',
      recipient_address: 'aarav.k@example.in', entity_type: 'candidate', entity_id: sid('cand-2'), subject: 'AI Voice Screening 1-Hour Reminder',
      body: 'Your AI Voice screening starts in 1 hour.', status: 'failed', error_detail: 'connect ETIMEDOUT 52.95.4.10:587', created_at: at(0, '08:30') });
    const timeout = 'Error: connect ETIMEDOUT 52.95.4.10:587\n    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1611:16)';
    const deadlock = 'error: deadlock detected\n    at Parser.parseErrorMessage (node_modules/pg-protocol/dist/parser.js:285:98)\n    at refreshJobScoreboard (src/services/scoreboard.js:41:3)';
    const failedJobs = [
      ['bgj-1', 'send_notification', { deliveryId: sid('dlv-failed') }, 'dead_letter', 5, timeout, '08:30', '09:02'],
      ['bgj-2', 'refresh_job_scoreboard', { jobId: sid('job-3') }, 'dead_letter', 5, deadlock, '09:05', '09:40']
    ];
    for (const [k, type, payload, status, attempts, err, created, failed] of failedJobs) {
      await ins('background_jobs', { id: sid(k), tenant_id: T1, job_type: type, payload_json: payload, status, attempts, max_attempts: 5,
        last_error: err, created_at: at(0, created), run_after: at(0, failed) });
      await ins('job_dead_letters', { original_job_id: sid(k), tenant_id: T1, job_type: type, payload_json: payload, error_stack: err, failed_at: at(0, failed) });
    }
    await ins('background_jobs', { id: sid('bgj-3'), tenant_id: T1, job_type: 'refresh_job_scoreboard', payload_json: { jobId: sid('job-1') }, status: 'retrying',
      attempts: 2, max_attempts: 5, last_error: 'error: canceling statement due to lock timeout', run_after: new Date(Date.now() + 15 * 60_000) });
    for (let n = 0; n < 4; n += 1) {
      await ins('background_jobs', { tenant_id: T1, job_type: n % 2 ? 'refresh_job_scoreboard' : 'send_notification', payload_json: {}, status: 'completed', attempts: 1,
        created_at: new Date(Date.now() - (n + 1) * 3600_000), completed_at: new Date(Date.now() - (n + 1) * 3600_000 + 2000) });
    }

    await ins('ats_api_keys', { tenant_id: T1, name: 'Development key', key_prefix: DEV_ATS_KEY.slice(0, 12), key_hash: sha256(DEV_ATS_KEY), created_by: U('u-isha'),
      scopes: ['candidates:write', 'interviews:write', 'interviews:read', 'reports:read'] });
    await ins('ats_webhooks', { tenant_id: T1, target_url: `${config.baseUrl}/api/dev/webhook-sink`, signing_secret_enc: encrypt(DEV_WEBHOOK_SECRET),
      subscribed_events: ['interview.scheduled', 'interview.completed', 'scorecard.submitted'] });

    /* ---------------- AI usage telemetry ---------------- */
    const usage = [['videosdk_room', 'VideoSDK', 'participant_minute', 1840, 3680], ['ai_voice', 'VideoSDK AI Agent', 'session_minute', 620, 4960],
      ['transcription', 'VideoSDK', 'session_minute', 980, 1470], ['anti_spoof', 'VideoSDK', 'api_call', 212, 636],
      ['llm_inference', 'Anthropic', 'input_token', 1250000, 312.5], ['llm_inference', 'Anthropic', 'output_token', 210000, 262.5]];
    for (const [cat, prov, unit, qty, cost] of usage) {
      await ins('ai_provider_usage_logs', { tenant_id: T1, service_category: cat, provider_name: prov, usage_unit: unit, quantity: qty, estimated_cost_inr: cost, recorded_at: at(-2, '12:00') });
    }

    /* ---------------- activity history (audit) ---------------- */
    const audit = [
      ['09:15', 'u-isha', 'Isha Rao', 'Organization Admin', 'compliance', T1, 'updated', 'Enabled mandatory DPDP consent & AI anti-spoof verification for all candidate rooms', {}],
      ['09:30', 'u-jordan', 'Jordan Lee', 'Recruiter', 'job', sid('job-2'), 'created', 'Created Product Designer role and attached AI Avatar + Human 1:1 rounds', { job_id: sid('job-2') }],
      ['09:35', 'u-jordan', 'Jordan Lee', 'Recruiter', 'candidate', sid('cand-1'), 'created', 'Added Maya Chen (91% AI match) to Product Designer and sent VideoSDK invite via Email (AWS SES)', { candidate_id: sid('cand-1'), job_id: sid('job-2') }],
      ['09:50', 'u-jordan', 'Jordan Lee', 'Recruiter', 'job', sid('job-1'), 'created', 'Created Senior Full-Stack Engineer role and generated 2 AI questions with sample answers', { job_id: sid('job-1') }],
      ['10:05', 'u-jordan', 'Jordan Lee', 'Recruiter', 'interview', sid('int-2'), 'scheduled', 'Scheduled AI Voice screening for Aarav Kulkarni (14:30 IST) and sent WhatsApp reminder', { candidate_id: sid('cand-2'), job_id: sid('job-1') }],
      ['10:15', null, 'System · Comms', 'Automation', 'comms', sid('cand-4'), 'sent', 'Sent SMS (Twilio) interview invite & OTP link to Rohan Verma', { candidate_id: sid('cand-4') }],
      ['10:35', null, 'Anika Shah', 'Candidate', 'report', sid('rep-1'), 'consent_verified', 'Completed AI Voice screening · Email OTP & DPDP consent verified · AI Anti-Spoof 98%', { candidate_id: sid('cand-3'), job_id: sid('job-3'), interview_id: I4 }],
      ['10:42', 'u-jordan', 'Jordan Lee', 'Recruiter', 'work_queue', sid('tsk-2'), 'claimed', 'Claimed task: Retry failed candidate invite (Rohan Verma)', { candidate_id: sid('cand-4') }],
      ['10:55', 'u-avery', 'Avery Brooks', 'Internal Interviewer', 'availability', sid('av-avery-0'), 'updated', 'Confirmed weekly availability slots (Mon/Wed/Fri IST)', {}]
    ];
    for (const [time, actorKey, actorName, actorRole, et, eid, action, summary, refs] of audit) {
      await ins('entity_audit_logs', { tenant_id: T1, entity_type: et, entity_id: eid, action, summary_text: summary, actor_user_id: actorKey ? U(actorKey) : null,
        actor_name: actorName, actor_role: actorRole, source: actorKey ? 'ui' : 'system', after_json: refs, created_at: at(0, time) });
    }

    /* ---------------- second tenant (isolation) ---------------- */
    await ins('jobs', { id: sid('m-job-1'), tenant_id: T2, title: 'Risk Analyst', department: 'Risk', jd_raw_text: 'Model credit risk and build early-warning dashboards.',
      must_have_skills: ['sql', 'python'], status: 'open', created_by: U('u-sam') });
    await ins('job_scoreboard_configs', { job_id: sid('m-job-1'), tenant_id: T2 });
    await ins('job_rounds', { id: sid('m-job-1-r1'), tenant_id: T2, job_id: sid('m-job-1'), round_order: 1, title: 'AI Voice Screening', interview_mode: 'ai_voice', duration_minutes: 30 });
    await ins('candidates', { id: sid('m-cand-1'), tenant_id: T2, full_name: 'Leela Fernandes', email: 'leela.f@example.in', resume_summary: '5 yrs credit risk modelling · Goa' });
    await ins('applications', { id: sid('m-app-1'), tenant_id: T2, job_id: sid('m-job-1'), candidate_id: sid('m-cand-1'), stage: 'applied', ai_match_score: 81 });
    await ins('entity_audit_logs', { tenant_id: T2, entity_type: 'job', entity_id: sid('m-job-1'), action: 'created', summary_text: 'Created Risk Analyst role',
      actor_user_id: U('u-sam'), actor_name: 'Sam Iyer', actor_role: 'Organization Admin', after_json: { job_id: sid('m-job-1') } });

    // Materialise leaderboards.
    const db = { query: q, one: async (s, p) => (await q(s, p)).rows[0] || null, many: async (s, p) => (await q(s, p)).rows };
    for (const j of ['job-1', 'job-2', 'job-3']) await refreshJobScoreboard(db, T1, sid(j));
    await refreshJobScoreboard(db, T2, sid('m-job-1'));

    await q('COMMIT');
    log('Seed complete.');
    log(`  Tenants: Northstar Tech India (${T1}), Meridian FinServe (${T2})`);
    log('  Staff logins (email OTP; in dev the code is shown on screen):');
    for (const [, name, email, , , role] of users) log(`    ${name.padEnd(14)} ${email.padEnd(34)} ${role || 'platform_admin'}`);
    log(`  Candidate invite link (Maya Chen): ${config.baseUrl}/join/${DEV_INVITE_TOKENS['int-1']}`);
    log(`  ATS API key (Northstar, dev): ${DEV_ATS_KEY}`);
  } catch (e) {
    await q('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  seed().catch((e) => { console.error(e); process.exit(1); });
}
