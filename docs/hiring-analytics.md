# Hiring analytics

Recruiters and organization admins can open **Hiring Analytics** from the sidebar or the pipeline card on Overview. The dashboard and export cover one organization. Apply migration 024 before deploying the feature. It leaves historical recruiting sources blank.

## Reading the report

Pick a job and optional application dates, then choose **Apply**. Both dates are inclusive in the organization's time zone. Later interview and hiring activity still counts for applications received in the selected period. Deleted jobs, deleted candidates and erased candidates are excluded.

| Measure | How it is counted |
| --- | --- |
| Applications | One application per candidate and job. Applying to two jobs contributes two applications. |
| Interview arranged | At least one interview record exists, including invitations, cancellations and no-shows. |
| Interview completed | At least one interview is completed. |
| Scorecard submitted | A completed interview has a scorecard for that application. |
| Hired | The current application stage is hired. This is independent of interview activity. |

The funnel counts each application at most once per step. Its bars show each step as a percentage of applications. The second percentage uses the previous step as the denominator. The comparison table divides completed applications by all applications in each group. Recent applications may still be awaiting interviews.

**Recruiting source** records how a candidate came to a job. **Entry method** records how the application entered the platform. For example, a referral added through a CSV counts under Employee referral and CSV import in the two respective views. If every source is unknown, the page opens with entry methods. The CSV contains both sets of aggregates, the job filter, date range and time zone. It omits names, contact details and candidate identifiers.

## Recording and correcting sources

- Select a source when adding a candidate or importing a batch. Leave mixed batches unclassified and update individual applications later.
- To correct an existing record, open **Candidates → candidate profile → Applications** and choose the recruiting source for that job. Each change saves immediately and is audited. Select **Unknown** to clear it.
- Manual and CSV requests accept the optional field `acquisitionSource`. ATS ingestion at `POST /api/v1/ats/candidates` uses `acquisition_source`. Supported values are `referral`, `job_board`, `careers_site`, `outreach`, `agency`, `campus` and `other`. Existing ATS identifiers and duplicate handling stay unchanged.
- The authenticated dashboard reads `GET /api/hiring-analytics` with optional `jobId`, `from` and `to` parameters. Dates use YYYY-MM-DD. Corrections use `PATCH /api/applications/:id/source` with `acquisitionSource` set to a supported value or null.

## Verification

Run `node --test test/hiring-analytics.test.js` with the disposable PostgreSQL test database. The tests cover access, tenant isolation, date boundaries, repeated rounds, source corrections, audit history and candidate reuse. With Playwright installed and a seeded loopback preview on port 3010, run `node scripts/check-hiring-analytics.mjs` for desktop, mobile and CSV checks.
