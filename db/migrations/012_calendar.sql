-- Keep the booking version with each queued invitation, including on retries.
ALTER TABLE notification_deliveries ADD COLUMN IF NOT EXISTS calendar_ics TEXT;
