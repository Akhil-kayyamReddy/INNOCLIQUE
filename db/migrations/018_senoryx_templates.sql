-- Only update the original shared defaults. Preserve tenant overrides and delivery history.
UPDATE notification_templates SET subject_template='Your Senoryx verification code'
WHERE tenant_id IS NULL AND trigger_event='otp' AND channel='email'
  AND subject_template='Your Innoclique verification code';
UPDATE notification_templates SET body_template='Senoryx code: {{code}} (expires in 10 min)'
WHERE tenant_id IS NULL AND trigger_event='otp' AND channel='sms'
  AND body_template='Innoclique code: {{code}} (expires in 10 min)';
UPDATE notification_templates SET subject_template='You''ve been invited to {{org_name}} on Senoryx'
WHERE tenant_id IS NULL AND trigger_event='team_invite' AND channel='email'
  AND subject_template='You''ve been invited to {{org_name}} on Innoclique';
