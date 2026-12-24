-- Publishing a plan is separate from offering it to existing customers.
ALTER TABLE plans ADD COLUMN public_listing boolean NOT NULL DEFAULT false;

-- One shared sales calendar, on a fixed half-hour grid.
CREATE TABLE demo_slots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  starts_at timestamptz NOT NULL UNIQUE CHECK (mod(extract(epoch FROM starts_at),1800)=0),
  created_by uuid NOT NULL REFERENCES users(id)
);

CREATE TABLE sales_inquiries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name text NOT NULL,
  company text NOT NULL,
  email citext NOT NULL,
  message text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('contact','demo')),
  consent_at timestamptz NOT NULL DEFAULT now(),
  slot_id uuid UNIQUE REFERENCES demo_slots(id),
  requested_time timestamptz,
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','contacted','confirmed','closed')),
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (requested_time IS NULL OR purpose='demo'),
  CHECK (status <> 'confirmed' OR slot_id IS NOT NULL)
);
CREATE INDEX sales_inquiries_recent ON sales_inquiries(consent_at DESC);
ALTER TABLE demo_slots ENABLE ROW LEVEL SECURITY;
ALTER TABLE demo_slots FORCE ROW LEVEL SECURITY;
CREATE POLICY demo_slots_platform ON demo_slots USING (app_is_superadmin());
ALTER TABLE sales_inquiries ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_inquiries FORCE ROW LEVEL SECURITY;
CREATE POLICY sales_inquiries_platform ON sales_inquiries USING (app_is_superadmin());
GRANT SELECT, INSERT, UPDATE, DELETE ON sales_inquiries, demo_slots TO innoclique_app;
