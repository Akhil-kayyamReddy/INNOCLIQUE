# Candidate privacy and erasure

This implements the application workflow for section 5 of the Statement of Work, page 9. Run `npm run db:migrate` through migration 020 before deploying the web process and worker together. The migration preserves existing retention defaults. It does not submit requests, erase candidates or seed data.

## Candidate

In **My Profile → Data & privacy**, check the organization's retention periods. Select **Request erasure** and request a new email code. The code expires in ten minutes, is scoped to the candidate and organization, and cannot be exchanged for a login or interview code. Production requires configured email delivery. Only a development instance may display the code locally.

Confirm the consequences and submit. Keep the request reference for follow-up. The candidate can withdraw a pending request or see a declined request and its reason. Once approved, the application deletes the profile and the candidate loses access. Use the reference with the organization for any further follow-up. The application does not send a completion email.

## Organization administrator

Migration 031 adds private interviewer notes. Only the assigned interviewer can open them in the app. They stay out of shared room events, AI drafting and reports. Text the interviewer chooses to submit becomes part of the scorecard. Drafts follow transcript expiry and are deleted on reviewer submission or interview erasure. The daily sweep also removes abandoned drafts from cancelled calls and previous assignments.

Migration 030 adds the count of in-call camera observations to the erasure review. These observations share the transcript retention period. The database hides expired rows before the daily sweep and removes the rows when the interview is erased. The consent ledger remains subject to its existing restricted access policy.

Open **Settings & Team → Trust Center** and review the pending request. Check the masked email, merged profile count, application count, upcoming interviews, documents, recordings, transcripts and scorecards. Verify the identity and decide whether any retention obligation applies before approving. A decline reason is visible to the candidate. Declining for a retention period does not suspend the normal expiry schedule.

- The application blocks approval during a live interview. Resolve any stale session first. It also blocks profile merges while a request is pending.
- Coordinate upcoming interviews and external calendar entries before approval. The application removes the interview and invalidates links. It does not send cancellations or recall external calendar events.
- Choose **Approve permanent erasure** and type the confirmation phrase shown for this request. The server locks the request, recalculates the counts and rejects changed counts or a prior decision. The candidate cannot withdraw after this point.
- Use **Refresh** to monitor the status. **Removing files** means the database changes committed and there is still worker cleanup. **Cleanup needs attention** means three attempts failed. Check the storage configuration and permissions, then select **Retry cleanup**.
- Select **History** on the request to see the complete timeline. Events also appear under **Activity History**. Events cover request, withdrawal, review decision, cleanup failure, manual retry and completion. The new events omit the candidate's name, email, IP address and filenames. Administrator attribution remains available.

## Storage periods

Each organization can set 7 to 3,650 days independently for recordings, transcripts and whiteboards, and résumés and other candidate uploads. The previous single retention setting remains supported by the API. Recording and document expiry is based on file creation. A shorter period can expire existing files immediately. Existing file deadlines never move later.

Transcript access uses the current policy measured from interview completion. The daily worker removes expired transcripts, bookmarks and whiteboards. Increasing the window before the daily sweep can make an unpurged transcript visible again. Review retention changes before saving. Regular expiry keeps the profile, applications, résumé summary and hiring decisions. The erasure workflow removes those linked records as well.

## Scope and retained data

The erasure transaction removes the selected profile and previously merged profiles in the organization, interviews, invites, applications, uploads, room evidence, interview feedback, scorecards, reports, queue tasks and directly linked operational records. Other organizations remain separate even when they have the same email address. The transaction queues managed files before deleting database metadata. A failed database transaction leaves the files intact.

The worker checks one request per tick and up to ten files at a time. It verifies that each current object is absent after deletion. Missing files are safe to retry. Provider errors are recorded without paths or raw error text. Automatic retries wait five minutes. Only the system worker can remove corresponding failed-job entries.

**Erased** covers the active application profile and the current managed files. It does not certify that every copy everywhere has been destroyed.

- Historical consent and audit ledgers stay append-only and may contain personal data. PostgreSQL policies hide linked entries from application reads, including exports. Privileged database operators can still access the historical records. Financial records and a minimal request receipt remain.
- Separately review unlinked free text, unmatched imports, exported reports, external ATS, email and media providers. Backup copies and noncurrent S3 versions follow their own lifecycle rules. Reconcile erasures before restoring backups to an accessible environment.
- Before go-live, confirm these boundaries and retention exceptions with the customer. Verify S3 delete and absence checks in staging. A forbidden response cannot confirm absence and leaves cleanup pending.

## Local validation

Use only disposable data for deletion tests. The PostgreSQL test harness resets the dedicated test schema. Run `node --test test/privacy.test.js` against a loopback `innoclique_test` instance. For the browser walkthrough, freshly seed that test database again and set `NODE_ENV=test` and `DATABASE_URL` to the test app role. Run `node scripts/check-privacy.mjs` with Playwright and Chromium available. The browser fixture deletes the seeded Maya Chen profile and never targets the development preview. Set `SCREEN_DIR` to save the candidate, administrator and confirmation views.
