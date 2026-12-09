-- 007: duplicate candidate merge. Pairs a recruiter marks as "not the same
-- person" are remembered so they stop being suggested, and merge history is
-- indexed both ways (profile -> profiles merged into it, and merged id -> the
-- profile it now lives in, used to redirect old links).
CREATE TABLE IF NOT EXISTS candidate_duplicate_dismissals (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  candidate_a_id  UUID NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  candidate_b_id  UUID NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  dismissed_by    UUID REFERENCES users(id) ON DELETE SET NULL,
  dismissed_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (candidate_a_id < candidate_b_id),
  UNIQUE (tenant_id, candidate_a_id, candidate_b_id)
);

ALTER TABLE candidate_duplicate_dismissals ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'candidate_duplicate_dismissals' AND policyname = 'tenant_isolation_candidate_duplicate_dismissals') THEN
    CREATE POLICY tenant_isolation_candidate_duplicate_dismissals ON candidate_duplicate_dismissals
      USING (app_is_superadmin() OR tenant_id = app_current_tenant_id());
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_candidate_merge_logs_primary ON candidate_merge_logs (primary_candidate_id, merged_at DESC);
CREATE INDEX IF NOT EXISTS idx_candidate_merge_logs_merged ON candidate_merge_logs (merged_candidate_id);
