# Import résumés into a job

Recruiters and organization admins can open **Jobs**, choose a job and select **Import résumés**, including on a job with no applicants. This covers the batch intake and profile comparison workflow in the Statement of Work on pages 4 and 8.

1. Choose up to 25 PDF, DOCX or plain-text files of up to 5 MB each. Select a recruiting source if it is the same for all new applications.
2. Check each name and email. The parser suggests a name from the header and leaves the email blank when it finds multiple distinct addresses. Correct missing or inaccurate details. Choose **Skip this file** to exclude a document.
3. If the email belongs to an existing profile in this organization, select that profile explicitly. You can also choose an applicant already on the job. A new primary résumé replaces the primary designation on the previous file and refreshes the profile match on all of that person's current jobs. The original files remain subject to retention.
4. Select **Import selected**. New applications start at **Applied**. Existing applications keep their stage and recruiting source. No interview is booked and no candidate message is sent. Review each result and retry any files still needing attention. Close the dialog to refresh the job.

## How the review works

Preview reads an uploaded file in memory. It saves no résumé or candidate. The preview score uses the document text. The saved score may differ for an existing candidate because the app also considers their saved summary. The rules use the skills taxonomy, required and optional job skills, and years of experience. The app does not send these résumés to an LLM. Recruiters review the evidence and decide how to proceed.

Imports run one file per transaction. Invalid files cannot leave behind an empty application. Successfully imported files are excluded from subsequent attempts in the same list. Closing stops the remaining queue after any in-flight request. Two files cannot target one email in a single selection. If a profile or primary résumé changes after review, the recruiter must review it again. The application uses the existing document store, retention settings, audit history and organization access controls.

Image-only scans require a searchable replacement to create an application. An existing applicant can receive a scan without changing their score. There is no OCR or malware scanning in this flow.

## Verification

Use the disposable `innoclique_test` database. Run `node --test --test-concurrency=1 test/resume-import.test.js test/documents.test.js test/queue-and-import.test.js`. Run `node scripts/check-resume-import.mjs` separately with Playwright installed, a loopback test database and optional `CHROMIUM_PATH` and `SCREEN_DIR`. The browser check imports fictional profiles, including a corrected email and a profile already in another job.
