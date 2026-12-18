import { test } from 'node:test';
import assert from 'node:assert/strict';

// No real provider or database in these delivery tests.
process.env.NODE_ENV = 'test';
process.env.SES_FROM_EMAIL = '';
const { config } = await import('../src/config.js');
const { sendOtpNow } = await import('../src/services/notify.js');

async function delivery(template) {
  let stored;
  const db = {
    async one(sql, args) {
      if (sql.includes('FROM notification_templates')) return template;
      stored = { subject: args[6], body: args[7] };
      return { id: 'delivery' };
    },
    async query() {}
  };
  await sendOtpNow(db, 'tenant', { to: 'candidate@example.org', code: '012345' });
  return stored;
}

test('OTP email includes the code even without the demo seed or a valid template', async () => {
  for (const template of [null, { body_template: 'Missing placeholder' }]) {
    const stored = await delivery(template);
    assert.match(stored.subject, /verification code/);
    assert.match(stored.body, /••••••.*10 minutes/);
  }
});

test('all OTP occurrences are redacted in the delivery log', async () => {
  const stored = await delivery({ subject_template: 'Code {{code}}', body_template: '{{code}} or {{code}}' });
  assert.deepEqual(stored, { subject: 'Code ••••••', body: '•••••• or ••••••' });
});

test('production cannot send a code to the development console', async () => {
  config.isProd = true;
  try {
    await assert.rejects(delivery(null), { status: 503 });
  } finally {
    config.isProd = false;
  }
});
