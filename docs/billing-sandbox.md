# Billing sandbox

Use a development database with migration 017. Run `npm run db:migrate` and restart the application. Do not reseed an existing database. The sandbox updates subscriptions, coupon counts, the immutable credit ledger and payout statuses in the selected database. Use a separate database for production.

## Local walkthrough

With `NODE_ENV=development` and `BILLING_MODE=demo`, sign in as **Isha Rao** and open **Settings & Team → Billing (INR)**. Choose **Add credits**, enter 10 and apply `LAUNCH10`. On the seeded Launch plan, the review shows ₹1,500 before discount, ₹150 discount, ₹243 estimated GST and ₹1,593 total. You can edit before committing. Create a test order and reload the page. A pending order reserves its coupon and blocks another checkout for the same organization.

- **Simulate failure** closes the order and releases its coupon. Balance and subscription stay unchanged.
- **Simulate payment** completes the order and adds credits once. The invoice link downloads a plain-text summary. Sandbox entries are excluded from platform revenue.
- **Renew** and **Switch plan** purchase one month starting at settlement. The previous term ends immediately and the remaining credit balance carries forward. The demo has no proration, refund, recurring charge or automatic renewal. A credit purchase uses the current plan's monthly price divided by included credits. The sandbox applies the existing 18% estimate after the discount. These are demo assumptions. The summary is not a tax invoice.

In **Morgan Hale → Plans & Billing**, find a processing payout such as INV-2041. Simulate failure, retry, and simulate settlement. A completed entry is final. **Alex Morgan → Earnings** shows the result and the demo reference in the downloadable invoice. No bank instruction is generated. Platform reviewers cannot see bank account details in the payout list.

## Optional Razorpay test mode

Set `BILLING_MODE=razorpay_test` with a test key ID beginning with `rzp_test_`, its secret, and an independent webhook secret. Use private environment configuration. Missing values or a live key ID disable checkout. `BILLING_MODE=disabled` turns off the payment controls. Production disables sandbox checkout, webhooks and payout simulations regardless of credentials.

The server creates [standard test payment links](https://razorpay.com/docs/api/payments/payment-links/create-standard) for the server-calculated amount in paise, with a one-hour expiry, partial payments off and customer notifications off. Open the hosted test link from the pending order. Never enter real payment credentials in this demo.

Configure the test account to deliver [payment link events](https://razorpay.com/docs/webhooks/payment-links) to the HTTPS endpoint `/api/billing/razorpay/webhook` for paid, expired and cancelled links. The receiver [checks the signature over the raw request body](https://razorpay.com/docs/webhooks/validate-test) before parsing. It validates the link reference, amount, currency and captured payment. Failed attempts can be retried while the link is pending. Cancellation or expiry releases its coupon.

**Refresh status** uses the [stored provider link ID](https://razorpay.com/docs/api/payments/payment-links/fetch-id-standard) for server-side reconciliation. This also works in a local test environment without a webhook receiver. Resolve pending orders before changing modes. If a network error occurs during link creation, check the test account for orphaned links. An unreturned link has no local checkout and cannot grant credits.

## Verification

Run `npm test` with a disposable PostgreSQL test database. The integration tests use mocked payment links and signed fixtures. With Playwright and Chromium available, `node scripts/check-billing.mjs` resets only the loopback innoclique_test database and checks organization, platform and expert screens. No provider credentials are needed.

Before any rollout, validate the hosted flow with an approved test account and review pricing, cancellation, coupon policy, credit expiry, tax documentation, payout authorization and reconciliation. This build does not make live payments or implement automatic withdrawals.
