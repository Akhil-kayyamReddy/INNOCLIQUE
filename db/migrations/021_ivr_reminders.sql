-- Existing organizations and candidates start with voice reminders off.
ALTER TABLE notification_rules
  ADD COLUMN ivr_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN escalate_unconfirmed boolean NOT NULL DEFAULT false,
  ADD CHECK (trigger_event = 'reminder_1h' OR NOT (ivr_enabled OR escalate_unconfirmed));

ALTER TABLE candidates ADD COLUMN ivr_consent_at timestamptz;

-- A new number, including one taken from a merged profile, needs fresh permission.
CREATE FUNCTION reset_ivr_consent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.ivr_consent_at := NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER reset_ivr_consent BEFORE UPDATE OF phone_e164 ON candidates
  FOR EACH ROW WHEN (OLD.phone_e164 IS DISTINCT FROM NEW.phone_e164)
  EXECUTE FUNCTION reset_ivr_consent();

ALTER TABLE notification_deliveries
  DROP CONSTRAINT notification_deliveries_channel_check,
  ADD CHECK (channel IN ('email','sms','whatsapp','in_app','ivr')),
  DROP CONSTRAINT notification_deliveries_status_check,
  ADD CHECK (status IN ('queued','sent','delivered','bounced','failed','skipped')),
  ADD COLUMN ivr_start_at timestamptz,
  ADD COLUMN ivr_attempt_at timestamptz,
  ADD COLUMN ivr_outcome text CHECK (ivr_outcome IN
    ('confirmed','callback','no_answer','busy','failed','skipped','timeout','unconfirmed')),
  ADD CHECK (channel <> 'ivr' OR (trigger_event='reminder_1h' AND ivr_start_at IS NOT NULL));
CREATE INDEX pending_ivr_calls ON notification_deliveries(ivr_attempt_at)
  WHERE channel='ivr' AND ivr_outcome IS NULL;

ALTER TABLE work_queue_tasks DROP CONSTRAINT work_queue_tasks_category_check,
  ADD CHECK (category IN ('scheduling_conflict','failed_invitation','overdue_feedback',
    'question_review','availability_request','access_review','reminder_followup'));
