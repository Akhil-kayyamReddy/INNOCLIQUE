# Senoryx interview platform delivery review

This review maps the Statement of Work to the Express and PostgreSQL project through the reminder calls in migration 021. It separates implemented code from tests that require a customer environment. The seven preview profiles cover six core roles and a separate AI Operator view. Preview navigation alone does not establish that each task works in production.

## Next implementation priorities

| Priority | Scope in the Statement of Work | Current evidence | Remaining work |
| --- | --- | --- | --- |
| 1 | Candidate consent and identity, pp. 4–5 and 9 | The lobby now verifies the email code and records choices before local camera analysis. Room admission and verification are session-specific. Human captions wait for consent and entry. | Validate the flow with physical devices and the chosen media provider. The local blink and head-turn check cannot establish identity or provide continuous anti-spoof monitoring. Keep hiring decisions with people. |
| 2 | Retention and erasure, p. 9 | Independent retention windows, candidate email verification, admin review, access revocation, file cleanup with retries and an audit receipt are implemented. | Validate retention exceptions and restricted ledger handling with the customer. Test S3 versions, backups, restore procedures and deletion with external recipients in staging. |
| 3 | Production interviews and handover, pp. 3–4, 9–10 and 14 | The app has job setup, question generation, scheduling, queue claims, human and AI rooms, a whiteboard, recording clips, transcripts, reports and ATS webhooks. Local checks exercise key flows. | Run all three interview modes from invitation to export with live media, email delivery and provider failures. Verify reconnects, actual audio in recordings, remote sharing, transcript quality and signed callbacks with retries. Complete API specs and the acceptance evidence package. |
| 4 | Deployment and operations, pp. 2–3, 9–10 and 14 | The Express app uses PostgreSQL and an AWS Mumbai Fargate template. The proposed Next.js, Lambda and Cognito architecture differs from the selected implementation. | Confirm the architecture with the customer. Deploy to authorized staging, exercise two isolated tenants, test alerts, load and recovery, restore a backup, rehearse rollback and complete security review and UAT before launch. |
| 5 | Hiring operations and communications, pp. 4–5 and 8 | Bulk uploads to existing candidates, matching, ranking, comparisons, availability, booking changes, question banks, email/SMS/WhatsApp adapters and [one-hour IVR reminders with recruiter follow-up](ivr-reminders.md) exist. | Validate realistic resume batches, calendar conflicts, self-scheduling, live messaging and Twilio calls in staging. Check conversion and sourcing dashboards and tenant profile controls against acceptance examples. |
| 6 | Expert marketplace and billing, pp. 5 and 8 | Application, KYC review, introduction video, availability, earnings, sandbox invoices, credit checkout and payout simulation exist. | Complete provider-backed payment and payout handling, validate invoice requirements, test reconciliation and confirm the expert verification process. Sandbox success does not transfer money. |
| 7 | AI console and public pages, pp. 5 and 8 | Platform administrators can manage voice profiles and review aggregate usage. The app has a branded login and expert application. | Add tenant-scoped operator controls for secrets and post-call webhooks, test per-provider cost data, and complete product/pricing pages, ROI calculator, FAQs, articles, contact and CRM demo booking. Coordinate these pages with the existing Senoryx website. |

## Verification and boundaries

- The [room walkthrough](interview-integration.md) describes the new consent API, browser tests, provider setup and local 3D avatar.
- The [release checklist](release-verification.md) covers testing, backups and deployment work. The [billing guide](billing-sandbox.md) distinguishes simulations from provider transactions.
- The [candidate privacy guide](candidate-privacy.md) lists the reviewed deletion scope, retained data, failure handling and browser checks.
- No production rollout, live payment, external notification or formal customer sign-off is implied by these local checks.
