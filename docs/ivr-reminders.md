# One-hour interview reminder calls

The Phase 2 communications requirement appears on pages 5 and 8 of the statement of work. Senoryx supports optional touch-tone calls for scheduled interviews. Calls are off for existing organizations, new organizations and all candidates until both sides opt in.

## Try the flow

1. As **Organization Admin**, open **Alerts & Comms → Notification Rules**. Enable **Call one hour before interviews**. Optionally enable **Follow up on unconfirmed calls**.
2. As a **Candidate**, open **My Profile → Data & privacy**. Check the last four digits and choose **Allow reminder calls**. The candidate can withdraw at any time. A change of phone number clears the preference.
3. Schedule an interview more than an hour ahead. The existing one-hour reminder job runs once per scheduled start. Appointments made with less than an hour left have no one-hour job.
4. In **Alerts & Comms → Delivery Log**, check the masked number and outcome. With development login enabled and no voice provider configured, an organization admin can select **Confirm**, **Request callback** or **No answer** on a simulated delivery.
5. Open **Work Queue** as a recruiter. A callback request creates a task due at the interview start and alerts the hiring team. Missed or unconfirmed calls only create tasks when escalation is enabled. Moving, cancelling or starting the interview closes the task.

Pressing 1 confirms attendance in the delivery log. Pressing 2 requests a callback. Neither response changes the interview or application status. Keypad responses do not verify identity. The prompt omits the person's name, job, organization, meeting link and verification code.

## Deployment and staging checks

Run `npm ci` and apply migration `021_ivr_reminders.sql` before restarting the web app and worker. Configure both processes with the same public HTTPS `APP_BASE_URL`, account SID, auth token and voice-capable E.164 caller ID in `TWILIO_VOICE_FROM`. Use the deployment secret store for credentials. Keep the rule disabled until staging is ready.

The web server accepts form POSTs at `/api/ivr/:deliveryId/answer` and `/api/ivr/:deliveryId/status`. Keep the public path and host intact at the proxy. The Twilio SDK checks the signature against the configured URL and all form fields. The app checks the account, recipient and call identifier, then applies the first final outcome within the delivery's tenant.

The worker claims a call before dialing. If the worker crashes or no final callback arrives in five minutes, the next sweep records a timeout. Automatic redial is disabled. Pending erasure, revoked consent, changed numbers, disabled rules and obsolete times suppress new calls and stale follow-ups. Once a provider accepts a call, a local preference change cannot recall it. Erasure removes local deliveries and tasks. Provider records require separate handling.

For a live staging test, use approved destination numbers. Verify the caller ID, audio, both keypad choices, voicemail, busy, timeout, callback routing and escalation in two tenants. Confirm the team's calling hours, downstream retention and cost controls before enabling production. The current schedule uses the interview time with no separate quiet-hours window.

## Local verification

Use a disposable loopback `innoclique_test` database only. Both checks reset and seed it. Set `TEST_DATABASE_URL` and `TEST_MIGRATION_DATABASE_URL` for the app and owner roles.

- `node --test test/ivr.test.js` uses mocked provider requests and signed callback fixtures.
- `node scripts/check-ivr.mjs` uses Playwright and Chromium to check mobile opt-in, admin configuration, a simulated call, follow-up and opt-out. Set `CHROMIUM_PATH` for a custom browser executable and `SCREEN_DIR` for optional screenshots.

Provider references include [create a call](https://www.twilio.com/docs/voice/api/call-resource), [collect keypad input](https://www.twilio.com/docs/voice/twiml/gather) and [verify callback signatures](https://www.twilio.com/docs/usage/webhooks/webhooks-security).
