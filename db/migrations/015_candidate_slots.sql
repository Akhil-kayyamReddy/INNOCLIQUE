-- Existing invitations keep their original manual rescheduling policy.
ALTER TABLE interviews ADD COLUMN IF NOT EXISTS allow_slot_change BOOLEAN NOT NULL DEFAULT FALSE;
