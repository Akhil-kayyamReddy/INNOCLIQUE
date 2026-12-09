// Action Copilot panel: chat or speak a command; the server runs it as tool calls
// (Claude when configured, otherwise the rules parser) under the user's own
// permissions and returns a reply, result cards and navigation actions.
import { post, esc, $, $$, go, refresh, fail, isHiring, role } from './core.js';

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const state = { open: false, messages: [], sessionId: null, busy: false, rec: null };

const PROMPTS = {
  hiring: {
    overview: ['Create a DevOps Engineer job in Engineering with AI Voice + Human 1:1', 'Add candidate Neha Sharma neha@tech.in for Product Designer', 'Schedule AI Avatar interview for Priya Nair tomorrow at 4pm', 'Claim the scheduling conflict task'],
    jobs: ['Create a React Lead job in Engineering with AI Avatar + Human 1:1', 'Create a Sales Manager job in Revenue with AI Voice'],
    candidates: ['Add candidate Vikram Rao vikram@acme.in for Senior Full-Stack Engineer', 'Schedule Human 1:1 interview for Priya Nair tomorrow at 11:30', 'Email Kabir Mehta a reminder about tomorrow'],
    interviews: ['Schedule AI Voice interview for Kabir Mehta tomorrow at 15:00', 'Launch Maya Chen interview room'],
    queue: ['Claim the scheduling conflict task', 'Hand off Rohan task to Priya Shah', 'Complete my claimed tasks'],
    reports: ['Open reports', 'Open the work queue']
  },
  interviewer: {
    default: ['Add availability Thursday 14:00 to 17:00', 'Complete my claimed tasks', 'Open my interviews'],
    availability: ['Add availability Thursday 14:00 to 17:00', 'Add availability Tuesday 10:00 to 12:30']
  }
};

const greeting = () => (isHiring()
  ? 'Hi! Tell me or speak what you want to get done — I can create jobs with AI questions, add candidates, schedule VideoSDK interviews, claim or hand off queue tasks, or launch a live room without opening a single form. I act with your permissions and everything is audited.'
  : 'Hi! Tell me or speak what you want to get done — I can add availability windows, claim or complete queue tasks, or open your interviews without opening a single form. I act with your permissions and everything is audited.');

function prompts() {
  const view = (location.hash.replace(/^#\/?/, '').split(/[/?]/)[0]) || 'overview';
  if (isHiring()) return PROMPTS.hiring[view] || PROMPTS.hiring.overview;
  return PROMPTS.interviewer[view] || PROMPTS.interviewer.default;
}

export function initCopilot() {
  $('#copilotToggleBtn').addEventListener('click', () => toggleCopilot());
  $('#closeCopilotBtn').addEventListener('click', () => toggleCopilot(false));
  $('#copilotForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#copilotInput');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    run(text, 'chat');
  });
  $('#voiceMicBtn').addEventListener('click', startVoice);
  $('#stopVoiceBtn').addEventListener('click', stopVoice);
  if (!SR) { $('#voiceMicBtn').title = 'Voice commands need a browser with speech recognition (Chrome or Edge)'; $('#voiceMicBtn').disabled = true; }
  window.addEventListener('hashchange', () => { if (state.open) render(); });
}

export function resetCopilot() {
  state.messages = [];
  state.sessionId = null;
  toggleCopilot(false);
}

export function toggleCopilot(force) {
  if (!['org_admin', 'recruiter', 'ai_operator', 'internal_interviewer', 'external_expert'].includes(role())) return;
  state.open = typeof force === 'boolean' ? force : !state.open;
  $('#copilotPanel').classList.toggle('open', state.open);
  document.body.classList.toggle('copilot-open', state.open);
  $('#copilotToggleBtn').setAttribute('aria-expanded', String(state.open));
  if (state.open) { render(); setTimeout(() => $('#copilotInput')?.focus(), 40); } else stopVoice();
}

function render() {
  const body = $('#copilotBody');
  body.innerHTML = `
    <div>
      <div class="cp-label">1-Tap Actions${SR ? ' (or click 🎙 to speak)' : ''}</div>
      <div class="cp-chips">${prompts().map((c) => `<button type="button" class="cp-chip" data-cp-prompt="${esc(c)}">${esc(c)}</button>`).join('')}</div>
    </div>
    ${state.messages.length ? '' : `<div class="cp-msg bot"><div>${esc(greeting())}</div></div>`}
    ${state.messages.map((m) => `
      <div class="cp-msg ${m.who}${m.failed ? ' failed' : ''}">
        <div>${esc(m.text)}</div>
        ${m.engine ? `<div class="cp-engine">${m.engine === 'claude' ? 'Claude' : 'Rules engine'}</div>` : ''}
        ${(m.cards || []).map((c) => `
          <div class="cp-action-card">
            <div style="font-weight:650;font-size:.8rem;color:var(--ink)">${esc(c.title)}</div>
            <div class="sub">${esc(c.sub || '')}</div>
            ${c.btnLabel ? `<button type="button" class="btn btn-sm btn-primary" data-cp-act="${esc(c.act)}" data-cp-val="${esc(c.val || '')}">${esc(c.btnLabel)}</button>` : ''}
          </div>`).join('')}
      </div>`).join('')}
    ${state.busy ? '<div class="cp-msg bot"><div class="typing"><span></span><span></span><span></span></div></div>' : ''}`;
  body.scrollTop = body.scrollHeight;
  $$('[data-cp-prompt]', body).forEach((b) => b.addEventListener('click', () => run(b.dataset.cpPrompt, 'chat')));
  $$('[data-cp-act]', body).forEach((b) => b.addEventListener('click', () => act({ act: b.dataset.cpAct, val: b.dataset.cpVal })));
}

function act({ act: kind, val }) {
  if (kind === 'room') go(`#/room/${val}`);
  else if (kind === 'route' && val) go(val);
}

async function run(text, channel) {
  if (state.busy) return;
  state.messages.push({ who: 'user', text });
  state.busy = true;
  render();
  try {
    const r = await post('/copilot', { text, channel, sessionId: state.sessionId || undefined });
    state.sessionId = r.sessionId;
    state.messages.push({ who: 'bot', text: r.reply, cards: r.cards, engine: r.engine, failed: r.failed });
    state.busy = false;
    render();
    if (r.actions?.length) act(r.actions[r.actions.length - 1]);
    else if (!r.failed) refresh();
  } catch (err) {
    state.busy = false;
    state.messages.push({ who: 'bot', text: err.message || 'Something went wrong.', failed: true });
    render();
    if (err.status !== 403 && err.status !== 400) fail(err);
  }
}

function startVoice() {
  if (!SR || state.rec) return;
  const r = new SR();
  r.lang = 'en-IN';
  r.interimResults = true;
  r.maxAlternatives = 1;
  state.rec = r;
  $('#voiceStatusBar').classList.add('listening');
  $('#voiceMicBtn').classList.add('recording');
  let finalText = '';
  r.onresult = (e) => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      if (e.results[i].isFinal) finalText += e.results[i][0].transcript; else interim += e.results[i][0].transcript;
    }
    $('#copilotInput').value = (finalText + interim).trim();
  };
  r.onerror = (e) => { if (e.error !== 'no-speech' && e.error !== 'aborted') fail(new Error(`Voice input failed: ${e.error}`)); };
  r.onend = () => {
    stopVoice();
    const text = finalText.trim();
    if (text) { $('#copilotInput').value = ''; run(text, 'voice'); }
  };
  r.start();
}

function stopVoice() {
  if (state.rec) { const r = state.rec; state.rec = null; try { r.stop(); } catch { /* not running */ } }
  $('#voiceStatusBar')?.classList.remove('listening');
  $('#voiceMicBtn')?.classList.remove('recording');
}
