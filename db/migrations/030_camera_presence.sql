-- Optional, separately recorded permission. An earlier lobby check never opts anyone in.
ALTER TABLE consent_records DROP CONSTRAINT consent_records_consent_type_check;
ALTER TABLE consent_records ADD CONSTRAINT consent_records_consent_type_check
  CHECK (consent_type IN ('recording_transcription','ai_face_anti_spoof','data_processing_dpdp','gdpr_privacy','camera_presence'));

ALTER TABLE interview_participants ADD COLUMN presence_receipt uuid REFERENCES consent_records(id);

-- Keep observational camera states separate from identity verification and scores.
CREATE TABLE interview_camera_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  interview_id uuid NOT NULL REFERENCES interviews(id) ON DELETE CASCADE,
  receipt_id uuid NOT NULL REFERENCES consent_records(id),
  state text NOT NULL CHECK (state IN ('one_face','no_face','multiple_faces','camera_off','stalled','unavailable','stopped')),
  offset_ms bigint NOT NULL CHECK (offset_ms >= 0),
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX camera_events_timeline ON interview_camera_events(interview_id,id);
ALTER TABLE interview_camera_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY camera_events_tenant ON interview_camera_events
  USING (app_is_superadmin() OR tenant_id=app_current_tenant_id());
CREATE POLICY within_transcript_window ON interview_camera_events AS RESTRICTIVE FOR SELECT USING (
  app_is_superadmin() OR EXISTS (
    SELECT 1 FROM interviews i JOIN tenant_settings s ON s.tenant_id=i.tenant_id
    WHERE i.id=interview_camera_events.interview_id AND (i.actual_ended_at IS NULL
      OR i.actual_ended_at + make_interval(days => COALESCE(s.transcript_retention_days,s.retention_days)) > NOW())
  )
);
GRANT SELECT,INSERT,DELETE ON interview_camera_events TO innoclique_app;
