-- 003: small runtime additions used by the application layer.

-- Conversation cursor for AI Voice / AI Avatar interviews (current question, follow-ups asked).
ALTER TABLE interviews ADD COLUMN IF NOT EXISTS ai_agent_state_json JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Lets the worker find interviews whose feedback is overdue without scanning everything.
CREATE INDEX IF NOT EXISTS idx_interviews_status_end ON interviews (status, scheduled_end_at);

-- Candidate invite links: the token is looked up by hash, and also kept
-- AES-GCM encrypted so reminders/resends can repeat the same link.
ALTER TABLE interview_participants ADD COLUMN IF NOT EXISTS invite_token_enc TEXT;
