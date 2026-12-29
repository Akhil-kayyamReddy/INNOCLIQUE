# Senoryx — AI-enabled interview platform

Senoryx is a multi-tenant interview platform built from the Innoclique prototype.
See [Senoryx branding](docs/senoryx-branding.md) for asset sources, template
migration details and browser checks.

The application includes

- a **Node.js API** (Express 5) on the supplied **PostgreSQL 16** schema, with
  row-level security enforced for every request;
- a **web app** with seven role-specific workspaces in the Senoryx theme;
- a [public interviews page](docs/public-site.md) at `/interviews/` with plan publishing, an ROI calculator, hiring guides and a demo booking inbox for platform administrators;
- a **background worker** (notifications, AI reports, scoreboards, signed ATS
  webhooks, DPDP retention);
- **integrations** with Claude, VideoSDK, Amazon SES, Twilio, S3 and Google
  Calendar. Each one has a local fallback, so the app runs end to end with no
  API keys at all.

For the candidate and administrator privacy workflow, see [retention and erasure](docs/candidate-privacy.md).
Apply migration 020 before starting the web server and worker.

See the [Statement of Work progress review](docs/sow-progress.md) for remaining work and acceptance checks.

The supplied schema is `db/migrations/001_initial_schema.sql`, kept byte-for-byte
as supplied. Later changes live in numbered migrations
(see [Database](#database)).

For public expert applications, apply migration 016 and open `/#/apply-expert` while signed out.
See [Expert registration and review](docs/expert-registration.md) for the local walkthrough, access rules and production settings.

---

## Quick start

You need **Node.js 20+** (22 recommended) and **PostgreSQL 16** with the
`pgvector` extension, or Docker.

### Option A — Docker Compose

```bash
docker compose up -d --build --wait db
docker compose run --rm --build migrate
docker compose run --rm migrate node scripts/seed.js   # optional, empty demo database only
docker compose up -d --build
```

Open http://localhost:3000. Compose starts Postgres with pgvector, runs the
migrations once, then starts the web app and a separate worker.

If Docker says port 5432 is not available (a local PostgreSQL is running, or
Windows has reserved the port), publish the database on another port. The app
itself is unaffected; only tools on your machine use this port.

```powershell
$env:DB_PORT = "55432"      # PowerShell; on macOS/Linux: export DB_PORT=55432
docker compose up --build
```

### Option B — local PostgreSQL

```bash
npm install
sudo -u postgres bash scripts/setup-local-db.sh   # roles, databases, extensions (once)
cp .env.example .env                               # optional: add API keys
npm run db:reset                                   # migrate + seed demo data
npm start                                          # http://localhost:3000
```

### Windows development with Docker PostgreSQL and local Node.js

From a fresh checkout with Docker Desktop running, use PowerShell. These
commands use a separate Compose project and loopback port for development.
Only run the seed on a disposable database. It erases existing application data.

```powershell
$env:DB_PORT = '55432'
docker compose -p innoclique_dev up -d --wait db
$env:DATABASE_URL = 'postgres://innoclique_app:app_dev_pw@127.0.0.1:55432/innoclique'
$env:MIGRATION_DATABASE_URL = 'postgres://innoclique_owner:owner_dev_pw@127.0.0.1:55432/innoclique'
$env:TEST_DATABASE_URL = "${env:DATABASE_URL}_test"
$env:TEST_MIGRATION_DATABASE_URL = "${env:MIGRATION_DATABASE_URL}_test"
npm.cmd ci
npm.cmd run db:migrate
npm.cmd run db:seed
npm.cmd test
npm.cmd start
```

The variables apply to this PowerShell session. Open http://localhost:3000.
To stop, press Ctrl+C and run `docker compose -p innoclique_dev stop db`.

`setup-local-db.sh` creates two databases:

- `innoclique`, used by the app;
- `innoclique_test`, used by the tests.

It also creates two roles:

- `innoclique_owner` owns the schema and runs migrations.
- `innoclique_app` is the role the API connects as. It is `NOBYPASSRLS`.

In development, background jobs run inside the web process. In production,
run `npm run worker` as its own process; see the
[Production checklist](#production-checklist).

### Signing in (development)

The sign-in page shows a **one-click "sign in as"** card for every seeded
person. You can also use email + OTP: the code appears on screen while
`DEV_SHOW_OTP` is on.

| Person | Role | Organization |
|---|---|---|
| Jordan Lee, Priya Shah | Recruiter | Northstar Tech India |
| Isha Rao | Organization admin | Northstar Tech India |
| Nila Patel | AI operator | Northstar Tech India |
| Avery Brooks | Internal interviewer | Northstar Tech India |
| Alex Morgan | External expert (onboarding) | Northstar Tech India |
| Sam Iyer | Organization admin | Meridian FinServe (second tenant) |
| Morgan Hale | Platform admin | — |
| Aarav, Anika, Kabir, Maya, Rohan, Neha | Candidates | Northstar |

Use **Preview Role** in the sidebar to switch between the seven development roles.
If multiple people have that role, **Preview as** lets you choose the account.
Each switch signs you in as that demo account. Changes apply to its workspace.

To try the animated 3D interviewer, select **Candidate** or **AI Operator**
and open **Avatar Practice**. Press **Play question** to hear Mira.
Type an answer, or choose **Speak answer** and then **Stop recording**.
Review the text and press **Send answer** to hear the next question.
For a full demo interview,
choose **Candidate**, select **Rohan Verma**, and open **My Interviews**.
See the [walkthrough and browser checks](docs/interview-integration.md).

Other seeded credentials:

- **Candidate invite link:** http://localhost:3000/join/dev-invite-maya-chen
  (signs you in as Maya and opens her interview lobby).
- **ATS API key:** `ik_dev_northstar_0123456789abcdef`

Neither the dev sign-in nor the on-screen OTP exists in production
(`NODE_ENV=production` forces both off).

---

## What works

| Area | What you can do |
|---|---|
| **Overview** | KPIs, upcoming interviews, pipeline and open tasks per role. Platform admins get a cross-tenant view. |
| [**Hiring Analytics**](docs/hiring-analytics.md) | Recruiters and organization admins can compare recruiting sources and entry methods, filter by job and application date, and export conversion results. |
| **Jobs** | Create jobs with interview rounds (Human video / AI voice / AI avatar), typing the description or uploading a JD file (PDF, Word or text) that pre-fills the form and stays attached to the job. Preview and generate questions. Change the job's status. Move applicants between stages. See the per-job scoreboard and timeline. |
| [**Batch résumé import**](docs/resume-import.md) | Review up to 25 files, including scanned PDFs and images. Confirm contact details and OCR text, review skill evidence and recheck existing primary résumés. |
| **Candidates** | Add a candidate (resume scored against the job's must-have skills). Upload resumes, portfolios and ID proof (PDF, Word or text, up to 5 MB): the text is extracted, a new resume re-scores every application, downloads are audited, and files are deleted after the retention period. Import a CSV, with duplicate and invalid-row reporting. Message a candidate (email/SMS/WhatsApp). View the full timeline. |
| **Interviews** | Schedule, reschedule, cancel and resend invites. Overlaps are refused for both the interviewer and the candidate, including under concurrent requests (enforced by a database exclusion constraint). Candidates can ask for a new time. |
| **Interviewer accept/decline** | Each human interview waits for its interviewer to **Accept** or **Decline** (with a reason) from Assigned Interviews. Booking yourself counts as accepted; moving the time or assigning someone new asks again. A decline takes the interviewer off the interview and frees their slot, keeps the time without telling the candidate, alerts and emails whoever booked it, and opens a "Find a new interviewer" task. The task closes when someone is assigned (Interviews → Assign Interviewer) or the interview is cancelled. Candidates never see the response or the reason. |
| **Interview room** | Lobby: device check, email OTP, recorded consents (DPDP policy `dpdp-2026.1`), consent-based browser motion check. Stage: camera tiles, live captions (browser speech recognition), shared whiteboard with snapshots, shared notes, bookmarks, presence and an end call. **AI rounds**: the AI interviewer asks questions and follow-ups by voice; the candidate answers by voice or text. |
| **Feedback & reports** | Editable scorecards with [skill ratings and supporting evidence](docs/interview-integration.md#skill-ratings), optional AI drafting, voice dictation and candidate experience ratings. Reports include an AI summary, transcript, bookmarks, consents, evidence images, ranking and a text export. |
| **Duplicate candidates** | Likely duplicates are flagged on the Candidates page and on each profile: the same email ignoring +tags and Gmail dots, the same last 10 phone digits, or the same full name in any order (a name shared by more than five profiles is too common to suggest). Merge two profiles (or pick any two from a profile): applications, interviews, scorecards and files move to the profile you keep, the stronger application wins when both applied to the same job, empty details are filled in, and the other profile is snapshotted and removed from lists. Old links open the combined profile. Pairs can be marked "not the same person". Recruiters and admins only. |
| **Job labels** | Coloured, per-organization labels ("Urgent", "Campus 2027"). Tag jobs from the job page, filter the jobs list by label, and rename, recolour or delete labels in one dialog. |
| **Question bank** | Platform standard questions, curated by platform admins and shared read-only with every organization, plus each organization's own questions with sample answers, rubrics, difficulty, skills and expected minutes. Add questions to a job's kit from a picker that ranks them by the job's must-have skills; save any job question back to the bank; archive and restore. |
| **Question kit review** | Ask a colleague, or any interviewer through the work queue, to check a round's questions before interviews use them (job page → Request Review). The reviewer sees the role and the questions without needing access to the job, can add questions of their own, and approves the kit or sends it back with a note; whoever asked is alerted and cannot review it themselves. Claiming, releasing or handing off the task moves the review with it. Changing the questions ends an approval, and nobody can approve a version they have not seen. Scheduling warns while a kit is in review or was sent back, but is never blocked. |
| **Work queue** | Shared tasks (reschedule requests, failed invites, overdue feedback, question reviews, ATS conflicts). Atomic claim: if two people click at once, exactly one wins. Handoff with notes, complete, full history. |
| **Copilot** (⌘K) | Natural-language or voice commands that act on real data: create a job, add a candidate, schedule, claim/hand off/complete tasks, add availability, open a room, send a message, submit feedback, navigate. |
| **Alerts & comms** | In-app alerts, per-trigger channel rules, delivery log and [two-way SMS interview reminders](docs/sms-assistant.md). |
| **History** | Tenant audit log with user/module filters and CSV export. |
| **Settings** | [Organization Profile and Trust Center](docs/organization-trust.md), team invitations, roles, ATS API keys, signed webhooks, interview defaults, billing and invoices. |
| **Interviewers / experts** | Weekly availability, [Google Calendar checks, automatic assignment and candidate self-scheduling](docs/calendar-scheduling.md), expert onboarding (profile → KYC → bank → availability → verification), earnings. |
| **Platform admin** | Provision organizations, suspend/activate, edit plans and credits, manage AI voice profiles, view usage and cost, review experts. |
| **Background jobs** (platform admin) | Queue health across every organization: queued, running, waiting to retry, failed and completed in the last 24 hours, per job type. Failed jobs show the error and payload and can be replayed (back on the queue with fresh attempts; a failed notification is re-sent) or dismissed with a note, one at a time or in bulk. Jobs waiting to retry can be run now. Replays and dismissals appear in the organization's Activity History. |
| **ATS API** | `POST /api/v1/ats/candidates`, `POST /api/v1/ats/interviews/schedule` (idempotent), `GET /api/v1/ats/interviews/:id`, `GET /api/v1/ats/reports/:interviewId`. |

---

## Configuration and integrations

All settings are environment variables; `.env.example` documents each one. The
app reads `.env` from the project root if one exists.

| Integration | Set | Without it |
|---|---|---|
| **Claude** (questions, AI interviewer, feedback drafts, reports, Copilot) | `ANTHROPIC_API_KEY` (model: `AI_MODEL`, default `claude-opus-5-5`) | Deterministic rules engine. Every AI feature still works, more simply. |
| [**Claude-assisted résumé matching**](docs/resume-import.md) | `RESUME_CLAUDE_ENABLED=true`, `ANTHROPIC_API_KEY`, `AI_MODEL` and `DEV_LOGIN=false` | Local skill rules remain active when Claude is disabled or unavailable. |
| **VideoSDK** (rooms, optional human captions) | `VIDEOSDK_API_KEY`, `VIDEOSDK_SECRET` | In-browser room: local camera, shared live events over SSE. No remote video between people. |
| **Email** (Amazon SES) | `SES_FROM_EMAIL`, AWS credentials, `AWS_REGION` | Dev outbox: messages print to the server console and appear in the delivery log as "not sent". |
| **SMS / WhatsApp** (Twilio) | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_SMS_FROM`, `TWILIO_WHATSAPP_FROM` | Dev outbox. |
| [**Personalized SMS and replies**](docs/sms-assistant.md) | Two-way Twilio SMS number, HTTPS inbound webhook, `ANTHROPIC_API_KEY`, optional `SMS_CLAUDE_MODEL` | Off by default. Local templates and rules if Claude is unavailable. |
| **[Automated reminder calls](docs/ivr-reminders.md)** (Twilio Voice) | Same account and token, `TWILIO_VOICE_FROM`, public HTTPS `APP_BASE_URL`. Enable the one-hour rule and candidate opt-in. | Disabled by default. Local simulation in Delivery Log. |
| **Object storage** (S3, SSE-KMS) | `S3_BUCKET`, optional `S3_KMS_KEY_ID` | `./storage` on local disk. |
| **Google Calendar** (read-only free/busy checks block busy times) | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Unconnected interviewers use weekly hours and platform bookings. Connected calendars must pass the check. |
| **Billing sandbox** | `BILLING_MODE`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | [Local simulation or Razorpay test checkout](docs/billing-sandbox.md) for top-ups and one-month plans. Production checkout is disabled. |

**Claude requests** (`src/services/ai.js`, `src/services/copilot.js`):

- Output is constrained with JSON-schema structured outputs. Copilot uses
  strict tool definitions.
- Requests run at `effort: 'low'` to keep in-call latency down.
- Every request sets `fallbacks: 'default'` (beta
  `server-side-fallback-2026-07-01`). If the primary model declines, the API
  retries on a fallback model server-side.
- Token usage and estimated cost go to `ai_provider_usage_logs` and appear on
  the platform usage page.
- If a call fails or is refused, the feature falls back to the rules engine
  instead of erroring.

---

## Architecture

```
src/
  server.js        HTTP server: security headers (CSP), sessions, routes, static web app
  config.js        all configuration (env + .env)
  db.js            pg pool; withTx(ctx, fn) runs each request in a tenant-scoped transaction
  auth.js          email OTP, sessions (signed cookie), org switching, candidate invite links, dev login
  routes.js        REST API used by the web app (role checks per route)
  ats.js           public ATS API (API-key auth, scopes, rate limit) + dev webhook sink
  worker.js        background jobs, transactional outbox, overdue-feedback sweep, retention
  services/        domain logic: jobs, candidates, interviews, room, queue, reports, settings,
                   experts, platform, copilot, ai (Claude), notify/providers (SES/Twilio),
                   webhooks, videosdk, storage (S3/local), realtime (SSE), scoreboard, events
public/            web app (ES modules, no build step): app.js router, js/views/*, js/room.js, js/copilot.js
db/migrations/     001 supplied schema · 002 app role + RLS hardening · 003 runtime columns · 004 payout line · 005 default voice · 006 document uploads · 007 candidate merge · 008 failed jobs console · 009 realtime fan-out · 010 question kit reviews
scripts/           migrate.js, seed.js, setup-local-db.sh
test/              node:test API suite (runs against innoclique_test)
```

### Tenancy and security

- **Every API request runs in its own transaction.** The transaction sets
  `app.tenant_id` and `app.user_id`. The RLS policies (supplied in 001,
  extended in 002) read those settings.
- **The API connects as `innoclique_app`.** That role does not own the tables
  and cannot bypass RLS. A missing `WHERE tenant_id = …` therefore still cannot
  leak data. The tests check this at the SQL level.
- **Roles** are enforced per route and again inside services:
  - recruiter
  - org admin
  - internal interviewer
  - external expert
  - candidate
  - platform admin
  - ATS key, which has scopes
- **Sessions:** HTTP-only, SameSite=Lax cookie holding a signed JWT.
  - Staff sign in with a 6-digit email OTP. Codes are hashed, expire, have an
    attempt limit and are rate-limited.
  - Candidates arrive through a per-interview invite link. The token is
    stored hashed, plus an AES-GCM copy so the same link can be resent.
  - Joining the room requires a second, emailed OTP.
- **Content-Security-Policy:**
  - no inline scripts;
  - `frame-ancestors 'none'`;
  - scripts only from self and the VideoSDK CDN.
- **Data protection:**
  - Consents, the audit log and the credit ledger are append-only, enforced by
    a trigger.
  - Webhook secrets, calendar tokens and bank details are encrypted with
    `APP_ENCRYPTION_KEY`.
  - API keys are stored as SHA-256 hashes.
- **Webhooks** are signed:
  `X-Innoclique-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body">`.
  - In production, targets must be HTTPS and must resolve to a public address
    (SSRF guard).
  - Failed deliveries are retried with backoff and dead-lettered after 6
    attempts.

### Background work

Services never call email, SMS or webhook providers inside a request. They
write to `background_jobs` or `outbox_events` in the same transaction as the
change. The worker then:

- claims jobs with `FOR UPDATE SKIP LOCKED`, so you can run several workers;
- retries with backoff, and after the last attempt marks the job
  `dead_letter` and copies it to `job_dead_letters`, where platform admins
  can replay or dismiss it from **Background Jobs**;
- publishes outbox events to subscribed webhooks.

Job types:

- `send_notification`
- `generate_ai_report`
- `refresh_job_scoreboard`
- `deliver_ats_webhook`
- `dpdp_retention_sweep` (expired room media, transcripts, uploaded candidate
  documents and old OTPs)

### Interview room realtime

Hiring users can [schedule from Home or Jobs](docs/quick-scheduling.md). Review the candidate's email, round and proposed timing before selecting **Schedule & invite** or **Book earliest & invite**. These actions immediately create a booking. **Customize** opens the prefilled form.

Apply migration 032 before updating the app. The [Candidates page](docs/candidate-management.md) supports profile editing, server-side search, pagination and interview history. After an email correction, use **Interviews → Manage → Resend invite** to issue a fresh link for each upcoming interview.

The assigned human interviewer can [save private notes by question](docs/interview-integration.md#private-interviewer-notes) and select evidence for the final scorecard. Apply migration 031 before updating the server and worker.

Shared room events (captions, presence, whiteboard strokes and text, end of call) go
over **Server-Sent Events** from the web process. Video goes over VideoSDK when
configured.

You can run several web instances behind a load balancer without sticky
sessions. Each instance holds its own SSE connections and forwards room events
to the others with PostgreSQL `LISTEN/NOTIFY`, so no Redis is needed:

- An instance starts listening when its first participant connects, and
  ignores its own messages.
- `NOTIFY` payloads are capped at 8 KB. Bigger events, such as a long
  whiteboard stroke or the whiteboard text, are parked for up to two minutes
  in `realtime_spill` and sent by reference. Events keep their order.
- Presence ("2 in room") is summed across instances. An instance that
  crashes drops out of the count within a minute.
- If the listening connection drops, it reconnects with backoff.

`REALTIME_BUS=memory` keeps everything in one process. Behind PgBouncer, point
`DATABASE_URL` at session pooling: transaction pooling does not support
`LISTEN`.

---

## ATS API and webhooks

Download the [OpenAPI 3.1 contract](public/ats-openapi.json) from **Settings & Team → ATS API Engine**.
See [report callbacks and delivery recovery](docs/ats-recovery.md) for retry timing, safe replay and migration 029.

```bash
curl -X POST http://localhost:3000/api/v1/ats/candidates \
  -H "Authorization: Bearer ik_dev_northstar_0123456789abcdef" -H "Content-Type: application/json" \
  -d '{"name":"Farah Khan","email":"farah@example.in","job_title":"Senior Full-Stack Engineer","resume_text":"6 yrs Node.js, AWS"}'
```

```bash
curl -X POST http://localhost:3000/api/v1/ats/interviews/schedule \
  -H "Authorization: Bearer ik_dev_northstar_0123456789abcdef" -H "Content-Type: application/json" \
  -H "Idempotency-Key: greenhouse-evt-42" \
  -d '{"candidate_id":"<id from above>","date":"2027-01-15","time":"11:00","mode":"ai_voice"}'
```

**Keys and scopes.** Admins create keys in **Settings → ATS**. Each key has
scopes:

- `candidates:write`
- `interviews:write`
- `interviews:read`
- `reports:read`

**Scheduling conflicts.** A clash on the schedule endpoint returns `409`. It
also creates a work-queue task so a recruiter can resolve it.

**Webhook events:**

- `interview.scheduled`
- `interview.rescheduled`
- `interview.cancelled`
- `interview.completed`
- `report.ready` (opt in to receive the report links once the AI report is saved)
- `scorecard.submitted`
- `candidate.created`

**Verifying a delivery** (Node):

```js
const [t, v1] = header.split(',').map((p) => p.split('=')[1]);
const ok = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex') === v1
  && Math.abs(Date.now() / 1000 - Number(t)) < 300;
```

---

## Tests

```bash
npm test
```

The API tests reset and seed `innoclique_test`, start the server
on port 3999 and run the worker synchronously. No external services are called:
AI uses the rules engine, and messages go to the dev outbox. Override the
connection with `TEST_DATABASE_URL` / `TEST_MIGRATION_DATABASE_URL`.

What the tests cover:

- **Auth:**
    - OTP sign-in, replacement codes, suspension and five-attempt limits for staff and candidates;
    - OTP delivery without seed templates and redaction of stored codes;
  - account-existence privacy;
  - logout;
  - invite links;
  - role checks;
  - security headers.
- **Tenant isolation:**
  - the app role cannot bypass RLS;
  - no context means no rows;
  - cross-tenant read/update/insert blocked in SQL;
  - cross-tenant ids return 404 through the API.
- **Scheduling:**
  - interviewer and candidate double-booking → 409;
  - concurrent bookings, where exactly one wins;
  - the exclusion constraint itself;
  - reschedule, cancel (frees the slot, kills the invite link), past dates;
  - notifications queued.
- **Interviewer accept/decline:**
  - new assignments wait for a response; booking yourself counts as accepted;
  - only the assigned interviewer can respond (other staff 403, candidates 403,
    other organizations 404); accepting twice changes nothing;
  - a decline needs a reason, takes the interviewer off (no access, slot
    free), opens a recruiter task, alerts and emails the booker, and is
    audited; the candidate is not re-invited and never sees the reason;
  - reassigning requires a real member of the organization, asks the new
    interviewer, closes the task and keeps the decline in the history;
  - moving the time asks the interviewer again; cancelled interviews take no
    responses and close the task;
  - two declines at the same moment: exactly one goes through.
- **Work queue:**
  - concurrent claims, where exactly one wins;
  - owner-only actions;
  - handoff alerts;
  - candidate reschedule requests.
- **Candidate import:** CSV import with duplicates, existing candidates and
  invalid rows; re-import is a no-op.
- **ATS API:**
  - missing, unknown and revoked keys;
  - scopes;
  - duplicates;
  - cross-tenant access;
  - idempotent scheduling;
  - conflicts land in the queue.
- **Webhooks:**
  - signatures: valid, tampered, stale, wrong secret;
  - signed delivery to a real HTTP receiver;
  - retries.
- **Interview room:**
  - OTP and consent gates;
  - live SSE events between candidate and host;
  - whiteboard; staff-only bookmarks and evidence;
  - end of call, candidate feedback, AI draft, scorecard, report and export;
  - the consent ledger is immutable;
  - a full AI-interviewer round followed by the AI report.
- **Question bank:**
  - organizations see the platform standard set plus only their own questions;
  - platform questions are read-only for organizations, and organization
    questions for platform admins;
  - duplicates rejected; edits and archiving keep untouched fields;
  - job suggestions ranked by must-have skills; no question added twice;
  - saving a job's question back to the bank.
- **Question kit review:**
  - a named reviewer, or whoever claims the task, can approve the questions or
    send them back with a note; whoever asked is alerted and can't review;
  - claim, release and hand-off move the review; the task can't be completed
    without a decision;
  - adding, generating, picking from the bank or removing a question ends an
    approval;
  - deciding on questions that changed since the reviewer loaded them → 409;
  - a decision and a release or hand-off at the same moment: exactly one goes
    through;
  - one open review per round; reviewers see only their own reviews, and other
    organizations get 404;
  - scheduling warns about unsettled questions and still books.
- **Job labels:** per-organization labels with job counts; case-insensitive
  duplicate names and bad colours rejected; tagging and filtering jobs;
  labels never cross organizations; rename and delete keep the jobs.
- **Documents:**
  - PDF, Word and text resumes are read, and the match is re-scored;
  - a newer resume becomes primary; downloads are byte-for-byte and audited;
  - file type is checked from the content, not the name; corrupt, empty and
    oversized files are rejected;
  - documents stay inside the organization and the hiring team;
  - the retention sweep deletes expired files and records it;
  - a JD file pre-fills Create Job and attaches to the job.
- **Duplicate candidates:**
  - the seeded +tag duplicate is found, and the profile further along is
    suggested; other organizations see nothing;
  - merging keeps the stronger same-job application and fills blanks;
  - applications, interviews and files move, and old links point at the
    combined profile;
  - profiles with interviews at the same time are refused;
  - consents recorded under a merged profile still count;
  - "not the same person" hides a pair; interviewers can't merge;
  - a name shared by six profiles isn't suggested;
  - merges never cross organizations.
- **Background jobs console:**
  - queue counts, failed jobs and jobs waiting to retry for platform admins;
  - tenants get 403, and row-level security hides dead letters from tenant
    sessions;
  - replaying a failed notification re-sends it, once;
  - a job the worker gives up on appears, and can be dismissed with a note;
  - a replay whose original job row is gone queues a copy;
  - "run now" only works on a job waiting to retry.
- **Realtime across instances** (several buses in one process, each acting
  as a server):
  - an event reaches the other instances, and its own subscribers only once;
  - an event over the 8 KB NOTIFY limit arrives whole and in order, and
    tenant sessions can't read it in transit;
  - presence adds up across instances; one that leaves or crashes drops out;
  - the listener reconnects after its connection is killed;
  - `REALTIME_BUS=memory` stays in one process.
- **Copilot (rules engine):** finds the candidate wherever the name sits in
  the command ("Schedule Anika for tomorrow at 3pm"); reads times, modes and
  interviewers; schedules end to end through the API.

The web app was also driven end to end in a headless browser. Every screen was
covered for every role (recruiter, admin, interviewer, expert, platform admin,
candidate):

- the hiring flows;
- a two-person room (captions, whiteboard sync, snapshot);
- an AI round;
- feedback and reports;
- the admin, settings, availability, onboarding and platform screens.

There were no console errors.

---

## Production checklist

1. **Environment and secrets:**
   - `NODE_ENV=production`. This disables dev sign-in and the on-screen OTP,
     and the app refuses to start without the next two settings.
   - `JWT_SECRET` and `APP_ENCRYPTION_KEY` set to long random values
     (`openssl rand -base64 48`).
   - Back up `APP_ENCRYPTION_KEY`: losing it makes encrypted fields unreadable.
2. **Database:**
   - Create `innoclique_app` with a strong password, using your own tooling
     or `setup-local-db.sh` with `OWNER_PW`/`APP_PW`.
   - Point `DATABASE_URL` at that role, and `MIGRATION_DATABASE_URL` at the
     owner.
   - Run `npm run db:migrate` on deploy. **Never run the seed.**
3. **Processes:** run the worker separately (`npm run worker`) and keep
   `WORKER_INLINE` off.
4. **Network:**
   - Serve over HTTPS behind a proxy, and set `TRUST_PROXY`.
   - Set `APP_BASE_URL` to the public URL. It is used in invite links and
     OAuth redirects.
5. **Email:**
   - Verify the SES sender domain, and move SES out of sandbox mode.
   - Configure bounce/complaint handling (see limitations).
6. **Ops:** use S3 with SSE-KMS for media, set up database backups, and set log
   retention.

---

## Known limitations and things to verify

These are stated plainly so nothing is mistaken for finished.

- **VideoSDK client: written against VideoSDK's documented JS API but not run
  against a live VideoSDK account.** Room creation (server) and the browser
  join (`VideoSDK.config` → `initMeeting` → `join`) need a real
  key/secret to verify. Check the SDK version in `VIDEOSDK_JS_URL` against
  your account. Cloud recording (start/stop and fetching the file into
  storage) is not implemented. The optional browser recorder saves WebM clips separately. See [release verification](docs/release-verification.md) for storage, consent and testing details.
- **AI interviewer voice** uses local practice clips, Windows speech in loopback development or browser speech where available. The VideoSDK AI-agent voices in the
  voice-profile list are configuration only. No streaming voice agent is wired
  up.
- **Camera checks** use the local MediaPipe model after consent. The separate [in-call option](docs/interview-integration.md#optional-in-call-camera-checks) records sustained changes in face count or video availability for human review. These browser signals cannot establish identity or fraud. New joins create no simulated scores.
- **SES, Twilio, S3 and Google Calendar adapters are implemented but untested
  against live accounts.** Without credentials the dev fallbacks are used, and
  those are tested.
- **SES delivery, bounce and complaint handling** requires the worker queue and identity notification settings described in [release verification](docs/release-verification.md). The seed uses demo events.
- **Billing is sandbox-only.** Top-ups, plan purchases, downloadable invoice summaries and simulated expert settlements are available. Live charges, recurring mandates, refunds, tax invoices and bank transfers remain outside this implementation.
- **Semantic search / RAG over resumes is not implemented.** The schema's
  pgvector columns are unused. The skill matcher can use [optional Claude
  evidence and local OCR](docs/resume-import.md) with the existing score formula.
- **Uploaded files are not virus-scanned.** The type is checked from the
  content (PDF, DOCX or UTF-8 text, plus JPG and PNG for résumés). Files
  are capped at 5 MB and downloaded as attachments. Native installations
  need Poppler and Tesseract with English data for résumé OCR.
- **Live captions and dictation** depend on the browser's Web Speech API. It
  is not available in Firefox, and Chrome sends the audio to Google for
  recognition.
- **The Docker image** was built and run locally: the database initialized,
  migrations ran, the seed loaded, and the app and worker started healthy. In
  that sandbox the image's `npm ci` step could not reach the npm registry, so
  it was verified with pre-installed dependencies.

---

## Database

- **001_initial_schema.sql** — the supplied schema, unchanged.
- **002_app_role_rls_and_hardening.sql** adds:
  - the non-owner `innoclique_app` role, so RLS is actually enforced;
  - RLS on the tenant tables that 001 left uncovered, plus rules for
    platform-wide rows (shared plans, experts, voices);
  - `updated_at` triggers (001 defines the function but never attaches it);
  - append-only triggers on consents, audit log and credit ledger, with an
    explicit opt-in for DPDP erasure;
  - a `dev_outbox` notification provider.
- **003_runtime_state.sql** adds:
  - the AI interviewer's conversation cursor (`interviews.ai_agent_state_json`);
  - an index for the overdue-feedback sweep;
  - the encrypted copy of candidate invite tokens.
- **004_payout_description.sql** adds `expert_payouts.description`, the
  line shown on an expert's earnings page and on the payout invoice they can
  download (`GET /api/expert/earnings/:invoice/invoice.txt`).
- **005_platform_default_voice.sql** adds `ai_voice_profiles.is_platform_default`
  (one at most), set from the AI Console; newly provisioned tenants start with it.
- **006_document_uploads.sql** adds `candidate_documents.uploaded_by` and
  `job_documents.extracted_text`, plus indexes for per-candidate and per-job
  lookups and for the retention sweep.
- **007_candidate_merge.sql** adds `candidate_duplicate_dismissals` (pairs
  marked "not the same person", under tenant RLS) and indexes merge history
  both ways. Merges themselves are recorded in the original
  `candidate_merge_logs` table, with a snapshot of the merged profile.
- **008_failed_jobs_console.sql** records who replayed or dismissed a failed
  job (with a note), puts `job_dead_letters` under row-level security so only
  the worker and platform admins can read it, and indexes the open list.
- **009_realtime_fanout.sql** adds `realtime_spill`, an unlogged table for
  room events too big for a `NOTIFY` payload. Rows live for two minutes, and
  only the system context can read them.
- **010_question_kit_reviews.sql** adds `job_kit_reviews` (under tenant RLS):
  who asked for a review of a round's questions, the outcome and the notes,
  with at most one open review per round. The status itself stays in the
  original `job_rounds.kit_status`.

- **011_room_evidence.sql** adds candidate motion outcomes and per-interview caption event keys.

See [Interview integration](docs/interview-integration.md) for the avatar, captions, offline AWS synthesis and remaining production checks.

Useful commands:

- `npm run db:migrate` applies pending migrations. Applied files are
  checksummed.
- `npm run db:seed` is limited to local demo targets and refuses to overwrite existing organizations or people outside the isolated test database. `db:reset` is destructive.
  Never run it on a database containing data you need to keep.
- Production email verification requires `SES_FROM_EMAIL`, AWS credentials
  and the correct region. Without a sender, code requests return HTTP 503.
  The built-in verification message works without seeding demo data.
- `npm run db:reset` wipes and re-seeds the database (refused in production).
