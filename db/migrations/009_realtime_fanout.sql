-- 009: realtime fan-out between app instances. Room events travel over
-- LISTEN/NOTIFY, whose payloads are capped at 8000 bytes; bigger ones (long
-- whiteboard strokes, whiteboard text) are parked here for a moment and the
-- notification carries only the row id. Rows are deleted after two minutes.
-- UNLOGGED: nothing here needs to survive a crash.
CREATE UNLOGGED TABLE IF NOT EXISTS realtime_spill (
  id            BIGSERIAL PRIMARY KEY,
  payload_json  JSONB NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_realtime_spill_created ON realtime_spill (created_at);

-- Room content (transcripts, notes) passes through: only the system context may touch it.
ALTER TABLE realtime_spill ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'realtime_spill' AND policyname = 'system_only_realtime_spill') THEN
    CREATE POLICY system_only_realtime_spill ON realtime_spill USING (app_is_superadmin()) WITH CHECK (app_is_superadmin());
  END IF;
END $$;
