# Interview integration and validation guide

This is the Express/PostgreSQL implementation. The original Statement of Work accompanies the review bundle separately. The existing Next.js, Cognito and DynamoDB implementation stays independent. Its M1 reports describe that project. This guide records what can be checked in this checkout.

## Local walkthrough

1. Follow the README setup and run `npm run db:migrate`. Migration 011 extends existing tenant-scoped tables. Never seed an existing environment that contains data you need.
2. In a disposable development environment only, run `npm run db:seed` and `npm start`. Open `http://localhost:3000/join/dev-invite-rohan` for the AI avatar or `/join/dev-invite-maya-chen` for the human room.
3. Request the email code and enter it. Read the consent choices. With motion consent, a browser with a working camera asks for one blink and a randomized head turn. Allow up to 18 seconds after the model loads. If the check is unavailable or incomplete, the candidate can continue and staff can review it.
4. The 3D interviewer runs locally with Three.js and WebGL. An SVG portrait takes over if WebGL is unavailable. Mouth animation follows audio playback or browser speech synthesis. Skip or replay the question as needed. Speech recognition depends on browser support. Read the prompt and submit a typed answer when speech is unavailable. Browser speech services can send audio off-device. The avatar does not join VideoSDK as a separate participant.
5. After completion, an authorized recruiter or assigned interviewer can open Reports and download WebVTT captions. The API uses the requesting participant for speaker attribution. Captions use elapsed time from the interview start and approximate cue durations where speech boundaries are unavailable.

## Private interviewer notes

Apply migration 031 before updating the app and worker. For a local walkthrough, sign in as **Avery Brooks** (Internal Interviewer), open the assigned **Maya Chen** interview and join the human video room. Choose **Notes** in the bottom toolbar. Select a question and enter evidence. Strengths and areas to explore apply to the entire interview. Wait for **Saved** before navigating away. When sharing a screen, keep the private panel out of the shared view.

The server accepts edits only from the assigned host during the call. Each save checks the last revision. If another tab saved first, copy your changes before reloading. A failed save at the end of a call lets you return to your notes or explicitly end without saving. After the call, **Do Later** keeps the saved private copy available until submission or expiry. Add individual observations to feedback, review the score and recommendation, then submit. Unselected observations stay out of the scorecard. A successful submission removes that reviewer's private copy.

Use a disposable local database for the automated walkthrough. With Playwright installed, run `node scripts/check-interviewer-notes.mjs` using the same test database settings as the room tests. Set `CHROMIUM_PATH` for a custom executable and `SCREEN_DIR` for screenshots. This script resets and seeds the test database and uses synthetic media.

## Skill ratings

After a human interview, open **Interviews → Give Feedback**. In **Skill ratings**, select a skill from the job or add a custom skill. Choose the category, enter a score from 0 to 100 and optionally add evidence. Only rate skills you assessed. A zero counts as a score. Remove a row to leave the skill unrated. The form accepts up to 30 distinct skills, with up to two decimal places per score. AI drafting leaves these ratings untouched.

Submit the scorecard to share the ratings and evidence with authorized report viewers. **Edit Feedback** restores your own score, recommendation, comments and ratings. If another tab saved changes, copy any new text before reloading the latest version. **Do Later** leaves unsubmitted form edits behind. Private in-call notes have their own save rules.

In **Reports**, open the interview and check the reviewer's skill ratings and the text export. The existing leaderboard averages each of the technical, behavioral and communication categories across submitted reviews. When a category has no ratings it falls back to the human round average. Problem solving and role fit appear in the report without separate weights. The interviewer sets the overall score independently.

The staff endpoint `GET /api/interviews/:id/scorecard` returns the job's suggested skills and the current reviewer's submission in `mine`. The browser posts `version` from that submission or `null` for a new review. A stale version returns HTTP 409. Older callers can omit the version check. On POST, omitting `criteria` keeps existing ratings and sending an empty array clears them. The existing PostgreSQL scorecard tables support this feature without another migration.

Run `node --test test/skill-ratings.test.js` against the disposable test database. The browser walkthrough in `scripts/check-interviewer-notes.mjs` also checks mobile width, editing submitted ratings and viewing evidence as a recruiter.

## Optional in-call camera checks

Apply migration 030 before updating the web app and worker. Existing consent records do not enable in-call monitoring. The optional checkbox starts unchecked. Select **Camera motion check** first to enable it. Leaving **In-call camera checks** unchecked does not block the interview.

The lobby sends `camera_presence` alongside the existing choices. The server records a timestamped receipt after email verification. The participant must present that receipt at join. Only the currently admitted candidate session can use `POST /api/interviews/:id/room/camera-presence`. A new consent submission invalidates the old permission. The candidate can select **Stop camera checks** in the room to stop local processing immediately and record withdrawal. Stopping checks does not turn off the call camera or stop a separately authorized recording.

The browser samples its own active webcam about once per second while the page is visible. It checks permission before analysis and about every ten seconds. A lost connection or failed permission check stops processing. Changes must persist for at least five seconds. The service records changes in face count (none, one or multiple), camera availability, stalled video and withdrawal. It caps ordinary events at 240 per interview and permits withdrawal after the cap. The detector sends no images, landmarks or face templates. Recording and transcription follow their separate controls.

Review **Reports → In-call camera observations** or the text export. Times indicate when the server received the observation, relative to interview start. Gaps do not imply uninterrupted visibility. Camera position, lighting, browser behavior and intentional manipulation can affect results. These observations cannot establish identity or misconduct. They do not enter AI prompts, ATS reports, scores, rankings or hiring decisions.

Run `node --test --test-concurrency=1 test/camera-presence.test.js test/room.test.js test/privacy.test.js test/tenancy.test.js` and then `node scripts/check-camera-presence.mjs` with Playwright and a disposable loopback `innoclique_test` database. The browser script uses Chromium's synthetic camera with the local model. Physical devices, provider integration and identity verification require separate validation.

## Candidate consent and room access

Apply migrations through `019_room_session_verification.sql` before updating the web process. Refresh any existing lobby tabs. Older sessions need a new code. An invitation opened in a different browser session requires fresh verification. Only a hash of the signed session is stored on the OTP and participant records.

1. Request a code at `POST /api/interviews/:id/room/otp` when the lobby indicates that one is needed.
2. Send `code` and `consents` to `POST /api/interviews/:id/room/consent`. An already verified session may omit the code. The response contains `consentId` and `recordedAt`. This saves the candidate's choices without admitting them to the call.
3. After success, run the local motion check only with the corresponding permission. Changing a checkbox stops the check. Review and submit the choices again to continue. The original submission stays in the audit history.
4. Send the same choices and receipt to `POST /api/interviews/:id/room/join` along with device status and the optional motion outcome. The server checks the latest receipt against the candidate, interview, policy and choices. It expires after ten minutes. A client that skips motion analysis can still submit the code and choices directly at join.
5. For a human interview, the browser enables captions once the candidate joins with consent. The API also checks the candidate's presence and consent before accepting speech. Explicit departure disables browser captions. A disconnected device may require separate provider recovery.

Run `scripts/check-avatar.mjs` as described below against a disposable database. The script also uses two browser sessions for the human room. It checks host caption activation and candidate departure using simulated recognition, then verifies OTP rejection, interruption and retry in the avatar lobby.

## Preview roles

Development sign-in switches the server session to the selected demo account. Use **Preview as** to compare accounts under the same role. Confirm the person and organization in the sidebar before editing data. Other tabs in the same browser profile share the session.

Section 3.1 of the Statement of Work lists six core roles. The preview puts administrators first and groups the additional AI Operator account separately for the AI workspace described in section 4.3. Display order has no effect on permissions.

| Group | Preview role | What to try |
|---|---|---|
| Administration | Platform Superadmin | Review organizations, plans, expert applications and background jobs. |
| Administration | Organization Admin | Check Settings & Team and compare the two seeded organizations. |
| Hiring & interviews | Recruiter | Open a job, check its candidates and review the work queue. |
| Hiring & interviews | Internal Interviewer | Review assigned interviews, availability and My Reports. |
| Hiring & interviews | External Expert | Check onboarding, earnings and assigned reports. |
| Hiring & interviews | Candidate | Review My Interviews and try Avatar Practice. |
| AI workspace | AI Operator | Compare AI Interviews with Interviews, open the Question Bank and try Avatar Practice. |

## Talking to Mira

In **Avatar Practice**, use **Play question** to hear Mira. You can type without granting microphone access. For a spoken answer, press **Speak answer**, allow microphone access and press **Stop recording** when done. Review or correct the transcript before selecting **Send answer**. You can add another spoken segment to your draft. Each recording lasts up to 60 seconds. Sending the answer plays the follow-up. Finish to review your responses. Starting over or leaving the page clears practice answers. Practice never starts the camera or creates a scored interview.

Practice uses local MP3 files and a three-question script. Simple rules select follow-ups about teamwork, technical decisions or outcomes. Changing an earlier answer can change the follow-up and clear later drafts. To regenerate the clips after editing `public/js/practice-prompts.js`, run `node scripts/practice-audio.mjs` on Windows with an English voice, Windows PowerShell, System.Speech and FFmpeg available.

On a Windows loopback development server with development sign-in enabled, candidates and AI operators can use the local speech endpoints. The browser sends mono PCM audio to the preview server on this computer. Windows dictation uses an installed US English recognizer. The app keeps the audio in memory during transcription and discards it. Recognition quality varies by microphone and accent. Dynamic interview prompts use an installed Windows voice. The real room saves submitted answers under the interview's normal transcript rules.

The Windows endpoints are disabled in production. Practice clips still play there. Dynamic speech and microphone transcription outside the local preview depend on browser support and may use a network service. If the browser blocks microphone access, allow it for the site or type instead.

## VideoSDK

Set server-only `VIDEOSDK_API_KEY` and `VIDEOSDK_SECRET`, then schedule a **new** interview. Existing local rooms retain their local IDs. Turn on `VIDEOSDK_TRANSCRIPTION=true` only after approving provider costs and data handling. It defaults to false. The host requests meeting-wide English transcription when the candidate joins a human interview. Candidate and host forward their own final caption events. The CC control changes local visibility when provider transcription is enabled. The host requests a stop when the candidate leaves or the host exits. Check provider state after a browser crash. Browser-generated events are not proof of what a speaker said.

Use two test browsers with separate accounts. Confirm consent precedes candidate media access, both peers receive audio and video, mute and camera controls work, both speakers appear once in the transcript, and leaving stops transcription. Confirm the export under the correct tenant and verify cross-tenant denial. Verify actual charges, server location, recording and retention separately. The current application does not start a cloud recording or ingest provider recording files.

References: [VideoSDK JavaScript setup](https://docs.videosdk.live/javascript/guide/video-and-audio-calling-api-sdk/quick-start), [token roles](https://docs.videosdk.live/api-reference/realtime-communication/intro/) and [realtime transcription](https://docs.videosdk.live/javascript/guide/video-and-audio-calling-api-sdk/transcription-and-summary/realtime-transcribe-meeting).

## Motion and privacy

The detector adapts the local M1 tracker. The bundled MediaPipe Face Landmarker model came from the supplied platform's public/models directory. SHA-256 is `64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff`. The runtime and WebAssembly files are served from the pinned npm package. Review the [model source](https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task) and redistribution terms before external distribution.

Motion analysis runs in the browser. Only the outcome is sent as motion evidence. It stores no frames, face vectors or identity scores. The application CSP blocks the runtime's external telemetry endpoint. The browser can misreport its result. Treat it as an advisory signal only. It does not certify liveness, match identity, or prevent replay. Historical demo scores remain labeled as simulated. Confirm accessibility, real faces, camera denial, revocation, and review procedures before a pilot.

## Local checks

Run `npm test` against the dedicated test database. The suite resets it. The optional smoke test uses Playwright 1.65.1 with synthetic camera and microphone input. Install Playwright separately and install its Chromium binary. In a shell with `NODE_ENV=test` and `DATABASE_URL` pointing to the **freshly seeded disposable** loopback demo database, run `node scripts/check-avatar.mjs`. It consumes a demo code, joins the seeded avatar interview and submits an answer. Simulated speech events exercise replay, dictation and mute without a voice service. Verify actual speech and microphone quality manually on a supported device. Set `SCREENSHOT` to save a preview. Use fresh demo data for each repeat.

With a seeded development server running and the same Playwright installation, run `node scripts/check-roles.mjs`. It uses `http://127.0.0.1:3010` by default. Set `PREVIEW_ORIGIN` to the loopback URL with your chosen port. This checks role navigation, tab loads, account switching and practice controls. It does not submit changes through every form.

For the Windows development preview, run `node scripts/check-speech.mjs` with the same Playwright setup. This disables browser speech synthesis, plays the opening clip to completion and feeds generated audio into a synthetic microphone. It checks transcription, editing, follow-ups, review and reset. It does not access the physical microphone.

## AWS infrastructure

In `infra`, run `npm install` and `npm run synth` with Node 22. Synthesis creates a CloudFormation template locally. No AWS calls or resource creation are needed for synthesis with the dependencies installed.

The CDK stack targets Mumbai (ap-south-1). It creates a Fargate cluster with separate web and worker services, two task definitions, IAM roles and policies, a private versioned KMS-encrypted S3 bucket with TLS enforcement, logs and CPU alarms. Noncurrent versions expire after seven days. Review legal retention requirements before deployment. The stack retains the bucket and key on removal.

Supply existing private subnets with outbound access, a task security group permitting port 3000 only from the load balancer, an HTTPS listener with an IP target group on port 3000 checking /readyz, a digest-pinned ECR image, a public HTTPS origin, a verified SES identity and sender, and a Secrets Manager ARN in the same region. Use the default Secrets Manager key or grant the execution role access to the customer key. Store DATABASE_URL, JWT_SECRET, APP_ENCRYPTION_KEY, VIDEOSDK_API_KEY, VIDEOSDK_SECRET and ANTHROPIC_API_KEY as JSON fields. Use empty strings for disabled optional providers. Do not pass migration credentials to the tasks.

Provision PostgreSQL with pgvector and separate owner and application roles first. Run migrations from a protected release job. Configure backups, recovery, alarm destinations, proxy settings and an approved egress policy. No AWS resources were deployed. An actual staging rollout, live service checks and rollback rehearsal remain required. The Fargate design preserves the existing HTTP streams and worker architecture. The SOW's API Gateway, Lambda, Step Functions and Cognito design would require a separate migration.
