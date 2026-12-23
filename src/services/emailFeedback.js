// Only consume raw SNS deliveries from a restricted SQS queue. No public callback URL.
import { config } from '../config.js';
import { withSystem } from '../db.js';
import { createAlert } from './events.js';
import { createTask } from './queue.js';

export async function applyFeedback(db, event) {
  const kind = event.notificationType || event.eventType;
  if (!['Bounce','Complaint','Delivery'].includes(kind)) return 'ignored';
  const recipients = kind === 'Bounce' ? event.bounce?.bouncedRecipients?.map(r => r.emailAddress)
    : kind === 'Complaint' ? event.complaint?.complainedRecipients?.map(r => r.emailAddress) : event.delivery?.recipients;
  if (!event.mail?.messageId || !recipients?.length) throw new Error('Incomplete SES event');
  const matches = await db.many(`SELECT * FROM notification_deliveries WHERE provider='aws_ses' AND channel='email'
    AND provider_message_id=$1 AND lower(recipient_address)=ANY($2::text[]) FOR UPDATE`,
    [event.mail.messageId, recipients.map(address => address.toLowerCase())]);
  if (!matches.length) {
    // A provider event can race the outbound transaction. Leave it for redelivery.
    if (Date.now() - Date.parse(event.mail.timestamp) < 60000) throw new Error('Waiting for email transaction');
    return 'unmatched';
  }
  for (const row of matches) {
    if (kind === 'Delivery') {
      if (row.status === 'sent') await db.query("UPDATE notification_deliveries SET status='delivered',delivered_at=NOW() WHERE id=$1",[row.id]);
      continue;
    }
    if (row.error_detail === 'SES complaint' || (kind === 'Bounce' && row.status === 'bounced')) continue;
    const complaint = kind === 'Complaint';
    const detail = complaint ? 'SES complaint' : 'SES bounce';
    await db.query("UPDATE notification_deliveries SET status='bounced',error_detail=$2 WHERE id=$1",[row.id,detail]);
    const instruction = complaint ? 'Do not resend. Review communication preferences.' : 'Verify the address before resending.';
    await createAlert(db,row.tenant_id,{severity:'warning',title:detail,detail:instruction,entityType:row.entity_type,entityId:row.entity_id});
    if (row.entity_type !== 'interview' || !['candidate_invite','booking_invitation','reminder_1h'].includes(row.trigger_event)) continue;
    const iv = await db.one(`SELECT id,job_id,candidate_id FROM interviews WHERE id=$1 AND tenant_id=$2
      AND status NOT IN ('completed','cancelled') AND ($3 <> 'booking_invitation' OR booking_from IS NOT NULL)
      FOR UPDATE`, [row.entity_id,row.tenant_id,row.trigger_event]);
    if (iv) await createTask(db,row.tenant_id,{category:'failed_invitation',title:complaint?'Review email complaint':'Check failed invitation',
      detail:instruction,jobId:iv.job_id,candidateId:iv.candidate_id,interviewId:iv.id,dueAt:new Date(Date.now()+14400000)});
  }
  return 'processed';
}

let client, polling = false;
export async function pollFeedback() {
  if (polling) return;
  polling = true;
  try {
    const { SQSClient, ReceiveMessageCommand, DeleteMessageCommand } = await import('@aws-sdk/client-sqs');
    client ||= new SQSClient({region:config.email.sesRegion});
    const QueueUrl = process.env.SES_FEEDBACK_QUEUE_URL;
    const result = await client.send(new ReceiveMessageCommand({QueueUrl,MaxNumberOfMessages:10,WaitTimeSeconds:5}));
    for (const m of result.Messages || []) {
      try {
        const event = JSON.parse(m.Body);
        await withSystem(db => applyFeedback(db,event));
        await client.send(new DeleteMessageCommand({QueueUrl,ReceiptHandle:m.ReceiptHandle}));
      } catch { console.warn('[worker] SES feedback deferred for retry',m.MessageId); }
    }
  } finally { polling = false; }
}
