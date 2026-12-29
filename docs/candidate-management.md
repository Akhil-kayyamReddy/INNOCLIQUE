# Candidate management specification

The 23 December meeting calls for direct editing, duplicate handling, pagination and a complete interview history. This increment covers the Candidates page. It keeps the SOW's organization boundaries, reviewer permissions, privacy controls and interview verification. Other list pages and scheduling shortcuts follow separately.

## Acceptance criteria

1. A recruiter, organization administrator or AI operator with existing hiring access can open **Edit** on a Candidates row, change name, email, phone, location and years of experience, save and see the refreshed list without navigating away. Cancelling leaves the profile unchanged. Résumé files, application stages and job assignments retain their existing workflows.
2. Require a name and valid email. Allow a blank phone, location and experience. Normalize supported phone numbers, accept zero years and reject invalid input. Enforce the existing per-organization email and phone uniqueness rules. Keep possible matches available for manual review. Do not merge on edit.
3. Reject missing, merged, erased, foreign or stale profiles. Block changes during pending erasure or an active interview. Record changed field names without copying their values to the audit trail.
4. Changing an email clears verification, invalidates old candidate sessions, codes and invitation links, and requires a new invitation for upcoming interviews. Warn before saving. Suppress queued deliveries to replaced contact details. Editing a profile does not send a message.
5. Show a single row per candidate, defaulting to 10 per page. Offer 5, 10, 25 and 50 rows, Previous and Next, a range and count. Search names, emails and job titles across all pages. Reset to page one on a new search, preserve valid page state on save and ignore late responses. Keep existing unpaged API consumers working.
6. Show the most recent interview, status and total count in **Latest interview**. Open the full history from that column, with job, round, mode, time, interviewer and status, including cancelled and unscheduled rounds. Keep the existing scheduling action.
7. Test permissions, invalid input, collisions, stale changes, erasure, contact changes, paging, history and audits against disposable PostgreSQL. Use Playwright to verify edit, cancel, search, paging, history and responsive behavior in a browser. Leave demo profiles unchanged.

## Implementation and verification

Apply migration 032 before deploying the app. Existing candidate sessions start at revision zero. Email correction increments the revision, resets OTP verification, removes candidate invite tokens and clears room and erasure codes. Use **Interviews → Manage → Resend invite** for each upcoming interview after verifying the corrected address. Messages already delivered cannot be recalled.

The directory uses `GET /api/candidates?page=1&pageSize=10&q=design`. Omitting both pagination parameters preserves the array response. The paged response includes `items`, `total`, `page` and `pageSize`. The newest interview is chosen by scheduled start, using creation time for unscheduled rounds. `GET /api/candidates/:id/interviews` returns the name and all interview rounds.

Send the current profile's `version` and changed fields to `PATCH /api/candidates/:id`. A conflict returns 409. A successful response lists changed fields and indicates whether fresh invitations are needed. The version check uses the existing PostgreSQL update timestamp.

Run `node --test test/candidate-management.test.js` and then `node scripts/check-candidate-management.mjs` with the test database settings in the project guide. Playwright and Chromium are needed for the second command. Both checks reset the disposable database. Run them sequentially.
