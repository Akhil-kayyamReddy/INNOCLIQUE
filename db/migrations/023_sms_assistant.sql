ALTER TABLE notification_rules ADD COLUMN sms_assistant_enabled boolean NOT NULL DEFAULT false,
  ADD CHECK (NOT sms_assistant_enabled OR trigger_event='reminder_1h');

ALTER TABLE notification_deliveries
  ADD COLUMN sms_reference text UNIQUE,
  ADD COLUMN sms_sender text,
  ADD COLUMN sms_start_at timestamptz,
  ADD COLUMN sms_engine text,
  ADD COLUMN sms_parent_id uuid REFERENCES notification_deliveries(id) ON DELETE CASCADE;
CREATE INDEX sms_recent_reminders ON notification_deliveries(recipient_address,sms_sender,sent_at)
  WHERE sms_reference IS NOT NULL;
CREATE INDEX sms_thread ON notification_deliveries(sms_parent_id) WHERE sms_parent_id IS NOT NULL;

CREATE TABLE sms_replies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  reminder_id uuid NOT NULL REFERENCES notification_deliveries(id) ON DELETE CASCADE,
  body text NOT NULL,
  intent text,
  engine text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sms_inbox ON sms_replies(reminder_id, created_at);
ALTER TABLE sms_replies ENABLE ROW LEVEL SECURITY;
CREATE POLICY sms_replies_tenant ON sms_replies
  USING (app_is_superadmin() OR tenant_id=app_current_tenant_id());

-- A shared sender must respect STOP across organizations. Never store raw
-- phone numbers or message content in the global suppression or replay tables.
CREATE TABLE sms_suppressions (pair_hash text PRIMARY KEY);
CREATE TABLE sms_receipts (sid_hash text PRIMARY KEY, received_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE sms_suppressions ENABLE ROW LEVEL SECURITY;
ALTER TABLE sms_receipts ENABLE ROW LEVEL SECURITY;
CREATE POLICY sms_suppression_system ON sms_suppressions USING (app_is_superadmin());
CREATE POLICY sms_receipt_system ON sms_receipts USING (app_is_superadmin());
CREATE FUNCTION sms_is_suppressed(text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path=pg_catalog,public AS $$
  SELECT EXISTS (SELECT 1 FROM public.sms_suppressions WHERE pair_hash=$1)
$$;
REVOKE ALL ON FUNCTION sms_is_suppressed(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sms_is_suppressed(text) TO innoclique_app;

ALTER TABLE background_jobs DROP CONSTRAINT background_jobs_job_type_check,
  ADD CHECK (job_type IN ('parse_jd_file','generate_ai_questions','bulk_csv_import','send_notification',
    'interview_reminder_1h','ingest_videosdk_media','generate_ai_report','refresh_job_scoreboard',
    'index_rag_embedding','deliver_ats_webhook','dpdp_retention_sweep','process_sms_reply'));

ALTER TABLE work_queue_tasks DROP CONSTRAINT work_queue_tasks_category_check,
  ADD CHECK (category IN ('scheduling_conflict','failed_invitation','overdue_feedback','question_review',
    'availability_request','access_review','reminder_followup','sms_followup'));
