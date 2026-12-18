// An original SVG interviewer. Speech events drive the mouth and head motion.
const fallback = `
<svg viewBox="0 0 240 240" class="interviewer" role="img" aria-label="Virtual interviewer">
  <defs>
    <linearGradient id="sky" x2=".9" y2="1"><stop stop-color="#7be6dd"/><stop offset="1" stop-color="#5364b6"/></linearGradient>
    <linearGradient id="jacket" x2="1" y2=".4"><stop stop-color="#162548"/><stop offset="1" stop-color="#344e83"/></linearGradient>
    <clipPath id="portrait"><circle cx="120" cy="120" r="116"/></clipPath>
  </defs>
  <g clip-path="url(#portrait)">
    <path fill="url(#sky)" d="M0 0h240v240H0z"/>
    <circle cx="120" cy="126" r="92" fill="none" stroke="#fff" opacity=".3"/>
    <path fill="#1d1931" d="M59 103Q49 22 121 22Q192 21 182 110L203 213H37Z"/>
    <path fill="url(#jacket)" d="M19 247Q22 182 98 174H142Q220 182 221 247Z"/>
    <path fill="#f5f8ff" d="M87 178L120 242L153 178Z"/>
    <path fill="#ba6c53" d="M98 144H142V179L120 202L98 179Z"/>
    <g class="portrait-head">
      <g fill="#da8c69"><ellipse cx="68" cy="111" rx="10" ry="15"/><ellipse cx="172" cy="111" rx="10" ry="15"/></g>
      <path fill="#efae82" d="M68 83Q66 40 120 39Q174 40 172 83L168 119Q163 152 128 166Q120 169 112 166Q77 152 72 119Z"/>
      <path fill="#211d36" d="M63 100Q45 22 121 22Q190 21 178 106Q145 86 132 55Q105 83 63 100"/>
      <path d="M85 95Q95 89 105 94M135 94Q145 89 155 95" stroke="#513444" fill="none" stroke-width="4" stroke-linecap="round"/>
      <g class="eyes" fill="#2d2237"><ellipse cx="97" cy="106" rx="5" ry="6"/><ellipse cx="143" cy="106" rx="5" ry="6"/></g>
      <path d="M119 110L115 122L123 123" stroke="#c47d62" fill="none" stroke-linecap="round" stroke-width="3"/>
      <path class="voice-mouth" d="M104 134Q120 139 136 134Q120 150 104 134" fill="#792f47"/>
      <g fill="#f8db92"><circle cx="68" cy="126" r="4"/><circle cx="172" cy="126" r="4"/></g>
    </g>
  </g>
</svg>`;

export const avatar = `<div class="studio-portrait" id="heroAvatar">
  <div class="studio-ring"></div>
  <canvas role="img" aria-label="Animated 3D interviewer"></canvas>
  <div class="portrait-fallback" hidden>${fallback}</div>
</div>`;

export function mountAvatar(root) {
  const holder = root.querySelector('.studio-portrait');
  if (!holder) return;
  const canvas = holder.querySelector('canvas');
  let disposed = false, stop;
  const useFallback = () => {
    stop?.();
    stop = null;
    canvas.hidden = true;
    holder.querySelector('.portrait-fallback').hidden = false;
  };
  canvas.addEventListener('webglcontextlost', useFallback);
  import('./interviewer3d.js').then(({ portrait }) => {
    if (!disposed && holder.isConnected) stop = portrait(canvas);
  }).catch(useFallback);
  return () => {
    disposed = true;
    canvas.removeEventListener('webglcontextlost', useFallback);
    stop?.();
  };
}

import { session } from './core.js';
import { speaker, voiceAnswer } from './speech.js';
import { lines, followUp } from './practice-prompts.js';

export function practice() {
  let release, voice, cancelAnswer, disposed = false;
  return {
    crumb: 'Avatar practice',
    html: `<div class="page-head"><div><h1>Avatar practice</h1><p>Try a three-question interview with Mira. Your answers are cleared when you leave.</p></div></div>
      <section class="practice-studio">
        <div class="practice-scene">${avatar}<div class="studio-name">Mira · AI interviewer</div></div>
        <div class="practice-script">
          <div class="practice-step"></div>
          <h2 aria-live="polite"></h2>
          <div class="practice-actions">
            <button class="btn btn-primary" id="playPrompt">Play question</button>
            <button class="btn" id="speakAnswer">Speak answer</button>
          </div>
          <p class="sub" role="status"></p>
          <div class="practice-draft">
            <label for="practiceText">Your answer</label>
            <textarea class="input" id="practiceText" rows="4" placeholder="Speak or type your answer…"></textarea>
            <p class="sub">${session.features.localSpeech
              ? 'Speak answer uses your microphone. Audio is transcribed on this PC and discarded.'
              : 'Speak answer uses your browser’s voice service, which may process audio online.'}</p>
          </div>
          <div class="practice-review" hidden></div>
          <div class="btn-row"><button class="btn" id="practicePrev">Back</button><button class="btn btn-primary" id="practiceNext">Skip question</button></div>
        </div>
      </section>`,
    mount(root) {
      release = mountAvatar(root);
      voice = speaker(root);
      const get = selector => root.querySelector(selector);
      const play = get('#playPrompt'), prev = get('#practicePrev'), next = get('#practiceNext');
      const field = get('#practiceText'), status = get('.practice-script [role="status"]');
      const mic = get('#speakAnswer'), review = get('.practice-review');
      const answers = [], questions = ['project'];
      let index = 0, playing = false, generation = 0;
      const label = () => {
        next.textContent = index === 3 ? 'Start over' : !field.value.trim() ? 'Skip question' :
          index === 2 ? 'Finish practice' : 'Send answer';
      };
      const read = async () => {
        if (playing) { voice.stop(); return; }
        const token = ++generation;
        playing = true;
        play.textContent = 'Stop audio';
        mic.disabled = true;
        status.textContent = 'Mira is speaking…';
        const key = questions[index];
        const ok = await voice.say(lines[key], key);
        if (disposed || token !== generation) return;
        playing = false;
        mic.disabled = false;
        play.textContent = index === 3 ? 'Replay' : 'Replay question';
        status.textContent = !ok ? 'Audio was blocked. Press Replay to try again.' : index === 3 ?
          'Your responses are below.' : 'Your turn. Speak or type, then send your answer.';
      };
      const show = (autoplay = false) => {
        generation++; voice.stop(); playing = false;
        const finished = index === 3;
        play.textContent = finished ? 'Replay' : 'Play question';
        mic.hidden = finished;
        mic.disabled = false;
        get('.practice-draft').hidden = finished;
        review.hidden = !finished;
        review.replaceChildren();
        if (finished) {
          for (let n = 0; n < 3; n++) {
            const item = document.createElement('details');
            const prompt = document.createElement('summary');
            prompt.textContent = lines[questions[n]];
            const response = document.createElement('p');
            response.textContent = answers[n]?.trim() || 'Skipped';
            item.append(prompt, response);
            review.append(item);
          }
        }
        status.textContent = 'Press Play question to hear Mira, or answer directly.';
        get('.practice-step').textContent = finished ? 'Practice complete' : 'Practice question ' + (index + 1) + ' of 3';
        get('.practice-script h2').textContent = lines[questions[index]];
        field.value = answers[index] || '';
        prev.disabled = index === 0;
        label();
        if (autoplay) read();
      };
      cancelAnswer = voiceAnswer({ button: mic, field, status, onBusy(busy) {
        play.disabled = next.disabled = field.disabled = busy;
        prev.disabled = busy || index === 0;
      } });
      play.onclick = read;
      field.oninput = () => { answers[index] = field.value; label(); };
      prev.onclick = () => { index--; show(); };
      next.onclick = () => {
        if (index === 3) {
          answers.length = 0;
          questions.length = 1;
          index = 0;
        } else {
          const key = followUp(index + 1, field.value.trim());
          if (key !== questions[index + 1]) answers.length = index + 1;
          questions[++index] = key;
        }
        show(true);
      };
      show();
    },
    unmount() { disposed = true; voice?.stop(); cancelAnswer?.(); release?.(); }
  };
}
