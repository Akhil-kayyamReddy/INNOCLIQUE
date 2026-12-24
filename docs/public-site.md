# Public interviews page and demo inquiries

The public product, pricing, resources and booking sections at `/interviews/` cover the prospective customer workflow on SOW pages 5 and 8. The existing sign-in URL and invitation links still work. The public site lives in the Express app. Publishing it on the Senoryx domain is a separate deployment step.

## Platform Superadmin

1. Run `npm run db:migrate` before deploying the API. Migration 028 creates the shared sales calendar and inquiry records. It leaves existing prices private and schedules no demos.
2. In **Plans & Billing**, mark a plan **Active** and **Public**, then save. This publishes its name, monthly INR price and included credits. Clearing **Public** hides it without changing customer access. Only publish approved prices. If none are published the page offers a quote request.
3. Under **Demo inquiries**, publish a future half hour up to 90 days ahead. Times are stored as UTC instants and displayed in the viewer's browser time zone. One shared calendar allows one reservation per slot. A visitor can also request another time by email.
4. Check **New** regularly. Contact the visitor to verify their email and share any meeting link. Record follow-up with **Mark contacted** or **Confirm demo**. Only future reserved slots can be confirmed. Updating the inbox sends no messages. There is no automatic external calendar or HubSpot sync.
5. Closing an inquiry releases its future slot. Notify the visitor first. Withdraw an open time to stop offering it. Delete a closed inquiry to remove its stored name, email, company, message and reservation history. Agree a retention schedule and assign responsibility before launch.

## What visitors see

Visitors can try each interview format through illustrative prompts, read two hiring guides and FAQs, estimate monthly savings and send a question or reserve a time. The calculator uses examples that the visitor can change. It does not store inputs, assume a credit conversion or predict hiring outcomes.

- Staff hours saved equal monthly interview count multiplied by the drop in staff minutes per interview, divided by 60.
- Net savings equal the value of those hours less total monthly platform costs. ROI is net savings divided by cost, expressed as a percentage. A zero cost leaves ROI undefined.

## Boundaries and checks

The built-in inquiry inbox is the CRM for this workflow. It does not create candidate records. Contact details are unverified and accessible to platform administrators only. Use fictional data wherever demo sign-in is enabled. Disable development access before accepting real requests.

The public catalog returns approved plan fields and open slot IDs and times. The inquiry endpoint accepts a limited JSON body with consent and permits eight attempts per IP per 15 minutes per app process. Configure trusted proxy handling and shared abuse protection at the edge before scaling. Confirm the public notice, retention, sales owner, pricing, domain and CRM integration preferences before release.

Run `node --test test/public-site.test.js` and then `node scripts/check-public-site.mjs` with Playwright and the disposable loopback `innoclique_test` database. Both reset the test database. The browser test uses two independent sessions and fictional data, covers publishing, ROI, demo reservation, contact, confirmation, closing and withdrawal, and supports optional `SCREEN_DIR` and `CHROMIUM_PATH`.
