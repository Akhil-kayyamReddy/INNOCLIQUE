import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, signIn, Client, BASE, runWorker, db, seedId, ALL_CONSENTS, DEVICE } from './helpers.js';

before(startTestServer);
after(stopTestServer);

// 1×1 transparent PNG
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

/** Opens the room's SSE stream for a client; collects events until closed. */
function listen(client, interviewId) {
  const ctrl = new AbortController();
  const events = [];
  const waiters = [];
  const ready = (async () => {
    const res = await fetch(`${BASE}/api/interviews/${interviewId}/room/events`, {
      headers: { cookie: [...client.cookies].map(([k, v]) => `${k}=${v}`).join('; ') }, signal: ctrl.signal
    });
    assert.equal(res.status, 200);
    return res.body.getReader();
  })();
  (async () => {
    const reader = await ready;
    const dec = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.+)$/m.exec(chunk)?.[1];
          const data = /^data: (.+)$/m.exec(chunk)?.[1];
          if (ev) {
            events.push({ event: ev, data: data ? JSON.parse(data) : null });
            waiters.splice(0).forEach((w) => w());
          }
        }
      }
    } catch { /* aborted */ }
  })();
  return {
    events,
    ready,
    async waitFor(pred, ms = 3000) {
      const deadline = Date.now() + ms;
      for (;;) {
        const hit = events.find(pred);
        if (hit) return hit;
        if (Date.now() > deadline) throw new Error(`event not received; got ${JSON.stringify(events.map((e) => e.event))}`);
        await new Promise((r) => { waiters.push(r); setTimeout(r, 100); });
      }
    },
    close: () => ctrl.abort()
  };
}

async function candidateFromInvite(token) {
  const c = new Client();
  const hop = await c.get(`/join/${token}`);
  const id = hop.headers.get('location').split('/').pop();
  return { c, id };
}

test('candidate room code locks after five incorrect attempts', async () => {
  const { c, id } = await candidateFromInvite('dev-invite-maya-chen');
  const { devCode } = (await c.post(`/api/interviews/${id}/room/otp`)).body;
  assert.match(devCode, /^\d{6}$/);
  const join = (code) => c.post(`/api/interviews/${id}/room/join`, { code, consents: ALL_CONSENTS, device: DEVICE });
  for (let i = 0; i < 5; i++) {
    assert.equal((await join(devCode === '000000' ? '111111' : '000000')).status, 400);
  }
  assert.equal((await join(devCode)).status, 429);
  assert.equal((await c.get('/api/me/profile')).body.otpVerified, false);
});

test('human interview room: OTP, consent, live events, whiteboard, scorecard and report', async () => {
  const { c: maya, id } = await candidateFromInvite('dev-invite-maya-chen');

  // Lobby
  const lobby = (await maya.get(`/api/interviews/${id}/room`)).body;
  assert.equal(lobby.joined, false);
  assert.equal(lobby.lobby.needsOtp, true);
  assert.ok(lobby.lobby.requiredConsents.includes('data_processing_dpdp'));

  const noCode = await maya.post(`/api/interviews/${id}/room/join`, { consents: ALL_CONSENTS, device: DEVICE });
  assert.equal(noCode.status, 400);
  assert.match(noCode.body.error, /code/i);

  const otp = await maya.post(`/api/interviews/${id}/room/otp`);
  assert.equal(otp.status, 200);
  assert.match(otp.body.devCode, /^\d{6}$/);
  const wrong = otp.body.devCode === '000000' ? '111111' : '000000';
  assert.equal((await maya.post(`/api/interviews/${id}/room/join`, { code: wrong, consents: ALL_CONSENTS, device: DEVICE })).status, 400);

  const noConsent = await maya.post(`/api/interviews/${id}/room/join`, {
    code: otp.body.devCode, consents: { ...ALL_CONSENTS, data_processing_dpdp: false }, device: DEVICE
  });
  assert.equal(noConsent.status, 400);
  assert.match(noConsent.body.error, /consent/i);
  assert.equal((await maya.get('/api/me/profile')).body.otpVerified, true, 'verification persists separately from consent');

  // A host can enter first, but cannot capture speech before the candidate joins.
  const hostId = lobby.interview.interviewerUserId;
  const { body: dir } = await new Client().get('/api/auth/me');
  const host = await signIn(dir.dev.users.find(u => u.id === hostId).name);
  const early = await host.post(`/api/interviews/${id}/room/join`, { device: DEVICE });
  assert.equal(early.body.canTranscribe, false);
  const earlyCaption = () => host.post(`/api/interviews/${id}/room/transcript`, { text: 'Waiting for participant' });
  assert.equal((await earlyCaption()).status, 403);
  assert.equal((await host.post(`/api/interviews/${id}/room/consent`, { consents: ALL_CONSENTS })).status, 403);
  const consent = await maya.post(`/api/interviews/${id}/room/consent`, { consents: ALL_CONSENTS });
  assert.equal(consent.status, 200, JSON.stringify(consent.body));
  assert.equal((await earlyCaption()).status, 403);
  assert.equal((await host.post(`/api/interviews/${id}/room/recording`, {action:'start'})).status, 409);
  const joined = await maya.post(`/api/interviews/${id}/room/join`, { consents: ALL_CONSENTS, consentId: consent.body.consentId, device: DEVICE });
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  assert.equal(joined.body.joined, true);
  assert.equal(joined.body.antiSpoof, null, 'never manufacture an identity score');
  assert.equal(joined.body.motion, 'unavailable');

  const hostRoom = (await host.get(`/api/interviews/${id}/room`)).body;
  assert.equal(hostRoom.canTranscribe, true);
  assert.equal(hostRoom.transcript.length, 0);
  assert.equal(hostRoom.me.role, 'host');
  assert.equal(hostRoom.candidate.name, 'Maya Chen');

  assert.ok(hostRoom.details.description);
  assert.equal(joined.body.details, undefined);
  // Live events reach the other side
  const stream = listen(host, id);
  await stream.ready;
  await stream.waitFor((e) => e.event === 'presence');
  const chat = '/api/interviews/' + id + '/room/chat';
  assert.equal((await maya.post(chat,{ text:'   ' })).status,400);
  assert.equal((await (await signIn('Sam Iyer')).post(chat,{text:'hello'})).status,404);
  const sent = await maya.post(chat,{text:'  Can we use the board?  ',name:'Fake'});
  assert.equal(sent.status,200);
  const message = await stream.waitFor(e => e.event === 'chat');
  assert.equal(message.data.name,'Maya Chen');
  assert.equal(message.data.text,'Can we use the board?');
  assert.ok(!(await host.get('/api/interviews/'+id+'/room')).body.transcript.some(s => s.text === message.data.text));
  const line = 'I would shard the table by tenant and use a GSI for lookups.';
  const caption = () => maya.post(`/api/interviews/${id}/room/transcript`, { text: line, eventId: 'sdk-1' });
  const first = await caption();
  assert.equal(first.status, 200);
  assert.equal((await caption()).body.id, first.body.id);
  const t = await stream.waitFor((e) => e.event === 'transcript');
  assert.equal(t.data.text ?? t.data.segment?.text, line);

  const stroke = { color: '#2563eb', width: 3, points: [[10, 10], [40, 60], [90, 80]] };
  assert.equal((await maya.post(`/api/interviews/${id}/room/whiteboard/stroke`, { stroke })).status, 200);
  await stream.waitFor((e) => e.event === 'wb_stroke');
  assert.equal((await host.get(`/api/interviews/${id}/room`)).body.whiteboard.strokes.length, 1);

  // Opening the same invite in another session cannot reuse Maya's verification.
  const { c: other } = await candidateFromInvite('dev-invite-maya-chen');
  const path = `/api/interviews/${id}/room`;
  const unopened = (await other.get(path)).body;
  assert.equal(unopened.lobby.needsOtp, true);
  assert.equal(unopened.joined, false);
  assert.deepEqual(unopened.lobby.grantedConsents, []);
  assert.equal(unopened.motion, null);
  assert.equal(unopened.antiSpoof, null);
  assert.deepEqual(unopened.transcript, []);
  assert.deepEqual(unopened.whiteboard.strokes, []);
  assert.equal((await other.post(path + '/consent', { consents: ALL_CONSENTS })).status, 400);
  assert.equal((await other.post(path + '/end')).status, 403);
  assert.equal((await maya.get(path)).body.joined, true);

  // Staff-only tools
  assert.equal((await maya.post(`/api/interviews/${id}/room/bookmarks`, { note: 'x' })).status, 403);
  const bm = await host.post(`/api/interviews/${id}/room/bookmarks`, { note: 'Strong partitioning answer' });
  assert.equal(bm.status, 200);
  const snap = await host.post(`/api/interviews/${id}/room/whiteboard/snapshot`, { png: PNG });
  assert.equal(snap.status, 200, JSON.stringify(snap.body));
  const img = await host.get(`/api/media/${snap.body.mediaId}`);
  assert.equal(img.status, 200);
  assert.match(img.headers.get('content-type'), /image\/png/);
  assert.equal((await maya.get(`/api/media/${snap.body.mediaId}`)).status, 403, 'candidates cannot fetch evidence');

  // End and feedback
  const end = await host.post(`/api/interviews/${id}/room/end`);
  assert.equal(end.body.ended, true);
  await stream.waitFor((e) => e.event === 'ended');
  stream.close();
  assert.ok((await maya.post(`/api/interviews/${id}/room/transcript`, { text: 'late' })).status >= 400);

  assert.equal((await other.post(path + '/feedback', { experienceRating: 1 })).status, 403);
  assert.equal((await maya.get(path)).body.canGiveFeedback, true);
  assert.equal((await maya.post(`/api/interviews/${id}/room/feedback`, { experienceRating: 5, audioVideoRating: 4, comments: 'Smooth' })).status, 200);

  const draft = await host.post(`/api/interviews/${id}/draft-feedback`, { note: 'good on partitioning, weak on cost' });
  assert.equal(draft.status, 200);
  assert.ok(draft.body.score >= 0 && draft.body.score <= 100);
  assert.ok(['Advance', 'Hold', 'Decline'].includes(draft.body.verdict));

  const sc = await host.post(`/api/interviews/${id}/scorecard`, {
    score: 84, verdict: 'Advance', strengths: 'Clear partitioning strategy; good trade-off reasoning', gaps: 'Cost modelling', copilotAssisted: true
  });
  assert.equal(sc.status, 200, JSON.stringify(sc.body));
  await runWorker();

  const recruiter = await signIn('Jordan Lee');
  const rep = (await recruiter.get(`/api/reports/${id}`)).body;
  assert.equal(rep.scorecards.length, 1);
  assert.equal(rep.scorecards[0].score, 84);
  assert.equal(rep.transcript.filter(s => s.text === line).length, 1);
  const vtt = await recruiter.get(`/api/reports/${id}/transcript.vtt`);
  assert.equal(vtt.status, 200);
  assert.match(vtt.body, /^WEBVTT/);
  assert.ok(vtt.body.includes('Maya Chen: ' + line));
  assert.match(vtt.headers.get('content-type'), /text\/vtt/);
  assert.equal((await maya.get(`/api/reports/${id}/transcript.vtt`)).status, 403);
  assert.ok(rep.bookmarks.some((b) => b.note === 'Strong partitioning answer'));
  assert.deepEqual(rep.consents.map((x) => x.type).sort(), ['ai_face_anti_spoof', 'data_processing_dpdp', 'recording_transcription']);
  assert.ok(rep.consents.every((x) => x.policy === 'dpdp-2026.1' && x.granted));
  assert.equal(rep.candidateFeedback.experience, 5);
  assert.ok(rep.media.some((m) => m.id === snap.body.mediaId));

  const txt = await recruiter.get(`/api/reports/${id}/export.txt`);
  assert.equal(txt.status, 200);
  assert.match(txt.body, /Maya Chen/);

  // The consent ledger cannot be rewritten after the fact.
  const tenantId = (await recruiter.get('/api/auth/me')).body.tenant.id;
  await assert.rejects(
    db().withTx({ tenantId }, (tx) => tx.query('UPDATE consent_records SET granted = false WHERE interview_id = $1', [id])),
    (err) => ['P0001', '42501'].includes(err.code)
  );
});

test('AI interviewer runs the round and produces an AI report', async () => {
  const { c: rohan, id } = await candidateFromInvite('dev-invite-rohan');
  const otp = (await rohan.post(`/api/interviews/${id}/room/otp`)).body;
  const url = `/api/interviews/${id}/room`;
  const prepare = code => rohan.post(url + '/consent', {code, consents: ALL_CONSENTS});
  const join = consentId => rohan.post(url + '/join', { consentId, consents: ALL_CONSENTS, device: DEVICE, motion: 'completed' });
  assert.equal((await prepare(otp.devCode === '000000' ? '111111' : '000000')).status, 400);
  assert.deepEqual((await rohan.get(url)).body.lobby.grantedConsents, []);
  const first = await prepare(otp.devCode);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.ok(Date.parse(first.body.recordedAt));
  const beforeMotion = (await rohan.get(url)).body;
  assert.equal(beforeMotion.joined, false);
  assert.equal(beforeMotion.media.enabled, false);
  assert.equal(beforeMotion.lobby.needsOtp, false);
  assert.equal(beforeMotion.lobby.grantedConsents.length, 3);
  assert.equal((await join()).status, 400);
  const latest = await prepare();
  assert.equal((await join(first.body.consentId)).status, 409);
  const joined = await join(latest.body.consentId);
  assert.equal(joined.body.motion, 'completed');
  assert.equal(joined.body.antiSpoof, null);
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  assert.notEqual(joined.body.interview.modeCode, 'human_video');

  let turn = (await rohan.post(`/api/interviews/${id}/room/ai-turn`, {})).body;
  assert.ok(turn.say, 'the AI opens the interview');
  assert.equal(turn.engine, 'rules', 'no API key in tests, so the rules engine runs');
  const again = await rohan.post('/api/interviews/'+id+'/room/ai-turn',{});
  assert.equal(again.body.say,turn.say);
  assert.equal(again.body.segment.id,turn.segment.id);
  const submit = data => rohan.post('/api/interviews/'+id+'/room/ai-turn',data);
  const answer = {answer:'We worked as a team.',answerTo:turn.segment.id};
  assert.equal((await submit({answer:answer.answer})).status,400);
  assert.equal((await rohan.post('/api/interviews/'+id+'/room/transcript',{text:'extra answer'})).status,400);
  const follow = await submit(answer);
  assert.match(follow.body.say,/handle personally/);
  assert.equal(follow.body.progress.current,1);
  const retry = await submit(answer);
  assert.equal(retry.body.segment.id,follow.body.segment.id);
  assert.equal((await submit({...answer,answer:'different'})).status,409);
  const resumed = (await rohan.get('/api/interviews/'+id+'/room')).body;
  assert.equal(resumed.aiState.questionCount,turn.progress.total);
  assert.equal(resumed.aiState.answeredCount,1);
  assert.equal(resumed.transcript.filter(t=>t.role==='candidate').length,1);
  turn = follow.body;
  let guard = 0;
  while (!turn.done && guard++ < 30) {
    const r = await rohan.post(`/api/interviews/${id}/room/ai-turn`, {
      answerTo: turn.segment.id, answer: 'I would design it with idempotent consumers, a dead-letter queue and per-tenant partitions, and measure p99 latency.'
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    turn = r.body;
  }
  assert.equal(turn.done, true, 'the interview finishes');
  assert.equal((await rohan.get(`/api/interviews/${id}/room`)).body.ended, true);

  await runWorker();
  const rep = (await (await signIn('Jordan Lee')).get(`/api/reports/${id}`)).body;
  assert.ok(rep.aiReport, 'AI report generated by the worker');
  assert.ok(rep.aiReport.score >= 0 && rep.aiReport.score <= 100);
  assert.ok(rep.aiReport.summary.length > 10);
  assert.ok(rep.transcript.filter((s) => s.role === 'ai_agent').length >= 2);
});

test('a round without its own questions shows the job question kit to the interviewer', async () => {
  // Maya Chen's interview is the Product Designer human round, which has no questions of its own.
  const avery = await signIn('Avery Brooks');
  const room = await avery.get(`/api/interviews/${seedId('int-1')}/room`);
  assert.equal(room.status, 200, JSON.stringify(room.body));
  const texts = room.body.questions.map((q) => q.q);
  assert.ok(texts.includes('Tell us about a complex enterprise workflow you simplified.'), `got: ${texts.join(' | ')}`);
});

test('a follow-up adds evidence without counting as a second completed question', async () => {
  const { generateInterviewReport } = await import('../src/services/ai.js');
  const report = await generateInterviewReport({
    candidateName:'Rohan', jobTitle:'Developer', answeredCount:1,
    questions:[{question_text:'Describe your project.'},{question_text:'How did you measure impact?'}],
    transcript:['We worked on a dashboard.', 'I built the API.'].map(transcript_text => ({speaker_role:'candidate',transcript_text}))
  });
  assert.equal(report.engine,'rules');
  assert.match(report.summary,/answered 1 of 2/);
  assert.ok(!report.strengths.includes('Completed the screening'));
});
