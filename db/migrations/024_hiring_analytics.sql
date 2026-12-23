-- How this application was sourced is independent of how it entered the system.
-- Preserve unknown historical origins, including for repeat applicants.
ALTER TABLE applications ADD COLUMN acquisition_source text
  CHECK (acquisition_source IN ('referral','job_board','careers_site','outreach','agency','campus','other'));
CREATE INDEX applications_cohort ON applications(tenant_id,created_at,job_id);
CREATE INDEX interviews_application_status ON interviews(tenant_id,application_id,status);
CREATE INDEX scorecards_application_interview ON scorecards(tenant_id,application_id,interview_id);
