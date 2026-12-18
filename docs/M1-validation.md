# Innoclique M1 implementation and validation report

15 December 2026 • Express/PostgreSQL review branch • Base 425471a

**Local integration passed. Live pilot acceptance remains open.** This report covers the GitHub-based version. Results from the independent Next.js implementation were not counted. The accompanying Statement of Work is an unchanged copy with SHA-256 `c0287dbec6ef22deed94523e4134e6c98b372990825c6df43d74e13d7a8a7bd8`.

## What changed

| SOW area | Implementation | Evidence and remaining work |
| --- | --- | --- |
| P1-05 and P1-06, AI voice and avatar | Original SVG interviewer speaks with browser synthesis and moves during speech. AI questions, typed responses and dictation use the existing interview flow. | Chromium loaded the AI Avatar round, displayed a question, accepted a typed answer and returned the next turn. No human listening test or remote avatar stream. |
| P1-07, human interviews | VideoSDK 1.3.3 client configuration, participant IDs bound to room tokens, joined-room checks and explicit connection failure handling. | Local API and room tests passed. Live two-party media, reconnect and quality remain unverified. |
| P1-09 and P1-12, interview evidence | Optional human-room VideoSDK captions, duplicate suppression, per-speaker lines and downloadable WebVTT. AI answers and questions retain their transcript entries. | Simulated SDK event tests and real PostgreSQL report export checks passed. Actual provider transcription, cloud recording, secure playback and recording ingestion remain open. |
| P1-10, liveness | MediaPipe blink and randomized head turn after consent, with outcome saved separately from identity status. Missing data routes to review. | Synthetic camera returned incomplete. Unit tests exercised blink, head turn and multiple faces. No live-person, spoof-resistance or identity matching certification. |
| P1-14 and P1-15, AWS | CDK template targets Mumbai, with private Fargate tasks for web and worker, KMS, S3, CloudWatch and IAM. Existing PostgreSQL and networking are inputs. | Offline synthesis and structural checks passed for 15 resources. No deployment, restore test or operational acceptance. The original Lambda and Cognito architecture is outside this implementation. |
| P1-16 and P1-17, evidence and handover | Browser smoke test, source package, cumulative patch, configuration guide, original SOW and review artifacts. | Live recorded proof and full acceptance are outstanding. |

## Test record

- Node 22.14.0 on Windows with an isolated PostgreSQL 16.16 database and pgvector. Migration 011 applied to the previously seeded 010 database and a repeat found nothing pending. The test harness also exercised clean resets and seeding.
- Final full test run passed 115 of 115 with no skips or failures in 180.7 seconds. This includes the earlier migration, seed, email verification and isolation regression tests. Three focused media tests were rerun after the provider stop handler was added and all three passed. Test totals overlap.
- Two Chromium runs used synthetic devices, blocked external page requests and a local test outbox. The second screenshot shows the elapsed timer, avatar, question and camera outcome. CSP blocked a MediaPipe telemetry attempt. No production email, live provider call, cloud recording or paid cloud resource was used.
- CDK synthesis ran locally with aws-cdk-lib 2.278.0. Static checks covered service count, private task networking, alarms, key creation and exclusion of the migration URL. This does not validate deployment permissions.

## Before launch

1. Review the cumulative patch against the base commit. Run CI and rehearse the database upgrade and rollback using a restored staging snapshot. Never seed a production database.
2. Confirm the AWS hosting choice, provision staging dependencies and verify SES delivery and bounce handling. Schedule new VideoSDK rooms, then test real participants on separate devices, including disconnection and re-entry.
3. Obtain an approved recording and retention design. Capture a consented call and compare both speakers with the exported transcript. Verify playback permissions and data deletion. Validate avatar speech, accessibility and browser compatibility.
4. Pilot motion checks with consenting participants and accessibility alternatives. Treat browser outcomes as untrusted. A validated anti-spoof provider and governance review are required before claiming identity verification.
5. Review all remaining SOW requirements separately. This milestone does not certify the entire recruitment product.

See docs/interview-integration.md in the source package for exact configuration and local verification steps.
