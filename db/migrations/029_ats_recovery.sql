-- Bind new ATS events to the destination in effect at fan-out.
-- Leave historical deliveries unversioned. They cannot be manually replayed.
ALTER TABLE ats_webhooks ADD COLUMN target_version integer NOT NULL DEFAULT 1;
ALTER TABLE ats_webhook_deliveries
  ADD COLUMN target_version integer,
  ADD COLUMN replay_count integer NOT NULL DEFAULT 0 CHECK (replay_count >= 0);

CREATE FUNCTION bump_ats_destination() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.target_url IS DISTINCT FROM OLD.target_url THEN
    NEW.target_version := OLD.target_version + 1;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER ats_destination_changed BEFORE UPDATE OF target_url ON ats_webhooks
  FOR EACH ROW EXECUTE FUNCTION bump_ats_destination();

-- Test sends are synchronous. No worker was ever scheduled to retry these.
UPDATE ats_webhook_deliveries SET status='dead_letter',next_retry_at=NULL,attempt_count=1
  WHERE event_type='webhook.test' AND status='retrying';

CREATE INDEX ats_deliveries_recent ON ats_webhook_deliveries(tenant_id,created_at DESC,id DESC);
CREATE INDEX ats_deliveries_status ON ats_webhook_deliveries(tenant_id,status,created_at DESC,id DESC);
