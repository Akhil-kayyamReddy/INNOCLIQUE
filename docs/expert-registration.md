# Expert registration and review

## Local walkthrough

Run `npm run db:migrate` with the schema owner and restart the application. Migration 016 adds a separate expert signup OTP purpose, the self-registration timestamp and platform document access records. Existing users retain their accounts and roles. Do not reseed an existing database.

1. Open `/#/apply-expert` in a signed-out browser. Use a new email address. In development use fictional details and test files only. The demo can show its six-digit code on screen. New codes expire after ten minutes. Resending invalidates previous codes. The service limits signup messages to five per address in a fifteen-minute window.
2. Verify your email, complete the profile, submit the requested document and add a weekly window. Return to the application, complete availability and consent to a short recorded introduction. Sign in with a normal login code to resume later. Existing accounts cannot be replaced by applying again.
3. In a separate browser profile, sign in as a platform administrator. Open **Expert Review** and download the pending attachment. Inspect it before choosing **Verify** or **Request replacement**. Only a platform administrator with an access record for that document can decide. A rejected document reopens the document step. A current recorded introduction can be reused after a correction.
4. Review the introduction and application. Approval requires completed onboarding, recorded verification, at least one verified document, no pending documents and an active availability window. A download record shows file access only. Verification is a manual reviewer decision.
5. Approval leaves the applicant outside all organizations. An organization administrator can invite the approved address under **Settings & Team** as an external expert. Sign in again to accept the invitation and access assignments. Rejecting or suspending a self-registered expert suspends their active and invited external-expert memberships.

## Checks and deployment

Run `npm test` with the disposable test database. With Playwright and Chromium installed, run `node scripts/check-expert.mjs`. It resets and seeds the loopback innoclique_test database, uses synthetic media and a test document, and checks the applicant and reviewer sessions. No real camera, document or provider is needed.

Public signup defaults on in development and off in production. Set `EXPERT_SIGNUP=false` to hide the form and disable both signup endpoints. Existing applicants retain normal sign-in access. Before enabling `EXPERT_SIGNUP=true` in production, verify real email delivery and rate limits, turn off demo features, check private storage and key management, and define document retention and deletion procedures. File type and size checks do not scan for malware or authenticate identity. Use approved scanning and safe document handling before accepting external uploads. Review platform administrator access and test replacement, suspension, expiry and recovery in staging. Payout processing remains separate.
