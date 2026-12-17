-- A capture is scoped to the joined participant. The key is not exposed by the room DTO.
ALTER TABLE interview_participants ADD COLUMN IF NOT EXISTS capture_key UUID;
