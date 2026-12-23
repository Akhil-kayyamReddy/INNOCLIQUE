# Calendar availability and interview booking

The Phase 2 availability requirement on pages 5, 6 and 8 of the Statement of Work uses Google Calendar FreeBusy for on-demand checks. Calendar invitations, changes and cancellations use private iCalendar attachments. The app does not write directly to a Google account or import edits made in a calendar app.

## Try the workflow

1. Apply migration 026 with `npm run db:migrate` and restart the API and worker. Keep the existing database.
2. As an interviewer, set weekly hours under **Availability**. With Google enabled, connect your account and select **Check next 7 days**. The page shows the last result. With no connection, matching uses weekly hours and existing interviews.
3. An organization admin can enable **Auto-assign interviewers** under **Settings → Trust Center → Interview defaults**. With the switch off, recruiters must choose an interviewer for a human round.
4. As a recruiter, open **Interviews → Schedule Interview**, pick a candidate, job and human round. In the seeded workspace use Priya Nair, Product Designer, round 2 and Avery Brooks. Select **Use earliest opening** or **Find available times**. Check the interviewer, date and time, then submit. Automatic assignment also accepts a specific time with the interviewer left on automatic.
5. Alternatively, select **Let candidate choose**. The invitation covers seven local dates, including the selected start date. Sending it reserves no time. The private candidate link opens the available times in the booking time zone. In a local demo open the copied link in a separate browser profile. The candidate confirms once and both parties receive their own invitations through enabled channels. The candidate still completes room verification and consent.
6. Use **Manage invitation** to resend or cancel an unconfirmed invitation. Cancel and issue another if the week runs out of openings or the eligible pool changes. After booking, manage changes from **Interviews**. A recruiter can separately allow one candidate time change when booking directly.

## Configure Google Calendar

Enable the Google Calendar API and set up a [web application OAuth client](https://developers.google.com/identity/protocols/oauth2/web-server). Register the exact redirect URI `<APP_BASE_URL>/api/calendar/google/callback`. Set `APP_BASE_URL`, `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` on the server and restart it. Keep the deployment's encryption secret stable. The integration requests `openid`, `email` and `https://www.googleapis.com/auth/calendar.freebusy`. It reads busy intervals on the primary calendar with [FreeBusy query](https://developers.google.com/workspace/calendar/api/v3/reference/freebusy/query). The server keeps encrypted tokens and check status. It does not save event titles or attendee lists. Disconnect removes local tokens.

## Matching and conflicts

- The search offers 15-minute start increments. The full round must fit a weekly window in that window's time zone. Results use the booking time zone. Candidate and interviewer overlaps are removed, including interviewer bookings in other workspaces. Only the times are shown to the candidate.
- Automatic assignment uses active internal interviewers and approved external experts according to the round's pool. An equal start time favors an internal interviewer and then a stable user ID. Manually selected times outside weekly hours retain the recruiter warning.
- A failed or expired connection excludes that interviewer. A successful search cannot guarantee a future slot. The server checks again on confirmation. PostgreSQL prevents simultaneous overlapping platform bookings. An external calendar can still change after the check.
- The API uses up to four additional database connections for calendar checks. This keeps token refresh and failure status independent of booking rollbacks. Allow for these connections when sizing the database.

## Verification

Use the disposable `innoclique_test` database and run `node --test --test-concurrency=1 test/calendar-scheduling.test.js test/scheduling.test.js test/copilot.test.js test/interview-assignments.test.js`. The tests simulate Google responses and email delivery. With Playwright available, `node scripts/check-calendar-scheduling.mjs` checks the seeded loopback workflow and optionally saves screenshots to `SCREEN_DIR`.

Before production, verify consent and token refresh with an authorized Google test account. Add a busy event after searching and confirm the stale time is rejected. Verify separate invitation, reschedule and cancellation messages in test mailboxes and confirm the calendar client updates the same event.
