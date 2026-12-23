import { session } from './core.js';

export function speaker(root, capture, locale='en-IN') {
  const face = root.querySelector('#heroAvatar');
  let cancel;
  return {
    stop() { cancel?.(); },
    say(text, clip) {
      cancel?.();
      if (!text) return Promise.resolve(false);
      return new Promise(resolve => {
        const controller = new AbortController();
        let done = false, media, objectURL, native = false, started = false;
        const finish = ok => {
          if (done) return;
          done = true;
          cancel = undefined;
          clearTimeout(timer);
          controller.abort();
          media?.pause();
          if (objectURL) URL.revokeObjectURL(objectURL);
          if (native) window.speechSynthesis?.cancel();
          face?.classList.remove('talking');
          resolve(ok);
        };
        const talking = () => {
          if (done) return;
          started = true;
          face?.classList.add('talking');
        };
        const timer = setTimeout(() => finish(false), Math.min(210000, 16000 + text.length * 115));
        cancel = () => finish(true);
        const browserVoice = () => {
          if (done || native) return;
          if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) return finish(false);
          native = true;
          try {
            const u = new SpeechSynthesisUtterance(text);
            const voices = speechSynthesis.getVoices();
            u.lang = locale;
            const voice = voices.find(v => v.lang.replace('_','-').toLowerCase()===locale.toLowerCase()) || voices.find(v => /^en/i.test(v.lang));
            if (voice) u.voice = voice;
            u.onstart = talking;
            u.onend = () => finish(started);
            u.onerror = () => finish(false);
            speechSynthesis.speak(u);
          } catch { finish(false); }
        };
        const play = url => {
          if (done) return;
          media = new Audio(url);
          media.onplaying = () => {
            if (!started) { try { capture?.(media); } catch { /* Audio capture is optional. */ } }
            talking();
          };
          media.onended = () => finish(started);
          media.onerror = browserVoice;
          media.play().catch(browserVoice);
        };
        // Static practice audio starts inside the click gesture, even in embedded browsers.
        if (clip) play('/audio/practice/' + clip + '.mp3');
        else if (session.features.localSpeech) {
          fetch('/api/speech/speak', {
            method: 'POST', signal: controller.signal,
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text })
          }).then(r => {
            if (!r.ok) throw new Error();
            return r.blob();
          }).then(blob => {
            if (!done) play(objectURL = URL.createObjectURL(blob));
          }).catch(browserVoice);
        } else browserVoice();
      });
    }
  };
}

async function transcribe(blob, signal) {
  // Decode the browser's recording to mono signed little-endian PCM.
  const decoder = new OfflineAudioContext(1, 1, 16000);
  const decoded = await decoder.decodeAudioData(await blob.arrayBuffer());
  const samples = decoded.getChannelData(0).subarray(0, 60 * 16000);
  const pcm = new Int16Array(samples.length);
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    peak = Math.max(peak, Math.abs(samples[i]));
    pcm[i] = Math.max(-1, Math.min(1, samples[i])) * 32767;
  }
  if (peak < .008 || pcm.length < 3200) return '';
  const r = await fetch('/api/speech/listen', {
    method: 'POST', signal, body: pcm, headers: { 'Content-Type': 'application/octet-stream' }
  });
  if (!r.ok) throw new Error('Transcription failed');
  return (await r.json()).text;
}

// One explicit user gesture per recording. A room can lend its already-permitted audio track.
export function voiceAnswer({ button, field, status, onBusy, stream }) {
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  let current;
  function reset(take, message) {
    if (take !== current) return;
    current = null;
    clearTimeout(take.timer);
    take.controller.abort();
    take.release?.();
    button.textContent = 'Speak answer';
    button.disabled = false;
    button.classList.remove('recording');
    onBusy(false);
    if (message) status.textContent = message;
  }
  function accept(take, answer) {
    if (take !== current) return;
    if (!answer?.trim()) return reset(take, 'I didn’t catch that. Try speaking again or type your answer.');
    field.value = [field.value.trim(), answer.trim()].filter(Boolean).join(' ');
    field.dispatchEvent(new Event('input', { bubbles: true }));
    reset(take, 'Check the transcript and edit it before sending.');
  }
  function fail(take, error) {
    const blocked = ['NotAllowedError','not-allowed','service-not-allowed'].includes(error?.name || error?.error);
    reset(take, blocked ? 'Allow microphone access for this page, then try again. You can also type.'
      : 'Could not hear your answer. Check your microphone or type your answer.');
  }
  function ready(take, stop) {
    take.stop = () => {
      clearTimeout(take.timer);
      button.disabled = true;
      button.textContent = 'Transcribing…';
      status.textContent = 'Turning your answer into text…';
      stop();
    };
    button.textContent = 'Stop recording';
    button.classList.add('recording');
    button.disabled = false;
    status.textContent = 'Listening… Press Stop recording when you finish. Up to 60 seconds.';
    take.timer = setTimeout(take.stop, 60000);
  }
  button.onclick = async () => {
    if (current) return current.stop?.();
    const take = { controller: new AbortController() };
    current = take;
    onBusy(true);
    button.disabled = true;
    status.textContent = 'Waiting for microphone access…';
    try {
      if (!session.features.localSpeech) {
        if (!Recognition) return reset(take, 'This browser cannot transcribe speech. Please type your answer.');
        const rec = new Recognition();
        const parts = [];
        rec.lang = 'en-IN';
        rec.continuous = true;
        rec.onresult = e => {
          for (let i = e.resultIndex; i < e.results.length; i++) parts[i] = e.results[i][0].transcript;
        };
        rec.onerror = e => fail(take, e);
        rec.onend = () => accept(take, parts.join(' '));
        take.release = () => rec.abort();
        rec.start();
        ready(take, () => rec.stop());
        return;
      }
      const source = stream ? new MediaStream(stream().getAudioTracks()) :
        await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      const releaseMic = () => { if (!stream) source.getTracks().forEach(track => track.stop()); };
      if (current !== take) return releaseMic();
      take.release = releaseMic;
      const recorder = new MediaRecorder(source);
      const chunks = [];
      recorder.ondataavailable = e => chunks.push(e.data);
      recorder.onerror = e => fail(take, e);
      take.release = () => {
        if (recorder.state === 'recording') recorder.stop();
        releaseMic();
      };
      recorder.onstop = async () => {
        if (current !== take) return;
        releaseMic();
        clearTimeout(take.timer);
        button.disabled = true;
        try {
          const text = await transcribe(new Blob(chunks, { type: recorder.mimeType }), take.controller.signal);
          accept(take, text);
        } catch (err) { fail(take, err); }
      };
      recorder.start();
      ready(take, () => recorder.stop());
    } catch (err) { fail(take, err); }
  };
  return () => { if (current) reset(current); };
}
