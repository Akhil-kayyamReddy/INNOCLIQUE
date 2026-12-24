# Import résumés into a job

Recruiters and organization admins can open **Jobs**, choose a job and select **Import résumés**, including on a job with no applicants. This covers the batch intake and profile comparison workflow in the Statement of Work on pages 4 and 8.

1. Choose up to 25 PDF, DOCX, plain-text, JPEG or PNG files of up to 5 MB each. Select a recruiting source if it is the same for all new applications.
2. Review the OCR text on scanned résumés and tick the confirmation box. Check each name and email. The parser suggests a name from the header and leaves the email blank when it finds multiple distinct addresses. Correct missing or inaccurate details. Choose **Skip this file** to exclude a document.
3. If the email belongs to an existing profile in this organization, select that profile explicitly. You can also choose an applicant already on the job. A new primary résumé replaces the primary designation on the previous file and refreshes the profile match on all of that person's current jobs. The original files remain subject to retention.
4. Select **Import selected**. New applications start at **Applied**. Existing applications keep their stage and recruiting source. No interview is booked and no candidate message is sent. Review each result and retry any files still needing attention. Close the dialog to refresh the job.

## How the review works

Preview reads an uploaded file in memory. It saves no résumé or candidate. The preview score uses the document text. The saved score may differ for an existing candidate because the app also considers their saved summary. The rules use the skills taxonomy, required and optional job skills, and years of experience. Claude assistance is optional. The preview shows which method ran and lets you inspect the excerpts Claude cited. Recruiters review the evidence and decide how to proceed.

Imports run one file per transaction. Invalid files cannot leave behind an empty application. Successfully imported files are excluded from subsequent attempts in the same list. Closing stops the remaining queue after any in-flight request. Two files cannot target one email in a single selection. If a profile or primary résumé changes after review, the recruiter must review it again. The application uses the existing document store, retention settings, audit history and organization access controls.

## Read a scan

Apply migration 027 with `npm run db:migrate`, then restart the API and worker. The container image includes Poppler and Tesseract. For a native installation make `pdftocairo` and `tesseract` available on the server PATH, including English recognition data. On Debian or Ubuntu install `poppler-utils tesseract-ocr tesseract-ocr-eng`.

The server reads embedded PDF text first. It renders pages with no text and checks sparse pages in PDFs with images. It also reads JPEG and PNG résumés directly. Tesseract runs locally in English. Files pass between processes in memory. Job descriptions, portfolios and identity documents are excluded from this OCR flow.

- Limits are 50 PDF pages, six scanned pages per résumé, 16 megapixels and 9,000 pixels per side for standalone images. Each server processes two OCR requests at a time and allows 30 seconds per document. Retry a busy request or split a long scan.
- Check spelling, contact details and skills against the original. A document with no readable text cannot create a new application. Attachments without text leave existing scores unchanged. There is no malware scanning.
- To process an older file, open **Candidates → Resume & Documents → Recheck résumé** on the primary résumé. This reads the stored file again and updates the extracted text and matches across active jobs. It preserves the original file, expiry, application stages and recruiting sources.

## Enable Claude assistance

For a deployment approved to share résumé data with Anthropic, set `RESUME_CLAUDE_ENABLED=true`, provision `ANTHROPIC_API_KEY` via server secrets, choose an `AI_MODEL` that supports [structured outputs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs) and set `DEV_LOGIN=false`. Restart the API. The flag applies across the deployment and defaults to off. Demo sign-in always uses local matching. No browser receives the API key.

When enabled, previewing, uploading or rechecking a résumé can send up to 12,000 characters of filtered résumé text and up to 60 unique job skills to Claude. The app removes common contact fields, known names, addresses containing @, phone-like strings and links. Filtering may miss personal information. The original file, profile summary and candidate IDs are excluded. No external model is called for summary-only entry or CSV import.

Claude returns skill indexes and quoted evidence. The server validates the schema, checks the indexes and verifies that each quote appears in the submitted text. A matching excerpt does not establish proficiency. Only recognized job skills can supplement the local calculation. The model cannot supply a score, change stages, reject applicants or send invitations. Review the evidence against the original. Preview results can differ from the final match when the saved profile has a summary or other applications.

Recruiters see **Claude assisted**, **Skill rules** or a fallback label on the job and candidate screens. A refusal, malformed response, timeout, invalid quote or provider error falls back to local scoring. An in-process cache reuses validated results for five minutes when the organization, model, requirements and filtered input match. It keeps a digest and numeric positions. The AI usage log records reported token counts and cost estimates. Live billing and model quality need separate checks in an authorized environment.

## Verification

Use the disposable `innoclique_test` database. Run `node --test --test-concurrency=1 test/resume-ocr.test.js test/resume-import.test.js test/documents.test.js test/queue-and-import.test.js`. Run `node scripts/check-resume-import.mjs` separately with Playwright installed, a loopback test database and optional `CHROMIUM_PATH` and `SCREEN_DIR`. The browser check imports fictional profiles, including a corrected email and a profile already in another job. It exercises actual scan recognition and a simulated Claude response without contacting Anthropic.
