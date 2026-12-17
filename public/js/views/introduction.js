import { $, api, toast, fail, refresh } from '../core.js';

export const introduction = `
  <p>In up to 60 seconds, describe your area of expertise and how you would conduct a fair interview.</p>
  <video id="introPreview" playsinline style="width:100%;max-width:420px;display:block;background:#172337;border-radius:12px;margin:12px 0" hidden></video>
  <label class="check-row"><input type="checkbox" id="introConsent">I agree to record video and audio and submit them to platform reviewers for up to 30 days.</label>
  <p role="status" id="introState">Review your recording before sending it.</p>
  <div class="btn-row"><button class="btn" id="recordIntro" disabled>Record introduction</button>
  <button class="btn btn-primary" id="submitIntro" disabled>Submit for review</button></div>`;

export function mountIntroduction(root) {
  const preview = $('#introPreview',root), status = $('#introState',root), consent = $('#introConsent',root);
  const record = $('#recordIntro',root), send = $('#submitIntro',root);
  let stream, recorder, timer, blob, url, disposed;
  const supported = navigator.mediaDevices?.getUserMedia && window.MediaRecorder?.isTypeSupported('video/webm');
  if (!supported) status.textContent = 'Use a browser with camera access and WebM recording support.';
  const release = () => {
    clearTimeout(timer);
    stream?.getTracks().forEach(t => t.stop());
    stream = null;
    preview.srcObject = null;
  };
  const discard = () => {
    if (url) URL.revokeObjectURL(url);
    url = null; blob = null;
    preview.removeAttribute('src');
    preview.hidden = true;
    send.disabled = true;
  };
  consent.onchange = () => {
    record.disabled = !supported || !consent.checked;
    if (!consent.checked) { discard(); status.textContent = 'Recording discarded.'; }
  };
  record.onclick = async () => {
    if (recorder?.state === 'recording') { record.disabled = true; recorder.stop(); return; }
    record.disabled = consent.disabled = true;
    try {
      stream = await navigator.mediaDevices.getUserMedia({video:true,audio:true});
      if (disposed) return release();
      discard();
      preview.hidden = false;
      preview.controls = false; preview.muted = true; preview.srcObject = stream;
      await preview.play();
      const chunks = [];
      recorder = new MediaRecorder(stream,{mimeType:'video/webm',videoBitsPerSecond:850000});
      recorder.ondataavailable = e => chunks.push(e.data);
      recorder.onstop = () => {
        release();
        if (disposed) return;
        blob = new Blob(chunks,{type:'video/webm'});
        preview.src = url = URL.createObjectURL(blob);
        preview.controls = true; preview.muted = false;
        consent.disabled = record.disabled = false;
        record.textContent = 'Record again';
        send.disabled = blob.size < 1024 || blob.size > 15*1024*1024;
        status.textContent = send.disabled ? 'Please record again.' : 'Review your video, then submit or record again.';
      };
      recorder.start();
      timer = setTimeout(() => { if (recorder.state === 'recording') recorder.stop(); },60000);
      status.textContent = 'Recording audio and video…';
      record.disabled = false;
      record.textContent = 'Stop recording';
    } catch (err) { release(); record.disabled = consent.disabled = false; fail(err); }
  };
  send.onclick = async () => {
    if (!consent.checked || !blob) return;
    send.disabled = record.disabled = consent.disabled = true;
    try {
      await api('/expert/introduction',{method:'POST', raw:blob,headers:{'Content-Type':'video/webm','X-Recording-Consent':'yes'}});
      if (!disposed) { toast('Introduction submitted for review'); refresh(); }
    } catch (err) { send.disabled = record.disabled = consent.disabled = false; fail(err); }
  };
  return () => { disposed = true; release(); discard(); };
}
