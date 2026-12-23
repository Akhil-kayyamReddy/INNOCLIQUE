-- Existing tenants keep their current consent and retention controls.
ALTER TABLE organizations
  ADD COLUMN website text CHECK (length(website)<=500),
  ADD COLUMN about text CHECK (length(about)<=600);
ALTER TABLE tenant_settings
  ADD COLUMN privacy_email text CHECK (length(privacy_email)<=254),
  ADD COLUMN privacy_url text CHECK (length(privacy_url)<=500),
  ADD COLUMN privacy_notice text CHECK (length(privacy_notice)<=1200);

-- Store the candidate-facing terms on the append-only recording consent receipt.
ALTER TABLE consent_records ADD COLUMN policy_snapshot jsonb, ADD COLUMN notice_version text;
