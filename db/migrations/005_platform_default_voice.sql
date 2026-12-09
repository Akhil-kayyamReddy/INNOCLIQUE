-- 005: the platform-wide default AI interviewer voice, chosen in the AI
-- Console. Newly provisioned tenants start with it. At most one voice is the default.
ALTER TABLE ai_voice_profiles ADD COLUMN IF NOT EXISTS is_platform_default BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_voice_platform_default ON ai_voice_profiles ((true)) WHERE is_platform_default;
