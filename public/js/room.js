// Interview room: Meet-style lobby (camera preview, email OTP, DPDP consents),
// live stage (SSE transcript/whiteboard/presence, browser speech captions, AI
// interviewer turns with speech synthesis, bookmarks, whiteboard) and the
// post-call feedback screens. With VideoSDK keys on the server the call media
// goes through VideoSDK; otherwise it is a local dev room (no media relay).
import {
  api, post, put, esc, $, $$, toast, fail, busy, bindForm, go, refresh, confirmModal, initials, fmtMs,
  modeBadge, statusBadge, session, isCandidate, isHiring, CONSENT_LABEL
} from './core.js';

import { avatar, mountAvatar } from './avatar.js';
import { bindCapture } from './capture.js';
import { speaker, voiceAnswer } from './speech.js';
import { checkMotion } from './motion.js';
import { monitorPresence } from './presence.js';
import { noteEditor, reviewNotes, bindReview } from './interviewer-notes.js';
import { ratingEditor, bindRatings } from './skill-ratings.js';
import { wireCaptions } from './provider-captions.js';
import { noticeHtml } from './views/organization.js';

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const local = { id: null, stream: null, failed: null, micOn: true, camOn: true };
let S = null; // live-stage state for the room on screen

/* ------------------------------------------------------------------ media helpers */
async function ensureLocalMedia(id) {
  if (local.id !== id) { stopLocalMedia(); local.id = id; local.failed = null; }
  if (local.stream || local.failed) return local.stream;
  if (!navigator.mediaDevices?.getUserMedia) { local.failed = 'unsupported'; return null; }
  for (const c of [{ video: { width: 640, height: 360 }, audio: true }, { audio: true }]) {
    try {
      local.stream = await navigator.mediaDevices.getUserMedia(c);
      applyTrackState();
      return local.stream;
    } catch (err) { local.failed = err.name || 'error'; }
  }
  return null;
}
function stopLocalMedia() {
  local.stream?.getTracks().forEach((t) => t.stop());
  local.stream = null;
}
function applyTrackState() {
  local.stream?.getAudioTracks().forEach((t) => { t.enabled = local.micOn; });
  local.stream?.getVideoTracks().forEach((t) => { t.enabled = local.camOn; });
}
const hasVideo = () => Boolean(local.stream?.getVideoTracks().length);
const hasAudio = () => Boolean(local.stream?.getAudioTracks().length);

function attachVideos(root) {
  $$('video[data-local]', root).forEach((v) => {
    const stream = S?.localVideo || local.stream;
    if (stream && hasVideoStream(stream) && local.camOn) { v.srcObject = stream; v.hidden = false; v.play?.().catch(() => {}); } else { v.hidden = true; }
  });
  $$('video[data-remote]', root).forEach((v) => {
    const share = S?.remoteShare || S?.localShare;
    v.style.objectFit = share ? 'contain' : 'cover';
    if (share || S?.remoteVideo) { v.srcObject = share || S.remoteVideo; v.hidden = false; v.play?.().catch(() => {}); } else v.hidden = true;
  });
}
const hasVideoStream = (s) => s.getVideoTracks?.().length > 0;

function makeRecognizer({ onFinal, onInterim, onError }) {
  if (!SR) return null;
  const r = new SR();
  r.lang = 'en-IN';
  r.continuous = true;
  r.interimResults = true;
  let active = false;
  r.onresult = (e) => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const res = e.results[i];
      if (res.isFinal) { const t = res[0].transcript.trim(); if (t) onFinal(t); } else interim += res[0].transcript;
    }
    onInterim?.(interim.trim());
  };
  // 'no-speech' and 'aborted' are routine (Chrome stops after silence); anything else means
  // recognition cannot run here, so stop instead of restarting in a loop.
  r.onerror = (e) => {
    if (e.error === 'no-speech' || e.error === 'aborted') return;
    if (!active) return;
    active = false;
    toast(`Speech recognition stopped (${e.error}). You can type instead.`, 'error');
    onError?.();
  };
  r.onend = () => { if (active) setTimeout(() => { if (!active) return; try { r.start(); } catch { /* already started */ } }, 250); };
  return {
    start() { if (active) return; active = true; try { r.start(); } catch { /* already started */ } },
    stop() { active = false; try { r.stop(); } catch { /* not started */ } },
    get active() { return active; }
  };
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if ([...document.scripts].some((s) => s.src === src)) return resolve();
    const s = document.createElement('script');
    s.src = src; s.async = true; s.onload = resolve; s.onerror = () => reject(new Error('Could not load the video SDK.'));
    document.head.appendChild(s);
  });
}

/** Joins the VideoSDK meeting (only when the server returned a join config). Untested without real keys. */
async function joinVideoSdk(cfg, name) {
  const stage = S;
  await loadScript(cfg.jsUrl);
  if (S !== stage) return null;
  const VS = window.VideoSDK;
  if (!VS) throw new Error('Video SDK did not initialise.');
  VS.config(cfg.token);
  stopLocalMedia(); // VideoSDK captures the devices itself
  const meeting = VS.initMeeting({ meetingId: cfg.roomId, participantId: cfg.participantId, name, micEnabled: local.micOn, webcamEnabled: local.camOn });
  const toStream = (stream) => new MediaStream([stream.track]);
  const setShare = (key, value) => {
    if (S !== stage) return;
    stage[key] = value;
    const root = document.getElementById('content');
    if (stage.wbOpen && value) { stage.wbOpen = false; renderStage(root); }
    attachVideos(root);
    paintDock(root);
  };
  meeting.localParticipant.on('stream-disabled', stream => {
    if (S === stage && stream.kind === 'audio') S.localAudio = null;
    if (stream.kind === 'share') setShare('localShare', null);
  });
  meeting.localParticipant.on('stream-enabled', (stream) => {
    if (S === stage && stream.kind === 'audio') S.localAudio = toStream(stream);
    if (stream.kind === 'share') setShare('localShare', toStream(stream));
    if (stream.kind === 'video' && S === stage) { S.localVideo = toStream(stream); attachVideos(document.getElementById('content')); }
  });
  meeting.on('participant-joined', (p) => {
    p.on('stream-enabled', (stream) => {
      if (S !== stage) return;
      if (stream.kind === 'share') setShare('remoteShare', toStream(stream));
      if (stream.kind === 'video') { S.remoteVideo = toStream(stream); attachVideos(document.getElementById('content')); }
      if (stream.kind === 'audio') {
        const a = document.getElementById('remoteAudio') || Object.assign(document.body.appendChild(document.createElement('audio')), { id: 'remoteAudio', autoplay: true });
        S.remoteAudio = toStream(stream);
        a.srcObject = S.remoteAudio;
        a.play?.().catch(() => {});
      }
    });
    p.on('stream-disabled', (stream) => { if (S === stage && stream.kind === 'audio') S.remoteAudio = null; if (stream.kind === 'share') setShare('remoteShare', null); if (stream.kind === 'video' && S === stage) { S.remoteVideo = null; attachVideos(document.getElementById('content')); } });
  });
  meeting.on('participant-left', () => { if (S === stage) { S.remoteVideo = null; S.remoteShare = null; S.remoteAudio = null; S.stopRecording?.(); attachVideos(document.getElementById('content')); } });
  if (cfg.captions && !stage.isAi && stage.role !== 'observer') {
    stage.stopCaptions = wireCaptions(meeting, {
      host: stage.role === 'host', candidateId: cfg.candidateId, active: () => S === stage,
      save: segment => post(`/interviews/${stage.id}/room/transcript`, segment),
      warn: message => toast(message, 'error')
    });
  }
  stage.meeting = meeting;
  try {
    await meeting.join();
  } catch (err) {
    stage.meeting = null;
    try { await meeting.leave(); } catch { /* not connected */ }
    throw err;
  }
  return meeting;
}

/* ------------------------------------------------------------------ entry */
export async function room({ params }) {
  if (!params[0]) return roomPicker();
  const id = params[0];
  let view;
  if (params[1] === 'feedback' && !isCandidate()) view = await staffFeedback(id);
  else {
    const data = await api(`/interviews/${id}/room`);
    if (data.ended) view = isCandidate() ? candidateDone(data) : staffEnded(id, data);
    else if (!data.joined) view = lobby(id, data);
    else view = stage(id, data);
  }
  view.unmount = leaveRoom;
  return view;
}

/** Router hook: tear down live connections; keep the camera only while staying in this room. */
export function leaveRoom(nextHash = '') {
  if (S) {
    S.notes?.destroy();
    S.stopPresence?.();
    S.releaseRecording?.();
    S.es?.close();
    S.rec?.stop();
    clearInterval(S.timer);
    clearInterval(S.pingTimer);
    if (S.localShare) {
      if (S.meeting?.disableScreenShare) Promise.resolve().then(S.meeting.disableScreenShare.bind(S.meeting)).catch(() => {});
      S.localShare.getTracks().forEach(track => track.stop());
    }
    if (S.meeting) {
      const meeting = S.meeting;
      const stopping = S.stopCaptions?.();
      Promise.race([stopping, new Promise(resolve => setTimeout(resolve, 2000))])
        .then(() => meeting.leave()).catch(() => {});
    }
    S.cancelAnswer?.();
    S.voice?.stop();
    S.releaseAvatar?.();
    S = null;
  }
  if (local.id && !nextHash.startsWith(`#/room/${local.id}`)) { stopLocalMedia(); local.id = null; }
  document.getElementById('remoteAudio')?.remove();
}

async function roomPicker() {
  const list = (await api('/interviews?status=Scheduled')).filter(i => !i.bookingFrom);
  return {
    crumb: 'Interview Room',
    html: `
      <div class="page-head"><div><h1>Interview Room</h1><p>Choose an interview to join. ${isCandidate() ? 'You will verify your email and give consent first.' : ''}</p></div></div>
      <div class="card">
        ${list.map((i) => `<div class="list-item">
          <div><b>${isCandidate() ? esc(i.jobTitle) : esc(i.candidateName)} · ${esc(i.roundTitle || i.mode)}</b><span class="sub">${esc(i.date)} · ${esc(i.time)} ${esc(i.tz)} · ${esc(i.interviewer)}</span></div>
          <div class="btn-row">${modeBadge(i.mode)} ${statusBadge(i.status)}<a class="btn btn-sm btn-primary" href="#/room/${esc(i.id)}">${isCandidate() ? 'Join' : 'Launch Room'}</a></div>
        </div>`).join('') || '<p class="sub">No upcoming interviews.</p>'}
      </div>`
  };
}

/* ================================================================== lobby */
function lobby(id, data) {
  const iv = data.interview;
  const cand = data.me.role === 'candidate';
  const L = data.lobby;
  const consentTypes = cand ? ['recording_transcription', 'data_processing_dpdp', 'ai_face_anti_spoof','camera_presence'] : [];
  const who = cand ? data.me.name : data.me.name;
  const joinLabel = cand ? 'Join Now' : data.me.role === 'host' ? 'Join as Interviewer' : 'Join as Observer';
  return {
    crumb: 'Interview Room',
    html: `
      <div class="page-head">
        <div><h1>Ready to join?</h1><p>${esc(data.orgName)} · ${esc(iv.jobTitle)} · ${esc(iv.roundTitle || iv.mode)} · ${esc(iv.date)} ${esc(iv.time)} ${esc(iv.tz)}</p></div>
        <div class="btn-row">${modeBadge(iv.mode)} ${statusBadge(iv.status)}</div>
      </div>
      <div class="meet-lobby">
        <div class="lobby-preview">
          <div class="lobby-top">
            <span class="meet-pill-dark" id="latencyPill">● Checking connection…</span>
            <span class="meet-shield" id="deviceShield">Checking camera & mic…</span>
          </div>
          <video data-local autoplay muted playsinline class="lobby-video" hidden></video>
          <div class="lobby-avatar" id="lobbyAvatar">${esc(initials(who))}</div>
          <p style="margin-top:14px;font-weight:600;position:relative" id="lobbyName">${esc(who)}</p>
          <div class="lobby-controls">
            <button type="button" class="lobby-circle" id="lobbyMic" title="Toggle microphone">Mic</button>
            <button type="button" class="lobby-circle" id="lobbyCam" title="Toggle camera">Cam</button>
          </div>
        </div>
        <div class="lobby-panel">
          <div style="margin-bottom:14px">
            <span class="badge b-blue" style="margin-bottom:6px">${esc(iv.mode)}</span>
            <h2>${esc(iv.jobTitle)}</h2>
            <p class="sub">${cand ? (L.needsOtp ? 'Verify the code sent to your email and accept the consents to enter.' : 'Email verified. Accept the consents to enter.') : data.me.role === 'host' ? `You are the interviewer for ${esc(iv.candidateName)}.` : `You will observe ${esc(iv.candidateName)}'s interview without speaking.`}</p>
          </div>
          ${cand && L.needsOtp ? `
            <div class="field">
              <label for="otpInput">Email code (${esc(L.otpEmail)})</label>
              <div class="btn-row"><input id="otpInput" class="input" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="6-digit code" style="flex:1"><button type="button" class="btn btn-sm" id="sendOtp">Send code</button></div>
              <span class="sub" id="otpNote"></span>
            </div>` : ''}
          ${cand ? noticeHtml(L.organization) : ''}
          ${consentTypes.map((t) => {
            const required = L.requiredConsents.includes(t);
            return `<label class="check-row"><input type="checkbox" data-consent="${t}"><span><b>${esc(CONSENT_LABEL[t][0])}${required ? '' : ' (optional)'}:</b> ${esc(CONSENT_LABEL[t][1])}</span></label>`;
          }).join('')}
          ${cand ? `<p class="sub" style="margin-bottom:10px">Policy ${esc(L.policyVersion)}. We verify your email and save your choices before the camera motion check. You can stop the check by clearing a checkbox. ${iv.modeCode !== 'human_video' ? 'An AI interviewer will ask the questions; a person reviews the results.' : ''}</p>` : ''}
          <div id="motionNote" aria-live="polite"></div>
          <button type="button" class="btn btn-primary" id="joinBtn" style="width:100%;border-radius:99px;padding:11px 16px;margin-top:4px">${esc(joinLabel)}</button>
          ${!SR && iv.modeCode !== 'human_video' && cand ? '<p class="sub" style="margin-top:8px">Tip: this browser has no speech recognition — you can type your answers instead.</p>' : ''}
        </div>
      </div>`,
    async mount(root) {
      let latencyMs = null;
      let ready = false; // camera/mic check finished
      const mediaReady = ensureLocalMedia(id);
      const t0 = performance.now();
      fetch('/healthz', { cache: 'no-store' }).then(() => {
        latencyMs = Math.round(performance.now() - t0);
        $('#latencyPill', root).textContent = `● ${session.features.videosdk ? 'VideoSDK' : 'Local dev room'} · ${latencyMs} ms`;
      }).catch(() => { $('#latencyPill', root).textContent = '● Connection problem'; });
      const paint = () => {
        $('#lobbyMic', root).classList.toggle('off', !local.micOn || !hasAudio());
        $('#lobbyMic', root).textContent = local.micOn && hasAudio() ? 'Mic' : 'Off';
        $('#lobbyCam', root).classList.toggle('off', !local.camOn || !hasVideo());
        $('#lobbyCam', root).textContent = local.camOn && hasVideo() ? 'Cam' : 'Off';
        $('#lobbyAvatar', root).hidden = Boolean(local.camOn && hasVideo());
        $('#lobbyName', root).hidden = Boolean(local.camOn && hasVideo());
        const shield = $('#deviceShield', root);
        if (hasVideo() && hasAudio()) shield.textContent = '✓ Camera & mic ready';
        else if (hasAudio()) shield.textContent = '✓ Mic ready · no camera';
        else shield.textContent = local.failed === 'NotAllowedError' ? 'Camera & mic blocked' : 'No camera or mic found';
        shield.classList.toggle('warn', !hasAudio());
        attachVideos(root);
      };
      $('#lobbyMic', root).addEventListener('click', () => { local.micOn = !local.micOn; applyTrackState(); if (ready) paint(); });
      $('#lobbyCam', root).addEventListener('click', () => { local.camOn = !local.camOn; applyTrackState(); if (ready) paint(); });
      $('#sendOtp', root)?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const sent = await busy(btn, async () => {
          const r = await post(`/interviews/${id}/room/otp`, {});
          $('#otpNote', root).innerHTML = `Code sent to ${esc(r.sentTo)}.${r.devCode ? ` <b class="dev-code">Dev code: ${esc(r.devCode)}</b>` : ''}`;
          return true;
        });
        if (sent && btn.isConnected) { btn.textContent = 'Resend'; $('#otpInput', root).focus(); }
      });
      if (cand) {
        const motion=$('[data-consent="ai_face_anti_spoof"]',root);
        const presence=$('[data-consent="camera_presence"]',root);
        const sync=()=>{
          presence.disabled=!motion.checked;
          if(presence.disabled) presence.checked=false;
        };
        motion.addEventListener('change',sync);
        sync();
      }
      $('#joinBtn', root).addEventListener('click', (e) => busy(e.currentTarget, async () => {
        const btn = e.currentTarget;
        await mediaReady; // report the devices the candidate actually joins with
        const body = { device: { camera: Boolean(local.camOn && hasVideo()), microphone: Boolean(local.micOn && hasAudio()), speaker: true, latencyMs: latencyMs ?? undefined, browser: navigator.userAgent.slice(0, 280) } };
        if (cand) {
          body.policyVersion = L.policyVersion;
          body.consents = Object.fromEntries($$('[data-consent]', root).map((c) => [c.dataset.consent, c.checked]));
          const missing = L.requiredConsents.filter((t) => !body.consents[t]);
          if (missing.length) throw new Error(`Please accept: ${missing.map((t) => CONSENT_LABEL[t][0]).join(', ')}.`);
          if (L.needsOtp) {
            body.code = ($('#otpInput', root).value || '').trim();
            if (!/^\d{6}$/.test(body.code)) throw new Error('Enter the 6-digit code from your email (use “Send code” first).');
          }
        }
        if (cand) {
          const note = $('#motionNote', root);
          const choices = $$('[data-consent]', root);
          let changed = false;
          const cancelCheck = () => { changed = true; };
          const current = () => btn.isConnected && !changed && choices.every(c => c.checked === body.consents[c.dataset.consent]);
          choices.forEach(c => c.addEventListener('change', cancelCheck));
          try {
            note.textContent = '';
            btn.textContent = L.needsOtp ? 'Verifying email…' : 'Saving consent…';
            const receipt = await post(`/interviews/${id}/room/consent`, { code: body.code, consents: body.consents, policyVersion:L.policyVersion });
            if (!btn.isConnected) return;
            body.consentId = receipt.consentId;
            delete body.code;
            if (L.needsOtp) {
              L.needsOtp = false;
              $('#otpInput', root).closest('.field').textContent = 'Email verified.';
            }
            if (current() && body.consents.ai_face_anti_spoof) {
              btn.textContent = 'Checking camera…';
              body.motion = await checkMotion($('video[data-local]', root), note, current);
            }
            if (!current()) {
              note.textContent = 'Check stopped. Review your choices and select Join Now to confirm them.';
              return;
            }
            note.textContent = body.motion && body.motion !== 'completed' ? 'Motion check needs review. You can still join.' : 'Consent recorded.';
          } finally {
            choices.forEach(c => c.removeEventListener('change', cancelCheck));
          }
        }
        btn.textContent = 'Joining…';
        await post(`/interviews/${id}/room/join`, body);
        refresh();
      }));
      await mediaReady;
      if (!root.isConnected) { leaveRoom(location.hash); return; }
      ready = true;
      paint();
    }
  };
}

/* ================================================================== stage */
function stage(id, data) {
  const iv = data.interview;
  const role = data.me.role;
  const isAi = iv.modeCode !== 'human_video';
  // Assigned in mount(): the router tears down the previous view (and the old S) after building this one.
  const st = {
    id, data, role, isAi, messages: [], chatDraft: '', myId: session.me.user.id,
    transcript: data.transcript.slice(), bookmarks: data.bookmarks.slice(), strokes: data.whiteboard.strokes.slice(),
    drawerOpen: role !== 'candidate', tab: role === 'candidate' ? 'Transcript' : 'Questions', wbOpen: false,
    captionsOn: true, caption: '', presence: 1, color: '#0B6EFD', aiBusy: false, aiStatus: '', progress: null, remoteVideo: null, localVideo: null
  };
  const tabs = role === 'candidate' ? ['Transcript'] : ['Questions', 'Resume', 'Job', 'Transcript'];
  if (data.privateNotes) tabs.splice(1, 0, 'Notes');
  if (!isAi && role !== 'observer') tabs.push('Chat');
  return {
    crumb: 'Interview Room',
    html: `
      <div class="meet-shell" id="meetShell">
        <div class="meet-top">
          <div class="btn-row">
            <span class="meet-pill-dark"><span id="recTimer">Elapsed · 00:00</span></span>
            <span class="meet-pill-dark">${esc(iv.jobTitle)} · ${esc(iv.mode)}</span>
            <span class="meet-pill-dark" id="presencePill">1 in room</span>
            <span id="captureStatus" role="status" style="color:#fecaca;font-weight:bold" hidden>● Recording</span>
            <span class="meet-pill-dark" id="roomLatency" title="Round trip to the application server">Checking connection…</span>
            ${data.presenceReceipt?`<span class="meet-shield muted" role="status" id="presenceStatus">Starting camera checks…</span>
              <button type="button" class="btn btn-sm" id="stopPresence">Stop camera checks</button>`:''}
          </div>
          <div class="btn-row">${data.motion ? '<span class="meet-shield muted">Camera motion: ' + esc(data.motion) + '</span>' : spoofShield(data.antiSpoof)}</div>
        </div>
        <div class="meet-body">
          <div class="meet-stage" id="meetStage"></div>
          <aside class="meet-drawer" id="meetDrawer" aria-label="Interview tools" ${st.drawerOpen ? '' : 'hidden'}>
            <div class="drawer-head"><b id="drawerTitle"></b><button type="button" class="btn btn-sm" id="closeDrawer" aria-label="Close panel">×</button></div>
            <div class="drawer-body" id="drawerBody"></div>
          </aside>
        </div>
        <div class="meet-dock">
          <div class="dock-left"><span>${data.media.enabled ? 'VideoSDK' : 'Local dev room · no media relay'}</span></div>
          <div class="dock-center">
            <button type="button" class="dock-btn" id="dMic">Mic</button>
            <button type="button" class="dock-btn" id="dCam">Cam</button>
            ${!isAi && role !== 'observer' ? '<button type="button" class="dock-btn" id="dShare" disabled>Share screen</button>' : ''}
            ${role !== 'observer' && !isAi ? `<button type="button" class="dock-btn" id="dCC" title="${SR ? 'Live captions (browser speech recognition)' : 'Speech recognition is not available in this browser'}">CC</button>` : ''}
            ${!isAi ? '<button type="button" class="dock-btn" id="dWb">Whiteboard</button>' : ''}
            ${role !== 'candidate' ? `<button type="button" class="dock-btn accent" id="dBookmark"><span>★ Bookmark (<span id="bmCount">${st.bookmarks.length}</span>)</span></button>` : ''}
            ${(isAi ? role === 'candidate' : role === 'host') ? '<button type="button" class="dock-btn" id="recordRoom" disabled>Record</button>' : ''}
            <button type="button" class="dock-btn end" id="dEnd">${data.canEnd ? (role === 'candidate' ? 'Finish & Submit' : 'End Call') : 'Leave'}</button>
          </div>
          <div class="dock-right">${tabs.map((t) => `<button type="button" class="dock-btn" data-drawer-tab="${t}">${t}</button>`).join('')}</div>
        </div>
      </div>`,
    async mount(root) {
      S = st;
      if (data.privateNotes) st.notes = noteEditor(id, data.questions, data.privateNotes, $('[data-drawer-tab="Notes"]', root));
      renderStage(root);
      renderDrawer(root);
      paintDock(root);
      bindDock(root);
      startTimer(root);
      monitorLatency(st, root);
      openEvents(root);
      if(role==='candidate' && data.presenceReceipt) {
        const receipt=data.presenceReceipt;
        st.stopPresence=monitorPresence({
          receipt,active:()=>S===st,ready:()=>st.mediaReady,video:()=>local.camOn?$('video[data-local]',root):null,
          note:$('#presenceStatus',root),button:$('#stopPresence',root),
          send:state=>post(`/interviews/${id}/room/camera-presence`,{receipt,state})
        });
      }
      if (!data.media.enabled) await ensureLocalMedia(id);
      else {
        try { await joinVideoSdk(data.media, data.me.name); } catch (err) {
          if (S !== st) return;
          fail(err);
          $('#heroStatus', root).textContent = 'VideoSDK connection failed. Reload to reconnect.';
          return;
        }
      }
      if (S !== st) return;
      attachVideos(root);
      paintDock(root);
      bindCapture(root,st,local);
      st.mediaReady = true;
      if (data.canTranscribe && !data.media.captions) startCaptions(root);
      if (isAi && role === 'candidate') startAiInterview(root);
    }
  };
}

function spoofShield(a) {
  if (!a) return '<span class="meet-shield muted">Liveness: not run</span>';
  if (a.flagged) return `<span class="meet-shield warn" title="${a.simulated ? 'Simulated signal — no liveness provider configured' : ''}">⚠ Liveness check flagged${a.simulated ? ' (simulated)' : ''}</span>`;
  return `<span class="meet-shield" title="${a.simulated ? 'Simulated signal — no liveness provider configured' : ''}">✓ Liveness ${Math.round(a.score)}%${a.simulated ? ' (simulated)' : ''}</span>`;
}

function lastLine(roleFilter) {
  for (let i = S.transcript.length - 1; i >= 0; i--) if (!roleFilter || roleFilter(S.transcript[i])) return S.transcript[i];
  return null;
}

function renderStage(root) {
  const { data, role, isAi } = S;
  const iv = data.interview;
  const partner = isAi ? data.partnerLabel : role === 'candidate' ? data.partnerLabel : iv.candidateName;
  const selfLabel = role === 'candidate' ? `${data.me.name} (You)` : `You · ${role === 'host' ? 'Interviewer' : 'Observer'}`;
  const stageEl = $('#meetStage', root);
  if (!isAi && S.wbOpen) {
    stageEl.innerHTML = `
      <div class="meet-split">
        <div class="wb-stage">
          <div class="wb-bar">
            <strong style="font-size:.84rem">Collaborative Whiteboard · Live</strong>
            <div class="btn-row">
              ${['#0B6EFD', '#0F172A', '#F59E0B', '#DC2626'].map((c) => `<button type="button" class="swatch ${S.color === c ? 'active' : ''}" data-wb-color="${c}" style="background:${c}" aria-label="Colour ${c}"></button>`).join('')}
              ${role !== 'candidate' ? '<button type="button" class="btn btn-sm" id="wbSnap">★ Snapshot</button>' : ''}
              ${role !== 'observer' ? '<button type="button" class="btn btn-sm" id="wbClear">Clear</button>' : ''}
            </div>
          </div>
          <canvas id="wbCanvas" class="wb-canvas" width="1360" height="640" ${role === 'observer' ? 'style="cursor:default"' : ''}></canvas>
          <textarea id="wbText" class="input" rows="2" placeholder="Shared notes / code (visible to everyone in the room)" style="margin-top:8px" ${role === 'observer' ? 'readonly' : ''}>${esc(data.whiteboard.text || '')}</textarea>
        </div>
        <div class="filmstrip">
          <div class="film-tile"><video data-remote autoplay playsinline hidden></video><div class="hero-avatar" style="width:68px;height:68px;font-size:1.3rem">${esc(initials(partner))}</div><span class="hero-name" style="left:10px;bottom:10px;font-size:.74rem">${esc(partner)}</span></div>
          <div class="film-tile"><video data-local autoplay muted playsinline hidden></video><div class="pip-av" style="width:56px;height:56px;font-size:1.1rem">${esc(initials(data.me.name))}</div><span class="hero-name" style="left:10px;bottom:10px;font-size:.74rem">${esc(selfLabel)}</span></div>
        </div>
      </div>`;
    initWhiteboard(root);
  } else {
    stageEl.innerHTML = `
      <div class="meet-hero speaking ${iv.modeCode === 'ai_avatar' ? 'avatar-room' : ''}" id="hero">
        <video data-remote autoplay playsinline hidden class="hero-video"></video>
        ${iv.modeCode === 'ai_avatar' ? avatar : `<div class="hero-avatar ${isAi ? 'ai-orb' : ''}" id="heroAvatar">${isAi ? 'AI' : esc(initials(partner))}</div>`}
        <p style="margin-top:16px;font-size:.95rem;font-weight:600;color:#E2E8F0;position:relative">${esc(partner)}</p>
        <p style="font-size:.78rem;color:#94A3B8;margin-top:2px;position:relative" id="heroStatus">${isAi ? (role === 'candidate' ? 'Connecting…' : 'Observing the AI interview') : (data.media.enabled ? 'Connected' : 'Waiting for media (local dev room)')}</p>
        <span class="hero-name">${esc(partner)}${isAi ? '' : role === 'candidate' ? '' : ' · Candidate'}</span>
        <div class="hero-captions" id="captions" hidden></div>
        <div class="pip-tile"><video data-local autoplay muted playsinline hidden class="pip-video"></video><div class="pip-av">${esc(initials(data.me.name))}</div><span class="pip-tag">${esc(selfLabel)}</span></div>
      </div>
      ${isAi && role === 'candidate' ? `
        <div class="ai-answer" id="aiAnswer">
          <div class="ai-answer-head"><b id="aiProgress">Starting…</b><span class="sub" id="aiHint">${session.features.localSpeech ? 'Speak or type. Audio is transcribed on this PC. Review your answer before sending.' : SR ? 'Speak your answer — it is transcribed as you talk. Edit if needed, then send.' : 'Type your answer, then send.'}</span></div>
          <div class="ai-question"><span id="spokenPrompt" aria-live="polite"></span>
            <button type="button" class="btn btn-sm" id="aiReplay" disabled>Replay</button></div>
          <textarea id="aiText" class="input" rows="3" placeholder="Your answer…" disabled></textarea>
          <div class="btn-row" style="justify-content:flex-end;margin-top:8px">
            ${SR || session.features.localSpeech ? '<button type="button" class="btn btn-sm" id="aiMic" disabled>Pause dictation</button>' : ''}
            <button type="button" class="btn btn-sm btn-primary" id="aiSend" disabled>Send answer</button>
          </div>
        </div>` : ''}`;
  }
  S.releaseAvatar?.();
  S.releaseAvatar = mountAvatar(stageEl);
  attachVideos(root);
  showCaption(root);
}

function showCaption(root, interim) {
  const el = $('#captions', root);
  if (!el) return;
  const line = interim ? { name: S.data.me.name, text: interim } : lastLine();
  if (!S.captionsOn || !line || (line.role === 'ai_agent' && S.role === 'candidate' && $('#spokenPrompt', root))) { el.hidden = true; return; }
  el.hidden = false;
  el.textContent = `${line.name}: “${line.text.length > 220 ? `${line.text.slice(0, 220)}…` : line.text}”`;
}

function renderDrawer(root) {
  const d = $('#meetDrawer', root);
  d.hidden = !S.drawerOpen;
  $$('[data-drawer-tab]', root).forEach((b) => b.classList.toggle('active', S.drawerOpen && b.dataset.drawerTab === S.tab));
  if (!S.drawerOpen) return;
  $('#drawerTitle', root).textContent = S.tab;
  const body = $('#drawerBody', root);
  const { data } = S;
  if (S.tab === 'Notes') {
    body.replaceChildren(S.notes.panel);
  } else if (S.tab === 'Chat') {
    const stage = S;
    body.innerHTML = `<p class="sub">Live messages disappear when you leave. They are separate from the transcript.</p>
      <div id="chatFeed" aria-live="polite"></div>
      <form id="roomChat"><input class="input" name="message" maxlength="750" aria-label="Message" placeholder="Write a message…" required>
        <button type="submit" class="btn btn-primary btn-sm">Send</button></form>`;
    $('[data-drawer-tab="Chat"]', root).textContent = 'Chat';
    const field = $('#roomChat input', root);
    field.value = stage.chatDraft;
    field.oninput = () => { stage.chatDraft = field.value; };
    paintChat(root);
    bindForm($('#roomChat', root), async ({message}) => {
      const sent = await post(`/interviews/${stage.id}/room/chat`, {text: message});
      if (stage !== S) return;
      if (stage.chatDraft === message) { stage.chatDraft = ''; field.value = ''; }
      addMessage(root, sent);
    });
  } else if (S.tab === 'Job') {
    body.innerHTML = `<h3>${esc(data.interview.jobTitle)}</h3><p class="sub">${esc([data.orgName, data.details?.department, data.details?.location].filter(Boolean).join(' · '))}</p>
      <p style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(data.details?.description || 'No description available.')}</p>`;
  } else if (S.tab === 'Questions') {
    body.innerHTML = data.questions.map((q, i) => `<div class="list-item" style="display:block"><div style="font-weight:650;font-size:.84rem">Q${i + 1}. ${esc(q.q)}</div><div class="sub" style="margin-top:3px"><b>Sample answer:</b> ${esc(q.sample)}</div></div>`).join('') || '<p class="sub">No questions in this round\'s kit.</p>';
  } else if (S.tab === 'Resume') {
    const c = data.candidate;
    body.innerHTML = `<p style="font-weight:650;margin-bottom:4px">${esc(c.name)}</p><p class="sub" style="margin-bottom:10px">${esc(c.email || '')}</p><p style="font-size:.84rem;margin-bottom:12px;white-space:pre-wrap">${esc(data.details?.resume || c.resume || 'No resume summary.')}</p>${c.match != null ? `<span class="badge b-blue">AI profile match: ${c.match}%</span>` : ''}`;
  } else {
    body.innerHTML = `${S.transcript.map((t) => `<div class="list-item" style="display:block"><b>${esc(t.name)}</b> <span class="sub" style="display:inline">${fmtMs(t.startMs)}</span><div class="sub" style="color:var(--copy)">${esc(t.text)}</div></div>`).join('') || `<p class="sub">${S.isAi ? 'The conversation appears here.' : (SR || S.data.media.captions) ? 'Live captions appear here as people speak (turn on CC).' : 'Speech recognition is not available in this browser, so no live captions.'}</p>`}
      ${S.bookmarks.length ? `<div style="margin-top:12px"><b style="font-size:.78rem;color:var(--brand-dark)">★ Bookmarked Evidence (${S.bookmarks.length})</b>${S.bookmarks.map((b) => `<div class="sub bm-note">${esc(b.note)}</div>`).join('')}</div>` : ''}`;
    body.scrollTop = body.scrollHeight;
  }
}

function paintDock(root) {
  const mic = $('#dMic', root);
  const cam = $('#dCam', root);
  if (mic) { mic.textContent = local.micOn ? 'Mic On' : 'Mic Off'; mic.classList.toggle('muted', !local.micOn); }
  if (cam) { cam.textContent = local.camOn ? 'Cam On' : 'Cam Off'; cam.classList.toggle('muted', !local.camOn); }
  const share = $('#dShare', root);
  if (share) {
    share.disabled = !S.localShare && (Boolean(S.remoteShare) || (S.data.media.enabled && !S.meeting));
    share.textContent = S.localShare ? 'Stop sharing' : S.meeting ? 'Share screen' : 'Preview screen';
    share.classList.toggle('active', Boolean(S.localShare));
  }
  const cc = $('#dCC', root);
  if (cc) {
    cc.disabled = !S.data.canTranscribe;
    cc.classList.toggle('active', S.data.canTranscribe && S.captionsOn);
    cc.title = S.data.canTranscribe ? 'Toggle live captions' : 'Waiting for the candidate to consent and join';
  }
  $('#dWb', root)?.classList.toggle('active', S.wbOpen);
}

function monitorLatency(stage, root) {
  const ping = async () => {
    const start = performance.now();
    let label;
    try {
      const r = await fetch('/healthz', { cache: 'no-store', signal: AbortSignal.timeout(4500) });
      if (!r.ok) throw new Error();
      label = 'Server · ' + Math.round(performance.now() - start) + ' ms';
    } catch { label = 'Server unreachable'; }
    if (S === stage) $('#roomLatency', root).textContent = label;
  };
  ping();
  stage.pingTimer = setInterval(ping, 15000);
}
function paintChat(root) {
  const feed = $('#chatFeed', root);
  if (!feed) return;
  feed.innerHTML = S.messages.map(m => `<p><b>${esc(m.name)}</b> · ${esc(new Date(m.at).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}))}<br>${esc(m.text)}</p>`).join('');
  feed.scrollTop = feed.scrollHeight;
}
function addMessage(root, message) {
  if (S.messages.some(m => m.id === message.id)) return;
  S.messages.push(message);
  if (S.messages.length > 100) S.messages.shift();
  if (S.drawerOpen && S.tab === 'Chat') paintChat(root);
  else {
    const tab = $('[data-drawer-tab="Chat"]', root);
    if (tab) tab.textContent = 'Chat •';
  }
}

function bindDock(root) {
  const share = $('#dShare', root);
  share?.addEventListener('click', async () => {
    const stage = S;
    share.disabled = true;
    try {
      if (stage.meeting) {
        if (stage.localShare) await stage.meeting.disableScreenShare();
        else await stage.meeting.enableScreenShare();
      } else if (stage.localShare) {
        stage.localShare.getTracks().forEach(track => track.stop());
        stage.localShare = null;
      } else {
        if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('Screen capture is unavailable in this browser.');
        const stream = await navigator.mediaDevices.getDisplayMedia({ video:true, audio:false });
        if (S !== stage) { stream.getTracks().forEach(t => t.stop()); return; }
        stage.localShare = stream;
        stream.getVideoTracks()[0].onended = () => {
          if (S === stage && stage.localShare === stream) { stage.localShare = null; paintDock(root); attachVideos(root); }
        };
        if (stage.wbOpen) { stage.wbOpen = false; renderStage(root); }
        toast('Preview only. This local room has no video relay.');
      }
    } catch (err) { if (err.name !== 'NotAllowedError') fail(err); }
    finally { if (stage === S) { paintDock(root); attachVideos(root); } }
  });
  $('#dMic', root).addEventListener('click', () => {
    local.micOn = !local.micOn;
    applyTrackState();
    if (S.meeting) { try { local.micOn ? S.meeting.unmuteMic() : S.meeting.muteMic(); } catch { /* sdk */ } }
    if (S.isAi) S.syncDictation?.();
    else if (!local.micOn) S.rec?.stop();
    else if (S.captionsOn) S.rec?.start();
    paintDock(root);
  });
  $('#dCam', root).addEventListener('click', () => {
    local.camOn = !local.camOn;
    applyTrackState();
    if (S.meeting) { try { local.camOn ? S.meeting.enableWebcam() : S.meeting.disableWebcam(); } catch { /* sdk */ } }
    attachVideos(root);
    paintDock(root);
  });
  $('#dCC', root)?.addEventListener('click', () => {
    if (!SR && !S.data.media.captions) return toast('Live captions need a browser with speech recognition (e.g. Chrome or Edge).', 'error');
    S.captionsOn = !S.captionsOn;
    if (S.captionsOn && local.micOn) S.rec?.start(); else S.rec?.stop();
    showCaption(root);
    paintDock(root);
  });
  $('#dWb', root)?.addEventListener('click', () => { S.wbOpen = !S.wbOpen; renderStage(root); paintDock(root); });
  $('#dBookmark', root)?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const b = await post(`/interviews/${S.id}/room/bookmarks`, {});
    S.bookmarks.push(b);
    $('#bmCount', root).textContent = S.bookmarks.length;
    if (S.tab === 'Transcript') renderDrawer(root);
    toast(`Bookmarked ${fmtMs(b.atMs)}`);
  }));
  $('#dEnd', root).addEventListener('click', async () => {
    const { role, isAi, data } = S;
    const msg = data.canEnd
      ? (role === 'candidate' ? 'Submit your interview now? You cannot rejoin after finishing.' : 'End the call for everyone? The interview is marked complete.')
      : 'Leave the call? You can rejoin while it is still running.';
    if (!(await confirmModal(data.canEnd ? (role === 'candidate' ? 'Finish interview?' : 'End call?') : 'Leave call?', msg, { confirmLabel: data.canEnd ? (role === 'candidate' ? 'Finish' : 'End Call') : 'Leave', danger: true }))) return;
    const stage = S;
    if (!stage || stage.ending) return;
    stage.ending = true;
    try {
      if (stage.notes) {
        stage.notes.panel.inert = true;
        try { await stage.notes.flush(); }
        catch (err) {
          if (S !== stage) return;
          stage.drawerOpen = true;
          stage.tab = 'Notes';
          renderDrawer(root);
          if (!(await confirmModal('Unsaved private notes', `${err.message} Return to copy your edits or end the call without saving them.`, { confirmLabel: 'End without saving', danger: true }))) return;
        }
        if (S !== stage) return;
      }
      await stage.stopRecording?.();
      if (S !== stage) return;
      const r = await post(`/interviews/${stage.id}/room/end`, {});
      if (r.ended) { toast(role === 'candidate' ? 'Interview ended' : 'Interview ended — ready for quick AI-assisted feedback'); refresh(); } else go(isAi || role !== 'candidate' ? '#/interviews' : '#/interviews');
    } catch (err) { fail(err); }
    finally {
      stage.ending = false;
      if (stage.notes) stage.notes.panel.inert = false;
    }
  });
  $('#closeDrawer', root).addEventListener('click', () => { S.drawerOpen = false; renderDrawer(root); });
  $$('[data-drawer-tab]', root).forEach((b) => b.addEventListener('click', () => {
    if (S.drawerOpen && S.tab === b.dataset.drawerTab) S.drawerOpen = false; else { S.drawerOpen = true; S.tab = b.dataset.drawerTab; }
    renderDrawer(root);
  }));
}

function startTimer(root) {
  const started = S.data.interview.startedAt ? new Date(S.data.interview.startedAt).getTime() : Date.now();
  const tick = () => { const el = $('#recTimer', root); if (el) el.textContent = `Elapsed · ${fmtMs(Date.now() - started)}`; };
  tick();
  S.timer = setInterval(tick, 1000);
}

function openEvents(root) {
  const es = new EventSource(`/api/interviews/${S.id}/room/events`);
  S.es = es;
  const on = (name, fn) => es.addEventListener(name, (e) => { if (!S || S.es !== es) return; try { fn(JSON.parse(e.data)); } catch (err) { console.error(err); } });
  on('capture', ({active}) => { $('#captureStatus',root).hidden = !active; });
  on('chat', message => addMessage(root, message));
  on('transcript', (seg) => {
    if (S.transcript.some((t) => t.id === seg.id)) return;
    S.transcript.push(seg);
    showCaption(root);
    if (S.drawerOpen && S.tab === 'Transcript') renderDrawer(root);
  });
  on('presence', (p) => { S.presence = p.count; const el = $('#presencePill', root); if (el) el.textContent = `${p.count} in room`; });
  // Recheck on connection as well as join so a candidate entering during setup isn't missed.
  const stage = S;
  let revision = 0;
  const updateCaptions = allowed => {
    stage.data.canTranscribe = allowed;
    if (!allowed) {
      stage.rec?.stop();
      stage.rec = null;
    } else if (stage.mediaReady && !stage.data.media.captions) startCaptions(root);
    paintDock(root);
  };
  const syncConsent = async () => {
    if (S !== stage || stage.role !== 'host' || stage.isAi) return;
    const request = ++revision;
    const room = await api(`/interviews/${stage.id}/room`).catch(() => null);
    if (S === stage && request === revision) updateCaptions(Boolean(room?.canTranscribe));
  };
  es.addEventListener('open', syncConsent);
  on('joined', (p) => {
    if (p.role === 'candidate') void syncConsent();
    if (p.name !== S.data.me.name) toast(`${p.name} joined`);
  });
  on('left', (p) => {
    if (p.role === 'candidate') {
      revision++;
      updateCaptions(false);
      S.stopRecording?.();
    }
    if (p.name !== S.data.me.name) toast(`${p.name} left the call`);
  });
  on('wb_stroke', ({ stroke, from }) => { if (from === S.myId) return; S.strokes.push(stroke); drawStroke($('#wbCanvas', root), stroke); });
  on('wb_clear', () => { S.strokes = []; const c = $('#wbCanvas', root); c?.getContext('2d').clearRect(0, 0, c.width, c.height); });
  on('wb_text', ({ text }) => { const t = $('#wbText', root); S.data.whiteboard.text = text; if (t && document.activeElement !== t) t.value = text; });
  on('ended', (p) => {
    S.stopPresence?.();
    if (S.role === 'candidate' && S.isAi && p.by === 'ai_agent') return; // handled by the AI flow
    toast('The interview has ended.');
    // Only move on if we're still on this live stage. Whoever clicked End has
    // already moved to the feedback form, and a late refresh would wipe it.
    const live = S;
    setTimeout(() => { if (S === live) refresh(); }, 600);
  });
}

/* ------------------------------------------------------------------ captions (human calls) */
function startCaptions(root) {
  if (!SR || S.rec || !S.data.canTranscribe || (!hasAudio() && !S.meeting)) return;
  const stage = S;
  const active = () => S === stage && stage.rec === rec && stage.data.canTranscribe;
  const rec = makeRecognizer({
    onInterim: (t) => { if (t && active()) showCaption(root, t); },
    onFinal: async (text) => {
      if (!active()) return;
      try { await post(`/interviews/${stage.id}/room/transcript`, { text }); } catch (err) { console.warn('caption not saved', err); }
    }
  });
  S.rec = rec;
  if (S.captionsOn && local.micOn) S.rec.start();
}

/* ------------------------------------------------------------------ AI interviewer (candidate side) */
async function startAiInterview(root) {
  const text = $('#aiText', root);
  const send = $('#aiSend', root);
  const micBtn = $('#aiMic', root);
  let finalBuf = '';
  const setStatus = (s) => { const el = $('#heroStatus', root); if (el) el.textContent = s; };
  const stage = S;
  const replay = $('#aiReplay', root);
  const prompt = $('#spokenPrompt', root);
  let promptId = null;
  stage.voice = speaker(root, media => stage.captureAudio?.(media), stage.data.voice?.locale);
  let speaking = false, paused = false, answering = false, recording = false;
  const offline = session.features.localSpeech && micBtn;
  if (offline) {
    stage.cancelAnswer = voiceAnswer({
      button: micBtn, field: text, status: $('#heroStatus', root), stream: () => stage.localAudio || local.stream,
      onBusy(busy) {
        recording = busy;
        replay.disabled = text.disabled = busy;
        send.disabled = busy || !text.value.trim();
      }
    });
  }
  stage.syncDictation = () => {
    if (S !== stage || !answering) return;
    if (offline) {
      if (!local.micOn) stage.cancelAnswer();
      micBtn.disabled = !local.micOn || !(hasAudio() || stage.localAudio);
      if (!recording) {
        micBtn.textContent = micBtn.disabled ? 'Mic off' : 'Speak answer';
        setStatus('Waiting for your answer');
      }
      return;
    }
    const available = SR && local.micOn && (hasAudio() || stage.meeting);
    if (micBtn) {
      micBtn.disabled = !available;
      micBtn.textContent = !available ? 'Mic off' : paused ? 'Resume dictation' : 'Pause dictation';
    }
    if (available && !paused) stage.rec?.start();
    else stage.rec?.stop();
    setStatus(stage.rec?.active ? 'Listening…' : 'Waiting for your answer');
  };
  const read = async line => {
    prompt.textContent = line;
    speaking = true;
    answering = false;
    stage.rec?.stop();
    if (micBtn) micBtn.disabled = true;
    replay.disabled = false;
    replay.textContent = 'Skip audio';
    setStatus('Speaking…');
    const ok = await stage.voice.say(line);
    speaking = false;
    if (stage !== S) return;
    replay.textContent = 'Replay';
    if (!ok) $('#aiHint', root).textContent = 'Read the question below. You can type your answer.';
  };
  replay.onclick = async () => {
    if (speaking) { stage.voice.stop(); return; }
    if (stage.aiBusy) return;
    if (!promptId) return turn(null);
    stage.aiBusy = true;
    send.disabled = true;
    await read(prompt.textContent);
    if (S !== stage) return;
    stage.aiBusy = false;
    listen();
  };
  const progress = () => { if (S.progress) $('#aiProgress', root).textContent = `Question ${S.progress.current} of ${S.progress.total}`; };

  if (SR && !offline) {
    S.rec = makeRecognizer({
      onError: () => { paused = true; stage.syncDictation(); },
      onInterim: (t) => { if (!answering || !stage.rec.active) return; text.value = `${finalBuf}${finalBuf && t ? ' ' : ''}${t}`; },
      onFinal: (t) => { if (!answering || !stage.rec.active) return; finalBuf = `${finalBuf}${finalBuf ? ' ' : ''}${t}`; text.value = finalBuf; send.disabled = false; }
    });
    micBtn?.addEventListener('click', () => {
      paused = !paused;
      stage.syncDictation();
    });
  }
  text.addEventListener('input', () => { finalBuf = text.value; send.disabled = recording || !answering || !text.value.trim(); });

  const listen = () => {
    if (S !== stage) return;
    answering = true;
    text.disabled = false;
    send.disabled = !text.value.trim();
    stage.syncDictation();
    text.focus();
  };

  const turn = async (answer) => {
    if (S.aiBusy || recording) return;
    S.aiBusy = true;
    answering = false;
    replay.disabled = true;
    if (micBtn) micBtn.disabled = true;
    S.rec?.stop();
    text.disabled = true;
    send.disabled = true;
    setStatus('Thinking…');
    try {
      const r = await post(`/interviews/${S.id}/room/ai-turn`, answer ? { answer, answerTo:promptId } : {});
      if (S !== stage) return;
      finalBuf = '';
      text.value = '';
      if (r.progress) { S.progress = r.progress; progress(); }
      if (r.say) {
        promptId = r.segment?.id;
        if (r.segment && !S.transcript.some((t) => t.id === r.segment.id)) S.transcript.push(r.segment);
        showCaption(root);
        if (S.drawerOpen && S.tab === 'Transcript') renderDrawer(root);
        await read(r.say);
      }
      if (S !== stage) return;
      if (r.done) {
        await stage.stopRecording?.();
        if (S !== stage) return;
        setStatus('Interview complete');
        $('#aiAnswer', root).innerHTML = '<b>That completes your interview — thank you!</b><span class="sub">Taking you to a short feedback form…</span>';
        setTimeout(refresh, 1500);
        return;
      }
      listen();
    } catch (err) {
      fail(err);
      if (S === stage) {
        replay.disabled = false;
        if (promptId) listen();
        else {
          replay.textContent = 'Retry question';
          setStatus('Could not load the question. Please retry.');
        }
      }
    } finally {
      stage.aiBusy = false;
    }
  };

  send.addEventListener('click', () => { const a = text.value.trim(); if (a) turn(a); });
  text.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send.click(); } });

  const st = S.data.aiState || {};
  const total = st.questionCount ?? S.data.questions.length;
  const lastAi = lastLine((t) => t.role === 'ai_agent');
  if (st.questionIndex == null || !lastAi) {
    await turn(null); // greeting + first question
  } else {
    S.progress = { current: Math.min(st.questionIndex + 1, total || st.questionIndex + 1), total: total || st.questionIndex + 1 };
    progress();
    const lastIsAi = S.transcript[S.transcript.length - 1]?.role === 'ai_agent';
    if (lastIsAi) { promptId = lastAi.id; await read(lastAi.text); if (S === stage) listen(); } else await turn(null);
  }
}

/* ------------------------------------------------------------------ whiteboard */
function drawStroke(canvas, s) {
  if (!canvas || !s?.points?.length) return;
  const ctx = canvas.getContext('2d');
  ctx.strokeStyle = s.color;
  ctx.lineWidth = s.width || 3;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(s.points[0][0], s.points[0][1]);
  for (const [x, y] of s.points.slice(1)) ctx.lineTo(x, y);
  if (s.points.length === 1) ctx.lineTo(s.points[0][0] + 0.1, s.points[0][1]);
  ctx.stroke();
}

function initWhiteboard(root) {
  const canvas = $('#wbCanvas', root);
  S.strokes.forEach((s) => drawStroke(canvas, s));
  $$('[data-wb-color]', root).forEach((sw) => sw.addEventListener('click', () => {
    S.color = sw.dataset.wbColor;
    $$('[data-wb-color]', root).forEach((x) => x.classList.toggle('active', x === sw));
  }));
  $('#wbSnap', root)?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const snap = document.createElement('canvas');
    snap.width = canvas.width; snap.height = canvas.height;
    const sctx = snap.getContext('2d');
    sctx.fillStyle = '#FFFFFF';
    sctx.fillRect(0, 0, snap.width, snap.height);
    sctx.drawImage(canvas, 0, 0);
    const r = await post(`/interviews/${S.id}/room/whiteboard/snapshot`, { png: snap.toDataURL('image/png') });
    S.bookmarks.push({ note: r.note, atMs: 0 });
    const c = $('#bmCount', root); if (c) c.textContent = S.bookmarks.length;
    toast(`Snapshot saved as evidence (revision ${r.revision})`);
  }));
  $('#wbClear', root)?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
    await post(`/interviews/${S.id}/room/whiteboard/clear`, {});
    S.strokes = [];
    canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
  }));
  const notes = $('#wbText', root);
  let tm = null;
  notes?.addEventListener('input', () => {
    clearTimeout(tm);
    tm = setTimeout(() => put(`/interviews/${S.id}/room/whiteboard/text`, { text: notes.value }).catch(fail), 600);
  });
  if (S.role === 'observer') return;

  let cur = null;
  const pos = (e) => {
    const r = canvas.getBoundingClientRect();
    return [Math.round(((e.clientX - r.left) * canvas.width) / r.width), Math.round(((e.clientY - r.top) * canvas.height) / r.height)];
  };
  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture(e.pointerId);
    cur = { color: S.color, width: 4, points: [pos(e)] };
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!cur) return;
    const p = pos(e);
    const last = cur.points[cur.points.length - 1];
    if (Math.abs(p[0] - last[0]) + Math.abs(p[1] - last[1]) < 3) return;
    cur.points.push(p);
    drawStroke(canvas, { ...cur, points: [last, p] });
  });
  const finish = async () => {
    if (!cur) return;
    const s = cur;
    cur = null;
    if (s.points.length > 3000) s.points = s.points.filter((_, i) => i % Math.ceil(s.points.length / 3000) === 0);
    if (s.points.length === 1) drawStroke(canvas, s);
    S.strokes.push(s);
    try { await post(`/interviews/${S.id}/room/whiteboard/stroke`, { stroke: s }); } catch (err) { fail(err); }
  };
  canvas.addEventListener('pointerup', finish);
  canvas.addEventListener('pointercancel', finish);
}

/* ================================================================== after the call */
function candidateDone(data) {
  const iv = data.interview;
  if (data.feedbackSubmitted || !data.canGiveFeedback) {
    return {
      crumb: 'Interview Room',
      html: `<div class="fb-shell"><div class="card done-card">
        <h1>${iv.statusCode === 'cancelled' ? 'This interview was cancelled' : 'Thank you — you are all set'}</h1>
        <p class="sub" style="margin:8px 0 16px">${iv.statusCode === 'cancelled' ? `${esc(data.orgName)} will contact you about next steps.` : `${esc(data.orgName)} will review your interview for ${esc(iv.jobTitle)} and get back to you.`}</p>
        <a class="btn btn-primary" href="#/interviews">Back to My Interviews</a></div></div>`
    };
  }
  const stars = (name) => `<div class="rating" data-rating="${name}">${[1, 2, 3, 4, 5].map((n) => `<button type="button" class="rate-btn" data-v="${n}" aria-label="${n} of 5">★</button>`).join('')}</div>`;
  return {
    crumb: 'Interview Room',
    html: `
      <div class="fb-shell">
        <div class="page-head"><div><h1>How was your interview?</h1><p>${esc(iv.jobTitle)} · ${esc(iv.mode)} · completed. Your answers help ${esc(data.orgName)} improve the experience; they do not affect your evaluation.</p></div><span class="badge b-green">✓ Interview submitted</span></div>
        <div class="card">
          <form id="candFb">
            <div class="field"><label>Overall experience</label>${stars('experienceRating')}</div>
            <div class="field"><label>Audio & video quality (optional)</label>${stars('audioVideoRating')}</div>
            <div class="field"><label for="fbComments">Anything we should know? (optional)</label><textarea id="fbComments" name="comments" class="input" rows="3" maxlength="2000"></textarea></div>
            <div class="btn-row" style="justify-content:space-between"><a class="btn" href="#/interviews">Skip</a><button type="submit" class="btn btn-primary">Send Feedback</button></div>
          </form>
        </div>
      </div>`,
    mount(root) {
      const values = {};
      $$('[data-rating]', root).forEach((g) => $$('.rate-btn', g).forEach((b) => b.addEventListener('click', () => {
        values[g.dataset.rating] = Number(b.dataset.v);
        $$('.rate-btn', g).forEach((x) => x.classList.toggle('on', Number(x.dataset.v) <= values[g.dataset.rating]));
      })));
      bindForm($('#candFb', root), async (d) => {
        if (!values.experienceRating) throw new Error('Choose a rating for your overall experience.');
        await post(`/interviews/${data.interview.id}/room/feedback`, { experienceRating: values.experienceRating, audioVideoRating: values.audioVideoRating, comments: d.comments || undefined });
        toast('Thanks for your feedback!');
        refresh();
      });
    }
  };
}

function staffEnded(id, data) {
  const iv = data.interview;
  if (iv.modeCode === 'human_video' && iv.statusCode === 'completed') return staffFeedback(id);
  return {
    crumb: 'Interview Room',
    html: `<div class="fb-shell"><div class="card done-card">
      <h1>${iv.statusCode === 'completed' ? `${esc(iv.mode)} interview complete` : `This interview is ${esc(iv.status.toLowerCase())}`}</h1>
      <p class="sub" style="margin:8px 0 16px">${esc(iv.candidateName)} · ${esc(iv.jobTitle)}${iv.statusCode === 'completed' ? '. The AI report is generated in the background and appears on the evidence report.' : ''}</p>
      <div class="btn-row" style="justify-content:center">
        ${iv.statusCode === 'completed' ? `<a class="btn btn-primary" href="#/reports/${esc(id)}">View Evidence Report</a><a class="btn" href="#/room/${esc(id)}/feedback">Add Human Scorecard</a>` : ''}
        <a class="btn" href="#/interviews">Back to Interviews</a>
      </div></div></div>`
  };
}

async function staffFeedback(id) {
  const [iv, { skills, mine }] = await Promise.all([
    api(`/interviews/${id}`), api(`/interviews/${id}/scorecard`)
  ]);
  let notes;
  if (iv.modeCode === 'human_video' && iv.interviewerUserId === session.me.user.id) {
    if (iv.statusCode === 'completed') notes = await api(`/interviews/${id}/room/notes`);
    if (iv.statusCode === 'in_progress') notes = (await api(`/interviews/${id}/room`)).privateNotes;
  }
  const F = { verdict: mine?.verdict ?? 'Advance', score: mine?.score ?? 80,
    assisted: mine?.copilotAssisted ?? false, prompt: mine?.copilotPrompt ?? '' };
  return {
    crumb: 'Interview Room',
    html: `
      <div class="fb-shell">
        <div class="page-head">
          <div><h1>Post-Interview Feedback</h1><p>${esc(iv.candidateName)} · ${esc(iv.jobTitle)} · ${esc(iv.roundTitle || iv.mode)} · ${esc(iv.status)}</p></div>
          ${mine ? '<span class="badge b-blue">Editing your scorecard</span>' : iv.hasScorecard
            ? '<span class="badge b-blue">New review · other scorecards stay separate</span>'
            : iv.statusCode === 'completed' ? `<span class="badge ${iv.antiSpoof?.flagged ? 'b-amber' : 'b-green'}">✓ Call Completed${iv.antiSpoof ? ` · Anti-Spoof ${iv.antiSpoof.flagged ? 'flagged' : `${iv.antiSpoof.score}%`}` : ''}</span>` : ''}
        </div>
        ${reviewNotes(notes)}
        <div class="fb-ai-banner">
          <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px">
            <div><b style="font-size:.9rem;color:var(--brand-dark)">✦ AI Copilot Feedback Assistant</b><span class="sub">Skip manual typing — auto-draft from the transcript & bookmarks, or speak/type a quick note. You review before submitting.</span></div>
            <button type="button" class="btn btn-sm btn-primary" id="aiDraft">✧ Auto-Draft from Interview</button>
          </div>
          <form id="fbPromptForm" class="cp-input-row">
            <button type="button" class="mic-btn" id="fbVoice" title="Speak a quick note" ${SR ? '' : 'disabled'}>🎙</button>
            <input type="text" id="fbPrompt" class="input" placeholder="e.g. Strong system design, great whiteboard, score 88, advance">
            <button type="submit" class="btn btn-sm btn-primary">Fill with AI</button>
          </form>
        </div>
        <div class="card">
          <form id="fbForm">
            <div class="field"><label>1. Final Recommendation</label>
              <div class="verdict-row">
                <button type="button" class="verdict-pill v-adv active" data-verdict="Advance">✓ Advance</button>
                <button type="button" class="verdict-pill v-hold" data-verdict="Hold">⏸ Hold</button>
                <button type="button" class="verdict-pill v-dec" data-verdict="Decline">✕ Decline</button>
              </div></div>
            <div class="field"><label for="fbScore">2. Overall Score</label>
              <div class="score-row"><input type="range" id="fbScore" min="0" max="100" value="80"><span class="score-num" id="fbScoreVal">80 / 100</span></div></div>
            <div class="field"><label for="fbStrengths">3. Key Strengths & Evidence</label><textarea id="fbStrengths" name="strengths" class="input" rows="4" required minlength="3" placeholder="Auto-draft above, or add 1–2 bullets with evidence…"></textarea></div>
            <div class="field"><label for="fbGaps">4. Areas to Watch (optional)</label><textarea id="fbGaps" name="gaps" class="input" rows="2" placeholder="Follow-ups for the next round…"></textarea></div>
            ${ratingEditor(skills)}
            <div class="btn-row" style="justify-content:space-between;margin-top:14px">
              <a class="btn" href="#/interviews">Do Later</a>
              <button type="submit" class="btn btn-primary" style="padding:10px 22px">${mine ? 'Update Feedback' : 'Submit Feedback'}</button>
            </div>
          </form>
        </div>
      </div>`,
    mount(root) {
      bindReview(root);
      const getRatings = bindRatings(root, mine?.criteria || []);
      const setVerdict = (v) => { F.verdict = v; $$('[data-verdict]', root).forEach((b) => b.classList.toggle('active', b.dataset.verdict === v)); };
      const setScore = (n) => { F.score = n; $('#fbScore', root).value = n; $('#fbScoreVal', root).textContent = `${n} / 100`; };
      if (mine) {
        setScore(mine.score);
        setVerdict(mine.verdict);
        $('#fbStrengths', root).value = mine.strengths;
        $('#fbGaps', root).value = mine.gaps;
      }
      $$('[data-verdict]', root).forEach((b) => b.addEventListener('click', () => setVerdict(b.dataset.verdict)));
      $('#fbScore', root).addEventListener('input', (e) => setScore(Number(e.target.value)));
      const draft = async (btn) => busy(btn, async () => {
        btn.textContent = 'Drafting…';
        const note = $('#fbPrompt', root).value.trim();
        const d = await post(`/interviews/${id}/draft-feedback`, note ? { note } : {});
        if (($('#fbStrengths', root).value || $('#fbGaps', root).value) &&
            !(await confirmModal('Replace written feedback?', 'The AI draft will replace the score, recommendation and written feedback. Private notes stay available.', { confirmLabel: 'Replace feedback' }))) return;
        setVerdict(d.verdict); setScore(d.score);
        $('#fbStrengths', root).value = d.strengths || '';
        $('#fbGaps', root).value = d.gaps || '';
        F.assisted = true; F.prompt = note;
        toast('Draft ready — review and edit before submitting.');
      });
      $('#aiDraft', root).addEventListener('click', (e) => draft(e.currentTarget));
      $('#fbPromptForm', root).addEventListener('submit', (e) => { e.preventDefault(); draft(e.currentTarget.querySelector('[type=submit]')); });
      $('#fbVoice', root).addEventListener('click', (e) => {
        if (!SR) return;
        const btn = e.currentTarget;
        const r = new SR();
        r.lang = 'en-IN';
        r.interimResults = true;
        btn.classList.add('recording');
        r.onresult = (ev) => { $('#fbPrompt', root).value = Array.from(ev.results).map((x) => x[0].transcript).join(' '); };
        r.onend = () => btn.classList.remove('recording');
        r.onerror = () => btn.classList.remove('recording');
        r.start();
      });
      bindForm($('#fbForm', root), async (d) => {
        await post(`/interviews/${id}/scorecard`, {
          version: mine?.version ?? null, criteria: getRatings(), notesRevision: notes?.revision,
          score: F.score, verdict: F.verdict, strengths: d.strengths, gaps: d.gaps || '',
          copilotAssisted: F.assisted, copilotPrompt: F.prompt || undefined
        });
        toast('Feedback submitted');
        go(isHiring() ? `#/reports/${id}` : '#/interviews');
      });
    }
  };
}

