-- Workspace secrets are separate from settings returned to hiring staff.
CREATE TABLE ai_workspaces (
  tenant_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  interviewer_key_enc text,
  key_updated_at timestamptz,
  voice_rate_inr numeric(10,4) CHECK (voice_rate_inr >= 0),
  avatar_rate_inr numeric(10,4) CHECK (avatar_rate_inr >= 0)
);
ALTER TABLE ai_workspaces ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_workspace_tenant ON ai_workspaces
  USING (app_is_superadmin() OR tenant_id = app_current_tenant_id())
  WITH CHECK (app_is_superadmin() OR tenant_id = app_current_tenant_id());

-- Reuse the signed delivery pipeline without exposing AI destinations to ATS management.
ALTER TABLE ats_webhooks ADD COLUMN ai_post_call boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX one_ai_callback_per_tenant ON ats_webhooks(tenant_id) WHERE ai_post_call;
ALTER TABLE ats_webhooks ADD CHECK (NOT ai_post_call OR subscribed_events = ARRAY['ai.call.completed']::text[]);
ALTER TABLE ai_provider_usage_logs ADD COLUMN model_name text;
