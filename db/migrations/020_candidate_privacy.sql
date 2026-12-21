BEGIN;

-- Existing tenants inherit their current default until an administrator changes it.
ALTER TABLE tenant_settings
  ADD COLUMN recording_retention_days INTEGER CHECK (recording_retention_days BETWEEN 7 AND 3650),
  ADD COLUMN transcript_retention_days INTEGER CHECK (transcript_retention_days BETWEEN 7 AND 3650),
  ADD COLUMN resume_retention_days INTEGER CHECK (resume_retention_days BETWEEN 7 AND 3650);

ALTER TABLE otp_verifications DROP CONSTRAINT otp_verifications_purpose_check;
ALTER TABLE otp_verifications ADD COLUMN privacy_candidate_id UUID,
  ADD CONSTRAINT otp_verifications_purpose_check CHECK (
    purpose IN ('candidate_room_join','login','password_reset','expert_signup','candidate_erasure')
    AND (purpose='candidate_erasure') = (privacy_candidate_id IS NOT NULL)
  );

CREATE TABLE erasure_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  candidate_id UUID REFERENCES candidates(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','withdrawn','declined','processing','retry','completed')),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ,
  reviewed_by UUID REFERENCES users(id),
  reason TEXT CHECK (reason IN ('retention_hold','identity_review','other')),
  inventory JSONB,
  cleanup_job_ids UUID[] NOT NULL DEFAULT '{}',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  CHECK (status <> 'pending' OR candidate_id IS NOT NULL)
);
CREATE UNIQUE INDEX one_pending_erasure ON erasure_requests(tenant_id,candidate_id) WHERE status='pending';
CREATE INDEX erasure_review_queue ON erasure_requests(tenant_id,status,requested_at DESC);
CREATE INDEX erasure_cleanup_due ON erasure_requests(next_attempt_at) WHERE status='processing';

-- The storage worker can retry even if it crashes after deleting an object.
CREATE TABLE erasure_files (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  request_id UUID NOT NULL REFERENCES erasure_requests(id) ON DELETE CASCADE,
  bucket TEXT NOT NULL,
  object_key TEXT NOT NULL,
  UNIQUE (request_id, bucket, object_key)
);

-- Keep the append-only ledger intact. Restrict access to historical rows
-- containing data from an erased profile, including exports and timelines.
CREATE TABLE private_ledger_rows (
  tenant_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  record_id UUID NOT NULL,
  PRIMARY KEY(tenant_id, record_id)
);
DO $$
DECLARE relation_name TEXT;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY['erasure_requests','erasure_files','private_ledger_rows'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',relation_name);
    EXECUTE format('CREATE POLICY privacy_tenant ON %I USING (app_is_superadmin() OR tenant_id=app_current_tenant_id()) WITH CHECK (app_is_superadmin() OR tenant_id=app_current_tenant_id())',relation_name);
  END LOOP;
END $$;
GRANT SELECT,INSERT,UPDATE ON erasure_requests TO innoclique_app;
GRANT SELECT,INSERT,DELETE ON erasure_files TO innoclique_app;
GRANT SELECT,INSERT ON private_ledger_rows TO innoclique_app;
CREATE POLICY hide_erased_audit ON entity_audit_logs AS RESTRICTIVE FOR SELECT USING (
  NOT EXISTS (SELECT 1 FROM private_ledger_rows p WHERE p.tenant_id=entity_audit_logs.tenant_id AND p.record_id=entity_audit_logs.id));
CREATE POLICY hide_erased_consent ON consent_records AS RESTRICTIVE FOR SELECT USING (
  NOT EXISTS (SELECT 1 FROM private_ledger_rows p WHERE p.tenant_id=consent_records.tenant_id AND p.record_id=consent_records.id));

-- Enforce expiry at read time even between daily sweeps. The system worker
-- still needs access to expired rows so it can purge and audit them.
DO $$
DECLARE relation_name TEXT;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY['interview_transcript_segments','interview_bookmarks','whiteboard_sessions','whiteboard_revisions'] LOOP
    EXECUTE format($policy$
      CREATE POLICY within_transcript_window ON %I AS RESTRICTIVE FOR SELECT USING (
        app_is_superadmin() OR EXISTS (
          SELECT 1 FROM interviews i JOIN tenant_settings s ON s.tenant_id=i.tenant_id
          WHERE i.id=%I.interview_id AND (i.actual_ended_at IS NULL
            OR i.actual_ended_at + make_interval(days => COALESCE(s.transcript_retention_days,s.retention_days)) > NOW())
        )
      )$policy$,relation_name,relation_name);
  END LOOP;
END $$;

COMMIT;
