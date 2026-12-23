# Two-way interview reminders

An organization admin can enable personalized one-hour SMS reminders. The standard SMS template stays in use until the admin switches on the assistant. Each new reminder starts a conversation under **Alerts & Comms → SMS replies**. Recruiters and organization admins can reply while the interview is scheduled and upcoming.

## Try the local demo

With development login enabled, sign in as Isha Rao and open **Alerts & Comms → SMS replies**. Try **YES**, **What time is it?**, **Can we reschedule?**, **Call me** or **STOP**. This sample uses local templates and rules. It creates no tasks, sends no texts and makes no model requests.

## Configure staging

1. Apply migration 023 with `npm run db:migrate`. Start the API and the worker (`npm run worker` for a separate process).
2. Use `DEV_LOGIN=false` and set `APP_BASE_URL` to the public HTTPS origin. Supply `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_SMS_FROM` and `ANTHROPIC_API_KEY` through server secrets. The API and worker need consistent configuration, including `APP_ENCRYPTION_KEY`. Use a two-way SMS number in E.164 format. The interview workspace model setting is independent of `SMS_CLAUDE_MODEL`, which defaults to `claude-haiku-4-5-20251001`.
3. Configure the Twilio number's [incoming message webhook](https://www.twilio.com/docs/messaging/guides/webhook-request) to POST form data to `https://your-host/api/sms/inbound`. The public URL must match `APP_BASE_URL` plus the path exactly for signature validation. Check which keywords your sender handles and whether [Advanced Opt-Out](https://www.twilio.com/docs/messaging/tutorials/advanced-opt-out) forwards the opt-out event to this endpoint.
4. Review candidate permission for texting and processing free-text replies. In **Alerts & Comms → Notification Rules**, enable **SMS** for the one-hour reminder and **Personalize reminders and handle replies**. Use an approved test handset for the first interview. Check the delivery log, inbox, recruiter queue and usage log. Verify both STOP and START before rollout.

## What the assistant does

The worker asks [Claude Haiku 4.5](https://platform.claude.com/docs/en/models/haiku-4-5/overview) for a greeting and a short preparation tip using the interview format and local time of day. The application inserts the first name, job title, scheduled local time, reference and opt-out instructions. Candidates use their invitation email for the private join link.

| Candidate reply | Result |
| --- | --- |
| YES | Records confirmation in the conversation. |
| TIME or LINK | Returns the scheduled time or directs the candidate to their invitation. |
| RESCHEDULE, NO, CALL or a question | Creates a recruiter task and alert, then acknowledges the request. Only staff can change the booking. |
| STOP or a carrier opt-out keyword such as CANCEL | Blocks SMS from this sender to this recipient across organizations. START or UNSTOP clears the application block. |
| HELP | Returns instructions unless Twilio already handled the request. |

Use “cancel my interview” for a booking request. A standalone CANCEL is treated as an opt-out. The worker handles up to five automatic conversation replies per reminder. The next message flags the conversation for human review.

The application checks the Twilio signature, account, phone numbers and message ID. It looks for a sent reminder from the past 24 hours. If several match, include the reminder reference, for example `YES Ref DECADE202601`. A changed booking, pending erasure, changed number, disabled rule or opt-out blocks further conversation sends. The inbox lists the 40 most recent threads.

## Data handling and fallback

Exact commands use local rules. For other replies, the worker asks Claude to classify the message using [structured output](https://platform.claude.com/docs/en/build-with-claude/structured-outputs). The application writes the response from approved text. If Claude is unavailable or returns unexpected data, local templates and intent rules apply. Unclear replies go to staff.

The application trims incoming text to 1,200 characters and masks common links, email addresses and long numeric strings before storage and classification. Free text may still contain personal details. Candidate erasure deletes the conversation. Message ID hashes and keyed sender/recipient opt-out hashes are independent of candidate profiles. Plan for existing opt-outs before changing the encryption key. Provider-side records have separate retention policies.

Run `node --test test/sms.test.js` using the disposable PostgreSQL test database. The suite simulates both providers. Live model quality, carrier delivery and incoming callbacks require a staging check.
