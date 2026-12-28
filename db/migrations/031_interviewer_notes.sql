-- One unpublished working copy per interviewer. Erasure cascades via interviews.
CREATE TABLE interviewer_notes (
  tenant_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  interview_id uuid NOT NULL REFERENCES interviews(id) ON DELETE CASCADE,
  reviewer_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  content jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object'),
  PRIMARY KEY (interview_id, reviewer_id)
);
ALTER TABLE interviewer_notes ENABLE ROW LEVEL SECURITY;
-- The retention worker has system context without a user. Staff, including
-- administrators, only see their own notes for their current assignments.
CREATE POLICY private_notes ON interviewer_notes USING (
  (app_is_superadmin() AND app_current_user_id() IS NULL) OR
  (tenant_id = app_current_tenant_id() AND reviewer_id = app_current_user_id()
   AND EXISTS (
     SELECT 1 FROM interviews i JOIN tenant_settings s ON s.tenant_id=i.tenant_id
     WHERE i.id=interviewer_notes.interview_id AND i.tenant_id=interviewer_notes.tenant_id
       AND i.interviewer_user_id=interviewer_notes.reviewer_id AND i.interview_mode='human_video'
       AND i.status IN ('in_progress','completed')
       AND (i.actual_ended_at IS NULL OR
         i.actual_ended_at + make_interval(days => COALESCE(s.transcript_retention_days,s.retention_days)) > NOW())
   ))
);
GRANT SELECT, INSERT, UPDATE, DELETE ON interviewer_notes TO innoclique_app;
