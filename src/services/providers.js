// Outbound channel adapters. Each returns { status, providerMessageId?, error? }.
// When a provider is not configured, messages go to the local dev outbox
// (logged to the console and visible in Alerts & Comms → Delivery Log).
import { config } from '../config.js';

let sesClient = null;
async function ses() {
  if (!sesClient) {
    const { SESv2Client } = await import('@aws-sdk/client-sesv2');
    sesClient = new SESv2Client({ region: config.email.sesRegion });
  }
  return sesClient;
}

export function providerFor(channel) {
  if (channel === 'in_app') return 'in_app';
  if (channel === 'email') return config.email.enabled ? 'aws_ses' : 'dev_outbox';
  return config.twilio.enabled ? 'twilio' : 'dev_outbox';
}

export async function sendViaProvider({ provider, channel, to, subject, body, calendar }) {
  if (provider === 'dev_outbox') {
    if (config.isProd) throw new Error('Delivery provider not configured for ' + channel);
    if (!config.isTest) {
      console.log(`\n[dev-outbox] ${channel.toUpperCase()} → ${to}${subject ? `\n  Subject: ${subject}` : ''}\n  ${String(body).replace(/\n/g, '\n  ')}\n`);
    }
    return { status: 'sent', providerMessageId: `dev-${Date.now()}` };
  }

  if (provider === 'aws_ses') {
    const { SendEmailCommand } = await import('@aws-sdk/client-sesv2');
    const out = await (await ses()).send(new SendEmailCommand({
      FromEmailAddress: config.email.from,
      Destination: { ToAddresses: [to] },
      Content: { Simple: { Subject: { Data: subject || 'Innoclique' }, Body: { Text: { Data: body } }, ...(calendar ? {
        Attachments: [{ FileName: 'interview.ics', ContentType: 'text/calendar; charset=UTF-8; method=' +
          (calendar.includes('\r\nMETHOD:CANCEL\r\n') ? 'CANCEL' : 'REQUEST'),
          ContentDisposition: 'ATTACHMENT', ContentTransferEncoding: 'BASE64', RawContent: Buffer.from(calendar) }]
      } : {}) } }
    }));
    return { status: 'sent', providerMessageId: out.MessageId };
  }

  if (provider === 'twilio') {
    const { accountSid, authToken, smsFrom, whatsappFrom } = config.twilio;
    const from = channel === 'whatsapp' ? `whatsapp:${whatsappFrom}` : smsFrom;
    if (!from) throw new Error(`TWILIO_${channel === 'whatsapp' ? 'WHATSAPP' : 'SMS'}_FROM is not configured`);
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64'),
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({ To: channel === 'whatsapp' ? `whatsapp:${to}` : to, From: from, Body: body })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || `Twilio HTTP ${res.status}`);
    return { status: 'sent', providerMessageId: data.sid };
  }

  throw new Error(`Unknown provider ${provider}`);
}
