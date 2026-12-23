# Organization Profile and Trust Center

Apply migration 025 with `npm run db:migrate` before starting the updated API. Existing organizations keep their names, billing information, consent options and retention periods. The new website, introduction and privacy fields start empty.

## Organization admins

In **Settings & Team → Organization Profile**, edit the name, industry, HTTPS website and introduction. Review the candidate preview, then choose **Save profile**. A rename preserves the workspace ID. Billing email and GSTIN are private profile fields. Changes apply to future billing snapshots. The profile audit entry lists which fields changed and omits their values.

In **Settings & Team → Trust Center**, enter the privacy contact, HTTPS policy link and message approved by your organization. Review the retention windows and consent requirements, then choose **Save Trust Center settings**. The published settings link shows the information recruiters can see. The previous Compliance & Audit URL also opens this tab.

- Recording and transcription require consent. The data processing and camera check options determine whether a candidate can decline that choice and still join. An optional camera check runs only with permission.
- Retention periods cover recordings, transcripts and boards, and résumés and uploads. Shortening a window can expire existing files. See [candidate erasure and retention](candidate-privacy.md) before changing it.
- Review verified erasure requests below the settings form. Consent totals count recorded choices in the last 30 days. One candidate can make several choices.
- The region label reflects the workspace configuration. Verify actual storage, backups and media processing locations in the deployment environment.

## Recruiters and candidates

Recruiters can open **Organization** for the published details and consent requirements. They cannot edit the organization or see private billing details through this view.

Candidates see the organization's introduction, notice, contact and retention periods on **My Profile → Data & privacy** and before making interview consent choices. A change to the organization name, notice text, privacy URL, contact, required choices or retention periods changes the notice version. Candidates with an outdated lobby must reload and review the new information before joining. The application stores a snapshot of the displayed privacy terms with the recording consent receipt. Changes to external content at the same URL are outside this snapshot.

## API and testing

- Admins read and replace the profile with `GET` and `PUT /api/settings/organization`. Include the returned revision and all six editable fields. Send an empty string to clear an optional field.
- Trust Center uses `GET` and `PATCH /api/settings/compliance`. The UI sends the revision to detect concurrent edits. A stale save returns HTTP 409. Reload and review the latest settings before retrying.
- Recruiters and admins read the published projection through `GET /api/organization`.
- Interview clients should send the lobby's `policyVersion` in the consent and join requests. Legacy clients may omit it only when no custom notice, privacy URL or contact is configured. The report retains the original platform policy identifier. The organization-specific revision is recorded separately.

Run `node --test --test-concurrency=1 test/organization-trust.test.js test/privacy.test.js test/room.test.js` against the disposable test database. With Playwright available, `node scripts/check-organization-trust.mjs` exercises desktop and mobile administration, the recruiter view and the candidate lobby. The browser check resets and seeds only the loopback `innoclique_test` database.
