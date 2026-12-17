# Release verification for the Express edition

This branch keeps the local 3D character. The web application and worker use Express and PostgreSQL. The infrastructure template uses Fargate in Mumbai. The Lambda and Cognito architecture in the original proposal remains a separate decision.

## Database and services

1. Back up the target and confirm the backup can be restored on a separate instance. Use the schema owner for migrations only. Run `npm ci` and `npm run db:migrate` against the intended database. Repeat to verify no pending changes. Migrations 012–015 add calendar attachments, participant recording state, expert introduction metadata and an opt-in booking change flag. The previous application can ignore these extra columns.
2. Only seed an empty disposable local development database. Never use reset or seed for an upgrade. Tests reset the dedicated test database. Keep the owner and app test URLs pointed at the same isolated database.
3. For production use a private application role, HTTPS, separate secrets, a separate worker, private encrypted storage, and production mode with all demo login and displayed OTP options disabled. Do not log invitation URLs or codes. Verify a real email code expires, is single use and cannot be replayed after replacement.
4. Rehearse rollback in staging by switching back to the previous web and worker image digests together. Check readiness, login, bookings, worker health and evidence access. Preserve new columns and media for forward recovery. If data repair is necessary, restore a verified snapshot separately and reconcile intervening writes before switching traffic.

## Hiring workflows

- A recruiter can select a job, compare multiple applicants by stage, match and ranking, and explicitly match up to 25 résumé files to existing applicants. Each upload uses the original document validation and scoring path. Review successful and failed files separately.
- AI rounds accept a completion deadline in the interview timezone. Without a custom deadline, the default is 48 hours after the end. Rescheduling preserves the allowance. A missed deadline prevents a new join and does not interrupt an active interview.
- For human rounds choose an interviewer, then find available times. The search considers weekly availability and existing bookings. Connected calendars can contribute busy intervals. If the recruiter enables candidate changes, the invited candidate can select one replacement from the offered slots. Slot selection rechecks the interview version and conflicts. Other invitations use the manual request workflow.
- Check the calendar attachment and the Calendar download for create, reschedule and cancel. Revisions use a stable UID. Event bodies exclude the private sign-in token.
- For expert verification, consent, record up to 60 seconds, review and submit. Platform reviewers can view the introduction. Access expires after 30 days. The retention worker deletes expired files and reopens the recording step for pending applications. This is an asynchronous introduction. It does not certify identity.

## AI answers and reconnects

For an AI round, POST an empty JSON object to `/api/interviews/:id/room/ai-turn` to open or recover the current prompt. Send the answer as `{"answer":"…","answerTo":"<segment.id>"}` using the prompt returned to that candidate. On a temporary network failure, resend the same payload. A repeated answer to the immediately preceding prompt returns the current question while the room is live. A stale answer with different text is rejected. Refresh the room after a conflict and check the transcript before continuing. Existing clients must reload to pick up this change. Only human calls use the separate caption endpoint.

Check progress after reopening an interview, including during a follow-up. A follow-up should contribute detail to the same answer. The offline report estimates completion from distinct questions answered in new AI interviews. It still uses transcript length and keyword matching, so a reviewer should inspect the original answers.

## Room evidence

Use two independent accounts in separate browser profiles. Check the collaborative board, temporary chat, job context, resume, device controls and feedback. Chat is only available during the human session and excluded from interview scoring. Server latency measures HTTP round trips. It does not measure media packet loss. The local screen preview has no relay. Test actual screen sharing and remote audio with a VideoSDK account.

An AI candidate or human host can start recording only after candidate consent and joining. Confirm all participants agree. The recorder combines available cameras, a rendered avatar and audio in WebM clips of about two minutes. It excludes the desktop, shared screens, whiteboard and chat. Device speech synthesis may be inaudible in the recording. Playback is restricted to authorized staff and expires according to tenant retention settings. The server accepts a final upload shortly after completion. Stop and save before navigating away. Closing the browser, changing devices or losing the network can lose clips. Browser clips are untrusted evidence. Verify uploads, deletion, access logs and storage lifecycle before a real pilot. Managed cloud recording remains separate.

## SES feedback

Offline template synthesis creates an SNS topic, an encrypted SQS queue with a dead-letter queue, and a failure alarm. Configure the verified SES sender identity to publish delivery, bounce and complaint notifications to the stack output SesNotificationTopicArn. The subscription sends raw JSON. Restrict publishers to the intended sender and consumers to the worker. The worker reads SES_FEEDBACK_QUEUE_URL. No public inbound HTTP endpoint is required.

Test in staging with controlled recipients. Confirm delivery status updates, deduplicated bounce tasks, tenant alerts and suppression of further queued mail to a complaining address in the same tenant. Staff login codes without a tenant delivery record cannot be matched. Review the dead-letter queue and connect alarms to a monitored destination. Verify that provider-side suppression and retention settings meet the organization's policies before enabling real delivery.

- [Amazon SES notifications](https://docs.aws.amazon.com/ses/latest/dg/notification-contents.html)
- [VideoSDK screen sharing](https://docs.videosdk.live/javascript/0.x.x/guide/interactive-live-streaming/device-management/screen-share)

## Verification commands

Run `npm test` with a disposable PostgreSQL test database and pgvector. Run `node scripts/check-roles.mjs` against a seeded loopback preview. Run `node scripts/check-speech.mjs` separately on Windows. The isolated `scripts/check-avatar.mjs` fixture needs a fresh seeded test database and tests a simulated candidate recording, staff playback, byte ranges and cross-organization denials. See [interview setup](interview-integration.md). In infra, install dependencies and run `npm run synth` to validate the template without deploying it.

Live providers, physical microphones, real-world motion accuracy, load tests, security review, backup restoration and release acceptance require separate evidence. No payment, customer notification or cloud deployment is performed by this guide.
