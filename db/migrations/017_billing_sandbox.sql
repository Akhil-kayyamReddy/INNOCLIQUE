-- Existing invoices remain readable. All new checkout records are sandbox-only.
ALTER TABLE coupons ADD COLUMN reserved_count INTEGER NOT NULL DEFAULT 0 CHECK (reserved_count >= 0);
ALTER TABLE invoices_inr
  ADD COLUMN checkout_mode TEXT CHECK (checkout_mode IN ('demo','razorpay_test')),
  ADD COLUMN request_key UUID,
  ADD COLUMN checkout_details JSONB,
  ADD COLUMN link_id TEXT,
  ADD COLUMN checkout_url TEXT,
  ADD COLUMN closed_at TIMESTAMPTZ;
CREATE UNIQUE INDEX invoice_request_key ON invoices_inr(tenant_id,request_key) WHERE request_key IS NOT NULL;
CREATE UNIQUE INDEX invoice_pending ON invoices_inr(tenant_id) WHERE status='pending' AND checkout_mode IS NOT NULL;
CREATE UNIQUE INDEX invoice_test_link ON invoices_inr(link_id) WHERE link_id IS NOT NULL;
CREATE UNIQUE INDEX invoice_test_payment ON invoices_inr(razorpay_payment_id) WHERE checkout_mode IS NOT NULL;
CREATE UNIQUE INDEX credit_purchase_once ON credit_ledger(reference_id) WHERE reference_type='sandbox_invoice';
ALTER TABLE expert_payouts ADD COLUMN demo_reference TEXT UNIQUE;
CREATE TABLE payout_review_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payout_id UUID NOT NULL REFERENCES expert_payouts(id),
  reviewer_id UUID NOT NULL REFERENCES users(id),
  previous_status TEXT NOT NULL,
  new_status TEXT NOT NULL,
  reference TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE payout_review_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY payout_review_platform ON payout_review_events
  USING (app_is_superadmin()) WITH CHECK (app_is_superadmin());
REVOKE UPDATE, DELETE ON payout_review_events FROM innoclique_app;
