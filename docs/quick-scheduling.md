# Scheduling from Home and Jobs

## Specification

Section 3 of the 23 December meeting asks for scheduling from Home and Jobs and a one-click action for a known candidate. The SOW (pp. 3–6) also calls for human and AI rounds, calendar matching and separate invitations for participants.

1. Hiring users can open **Schedule interview** on Home (Hiring Overview) and Jobs. A job-specific entry point limits selection to applicants for that job. Identify people by both name and email. A candidate with multiple applications can be scheduled for the intended job.
2. Show a searchable shortlist on Home and Jobs. Each ready application shows the person, job, proposed round and timing before a single explicit booking click. Job detail rows offer the same action. Choosing **Customize** opens the existing scheduler with that application and round selected. Loading, searching or opening a form must never book or send.
3. Propose the next incomplete configured round. Skip closed jobs, inactive applications, erased or merged profiles, pending erasure, open bookings and invitations, and applications with no rounds left. Prevent stale or concurrent clicks from creating a second booking or advancing someone into another round.
4. Follow the existing AI form default of 11:30 tomorrow in the organization's time zone, with its existing deadline 48 hours after the round ends. Show that time before booking. For human rounds, book the first available opening during the seven days starting tomorrow only if automatic assignment is enabled. Otherwise prompt for a host in the prefilled form. Retain manual times and candidate self-scheduling.
5. Use the existing booking transaction for tenant isolation, overlap checks, availability, calendar validation, participant links, notifications, reminders, audit and reporting. Show actual queued candidate channels and the booked time. Explain conflicts and keep manual alternatives available.
6. Verify eligibility, role and tenant boundaries, multiple applications, local time, concurrent requests and unavailable slots against disposable PostgreSQL. Use Playwright for Home, Jobs, job details, search, customization and single-click booking. Leave the demo database free of test bookings.

## Recruiter walkthrough

1. Sign in as a recruiter and open **Hiring Overview** or **Jobs**. Quick schedule shows up to four applications at once, prioritizing shortlisted candidates. Search by name, email or job. Check the email when names match.
2. In a fresh demo, search for Kabir Mehta to see an AI Voice screening. **Schedule & invite** creates a real booking in the current workspace immediately. Use **Customize** to change the date, round or completion deadline before sending.
3. For a specific position, choose **Jobs → Schedule** on its row. Only eligible applicants for that job appear. Select **Schedule interview** in the page header instead to choose across jobs. When the candidate has multiple eligible applications, check the job selector.
4. For a human round, **Book earliest & invite** searches the next seven local dates starting tomorrow. With automatic assignment off, choose **Set up interview** and select a host. **Let candidate choose** remains available for sending a scheduling link. See [calendar scheduling](calendar-scheduling.md) for setup.
5. Check the result for the booked time and queued channels. A queued message still requires provider delivery. With all channels off, the result contains a private link to share with the candidate. For an existing booking use **Interviews** to reschedule or resend the invitation.

## API and checks

`GET /api/interviews/schedule-options` returns proposals for hiring users. It accepts `q` and `jobId`. The default shortlist is limited to four. The job page uses `view=job` with a job ID. The prefilled form uses `view=form` and can also select a previously completed round for another interview.

`POST /api/interviews/quick` accepts only `applicationId` and the proposal's `version`. The server locks the application and rechecks its candidate, job, round and timing. A changed or unavailable proposal returns 409. A successful booking follows the existing interview workflow. No migration or new provider credentials are needed.

Run `node --test test/quick-scheduling.test.js`, then `node scripts/check-quick-scheduling.mjs` with Playwright and Chromium. The browser test uses the loopback `innoclique_test` database and disables external delivery. These tests reset the database, so run them sequentially.
