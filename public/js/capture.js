// Only camera feeds, the local avatar and explicitly permitted audio are composited.
import { api, post, confirmModal, fail, toast } from './core.js';

export function bindCapture(root, stage, local) {
  const button = root.querySelector('#recordRoom');
  if (!button) return;
  const endpoint = '/interviews/' + stage.id + '/room/recording';
  let disposed = false, current, pending;
  const status = root.querySelector('#captureStatus');
  const available = window.MediaRecorder?.isTypeSupported('video/webm') && HTMLCanvasElement.prototype.captureStream;
  button.disabled = !available;
  if (!available) button.title = 'WebM recording is unavailable in this browser.';

  async function start() {
    if (!await confirmModal('Record this interview?', 'Save camera video and available microphone audio for authorized staff. The 3D avatar is included when visible. Browser-generated speech may be absent. Screen sharing, notes and chat are excluded. Record only with everyone’s agreement. Keep this page open until saving finishes.', { confirmLabel:'Start recording' }) || disposed) return;
    const source = stage.localAudio || local.stream;
    if (!stage.isAi && !stage.remoteVideo && !stage.remoteAudio) throw new Error('Wait for the other participant to connect with VideoSDK.');
    const canvas = document.createElement('canvas');
    canvas.width = 960; canvas.height = 540;
    const g = canvas.getContext('2d');
    const context = new AudioContext();
    const mix = context.createMediaStreamDestination();
    const stream = canvas.captureStream(12);
    stream.addTrack(mix.stream.getAudioTracks()[0]);
    const session = {context, stream, uploads: Promise.resolve(), key:null};
    current = session;
    try {
      await context.resume();
      const permit = await post(endpoint, {action:'start'});
      session.key = permit.key;
      if (disposed || current !== session) { await post(endpoint, { action:'stop', key:permit.key }); return; }
      let prevMic, prevRemote, micNode, remoteNode;
      function draw() {
        const mic = local.micOn ? (stage.localAudio || source)?.getAudioTracks().find(t => t.readyState === 'live' && t.enabled) : null;
        const remote = stage.remoteAudio?.getAudioTracks().find(t => t.readyState === 'live');
        if (mic !== prevMic) {
          micNode?.disconnect(); prevMic = mic;
          if (mic) { micNode = context.createMediaStreamSource(new MediaStream([mic])); micNode.connect(mix); }
        }
        if (remote !== prevRemote) {
          remoteNode?.disconnect(); prevRemote = remote;
          if (remote) { remoteNode = context.createMediaStreamSource(new MediaStream([remote])); remoteNode.connect(mix); }
        }
        g.fillStyle = '#142236'; g.fillRect(0,0,960,540);
        function tile(element,x,label) {
          g.fillStyle = '#243953'; g.fillRect(x,40,460,415);
          if (element && (element.readyState >= 2 || element.dataset.ready)) {
            const w = element.videoWidth || element.width, h = element.videoHeight || element.height;
            const scale = Math.min(460/w,415/h);
            if (w && h) g.drawImage(element,x+(460-w*scale)/2,40+(415-h*scale)/2,w*scale,h*scale);
          }
          g.fillStyle = 'white'; g.font = '18px sans-serif'; g.fillText(label,x+8,488,440);
        }
        const remoteVideo = root.querySelector('video[data-remote]');
        tile(stage.isAi ? root.querySelector('#heroAvatar canvas:not([hidden])') :
          remoteVideo?.srcObject === stage.remoteVideo ? remoteVideo : null,12,stage.data.partnerLabel);
        tile(local.camOn ? root.querySelector('video[data-local]:not([hidden])') : null,488,stage.data.me.name);
        g.fillStyle = '#d4e5ff'; g.font = '14px sans-serif';
        g.fillText(root.querySelector('#spokenPrompt')?.textContent || '',20,523,920);
      }
      // Capture HTML audio independently of system audio. No desktop capture or extra microphone.
      stage.captureAudio = audio => {
        if (!audio.captureStream) return;
        const track = audio.captureStream().getAudioTracks()[0];
        if (track) context.createMediaStreamSource(new MediaStream([track])).connect(mix);
      };
      draw();
      session.draw = setInterval(draw, 100);
      const clip = () => {
        const recorder = new MediaRecorder(stream, {mimeType:'video/webm',videoBitsPerSecond:720000,audioBitsPerSecond:64000});
        const parts = [];
        const finished = new Promise(resolve => {
          recorder.ondataavailable = e => { if (e.data.size) parts.push(e.data); };
          recorder.onerror = () => { session.failed = true; };
          recorder.onstop = () => {
            clearTimeout(session.cut);
            const blob = new Blob(parts, {type:'video/webm'});
            session.uploads = session.uploads.then(() => api(endpoint+'/clip', {
              method:'POST', raw:blob, headers:{'Content-Type':'video/webm','X-Capture-Key':permit.key}
            })).catch(err => { session.failed = true; fail(err); });
            resolve();
            if (!session.stopping) {
              if (session.failed) stop();
              else { try { clip(); } catch (err) { session.failed = true; fail(err); stop(); } }
            }
          };
        });
        // Publish a clip only after start succeeds. A failed rollover never emits stop.
        recorder.start();
        session.recorder = recorder;
        session.finished = finished;
        session.started = true;
        session.cut = setTimeout(() => { if (recorder.state === 'recording') recorder.stop(); },120000);
      };
      clip();
      button.textContent = 'Stop & save';
      status.hidden = false;
    } catch (err) { await stop(); throw err; }
  }
  function stop() {
    if (!current) return pending;
    const take = current;
    current = null;
    take.stopping = true;
    stage.captureAudio = null;
    clearTimeout(take.cut);
    clearInterval(take.draw);
    button.disabled = true;
    button.textContent = 'Saving…';
    status.hidden = true;
    pending = (async () => {
      if (take.recorder?.state === 'recording') take.recorder.stop();
      if (take.recorder && take.recorder.state !== 'recording' && take.started) await take.finished;
      take.stream.getTracks().forEach(t => t.stop());
      await take.context.close();
      await take.uploads;
      if (take.key) await post(endpoint, {action:'stop',key:take.key});
      if (take.started) toast(take.failed ? 'Some clips could not be saved.' : 'Recording saved to interview evidence.', take.failed ? 'error' : undefined);
    })().catch(fail).finally(() => {
      button.disabled = false;
      button.textContent = 'Record';
      pending = null;
    });
    return pending;
  }
  stage.stopRecording = stop;
  stage.releaseRecording = () => { disposed = true; stop(); };
  button.onclick = async () => {
    button.disabled = true;
    try { if (current) await stop(); else await start(); }
    catch (err) { fail(err); }
    finally { if (!pending) button.disabled = false; }
  };
}
