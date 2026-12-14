-- 010: question kit review. 001 gives every job round a kit_status (draft,
-- expert_requested, in_review, approved) but nowhere to record a review. Each
-- row here is one request: who asked, what came of it, and the reviewer's note.
-- The current reviewer is not stored: it is whoever holds the linked work-queue
-- task, so claiming, releasing and handing off the task moves the review too.
CREATE TABLE IF NOT EXISTS job_kit_reviews (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  job_id         UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  round_id       UUID NOT NULL REFERENCES job_rounds(id) ON DELETE CASCADE,
  task_id        UUID REFERENCES work_queue_tasks(id) ON DELETE SET NULL,
  requested_by   UUID REFERENCES users(id) ON DELETE SET NULL,
  request_note   TEXT,
  requested_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  outcome        TEXT CHECK (outcome IN ('approved', 'changes_requested', 'withdrawn')), -- NULL while open
  decided_by     UUID REFERENCES users(id) ON DELETE SET NULL,
  decision_note  TEXT,
  decided_at     TIMESTAMPTZ,
  CHECK ((outcome IS NULL) = (decided_at IS NULL))
);

ALTER TABLE job_kit_reviews ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'job_kit_reviews' AND policyname = 'tenant_isolation_job_kit_reviews') THEN
    CREATE POLICY tenant_isolation_job_kit_reviews ON job_kit_reviews
      USING (app_is_superadmin() OR tenant_id = app_current_tenant_id());
  END IF;
END $$;

-- One open review per round; history and task lookups.
CREATE UNIQUE INDEX IF NOT EXISTS uq_job_kit_reviews_open ON job_kit_reviews (round_id) WHERE outcome IS NULL;
CREATE INDEX IF NOT EXISTS idx_job_kit_reviews_round ON job_kit_reviews (round_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_job_kit_reviews_task ON job_kit_reviews (task_id);
