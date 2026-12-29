-- Bump only on email changes. Existing sessions start at revision zero.
ALTER TABLE candidates ADD COLUMN access_revision integer NOT NULL DEFAULT 0;
CREATE INDEX candidate_directory_order ON candidates (tenant_id, created_at DESC, full_name, id)
  WHERE deleted_at IS NULL AND erased_at IS NULL;
CREATE INDEX candidate_interview_history ON interviews
  (candidate_id, (coalesce(scheduled_start_at, created_at)) DESC, created_at DESC, id);
