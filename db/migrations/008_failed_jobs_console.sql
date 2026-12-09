-- 008: failed background jobs console. Records who replayed or dismissed a
-- dead-lettered job, keeps dead letters out of tenants' reach under RLS (only
-- the worker and platform admins read them), and indexes the open list.
ALTER TABLE job_dead_letters ADD COLUMN IF NOT EXISTS replayed_by UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE job_dead_letters ADD COLUMN IF NOT EXISTS dismissed_at TIMESTAMPTZ;
ALTER TABLE job_dead_letters ADD COLUMN IF NOT EXISTS dismissed_by UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE job_dead_letters ADD COLUMN IF NOT EXISTS resolution_note TEXT;

ALTER TABLE job_dead_letters ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'job_dead_letters' AND policyname = 'platform_only_job_dead_letters') THEN
    CREATE POLICY platform_only_job_dead_letters ON job_dead_letters USING (app_is_superadmin()) WITH CHECK (app_is_superadmin());
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_job_dead_letters_open ON job_dead_letters (failed_at DESC) WHERE replayed_at IS NULL AND dismissed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_job_dead_letters_original ON job_dead_letters (original_job_id);
CREATE INDEX IF NOT EXISTS idx_bg_jobs_completed ON background_jobs (completed_at) WHERE status = 'completed';
