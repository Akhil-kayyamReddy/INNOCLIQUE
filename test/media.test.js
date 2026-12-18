import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { LivenessChallengeTracker, extractLivenessFrameSignal } from '../public/js/liveness-detector.js';
import { wireCaptions } from '../public/js/provider-captions.js';
import { toWebVtt } from '../src/services/reports.js';

test('motion requires one face, a complete blink and a held turn', () => {
  const tracker = new LivenessChallengeTracker(['blink', 'turn_head_left']);
  const observe = (blink, yawRatio = 0) => tracker.observe({
    faceCount: 1, leftEyeBlink: blink, rightEyeBlink: blink, yawRatio, observedAtMs: Date.now()
  });
  observe(1);
  tracker.observe(extractLivenessFrameSignal({ faceLandmarks: [[], []] }, Date.now()));
  assert.equal(observe(0).index, 0);
  observe(1);
  assert.equal(observe(0).index, 1);
  assert.equal(observe(0, 0.25).completed, false);
  assert.equal(observe(0, -0.25).completed, false);
  assert.equal(observe(0, -0.25).completed, true);
});

test('only the host starts SDK captions when the candidate is present, and only local finals are saved', async () => {
  const meeting = new EventEmitter();
  let starts = 0, stops = 0;
  meeting.stopTranscription = async () => { stops++; };
  const saved = [];
  meeting.localParticipant = { id: 'host' };
  meeting.startTranscription = async () => { starts++; };
  const stop = wireCaptions(meeting, { host: true, candidateId: 'candidate', active: () => true, save: s => saved.push(s), warn: assert.fail });
  meeting.emit('participant-joined', { id: 'observer' });
  assert.equal(starts, 0);
  meeting.emit('participant-joined', { id: 'candidate' });
  meeting.emit('participant-joined', { id: 'candidate' });
  assert.equal(starts, 1);
  const [receive] = meeting.listeners('transcription-text');
  const line = { participantId: 'host', timestamp: 345, text: 'Welcome', type: 'final' };
  await receive({ ...line, type: 'partial' });
  await receive({ ...line, participantId: 'other' });
  await receive(line);
  await receive(line);
  assert.equal(saved.length, 2);
  assert.equal(saved[0].eventId, saved[1].eventId);
  assert.equal(saved[0].text, 'Welcome');
  meeting.emit('participant-left', { id: 'candidate' });
  await stop();
  assert.equal(stops, 1);
});

test('WebVTT sorts captions and escapes markup and injected cue boundaries', () => {
  const vtt = toWebVtt([{ name: 'A', atMs: 61005, text: 'end' }, { name: '<B>', atMs: 10, text: 'hi\n\n--> & bye' }]);
  assert.match(vtt, /^WEBVTT\n\n00:00:00.010 --> 00:00:04.010/);
  assert.ok(vtt.includes('&lt;B&gt;: hi --&gt; &amp; bye'));
  assert.ok(vtt.includes('00:01:01.005'));
});
