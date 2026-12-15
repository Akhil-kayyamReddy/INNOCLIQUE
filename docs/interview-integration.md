# Interview integration and validation guide

This is the Express/PostgreSQL implementation. The original Statement of Work accompanies the review bundle separately. The existing Next.js, Cognito and DynamoDB implementation stays independent. Its M1 reports describe that project. This guide records what can be checked in this checkout.

## Local walkthrough

1. Follow the README setup and run `npm run db:migrate`. Migration 011 extends existing tenant-scoped tables. Never seed an existing environment that contains data you need.
2. In a disposable development environment only, run `npm run db:seed` and `npm start`. Open `http://localhost:3000/join/dev-invite-rohan` for the AI avatar or `/join/dev-invite-maya-chen` for the human room.
3. Request the email code and enter it. Read the consent choices. With motion consent, a browser with a working camera asks for one blink and a randomized head turn. Allow up to 18 seconds after the model loads. If the check is unavailable or incomplete, the candidate can continue and staff can review it.
4. The SVG interviewer moves during speech synthesis. Speech recognition depends on browser support. Read the caption and submit a typed answer when speech is unavailable. Browser speech services can send audio off-device. The avatar is rendered locally, not published as a separate VideoSDK participant.
5. After completion, an authorized recruiter or assigned interviewer can open Reports and download WebVTT captions. The API uses the requesting participant for speaker attribution. Captions use elapsed time from the interview start and approximate cue durations where speech boundaries are unavailable.

## VideoSDK

Set server-only `VIDEOSDK_API_KEY` and `VIDEOSDK_SECRET`, then schedule a **new** interview. Existing local rooms retain their local IDs. Turn on `VIDEOSDK_TRANSCRIPTION=true` only after approving provider costs and data handling. It defaults to false. The host requests meeting-wide English transcription when the candidate joins a human interview. Candidate and host forward their own final caption events. The CC control changes local visibility when provider transcription is enabled. The host requests a stop when the candidate leaves or the host exits. Check provider state after a browser crash. Browser-generated events are not proof of what a speaker said.

Use two test browsers with separate accounts. Confirm consent precedes candidate media access, both peers receive audio and video, mute and camera controls work, both speakers appear once in the transcript, and leaving stops transcription. Confirm the export under the correct tenant and verify cross-tenant denial. Verify actual charges, server location, recording and retention separately. The current application does not start a cloud recording or ingest provider recording files.

References: [VideoSDK JavaScript setup](https://docs.videosdk.live/javascript/guide/video-and-audio-calling-api-sdk/quick-start), [token roles](https://docs.videosdk.live/api-reference/realtime-communication/intro/) and [realtime transcription](https://docs.videosdk.live/javascript/guide/video-and-audio-calling-api-sdk/transcription-and-summary/realtime-transcribe-meeting).

## Motion and privacy

The detector adapts the local M1 tracker. The bundled MediaPipe Face Landmarker model came from the supplied platform's public/models directory. SHA-256 is `64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff`. The runtime and WebAssembly files are served from the pinned npm package. Review the [model source](https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task) and redistribution terms before external distribution.

Motion analysis runs in the browser. Only the outcome is sent as motion evidence. It stores no frames, face vectors or identity scores. The application CSP blocks the runtime's external telemetry endpoint. The browser can misreport its result. Treat it as an advisory signal only. It does not certify liveness, match identity, or prevent replay. Historical demo scores remain labeled as simulated. Confirm accessibility, real faces, camera denial, revocation, and review procedures before a pilot.

## Local checks

Run `npm test` against the dedicated test database. The suite resets it. The optional smoke test uses Playwright 1.65.1 with synthetic camera and microphone input. Install Playwright separately and install its Chromium binary. In a shell with `NODE_ENV=test` and `DATABASE_URL` pointing to the **freshly seeded disposable** loopback demo database, run `node scripts/check-avatar.mjs`. It consumes a demo code, joins the seeded avatar interview and submits an answer. Set `SCREENSHOT` to save a preview. Use fresh demo data for each repeat.

## AWS infrastructure

In `infra`, run `npm install` and `npm run synth` with Node 22. Synthesis creates a CloudFormation template locally. No AWS calls or resource creation are needed for synthesis with the dependencies installed.

The CDK stack targets Mumbai (ap-south-1). It creates a Fargate cluster with separate web and worker services, two task definitions, IAM roles and policies, a private versioned KMS-encrypted S3 bucket with TLS enforcement, logs and CPU alarms. Noncurrent versions expire after seven days. Review legal retention requirements before deployment. The stack retains the bucket and key on removal.

Supply existing private subnets with outbound access, a task security group permitting port 3000 only from the load balancer, an HTTPS listener with an IP target group on port 3000 checking /readyz, a digest-pinned ECR image, a public HTTPS origin, a verified SES identity and sender, and a Secrets Manager ARN in the same region. Use the default Secrets Manager key or grant the execution role access to the customer key. Store DATABASE_URL, JWT_SECRET, APP_ENCRYPTION_KEY, VIDEOSDK_API_KEY, VIDEOSDK_SECRET and ANTHROPIC_API_KEY as JSON fields. Use empty strings for disabled optional providers. Do not pass migration credentials to the tasks.

Provision PostgreSQL with pgvector and separate owner and application roles first. Run migrations from a protected release job. Configure backups, recovery, alarm destinations, proxy settings and an approved egress policy. No AWS resources were deployed. An actual staging rollout, live service checks and rollback rehearsal remain required. The Fargate design preserves the existing HTTP streams and worker architecture. The SOW's API Gateway, Lambda, Step Functions and Cognito design would require a separate migration.
