-- ============================================================================
-- INNOCLIQUE — AI-ENABLED MULTI-TENANT INTERVIEW PLATFORM
-- Target Engine : Amazon Aurora PostgreSQL Serverless v2 (PostgreSQL 16+)
-- Primary Region: AWS India (ap-south-1, Mumbai)
-- Compliance    : India DPDP Act 2023, GDPR, SOC 2 Type II, ISO/IEC 27001
-- Architecture  : Multi-Tenant (Row-Level Security), pgvector RAG, Skills
--                 Ontology, Atomic Work Queue, Outbox/Background Jobs,
--                 Immutable Entity Audit Timelines
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 0. EXTENSIONS & HELPER FUNCTIONS
-- ----------------------------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS pgcrypto;      -- gen_random_uuid()
CREATE EXTENSION IF NOT EXISTS citext;        -- case-insensitive email/codes
CREATE EXTENSION IF NOT EXISTS btree_gist;    -- scheduling overlap constraints
CREATE EXTENSION IF NOT EXISTS vector;        -- pgvector for Copilot RAG

-- Automatic updated_at trigger
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Tenant context helper for Row-Level Security (set by Lambda/API layer per request)
CREATE OR REPLACE FUNCTION app_current_tenant_id()
RETURNS UUID AS $$
  SELECT NULLIF(current_setting('app.tenant_id', true), '')::UUID;
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION app_is_superadmin()
RETURNS BOOLEAN AS $$
  SELECT COALESCE(current_setting('app.is_superadmin', true), 'false') = 'true';
$$ LANGUAGE sql STABLE;

-- ============================================================================
-- DOMAIN 1: MULTI-TENANT IDENTITY, RBAC & COMPLIANCE FOUNDATIONS
-- ============================================================================

CREATE TABLE organizations (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                TEXT NOT NULL,
  slug                CITEXT NOT NULL UNIQUE,
  industry            TEXT,
  primary_region      TEXT NOT NULL DEFAULT 'ap-south-1',
  billing_email       CITEXT,
  gstin               TEXT,
  status              TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('provisioning', 'active', 'suspended', 'offboarding', 'archived')),
  monthly_quota       INTEGER NOT NULL DEFAULT 500,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at          TIMESTAMPTZ
);

CREATE TABLE tenant_settings (
  tenant_id                 UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  retention_days            INTEGER NOT NULL DEFAULT 90 CHECK (retention_days BETWEEN 7 AND 3650),
  require_dpdp_consent      BOOLEAN NOT NULL DEFAULT TRUE,
  require_anti_spoof        BOOLEAN NOT NULL DEFAULT TRUE,
  default_timezone          TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  default_media_provider    TEXT NOT NULL DEFAULT 'videosdk'
                            CHECK (default_media_provider IN ('videosdk', 'daily', 'livekit')),
  default_voice_profile_id  UUID, -- FK added after ai_voice_profiles
  auto_slot_selection       BOOLEAN NOT NULL DEFAULT FALSE,
  feature_flags_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE users (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cognito_sub         TEXT UNIQUE,
  email               CITEXT NOT NULL UNIQUE,
  phone_e164          TEXT,
  full_name           TEXT NOT NULL,
  avatar_s3_key       TEXT,
  timezone            TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  is_platform_admin   BOOLEAN NOT NULL DEFAULT FALSE,
  status              TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('invited', 'active', 'suspended', 'deleted')),
  last_login_at       TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at          TIMESTAMPTZ
);

CREATE TABLE organization_memberships (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role                TEXT NOT NULL
                      CHECK (role IN ('org_admin', 'recruiter', 'internal_interviewer', 'external_expert', 'ai_operator')),
  status              TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('invited', 'active', 'suspended', 'revoked')),
  invited_by          UUID REFERENCES users(id),
  invited_at          TIMESTAMPTZ,
  accepted_at         TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, user_id, role)
);

CREATE TABLE otp_verifications (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  target_email        CITEXT,
  target_phone_e164   TEXT,
  purpose             TEXT NOT NULL CHECK (purpose IN ('candidate_room_join', 'login', 'password_reset')),
  interview_id        UUID, -- nullable, links to interviews when purpose = candidate_room_join
  code_hash           TEXT NOT NULL,
  attempts            SMALLINT NOT NULL DEFAULT 0,
  max_attempts        SMALLINT NOT NULL DEFAULT 5,
  expires_at          TIMESTAMPTZ NOT NULL,
  verified_at         TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Immutable DPDP / GDPR Consent Ledger (never updated or deleted)
CREATE TABLE consent_records (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  subject_type        TEXT NOT NULL CHECK (subject_type IN ('candidate', 'interviewer', 'expert', 'user')),
  subject_id          UUID NOT NULL,
  interview_id        UUID,
  consent_type        TEXT NOT NULL
                      CHECK (consent_type IN ('recording_transcription', 'ai_face_anti_spoof', 'data_processing_dpdp', 'gdpr_privacy')),
  policy_version      TEXT NOT NULL,
  granted             BOOLEAN NOT NULL,
  ip_address          INET,
  user_agent          TEXT,
  recorded_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- DOMAIN 2: JOBS, JOB DESCRIPTIONS, ROUNDS & TYPED QUESTION BANK
-- ============================================================================

CREATE TABLE jobs (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  title                 TEXT NOT NULL,
  department            TEXT,
  specialty             TEXT,
  location              TEXT,
  work_mode             TEXT CHECK (work_mode IN ('onsite', 'hybrid', 'remote')),
  employment_type       TEXT DEFAULT 'full_time'
                        CHECK (employment_type IN ('full_time', 'contract', 'internship', 'part_time')),
  experience_min_yrs    NUMERIC(4,1),
  experience_max_yrs    NUMERIC(4,1),
  ctc_min_inr           BIGINT,
  ctc_max_inr           BIGINT,
  positions_target      INTEGER NOT NULL DEFAULT 1 CHECK (positions_target >= 1),
  benchmark_score       SMALLINT NOT NULL DEFAULT 75 CHECK (benchmark_score BETWEEN 0 AND 100),
  jd_raw_text           TEXT NOT NULL,
  jd_ai_enhanced_text   TEXT,
  jd_parsed_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
  must_have_skills      TEXT[] NOT NULL DEFAULT '{}',
  nice_to_have_skills   TEXT[] NOT NULL DEFAULT '{}',
  urgency               TEXT NOT NULL DEFAULT 'standard' CHECK (urgency IN ('standard', 'urgent')),
  target_fill_date      DATE,
  status                TEXT NOT NULL DEFAULT 'open'
                        CHECK (status IN ('draft', 'open', 'paused', 'filled', 'closed')),
  hiring_manager_id     UUID REFERENCES users(id),
  created_by            UUID REFERENCES users(id),
  version               INTEGER NOT NULL DEFAULT 1,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at            TIMESTAMPTZ
);

CREATE TABLE job_documents (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  job_id              UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  file_name           TEXT NOT NULL,
  mime_type           TEXT NOT NULL,
  file_size_bytes     BIGINT NOT NULL,
  s3_bucket           TEXT NOT NULL,
  s3_key              TEXT NOT NULL,
  kms_key_id          TEXT,
  parse_status        TEXT NOT NULL DEFAULT 'pending'
                      CHECK (parse_status IN ('pending', 'processing', 'completed', 'failed')),
  uploaded_by         UUID REFERENCES users(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE job_rounds (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  job_id              UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  round_order         SMALLINT NOT NULL CHECK (round_order >= 1),
  title               TEXT NOT NULL,
  interview_mode      TEXT NOT NULL CHECK (interview_mode IN ('ai_voice', 'ai_avatar', 'human_video')),
  interviewer_pool    TEXT CHECK (interviewer_pool IN ('internal', 'external', 'either')),
  duration_minutes    SMALLINT NOT NULL DEFAULT 30 CHECK (duration_minutes BETWEEN 10 AND 90),
  passing_score       SMALLINT DEFAULT 70 CHECK (passing_score BETWEEN 0 AND 100),
  weight_percent      SMALLINT DEFAULT 100 CHECK (weight_percent BETWEEN 0 AND 100),
  kit_status          TEXT NOT NULL DEFAULT 'draft'
                      CHECK (kit_status IN ('draft', 'expert_requested', 'in_review', 'approved')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (job_id, round_order)
);

CREATE TABLE job_labels (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  label_name          CITEXT NOT NULL,
  color_hex           TEXT DEFAULT '#0B6EFD',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, label_name)
);

CREATE TABLE job_label_links (
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  job_id              UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  label_id            UUID NOT NULL REFERENCES job_labels(id) ON DELETE CASCADE,
  PRIMARY KEY (job_id, label_id)
);

-- Typed Question Bank: supports platform-global Standard questions + Tenant Technical/Custom banks
CREATE TABLE question_bank (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID REFERENCES organizations(id) ON DELETE CASCADE, -- NULL when scope = 'platform_standard'
  scope               TEXT NOT NULL DEFAULT 'tenant_custom'
                      CHECK (scope IN ('platform_standard', 'tenant_custom')),
  question_type       TEXT NOT NULL
                      CHECK (question_type IN ('standard', 'technical', 'behavioral', 'coding', 'system_design', 'custom')),
  difficulty          TEXT NOT NULL DEFAULT 'medium'
                      CHECK (difficulty IN ('easy', 'medium', 'hard')),
  skill_tags          TEXT[] NOT NULL DEFAULT '{}',
  question_text       TEXT NOT NULL,
  sample_answer       TEXT NOT NULL,
  scoring_rubric      TEXT,
  expected_minutes    SMALLINT DEFAULT 5,
  is_active           BOOLEAN NOT NULL DEFAULT TRUE,
  created_by          UUID REFERENCES users(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Snapshot of questions bound to a specific Job Round (editing question_bank never mutates past rounds)
CREATE TABLE job_round_questions (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  job_id              UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  round_id            UUID NOT NULL REFERENCES job_rounds(id) ON DELETE CASCADE,
  source_bank_id      UUID REFERENCES question_bank(id) ON DELETE SET NULL,
  question_order      SMALLINT NOT NULL DEFAULT 1,
  question_type       TEXT NOT NULL DEFAULT 'technical'
                      CHECK (question_type IN ('standard', 'technical', 'behavioral', 'coding', 'system_design', 'custom')),
  source_origin       TEXT NOT NULL DEFAULT 'ai_generated'
                      CHECK (source_origin IN ('ai_generated', 'question_bank', 'manual', 'jd_parsed', 'expert_contributed')),
  question_text       TEXT NOT NULL,
  sample_answer       TEXT,
  scoring_rubric      TEXT,
  weight              NUMERIC(5,2) NOT NULL DEFAULT 1.00,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- DOMAIN 3: UNIQUE CANDIDATES, BULK CSV IMPORTS & APPLICATIONS
-- ============================================================================

CREATE TABLE candidates (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  full_name             TEXT NOT NULL,
  email                 CITEXT NOT NULL,
  phone_e164            TEXT,
  ats_source            TEXT,
  external_ats_ref      TEXT,
  current_location      TEXT,
  total_experience_yrs  NUMERIC(4,1),
  resume_summary        TEXT,
  parsed_profile_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
  otp_verified          BOOLEAN NOT NULL DEFAULT FALSE,
  erased_at             TIMESTAMPTZ, -- DPDP / GDPR right-to-erasure marker
  created_by            UUID REFERENCES users(id),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at            TIMESTAMPTZ
);

-- Enforce Unique Candidate per tenant (email, phone, and ATS external reference)
CREATE UNIQUE INDEX uq_candidates_tenant_email
  ON candidates (tenant_id, email) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX uq_candidates_tenant_phone
  ON candidates (tenant_id, phone_e164) WHERE phone_e164 IS NOT NULL AND deleted_at IS NULL;
CREATE UNIQUE INDEX uq_candidates_tenant_ats_ref
  ON candidates (tenant_id, ats_source, external_ats_ref)
  WHERE external_ats_ref IS NOT NULL AND deleted_at IS NULL;

CREATE TABLE candidate_documents (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  candidate_id        UUID NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  doc_type            TEXT NOT NULL DEFAULT 'resume' CHECK (doc_type IN ('resume', 'portfolio', 'id_proof', 'other')),
  file_name           TEXT NOT NULL,
  mime_type           TEXT NOT NULL,
  file_size_bytes     BIGINT NOT NULL,
  s3_bucket           TEXT NOT NULL,
  s3_key              TEXT NOT NULL,
  extracted_text      TEXT,
  is_primary          BOOLEAN NOT NULL DEFAULT TRUE,
  expires_at          TIMESTAMPTZ, -- retention sweep target
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE candidate_merge_logs (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  primary_candidate_id  UUID NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  merged_candidate_id   UUID NOT NULL,
  merged_snapshot_json  JSONB NOT NULL,
  merged_by             UUID REFERENCES users(id),
  merged_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE candidate_import_batches (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  job_id              UUID REFERENCES jobs(id) ON DELETE SET NULL,
  file_name           TEXT,
  s3_key              TEXT,
  total_rows          INTEGER NOT NULL DEFAULT 0,
  created_count       INTEGER NOT NULL DEFAULT 0,
  reused_count        INTEGER NOT NULL DEFAULT 0,
  skipped_count       INTEGER NOT NULL DEFAULT 0,
  status              TEXT NOT NULL DEFAULT 'queued'
                      CHECK (status IN ('queued', 'processing', 'completed', 'failed')),
  uploaded_by         UUID REFERENCES users(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at        TIMESTAMPTZ
);

CREATE TABLE candidate_import_rows (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  batch_id            UUID NOT NULL REFERENCES candidate_import_batches(id) ON DELETE CASCADE,
  row_number          INTEGER NOT NULL,
  raw_payload_json    JSONB NOT NULL,
  outcome             TEXT NOT NULL CHECK (outcome IN ('created', 'reused', 'duplicate_skipped', 'invalid_row')),
  candidate_id        UUID REFERENCES candidates(id) ON DELETE SET NULL,
  error_message       TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE applications (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  job_id              UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  candidate_id        UUID NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  current_round_id    UUID REFERENCES job_rounds(id) ON DELETE SET NULL,
  stage               TEXT NOT NULL DEFAULT 'applied'
                      CHECK (stage IN ('applied', 'shortlisted', 'screening', 'interview', 'reviewed', 'offer', 'hired', 'rejected', 'withdrawn')),
  ai_match_score      NUMERIC(5,2) CHECK (ai_match_score BETWEEN 0 AND 100),
  ai_match_rationale  TEXT,
  source              TEXT DEFAULT 'manual' CHECK (source IN ('manual', 'csv_import', 'ats_api', 'copilot')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, job_id, candidate_id)
);

-- ============================================================================
-- DOMAIN 4: UNIFIED VIDEOSDK ROOMS, SCHEDULING, PROCTORING & WHITEBOARD
-- ============================================================================

CREATE TABLE interviews (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  application_id          UUID NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  job_id                  UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  round_id                UUID REFERENCES job_rounds(id) ON DELETE SET NULL,
  candidate_id            UUID NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  interviewer_user_id     UUID REFERENCES users(id) ON DELETE SET NULL, -- NULL for AI rounds
  interview_mode          TEXT NOT NULL CHECK (interview_mode IN ('ai_voice', 'ai_avatar', 'human_video')),
  media_provider          TEXT NOT NULL DEFAULT 'videosdk'
                          CHECK (media_provider IN ('videosdk', 'daily', 'livekit')),
  provider_room_id        TEXT,
  scheduled_start_at      TIMESTAMPTZ,
  scheduled_end_at        TIMESTAMPTZ,
  completion_deadline_at  TIMESTAMPTZ, -- used for async AI Voice/Avatar screenings
  timezone                TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  external_calendar_id    TEXT, -- Cronofy / Google / Outlook event ID
  status                  TEXT NOT NULL DEFAULT 'scheduled'
                          CHECK (status IN ('invited', 'scheduled', 'reschedule_requested', 'in_progress', 'completed', 'cancelled', 'no_show', 'failed')),
  actual_started_at       TIMESTAMPTZ,
  actual_ended_at         TIMESTAMPTZ,
  duration_seconds        INTEGER,
  ended_by_role           TEXT CHECK (ended_by_role IN ('host', 'ai_agent', 'system_timeout', 'candidate_early_submit')),
  idempotency_key         TEXT,
  version                 INTEGER NOT NULL DEFAULT 1,
  created_by              UUID REFERENCES users(id),
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (scheduled_end_at IS NULL OR scheduled_start_at IS NULL OR scheduled_end_at > scheduled_start_at)
);

CREATE UNIQUE INDEX uq_interviews_idempotency
  ON interviews (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- Prevent double-booking the same interviewer or candidate on overlapping active slots
ALTER TABLE interviews
  ADD CONSTRAINT excl_interviewer_overlap
  EXCLUDE USING gist (
    interviewer_user_id WITH =,
    tstzrange(scheduled_start_at, scheduled_end_at, '[)') WITH &&
  )
  WHERE (interviewer_user_id IS NOT NULL AND scheduled_start_at IS NOT NULL AND status IN ('scheduled', 'in_progress'));

ALTER TABLE interviews
  ADD CONSTRAINT excl_candidate_overlap
  EXCLUDE USING gist (
    candidate_id WITH =,
    tstzrange(scheduled_start_at, scheduled_end_at, '[)') WITH &&
  )
  WHERE (scheduled_start_at IS NOT NULL AND status IN ('scheduled', 'in_progress'));

CREATE TABLE interview_participants (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  interview_id        UUID NOT NULL REFERENCES interviews(id) ON DELETE CASCADE,
  participant_type    TEXT NOT NULL CHECK (participant_type IN ('candidate', 'interviewer', 'ai_agent', 'observer')),
  user_id             UUID REFERENCES users(id) ON DELETE SET NULL,
  candidate_id        UUID REFERENCES candidates(id) ON DELETE SET NULL,
  room_role           TEXT NOT NULL CHECK (room_role IN ('host', 'candidate', 'ai_agent', 'observer')),
  can_end_for_all     BOOLEAN NOT NULL DEFAULT FALSE, -- TRUE only for host/ai_agent; FALSE for candidate
  invite_token_hash   TEXT UNIQUE,
  joined_at           TIMESTAMPTZ,
  left_at             TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE interview_assignments (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  interview_id        UUID NOT NULL REFERENCES interviews(id) ON DELETE CASCADE,
  interviewer_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined', 'reassigned')),
  decline_reason      TEXT,
  responded_at        TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE interview_reschedule_logs (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  interview_id        UUID NOT NULL REFERENCES interviews(id) ON DELETE CASCADE,
  requested_by_role   TEXT NOT NULL CHECK (requested_by_role IN ('candidate', 'recruiter', 'interviewer', 'org_admin')),
  requested_by_id     UUID,
  old_start_at        TIMESTAMPTZ,
  new_start_at        TIMESTAMPTZ,
  reason              TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE interview_device_checks (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  interview_id        UUID NOT NULL REFERENCES interviews(id) ON DELETE CASCADE,
  participant_id      UUID REFERENCES interview_participants(id) ON DELETE SET NULL,
  camera_ok           BOOLEAN NOT NULL,
  microphone_ok       BOOLEAN NOT NULL,
  speaker_ok          BOOLEAN NOT NULL DEFAULT TRUE,
  latency_ms          INTEGER,
  region_edge         TEXT DEFAULT 'ap-south-1',
  browser_info        TEXT,
  checked_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE room_media_assets (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  interview_id        UUID NOT NULL REFERENCES interviews(id) ON DELETE CASCADE,
  asset_type          TEXT NOT NULL CHECK (asset_type IN ('video_recording', 'audio_recording', 'raw_transcript', 'whiteboard_png')),
  provider_asset_id   TEXT,
  s3_bucket           TEXT NOT NULL,
  s3_key              TEXT NOT NULL,
  kms_key_id          TEXT,
  duration_seconds    INTEGER,
  file_size_bytes     BIGINT,
  retention_until     TIMESTAMPTZ NOT NULL,
  deleted_at          TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE anti_spoof_events (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  interview_id        UUID NOT NULL REFERENCES interviews(id) ON DELETE CASCADE,
  candidate_id        UUID NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  provider            TEXT NOT NULL DEFAULT 'videosdk',
  liveness_score      NUMERIC(5,2) NOT NULL CHECK (liveness_score BETWEEN 0 AND 100),
  face_match_score    NUMERIC(5,2) CHECK (face_match_score BETWEEN 0 AND 100),
  is_spoof_detected   BOOLEAN NOT NULL DEFAULT FALSE,
  flag_reason         TEXT,
  raw_signal_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
  captured_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Whiteboard Text + Vector Strokes + Snapshot Storage
CREATE TABLE whiteboard_sessions (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  interview_id        UUID NOT NULL UNIQUE REFERENCES interviews(id) ON DELETE CASCADE,
  latest_text_content TEXT NOT NULL DEFAULT '', -- searchable plain text / code notes written on whiteboard
  latest_elements_json JSONB NOT NULL DEFAULT '[]'::jsonb, -- vector strokes, shapes, text boxes
  revision_count      INTEGER NOT NULL DEFAULT 0,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE whiteboard_revisions (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  whiteboard_id       UUID NOT NULL REFERENCES whiteboard_sessions(id) ON DELETE CASCADE,
  interview_id        UUID NOT NULL REFERENCES interviews(id) ON DELETE CASCADE,
  revision_no         INTEGER NOT NULL,
  text_content        TEXT NOT NULL DEFAULT '', -- saved text/code snapshot for search & AI feedback
  elements_json       JSONB NOT NULL DEFAULT '[]'::jsonb,
  snapshot_media_id   UUID REFERENCES room_media_assets(id) ON DELETE SET NULL,
  is_bookmarked_snap  BOOLEAN NOT NULL DEFAULT FALSE,
  author_role         TEXT NOT NULL CHECK (author_role IN ('host', 'candidate')),
  author_id           UUID,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (whiteboard_id, revision_no)
);

CREATE TABLE interview_transcript_segments (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  interview_id        UUID NOT NULL REFERENCES interviews(id) ON DELETE CASCADE,
  sequence_no         INTEGER NOT NULL,
  speaker_role        TEXT NOT NULL CHECK (speaker_role IN ('candidate', 'interviewer', 'ai_agent')),
  speaker_name        TEXT,
  start_ms            INTEGER NOT NULL,
  end_ms              INTEGER NOT NULL,
  transcript_text     TEXT NOT NULL,
  confidence          NUMERIC(4,3),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (interview_id, sequence_no)
);

CREATE TABLE interview_bookmarks (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  interview_id        UUID NOT NULL REFERENCES interviews(id) ON DELETE CASCADE,
  created_by          UUID REFERENCES users(id),
  timestamp_ms        INTEGER,
  transcript_seg_id   UUID REFERENCES interview_transcript_segments(id) ON DELETE SET NULL,
  whiteboard_rev_id   UUID REFERENCES whiteboard_revisions(id) ON DELETE SET NULL,
  note                TEXT NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE candidate_room_feedback (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  interview_id        UUID NOT NULL UNIQUE REFERENCES interviews(id) ON DELETE CASCADE,
  candidate_id        UUID NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  experience_rating   SMALLINT NOT NULL CHECK (experience_rating BETWEEN 1 AND 5),
  audio_video_rating  SMALLINT CHECK (audio_video_rating BETWEEN 1 AND 5),
  comments            TEXT,
  submitted_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- DOMAIN 5: POST-INTERVIEW FEEDBACK, AI REPORTS & PER-JOB SCOREBOARD
-- ============================================================================

CREATE TABLE scorecards (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  interview_id            UUID NOT NULL REFERENCES interviews(id) ON DELETE CASCADE,
  application_id          UUID NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  job_id                  UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  candidate_id            UUID NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  reviewer_user_id        UUID REFERENCES users(id), -- NULL if pure AI scorecard prior to human review
  overall_score           SMALLINT NOT NULL CHECK (overall_score BETWEEN 0 AND 100),
  recommendation          TEXT NOT NULL CHECK (recommendation IN ('advance', 'hold', 'decline')),
  strengths               TEXT NOT NULL,
  areas_to_develop        TEXT,
  copilot_assisted        BOOLEAN NOT NULL DEFAULT FALSE,
  copilot_prompt_text     TEXT,
  human_reviewed_by       UUID REFERENCES users(id),
  human_reviewed_at       TIMESTAMPTZ,
  submitted_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (interview_id, reviewer_user_id)
);

CREATE TABLE scorecard_criteria_ratings (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  scorecard_id        UUID NOT NULL REFERENCES scorecards(id) ON DELETE CASCADE,
  question_id         UUID REFERENCES job_round_questions(id) ON DELETE SET NULL,
  criterion_name      TEXT NOT NULL,
  category            TEXT NOT NULL DEFAULT 'technical'
                      CHECK (category IN ('technical', 'communication', 'problem_solving', 'behavioral', 'role_fit')),
  rating_score        NUMERIC(5,2) NOT NULL CHECK (rating_score BETWEEN 0 AND 100),
  evidence_note       TEXT
);

CREATE TABLE ai_interview_reports (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  interview_id          UUID NOT NULL UNIQUE REFERENCES interviews(id) ON DELETE CASCADE,
  model_name            TEXT NOT NULL,
  overall_ai_score      SMALLINT CHECK (overall_ai_score BETWEEN 0 AND 100),
  skill_scores_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
  performance_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
  summary_text          TEXT NOT NULL,
  strengths_json        JSONB NOT NULL DEFAULT '[]'::jsonb,
  weaknesses_json       JSONB NOT NULL DEFAULT '[]'::jsonb,
  recommended_actions   JSONB NOT NULL DEFAULT '[]'::jsonb,
  anti_spoof_summary    TEXT,
  generated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Per-Job Interview Scoreboard / Candidate Leaderboard
CREATE TABLE job_scoreboard_configs (
  job_id                    UUID PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  tenant_id                 UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  technical_weight_pct      SMALLINT NOT NULL DEFAULT 45,
  behavioral_weight_pct     SMALLINT NOT NULL DEFAULT 25,
  communication_weight_pct  SMALLINT NOT NULL DEFAULT 15,
  ai_screening_weight_pct   SMALLINT NOT NULL DEFAULT 15,
  min_pass_score            SMALLINT NOT NULL DEFAULT 75,
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (technical_weight_pct + behavioral_weight_pct + communication_weight_pct + ai_screening_weight_pct = 100)
);

CREATE TABLE job_scoreboard_entries (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  job_id                UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  application_id        UUID NOT NULL UNIQUE REFERENCES applications(id) ON DELETE CASCADE,
  candidate_id          UUID NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  ai_match_score        NUMERIC(5,2),
  ai_screening_score    NUMERIC(5,2),
  human_round_avg_score NUMERIC(5,2),
  weighted_total_score  NUMERIC(5,2) NOT NULL DEFAULT 0,
  rounds_completed      SMALLINT NOT NULL DEFAULT 0,
  anti_spoof_status     TEXT NOT NULL DEFAULT 'pending'
                        CHECK (anti_spoof_status IN ('pending', 'verified', 'flagged')),
  final_verdict         TEXT CHECK (final_verdict IN ('advance', 'hold', 'decline', 'hired')),
  rank_position         INTEGER,
  refreshed_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- DOMAIN 6: SHARED INTERVIEW WORK QUEUE (ATOMIC CLAIM & HANDOFF)
-- ============================================================================

CREATE TABLE work_queue_tasks (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  queue_team          TEXT NOT NULL DEFAULT 'recruiter'
                      CHECK (queue_team IN ('recruiter', 'interviewer', 'org_admin', 'shared')),
  category            TEXT NOT NULL
                      CHECK (category IN ('scheduling_conflict', 'failed_invitation', 'overdue_feedback', 'question_review', 'availability_request', 'access_review')),
  title               TEXT NOT NULL,
  detail              TEXT,
  job_id              UUID REFERENCES jobs(id) ON DELETE SET NULL,
  candidate_id        UUID REFERENCES candidates(id) ON DELETE SET NULL,
  interview_id        UUID REFERENCES interviews(id) ON DELETE SET NULL,
  status              TEXT NOT NULL DEFAULT 'open'
                      CHECK (status IN ('open', 'claimed', 'completed', 'cancelled')),
  claimed_by_user_id  UUID REFERENCES users(id) ON DELETE SET NULL,
  claimed_at          TIMESTAMPTZ,
  due_at              TIMESTAMPTZ,
  completed_by        UUID REFERENCES users(id) ON DELETE SET NULL,
  completed_at        TIMESTAMPTZ,
  version             INTEGER NOT NULL DEFAULT 1, -- optimistic locking for atomic claim
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE work_queue_events (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  task_id             UUID NOT NULL REFERENCES work_queue_tasks(id) ON DELETE CASCADE,
  event_type          TEXT NOT NULL CHECK (event_type IN ('created', 'claimed', 'released', 'handed_off', 'completed', 'reopened')),
  actor_user_id       UUID REFERENCES users(id) ON DELETE SET NULL,
  from_user_id        UUID REFERENCES users(id) ON DELETE SET NULL,
  to_user_id          UUID REFERENCES users(id) ON DELETE SET NULL,
  to_team             TEXT,
  note                TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- DOMAIN 7: AVAILABILITY, CALENDAR SYNC, EXPERT MARKETPLACE & INR BILLING
-- ============================================================================

CREATE TABLE availability_windows (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID REFERENCES organizations(id) ON DELETE CASCADE, -- NULL for platform-wide external experts
  user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day_of_week         SMALLINT NOT NULL CHECK (day_of_week BETWEEN 0 AND 6), -- 0=Sun .. 6=Sat
  start_time          TIME NOT NULL,
  end_time            TIME NOT NULL,
  timezone            TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  is_active           BOOLEAN NOT NULL DEFAULT TRUE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (end_time > start_time)
);

CREATE TABLE calendar_connections (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               UUID REFERENCES organizations(id) ON DELETE CASCADE,
  user_id                 UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider                TEXT NOT NULL CHECK (provider IN ('cronofy', 'google', 'microsoft')),
  external_account_id     TEXT NOT NULL,
  primary_calendar_id     TEXT,
  encrypted_access_token  TEXT NOT NULL,
  encrypted_refresh_token TEXT,
  token_expires_at        TIMESTAMPTZ,
  status                  TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'expired', 'disconnected')),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, provider)
);

CREATE TABLE expert_profiles (
  id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                   UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  headline                  TEXT,
  years_experience          NUMERIC(4,1),
  primary_skills            TEXT[] NOT NULL DEFAULT '{}',
  onboarding_step           SMALLINT NOT NULL DEFAULT 1 CHECK (onboarding_step BETWEEN 1 AND 5),
  verification_interview_id UUID REFERENCES interviews(id) ON DELETE SET NULL,
  approval_status           TEXT NOT NULL DEFAULT 'in_review'
                            CHECK (approval_status IN ('draft', 'in_review', 'approved', 'rejected', 'suspended')),
  payout_rate_inr           INTEGER NOT NULL DEFAULT 2400,
  bank_account_encrypted    TEXT,
  ifsc_code                 TEXT,
  pan_encrypted             TEXT,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE expert_kyc_documents (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  expert_id           UUID NOT NULL REFERENCES expert_profiles(id) ON DELETE CASCADE,
  doc_type            TEXT NOT NULL CHECK (doc_type IN ('pan', 'aadhaar_masked', 'passport', 'bank_proof')),
  s3_bucket           TEXT NOT NULL,
  s3_key              TEXT NOT NULL,
  kms_key_id          TEXT,
  verification_status TEXT NOT NULL DEFAULT 'pending' CHECK (verification_status IN ('pending', 'verified', 'rejected')),
  reviewed_by         UUID REFERENCES users(id),
  reviewed_at         TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE expert_payouts (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  expert_id           UUID NOT NULL REFERENCES expert_profiles(id) ON DELETE CASCADE,
  interview_id        UUID REFERENCES interviews(id) ON DELETE SET NULL,
  invoice_number      TEXT NOT NULL UNIQUE,
  amount_inr          NUMERIC(12,2) NOT NULL CHECK (amount_inr >= 0),
  tds_inr             NUMERIC(12,2) NOT NULL DEFAULT 0,
  net_payable_inr     NUMERIC(12,2) NOT NULL,
  status              TEXT NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'paid', 'failed')),
  paid_at             TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE plans (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code                CITEXT NOT NULL UNIQUE,
  name                TEXT NOT NULL,
  monthly_price_inr   NUMERIC(12,2) NOT NULL DEFAULT 0,
  included_credits    INTEGER NOT NULL DEFAULT 0,
  features_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active           BOOLEAN NOT NULL DEFAULT TRUE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE subscriptions (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  plan_id                 UUID NOT NULL REFERENCES plans(id),
  razorpay_subscription_id TEXT,
  status                  TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('trialing', 'active', 'past_due', 'cancelled')),
  current_period_start    TIMESTAMPTZ NOT NULL,
  current_period_end      TIMESTAMPTZ NOT NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE coupons (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code                CITEXT NOT NULL UNIQUE,
  discount_type       TEXT NOT NULL CHECK (discount_type IN ('percent', 'fixed_inr')),
  discount_value      NUMERIC(10,2) NOT NULL CHECK (discount_value > 0),
  max_redemptions     INTEGER NOT NULL DEFAULT 100,
  redeemed_count      INTEGER NOT NULL DEFAULT 0,
  valid_until         TIMESTAMPTZ,
  is_active           BOOLEAN NOT NULL DEFAULT TRUE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Immutable Credit Ledger (sum of delta_credits = current tenant balance)
CREATE TABLE credit_ledger (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  credit_type         TEXT NOT NULL CHECK (credit_type IN ('ai_voice', 'ai_avatar', 'human_video', 'general')),
  delta_credits       INTEGER NOT NULL,
  reason              TEXT NOT NULL,
  reference_type      TEXT,
  reference_id        UUID,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE invoices_inr (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  invoice_number      TEXT NOT NULL UNIQUE,
  razorpay_order_id   TEXT,
  razorpay_payment_id TEXT,
  coupon_id           UUID REFERENCES coupons(id) ON DELETE SET NULL,
  subtotal_inr        NUMERIC(12,2) NOT NULL,
  discount_inr        NUMERIC(12,2) NOT NULL DEFAULT 0,
  gst_inr             NUMERIC(12,2) NOT NULL DEFAULT 0,
  total_inr           NUMERIC(12,2) NOT NULL,
  status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'failed', 'refunded')),
  issued_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_at             TIMESTAMPTZ
);

-- ============================================================================
-- DOMAIN 8: ALERTS, MULTI-CHANNEL NOTIFICATIONS & ATS INTEGRATION ENGINE
-- ============================================================================

CREATE TABLE alerts (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  recipient_user_id   UUID REFERENCES users(id) ON DELETE CASCADE, -- NULL = tenant-wide broadcast
  severity            TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warning', 'critical')),
  title               TEXT NOT NULL,
  detail              TEXT NOT NULL,
  entity_type         TEXT,
  entity_id           UUID,
  read_at             TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE notification_rules (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  trigger_event       TEXT NOT NULL
                      CHECK (trigger_event IN ('candidate_invite', 'reminder_1h', 'scheduling_conflict', 'overdue_feedback', 'scorecard_ready', 'invite_bounced')),
  email_enabled       BOOLEAN NOT NULL DEFAULT TRUE,
  sms_enabled         BOOLEAN NOT NULL DEFAULT FALSE,
  whatsapp_enabled    BOOLEAN NOT NULL DEFAULT FALSE,
  in_app_enabled      BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, trigger_event)
);

CREATE TABLE notification_templates (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID REFERENCES organizations(id) ON DELETE CASCADE, -- NULL = platform default
  trigger_event       TEXT NOT NULL,
  channel             TEXT NOT NULL CHECK (channel IN ('email', 'sms', 'whatsapp', 'in_app')),
  subject_template    TEXT,
  body_template       TEXT NOT NULL,
  version             INTEGER NOT NULL DEFAULT 1,
  is_active           BOOLEAN NOT NULL DEFAULT TRUE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE notification_deliveries (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  trigger_event       TEXT NOT NULL,
  channel             TEXT NOT NULL CHECK (channel IN ('email', 'sms', 'whatsapp', 'in_app')),
  provider            TEXT NOT NULL CHECK (provider IN ('aws_ses', 'twilio', 'in_app')),
  recipient_address   TEXT NOT NULL,
  entity_type         TEXT,
  entity_id           UUID,
  provider_message_id TEXT,
  status              TEXT NOT NULL DEFAULT 'queued'
                      CHECK (status IN ('queued', 'sent', 'delivered', 'bounced', 'failed')),
  error_detail        TEXT,
  idempotency_key     TEXT UNIQUE,
  sent_at             TIMESTAMPTZ,
  delivered_at        TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Standardized ATS / HRIS Integration Engine (Phase 1 Core)
CREATE TABLE ats_api_keys (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  key_prefix          TEXT NOT NULL,
  key_hash            TEXT NOT NULL UNIQUE,
  scopes              TEXT[] NOT NULL DEFAULT '{candidates:write,interviews:read,reports:read}',
  last_used_at        TIMESTAMPTZ,
  revoked_at          TIMESTAMPTZ,
  created_by          UUID REFERENCES users(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE ats_webhooks (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  target_url          TEXT NOT NULL,
  signing_secret_enc  TEXT NOT NULL, -- HMAC-SHA256 secret (KMS encrypted)
  subscribed_events   TEXT[] NOT NULL DEFAULT '{interview.scheduled,interview.completed,scorecard.submitted}',
  is_active           BOOLEAN NOT NULL DEFAULT TRUE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE ats_webhook_deliveries (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  webhook_id          UUID NOT NULL REFERENCES ats_webhooks(id) ON DELETE CASCADE,
  event_type          TEXT NOT NULL,
  payload_json        JSONB NOT NULL,
  http_status         SMALLINT,
  attempt_count       SMALLINT NOT NULL DEFAULT 1,
  status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'retrying', 'dead_letter')),
  next_retry_at       TIMESTAMPTZ,
  response_excerpt    TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- DOMAIN 9: AI CONSOLE, ACTION COPILOT, RAG (pgvector) & SKILLS ONTOLOGY
-- ============================================================================

CREATE TABLE ai_voice_profiles (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                TEXT NOT NULL,
  provider            TEXT NOT NULL,
  provider_voice_id   TEXT NOT NULL,
  locale              TEXT NOT NULL DEFAULT 'en-IN',
  style_notes         TEXT,
  is_active           BOOLEAN NOT NULL DEFAULT TRUE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE tenant_settings
  ADD CONSTRAINT fk_tenant_default_voice
  FOREIGN KEY (default_voice_profile_id) REFERENCES ai_voice_profiles(id) ON DELETE SET NULL;

CREATE TABLE ai_provider_usage_logs (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  interview_id        UUID REFERENCES interviews(id) ON DELETE SET NULL,
  service_category    TEXT NOT NULL CHECK (service_category IN ('videosdk_room', 'recording', 'transcription', 'anti_spoof', 'ai_voice', 'ai_avatar', 'llm_inference')),
  provider_name       TEXT NOT NULL,
  usage_unit          TEXT NOT NULL CHECK (usage_unit IN ('participant_minute', 'session_minute', 'api_call', 'input_token', 'output_token')),
  quantity            NUMERIC(14,4) NOT NULL,
  estimated_cost_inr  NUMERIC(12,4),
  recorded_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE copilot_sessions (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  input_channel       TEXT NOT NULL DEFAULT 'chat' CHECK (input_channel IN ('chat', 'voice')),
  started_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_active_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE copilot_actions (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  session_id          UUID NOT NULL REFERENCES copilot_sessions(id) ON DELETE CASCADE,
  user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  prompt_text         TEXT NOT NULL,
  resolved_intent     TEXT NOT NULL,
  tool_called         TEXT,
  target_entity_type  TEXT,
  target_entity_id    UUID,
  execution_status    TEXT NOT NULL DEFAULT 'succeeded' CHECK (execution_status IN ('succeeded', 'failed', 'rejected_rbac')),
  response_summary    TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Lightweight Skills Ontology (normalization + hierarchy for matching & question selection)
CREATE TABLE skills_taxonomy (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  canonical_name      CITEXT NOT NULL UNIQUE,
  category            TEXT NOT NULL, -- e.g., Backend, Cloud, Design, Analytics
  parent_skill_id     UUID REFERENCES skills_taxonomy(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE skill_aliases (
  alias               CITEXT PRIMARY KEY, -- e.g., 'k8s', 'reactjs', 'postgres'
  skill_id            UUID NOT NULL REFERENCES skills_taxonomy(id) ON DELETE CASCADE
);

CREATE TABLE entity_skill_links (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID REFERENCES organizations(id) ON DELETE CASCADE,
  entity_type         TEXT NOT NULL CHECK (entity_type IN ('job', 'candidate', 'question_bank', 'expert_profile')),
  entity_id           UUID NOT NULL,
  skill_id            UUID NOT NULL REFERENCES skills_taxonomy(id) ON DELETE CASCADE,
  requirement_level   TEXT DEFAULT 'required' CHECK (requirement_level IN ('must_have', 'nice_to_have', 'required', 'verified')),
  proficiency_weight  NUMERIC(4,2) DEFAULT 1.00,
  UNIQUE (entity_type, entity_id, skill_id)
);

-- Tenant-Scoped RAG Embeddings (pgvector) for Resumes, JDs, Transcripts, Whiteboard Text & Questions
CREATE TABLE document_embeddings (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  source_type         TEXT NOT NULL CHECK (source_type IN ('resume', 'jd', 'transcript', 'whiteboard', 'question_bank')),
  source_id           UUID NOT NULL,
  chunk_index         INTEGER NOT NULL DEFAULT 0,
  chunk_text          TEXT NOT NULL,
  embedding           vector(1536) NOT NULL,
  metadata_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, source_type, source_id, chunk_index)
);

-- ============================================================================
-- DOMAIN 10: BACKGROUND JOBS, OUTBOX & IMMUTABLE ENTITY AUDIT TIMELINE
-- ============================================================================

CREATE TABLE background_jobs (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID REFERENCES organizations(id) ON DELETE CASCADE,
  job_type            TEXT NOT NULL
                      CHECK (job_type IN (
                        'parse_jd_file', 'generate_ai_questions', 'bulk_csv_import',
                        'send_notification', 'interview_reminder_1h', 'ingest_videosdk_media',
                        'generate_ai_report', 'refresh_job_scoreboard', 'index_rag_embedding',
                        'deliver_ats_webhook', 'dpdp_retention_sweep'
                      )),
  payload_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
  status              TEXT NOT NULL DEFAULT 'queued'
                      CHECK (status IN ('queued', 'running', 'completed', 'retrying', 'dead_letter')),
  priority            SMALLINT NOT NULL DEFAULT 5 CHECK (priority BETWEEN 1 AND 10),
  attempts            SMALLINT NOT NULL DEFAULT 0,
  max_attempts        SMALLINT NOT NULL DEFAULT 5,
  run_after           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_by           TEXT,
  locked_at           TIMESTAMPTZ,
  last_error          TEXT,
  idempotency_key     TEXT UNIQUE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at        TIMESTAMPTZ
);

-- Transactional Outbox (guarantees reliable event publishing to AWS SQS / EventBridge)
CREATE TABLE outbox_events (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  aggregate_type      TEXT NOT NULL,
  aggregate_id        UUID NOT NULL,
  event_name          TEXT NOT NULL,
  payload_json        JSONB NOT NULL,
  published_at        TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE job_dead_letters (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  original_job_id     UUID NOT NULL,
  tenant_id           UUID,
  job_type            TEXT NOT NULL,
  payload_json        JSONB NOT NULL,
  error_stack         TEXT NOT NULL,
  failed_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  replayed_at         TIMESTAMPTZ
);

-- Immutable Append-Only Entity Audit Log (Powers bottom "Activity Timeline" on Jobs, Candidates, Reports)
CREATE TABLE entity_audit_logs (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  entity_type         TEXT NOT NULL, -- 'job', 'candidate', 'interview', 'report', 'work_queue', 'comms', 'compliance', 'availability'
  entity_id           UUID NOT NULL,
  action              TEXT NOT NULL, -- 'created', 'updated', 'claimed', 'handed_off', 'consent_verified', 'scorecard_submitted', etc.
  summary_text        TEXT NOT NULL,
  actor_user_id       UUID REFERENCES users(id) ON DELETE SET NULL,
  actor_name          TEXT NOT NULL,
  actor_role          TEXT NOT NULL,
  source              TEXT NOT NULL DEFAULT 'ui' CHECK (source IN ('ui', 'copilot_chat', 'copilot_voice', 'ats_api', 'background_job', 'system')),
  before_json         JSONB,
  after_json          JSONB,
  diff_json           JSONB,
  request_id          TEXT,
  ip_address          INET,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- PERFORMANCE INDEXES (TENANT-FIRST COMPOSITE, JSONB GIN, PGVECTOR HNSW)
-- ============================================================================

-- Contextual Bottom Timeline lookups (Jobs, Candidates, Reports)
CREATE INDEX idx_audit_entity_timeline
  ON entity_audit_logs (tenant_id, entity_type, entity_id, created_at DESC);
CREATE INDEX idx_audit_actor_lookup
  ON entity_audit_logs (tenant_id, actor_user_id, created_at DESC);

-- Jobs, Candidates & Per-Job Scoreboard
CREATE INDEX idx_jobs_tenant_status ON jobs (tenant_id, status) WHERE deleted_at IS NULL;
CREATE INDEX idx_applications_job_stage ON applications (tenant_id, job_id, stage);
CREATE INDEX idx_scoreboard_job_rank ON job_scoreboard_entries (tenant_id, job_id, weighted_total_score DESC);
CREATE INDEX idx_question_bank_type_tags ON question_bank USING GIN (skill_tags);

-- Interviews, Transcripts & Whiteboard Search
CREATE INDEX idx_interviews_tenant_schedule ON interviews (tenant_id, scheduled_start_at, status);
CREATE INDEX idx_interviews_interviewer ON interviews (interviewer_user_id, scheduled_start_at) WHERE status IN ('scheduled', 'in_progress');
CREATE INDEX idx_transcript_interview_seq ON interview_transcript_segments (interview_id, sequence_no);
CREATE INDEX idx_whiteboard_text_fts ON whiteboard_sessions USING GIN (to_tsvector('english', latest_text_content));

-- Shared Work Queue (fast unclaimed & owner queries)
CREATE INDEX idx_work_queue_tenant_open ON work_queue_tasks (tenant_id, queue_team, status, due_at) WHERE status IN ('open', 'claimed');

-- Alerts, Notifications & Background Job Workers
CREATE INDEX idx_alerts_user_unread ON alerts (tenant_id, recipient_user_id, created_at DESC) WHERE read_at IS NULL;
CREATE INDEX idx_notif_deliveries_tenant ON notification_deliveries (tenant_id, created_at DESC);
CREATE INDEX idx_bg_jobs_worker_poll ON background_jobs (status, run_after, priority) WHERE status IN ('queued', 'retrying');
CREATE INDEX idx_outbox_unpublished ON outbox_events (created_at) WHERE published_at IS NULL;

-- pgvector HNSW Cosine Similarity Index for Tenant-Scoped Copilot RAG
CREATE INDEX idx_embeddings_hnsw ON document_embeddings USING hnsw (embedding vector_cosine_ops);
CREATE INDEX idx_embeddings_tenant_source ON document_embeddings (tenant_id, source_type, source_id);

-- ============================================================================
-- MULTI-TENANT ROW-LEVEL SECURITY (RLS) SAMPLE POLICIES
-- ============================================================================

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'jobs', 'job_documents', 'job_rounds', 'job_round_questions',
    'candidates', 'candidate_documents', 'applications',
    'interviews', 'interview_participants', 'room_media_assets', 'anti_spoof_events',
    'whiteboard_sessions', 'whiteboard_revisions', 'interview_transcript_segments', 'interview_bookmarks',
    'scorecards', 'ai_interview_reports', 'job_scoreboard_entries',
    'work_queue_tasks', 'work_queue_events',
    'alerts', 'notification_rules', 'notification_deliveries',
    'ats_api_keys', 'ats_webhooks', 'document_embeddings', 'entity_audit_logs'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_%I ON %I USING (app_is_superadmin() OR tenant_id = app_current_tenant_id());',
      tbl, tbl
    );
  END LOOP;
END $$;

COMMIT;