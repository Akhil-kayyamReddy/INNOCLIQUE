# AI Workspace

The AI Operator and Organization Admin can open **AI Workspace** from the sidebar. Choose Nila Patel in the demo to try the operator view. The platform administrator still publishes the shared voice catalog.

## What to try

1. Review completed voice and avatar calls, session minutes, provider quantities and estimated INR costs for the last 30 days. Imported usage and model requests outside of interviews appear in the table. The top call counts come from completed interviews.
2. In **Voice library**, select an active profile and save the rates per minute. A blank rate leaves the cost unknown. Zero means free. A new rate applies when a call completes and leaves earlier usage entries unchanged. Browser speech uses the profile locale to find a compatible installed voice. Local speech uses the system voice. Hosted provider-specific voices need a separate integration.
3. In **Keys & webhooks**, the demo supports a sample key and a simulated destination. Connect, dismiss the one-time signing key, send a test and refresh the delivery list. The worker verifies a simulated signature locally.
4. Disable or rotate the webhook. Existing pending and retrying events for that destination stop. Replacing the destination generates a new signing key. A request already accepted by a receiver cannot be recalled.

## Deployment

Apply `022_ai_workspace.sql` before restarting the web app and worker. Use the same protected `APP_ENCRYPTION_KEY` on both. Keep development login off for real integrations. The production workspace accepts an Anthropic API key for interactive interview turns. The key is encrypted and the API only reports whether it exists and when it changed. Removing the workspace key restores the existing platform fallback. Job generation, reports and Copilot continue to use the platform configuration. The existing model pricing assumptions and exchange rate produce estimates. Use provider invoices for reconciliation.

Provide the same `AI_CALLBACK_TARGETS` environment value to both processes. The value is a JSON object mapping organization UUIDs to arrays of approved HTTPS endpoints. Omit credentials, query parameters and fragments. An empty object disables external destinations. Restrict outbound networking to approved receivers.

```json
{"00000000-0000-4000-8000-000000000001":["https://receiver.example.org/ai/completed"]}
```

An operator chooses one destination per organization. Copy the signing key when connecting or rotating. The application does not show it again. The receiver must verify the existing `X-Innoclique-Signature` on the raw request body, check the timestamp and deduplicate by delivery ID. A successful response is HTTP 2xx. Failed requests use the existing six-attempt webhook schedule. Receiver response bodies are discarded.

A completed AI interview produces an `ai.call.completed` event. Its data contains `interview_id`, `mode`, `duration_seconds` and `ended_at`. No recording, transcript, join link, applicant name or score is included. Tests produce `ai.call.test` with synthetic values. Human interviews continue through the existing ATS path. Candidate erasure removes linked local delivery payloads. External recipients manage previously received copies.

## Verification

Use the disposable loopback `innoclique_test` database with `TEST_DATABASE_URL` and `TEST_MIGRATION_DATABASE_URL`. Both checks reset and seed it. Run them separately.

- `node --test test/ai-workspace.test.js` exercises isolation, encrypted key storage, cost calculations, delivery signatures, rotation, retry and disable behavior.
- `node scripts/check-ai-workspace.mjs` uses Playwright with optional `CHROMIUM_PATH` and `SCREEN_DIR`. It checks desktop and mobile controls.

Validate the approved endpoint, live model response, key rotation and provider billing against staging accounts before production use.
