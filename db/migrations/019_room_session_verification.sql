-- Pre-existing verification rows do not grant access to a new browser session.
ALTER TABLE otp_verifications ADD COLUMN IF NOT EXISTS verified_session_hash TEXT;
ALTER TABLE interview_participants ADD COLUMN IF NOT EXISTS room_session_hash TEXT;
CREATE INDEX IF NOT EXISTS consent_interview_subject_recent
  ON consent_records (interview_id, subject_id, recorded_at DESC) WHERE subject_type='candidate';
