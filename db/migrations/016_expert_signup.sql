-- Public applicants have no organization or staff permissions.
ALTER TABLE otp_verifications DROP CONSTRAINT otp_verifications_purpose_check;
ALTER TABLE otp_verifications ADD CONSTRAINT otp_verifications_purpose_check
  CHECK (purpose IN ('candidate_room_join','login','password_reset','expert_signup'));
ALTER TABLE expert_profiles ADD COLUMN self_registered_at TIMESTAMPTZ;

-- A download is an access record, not proof of a successful identity check.
CREATE TABLE expert_kyc_access (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id UUID NOT NULL REFERENCES expert_kyc_documents(id) ON DELETE CASCADE,
  reviewer_id UUID NOT NULL REFERENCES users(id),
  accessed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX expert_kyc_access_review ON expert_kyc_access(document_id, reviewer_id);
ALTER TABLE expert_kyc_access ENABLE ROW LEVEL SECURITY;
CREATE POLICY kyc_review_access ON expert_kyc_access
  USING (app_is_superadmin()) WITH CHECK (app_is_superadmin());
REVOKE UPDATE, DELETE ON expert_kyc_access FROM innoclique_app;
