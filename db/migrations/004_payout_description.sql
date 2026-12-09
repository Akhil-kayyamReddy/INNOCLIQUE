-- 004: a readable line for each expert payout ("Senior Full-Stack Engineer panel"),
-- shown on the expert's earnings page and printed on the payout invoice.
ALTER TABLE expert_payouts ADD COLUMN IF NOT EXISTS description TEXT;
