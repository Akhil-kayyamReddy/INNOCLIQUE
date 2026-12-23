import { config } from '../config.js';
import { MODE_LABEL } from '../lib/util.js';
import { queueDelivery } from './notify.js';

const stamp = value => new Date(value).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const escapeText = value => String(value).replace(/([\\,;])/g, '\\$1').replace(/\r\n?|\n/g, '\\n');
function fold(line) {
  let out = '', size = 0;
  for (const char of line) {
    const bytes = Buffer.byteLength(char);
    if (size + bytes > 75) { out += '\r\n '; size = 1; }
    out += char;
    size += bytes;
  }
  return out;
}

// Never put a candidate's bearer invitation in a shared calendar.
export function calendarEvent(iv, recipient, cancelled = iv.status === 'cancelled') {
  const method = cancelled ? 'CANCEL' : 'REQUEST';
  const email = config.email.from?.match(/<([^>]+)>/)?.[1] || config.email.from || 'calendar@innoclique.invalid';
  const mailbox = value => encodeURI(value).replace(/[,;]/g, c => encodeURIComponent(c));
  const lines = [
    'BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Senoryx//Interviews//EN','CALSCALE:GREGORIAN',
    'METHOD:' + method,'BEGIN:VEVENT','UID:' + iv.id + '@interviews.innoclique',
    'SEQUENCE:' + iv.version, 'DTSTAMP:' + stamp(new Date()),
    'DTSTART:' + stamp(iv.scheduled_start_at),'DTEND:' + stamp(iv.scheduled_end_at),
    'SUMMARY:' + escapeText(iv.job_title + ' · ' + MODE_LABEL[iv.interview_mode]),
    'STATUS:' + (cancelled ? 'CANCELLED' : 'CONFIRMED'), 'CLASS:PRIVATE',
    'ORGANIZER:mailto:' + mailbox(email),
    ...(recipient ? ['ATTENDEE:mailto:' + mailbox(recipient)] : []),
    'DESCRIPTION:' + escapeText(cancelled ? 'Interview cancelled.' : 'Open your private Senoryx invitation to join.' +
      (iv.completion_deadline_at ? ' Complete by ' + new Date(iv.completion_deadline_at).toUTCString() + '.' : '')),
    'END:VEVENT','END:VCALENDAR'
  ];
  return lines.map(fold).join('\r\n') + '\r\n';
}

export async function calendarMail(db, iv, to, cancelled = false) {
  if (!to) return;
  const title = cancelled ? 'Interview cancelled' : 'Interview scheduled';
  await queueDelivery(db, iv.tenant_id, {
    trigger: cancelled ? 'calendar_cancel' : 'calendar_assignment',
    channel:'email', to, calendar:calendarEvent(iv, to, cancelled), subject: title + ' · ' + iv.job_title,
    body: title + ' for ' + new Date(iv.scheduled_start_at).toUTCString() + '. ' +
      (cancelled ? 'Remove the event from your calendar.' :
        'Sign in to review the assignment at ' + config.baseUrl + '/#/interviews\nInterviewer room ' + config.baseUrl + '/#/room/' + iv.id),
    entityType:'interview', entityId:iv.id
  });
}
