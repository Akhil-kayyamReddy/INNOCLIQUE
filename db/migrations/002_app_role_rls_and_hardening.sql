-- ============================================================================
-- 002 — Application role, extended Row-Level Security & hardening
--
-- 001 is the original platform schema, kept verbatim. This migration adds what
-- the running application needs on top of it:
--   1. A DML-only application role (innoclique_app) that is NOT the table owner
--      and has no BYPASSRLS, so the RLS policies in 001 are actually enforced.
--   2. RLS on the remaining tenant-scoped tables that 001 left uncovered.
--   3. updated_at triggers (001 defines set_updated_at() but never attaches it).
--   4. Append-only enforcement for the consent ledger, audit log and credit ledger.
--   5. A 'dev_outbox' notification provider for local runs without SES/Twilio.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 0. Request-context helpers
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_current_user_id()
RETURNS UUID AS $$
  SELECT NULLIF(current_setting('app.user_id', true), '')::UUID;
$$ LANGUAGE sql STABLE;

-- ----------------------------------------------------------------------------
-- 1. Application role (created NOLOGIN if the operator has not created it yet;
--    the login user is created by scripts/setup-local-db.sh or by your IaC).
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'innoclique_app') THEN
    CREATE ROLE innoclique_app NOLOGIN;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO innoclique_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO innoclique_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO innoclique_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO innoclique_app;

-- Immutable ledgers: the application may only read and append.
REVOKE UPDATE, DELETE ON consent_records, entity_audit_logs, credit_ledger FROM innoclique_app;

-- Staff login OTPs are not tenant-scoped (one user may belong to several
-- organizations, platform admins to none). Candidate room OTPs keep a tenant.
-- Rows with NULL tenant_id are only visible to the system context under RLS.
ALTER TABLE otp_verifications ALTER COLUMN tenant_id DROP NOT NULL;

-- ----------------------------------------------------------------------------
-- 2. Extended Row-Level Security
-- ----------------------------------------------------------------------------

-- 2a. Tables with a NOT NULL tenant_id: strict isolation.
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'tenant_settings', 'organization_memberships', 'otp_verifications', 'consent_records',
    'job_labels', 'job_label_links', 'candidate_merge_logs',
    'candidate_import_batches', 'candidate_import_rows',
    'interview_assignments', 'interview_reschedule_logs', 'interview_device_checks',
    'candidate_room_feedback', 'scorecard_criteria_ratings', 'job_scoreboard_configs',
    'subscriptions', 'credit_ledger', 'invoices_inr',
    'ats_webhook_deliveries', 'ai_provider_usage_logs',
    'copilot_sessions', 'copilot_actions', 'outbox_events'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_%s ON %I USING (app_is_superadmin() OR tenant_id = app_current_tenant_id());',
      tbl, tbl
    );
  END LOOP;
END $$;

-- 2b. Tables where tenant_id IS NULL means "platform-wide shared row".
--     Everyone may read shared rows; only superadmin may write them.
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['question_bank', 'notification_templates', 'entity_skill_links', 'background_jobs']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format(
      'CREATE POLICY shared_read_%s ON %I FOR SELECT USING (app_is_superadmin() OR tenant_id IS NULL OR tenant_id = app_current_tenant_id());',
      tbl, tbl
    );
    EXECUTE format(
      'CREATE POLICY tenant_write_%s ON %I FOR ALL USING (app_is_superadmin() OR tenant_id = app_current_tenant_id()) WITH CHECK (app_is_superadmin() OR tenant_id = app_current_tenant_id());',
      tbl, tbl
    );
  END LOOP;
END $$;

-- 2c. Per-user rows that may be platform-wide (external experts).
--     Calendar connections (OAuth tokens) are visible to the owning tenant or the user.
ALTER TABLE calendar_connections ENABLE ROW LEVEL SECURITY;
CREATE POLICY owner_or_tenant_calendar_connections ON calendar_connections
  USING (app_is_superadmin() OR tenant_id = app_current_tenant_id() OR (tenant_id IS NULL AND user_id = app_current_user_id()));

--     Availability windows (day/time only) of platform-wide experts are readable by
--     every tenant so recruiters can schedule them; only the expert may change them.
ALTER TABLE availability_windows ENABLE ROW LEVEL SECURITY;
CREATE POLICY availability_read ON availability_windows FOR SELECT
  USING (app_is_superadmin() OR tenant_id IS NULL OR tenant_id = app_current_tenant_id());
CREATE POLICY availability_write ON availability_windows FOR ALL
  USING (app_is_superadmin() OR tenant_id = app_current_tenant_id() OR (tenant_id IS NULL AND user_id = app_current_user_id()))
  WITH CHECK (app_is_superadmin() OR tenant_id = app_current_tenant_id() OR (tenant_id IS NULL AND user_id = app_current_user_id()));

-- 2d. Organizations: a tenant can only see itself.
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_self ON organizations
  USING (app_is_superadmin() OR id = app_current_tenant_id());

-- ----------------------------------------------------------------------------
-- 3. updated_at triggers for every table that has the column
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT c.table_name
    FROM information_schema.columns c
    JOIN information_schema.tables t
      ON t.table_name = c.table_name AND t.table_schema = c.table_schema
    WHERE c.table_schema = 'public' AND c.column_name = 'updated_at' AND t.table_type = 'BASE TABLE'
  LOOP
    EXECUTE format(
      'CREATE TRIGGER trg_%s_updated_at BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at();',
      r.table_name, r.table_name
    );
  END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- 4. Append-only guard (applies even to the owner role; a purge job can opt in
--    with SET LOCAL app.allow_ledger_purge = 'true' for DPDP erasure / offboarding).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION forbid_ledger_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' AND COALESCE(current_setting('app.allow_ledger_purge', true), 'false') = 'true' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION '% is append-only (% blocked)', TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_consent_records_append_only
  BEFORE UPDATE OR DELETE ON consent_records
  FOR EACH ROW EXECUTE FUNCTION forbid_ledger_mutation();
CREATE TRIGGER trg_entity_audit_logs_append_only
  BEFORE UPDATE OR DELETE ON entity_audit_logs
  FOR EACH ROW EXECUTE FUNCTION forbid_ledger_mutation();
CREATE TRIGGER trg_credit_ledger_append_only
  BEFORE UPDATE OR DELETE ON credit_ledger
  FOR EACH ROW EXECUTE FUNCTION forbid_ledger_mutation();

-- ----------------------------------------------------------------------------
-- 5. Local development notification provider
-- ----------------------------------------------------------------------------
ALTER TABLE notification_deliveries DROP CONSTRAINT IF EXISTS notification_deliveries_provider_check;
ALTER TABLE notification_deliveries
  ADD CONSTRAINT notification_deliveries_provider_check
  CHECK (provider IN ('aws_ses', 'twilio', 'in_app', 'dev_outbox'));

-- Message body is needed to (re)send and to show in the delivery log.
ALTER TABLE notification_deliveries ADD COLUMN IF NOT EXISTS subject TEXT;
ALTER TABLE notification_deliveries ADD COLUMN IF NOT EXISTS body TEXT;

-- ----------------------------------------------------------------------------
-- 6. Supporting indexes for the application's hot paths
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_memberships_user ON organization_memberships (user_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_participants_interview ON interview_participants (interview_id);
CREATE INDEX IF NOT EXISTS idx_applications_candidate ON applications (tenant_id, candidate_id);
CREATE INDEX IF NOT EXISTS idx_scorecards_tenant ON scorecards (tenant_id, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_retry ON ats_webhook_deliveries (status, next_retry_at) WHERE status IN ('pending', 'retrying');
CREATE INDEX IF NOT EXISTS idx_otp_lookup ON otp_verifications (target_email, purpose, created_at DESC);

-- Future tables created by later migrations get the same grants.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO innoclique_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO innoclique_app;

COMMIT;
