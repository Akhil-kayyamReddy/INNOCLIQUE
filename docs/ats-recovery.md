# ATS callbacks and recovery

The Phase 1 ATS integration on SOW pages 3–4, 7 and 14 covers candidate intake, interview status and report links. Use [the OpenAPI 3.1 contract](../public/ats-openapi.json) or download it from **Settings & Team → ATS API Engine**. The contract describes the four public operations, their required key scopes, the seven subscribable events and the test event. Customer-specific ATS connectors are separate.

## Receive a report

1. Create a tenant API key with `reports:read` and keep it on the receiving server. Set up an HTTPS webhook, select `report.ready` and store its signing secret securely. Existing subscriptions stay unchanged.
2. Verify each incoming delivery using the raw body, timestamp and signature described in the contract. Use the delivery ID as a durable deduplication key. Store accepted work before returning a 2xx response. Return success for an already accepted ID.
3. `interview.completed` marks the end of the interview. `report.ready` is emitted by the report worker in the same transaction as the saved AI report. Human feedback can arrive separately as `scorecard.submitted`. Handle late or out-of-order events.
4. Use the verified interview ID to fetch `GET /api/v1/ats/reports/{interviewId}` from your configured API origin with a bearer key. The callback includes `report_api_url` for the API and `report_url` for a signed-in reviewer. Neither URL grants access. Final decisions stay with reviewers.

## Recover a failed delivery

Open **Webhook deliveries** as an organization admin. Select the webhook and **Failed**. Use **Next** for older results. The status and attempt count reflect the current cycle. A pending delivery has made zero attempts.

- Automatic retries follow delays of 1, 5, 30, 120 and 720 minutes. The sixth failed attempt ends the cycle. The test button makes a single synchronous request. Send a fresh test after addressing a receiver problem.
- Check downstream logs by delivery ID first. A lost acknowledgment can leave an event processed at the destination but marked failed locally.
- Choose **Replay** and confirm. The server checks the current state, tenant, subscription and original destination. It queues one fresh cycle and records the administrator in the audit trail. Refresh to check progress. The same delivery ID, event ID and body are reused with a fresh signature timestamp. The current signing secret applies.
- A disabled or unsubscribed destination must be re-enabled or subscribed before replay. Changing the destination URL permanently blocks replay of earlier events, even if the URL is restored. Older deliveries without a destination version are view-only. AI Workspace callbacks are managed separately.
- Closing an admin dialog without confirming sends nothing. Never replay a processed event unless the receiver safely deduplicates it.

## Rollout and verification

Drain or stop old workers before applying migration 029 and deploy matching web and worker code together. Migration 029 marks previously stranded failed test events as final. It queues no outbound requests. Ensure the public application base URL is correct. Verify credentials and failure recovery with an authorized staging endpoint before enabling a customer integration.

On a disposable local `innoclique_test` database run `node --test --test-concurrency=1 test/ats-recovery.test.js test/ats-webhooks.test.js test/ai-workspace.test.js test/privacy.test.js`. Run `node scripts/check-ats-recovery.mjs` separately with Playwright available. These checks use loopback receivers and reset the test database. They cover delivery, signatures, backoff, concurrent replay, stale requests, tenant boundaries, subscription changes, report retrieval and the admin workflow.
