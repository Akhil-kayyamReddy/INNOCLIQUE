ALTER TABLE interviews
  ADD COLUMN booking_from date,
  ADD COLUMN booking_minutes smallint CHECK (booking_minutes BETWEEN 10 AND 180),
  ADD COLUMN booking_host_id uuid REFERENCES users(id),
  ADD CONSTRAINT booking_invitation_shape CHECK (booking_from IS NULL OR
    (interview_mode='human_video' AND status IN ('invited','cancelled')
     AND scheduled_start_at IS NULL AND scheduled_end_at IS NULL
     AND booking_minutes IS NOT NULL AND interviewer_user_id IS NULL));

ALTER TABLE calendar_connections
  ADD COLUMN last_checked_at timestamptz,
  ADD COLUMN last_check_ok boolean;

-- A shared interviewer can already be booked in a different workspace.
-- Return intervals only for active members of this tenant, without interview
-- IDs, titles, organization names or information about other candidates.
CREATE FUNCTION interviewer_blocks(ids uuid[], lo timestamptz, hi timestamptz)
RETURNS TABLE(host uuid, starts timestamptz, ends timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT i.interviewer_user_id, i.scheduled_start_at, i.scheduled_end_at
  FROM public.interviews i
  JOIN public.organization_memberships m ON m.user_id=i.interviewer_user_id
    AND m.tenant_id=public.app_current_tenant_id() AND m.status='active'
  WHERE i.interviewer_user_id=ANY(ids) AND i.status IN ('scheduled','in_progress')
    AND hi>lo AND hi-lo<=interval '10 days'
    AND i.scheduled_start_at<hi AND i.scheduled_end_at>lo
$$;
REVOKE ALL ON FUNCTION interviewer_blocks(uuid[],timestamptz,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION interviewer_blocks(uuid[],timestamptz,timestamptz) TO innoclique_app;
