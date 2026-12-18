-- Reuse tenant policies on participants and transcript segments.
ALTER TABLE interview_participants ADD COLUMN IF NOT EXISTS motion_check TEXT
  CHECK (motion_check IN ('completed','incomplete','unavailable'));
ALTER TABLE interview_transcript_segments ADD COLUMN IF NOT EXISTS event_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_room_transcript_event
  ON interview_transcript_segments (interview_id, event_key) WHERE event_key IS NOT NULL;
