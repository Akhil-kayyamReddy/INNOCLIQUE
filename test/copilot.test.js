// Copilot without an API key uses the rules engine: these pin down how it reads commands.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, signIn } from './helpers.js';

let ruleIntent;
before(async () => {
  await startTestServer();
  ({ ruleIntent } = await import('../src/services/copilot.js'));
});
after(stopTestServer);

const schedule = (text) => {
  const [call] = ruleIntent(text);
  assert.equal(call?.name, 'schedule_interview', text);
  return call.input;
};

test('rules engine: finds the candidate wherever the name sits', () => {
  assert.equal(schedule('Schedule Anika for tomorrow at 3pm').candidate_name, 'Anika');
  assert.equal(schedule('Schedule an AI voice interview for Kabir tomorrow at 11am').candidate_name, 'Kabir');
  assert.equal(schedule('Book Maya Chen with Avery on Friday at 4pm').candidate_name, 'Maya Chen');
  assert.equal(schedule('Schedule a human interview for Neha Gupta next Monday').candidate_name, 'Neha Gupta');
  assert.equal(schedule('Set up an interview for Rohan, tomorrow at 10').candidate_name, 'Rohan');
  assert.equal(schedule('Schedule Satish for Monday at 2').candidate_name, 'Satish');
});

test('rules engine: reads times, modes and interviewers', () => {
  assert.equal(schedule('Schedule Anika for tomorrow at 3pm').time, '15:00');
  assert.equal(schedule('Schedule Aarav at 14:30 tomorrow').time, '14:30');
  assert.equal(schedule('Set up an interview for Rohan, tomorrow at 10').time, '10:00');
  assert.equal(schedule('Schedule Satish for Monday at 2').time, '14:00');
  assert.equal(schedule('Schedule an AI voice interview for Kabir tomorrow').mode, 'AI Voice');
  assert.equal(schedule('Book Maya Chen with Avery on Friday at 4pm').interviewer_name, 'Avery');
});

test('Copilot schedules an interview end to end', async () => {
  const jordan = await signIn('Jordan Lee');
  const disabled = await jordan.post('/api/copilot', { text: 'Schedule Anika for tomorrow at 3pm' });
  assert.match(disabled.body.reply,/select an interviewer/i);
  const admin = await signIn('Isha Rao');
  await admin.patch('/api/settings/compliance',{autoSlotSelection:true});
  const avery = await signIn('Avery Brooks');
  const day = new Date(schedule('Schedule Anika for tomorrow at 3pm').date).getUTCDay();
  // The seeded Wednesday window already covers 15:00.
  if (day !== 3) await avery.post('/api/availability',{day,start:'15:00',end:'17:00'});
  const r = await jordan.post('/api/copilot', { text: 'Schedule Anika for tomorrow at 3pm' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.engine, 'rules');
  assert.match(r.body.reply, /Scheduled .* for Anika/);
  assert.match(r.body.reply, /15:00/);
  assert.ok(r.body.cards.some((c) => c.act === 'room'));
});
