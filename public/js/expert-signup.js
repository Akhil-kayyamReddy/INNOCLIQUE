import { post, $ } from './core.js';

export function showExpertSignup(wrap, afterSignIn) {
  wrap.innerHTML = `
    <div class="auth-wrap">
      <div class="auth-card">
        <img src="/brand/senoryx-wordmark-reverse.png" alt="Senoryx" class="auth-logo">
        <h1>Become an interview expert</h1>
        <p class="sub" style="margin:8px 0 20px">Verify your email to begin. You can return later to add your experience, identity document, availability and a short video introduction.</p>
        <form id="expertSignup">
          <div class="field"><label for="expertName">Full name</label>
            <input class="input" id="expertName" name="fullName" autocomplete="name" minlength="2" maxlength="100" required></div>
          <div class="field"><label for="expertEmail">Email address</label>
            <input class="input" id="expertEmail" name="email" type="email" autocomplete="email" maxlength="254" required></div>
          <div id="expertCodePanel" hidden>
            <p class="sub" role="status" id="expertCodeNote"></p>
            <div class="field"><label for="expertCode">6-digit code</label>
              <input class="input" id="expertCode" name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" disabled required></div>
            <div class="btn-row"><button type="button" class="btn btn-sm" id="expertResend">Resend code</button>
              <button type="button" class="btn btn-sm" id="expertEdit">Change email</button></div>
          </div>
          <p id="signupError" role="alert" class="auth-note" hidden></p>
          <button type="submit" class="btn btn-primary" style="width:100%;margin-top:12px">Email me a code</button>
        </form>
        <p class="sub" style="margin-top:16px">Already applied? <a href="#/login">Sign in to continue</a></p>
      </div>
    </div>`;
  const form = $('#expertSignup',wrap), {fullName,email,code} = form.elements;
  const submit = $('button[type=submit]',form), panel = $('#expertCodePanel',form);
  const note = $('#expertCodeNote',form), error = $('#signupError',form);
  function stage(verify) {
    panel.hidden = code.disabled = !verify;
    fullName.readOnly = email.readOnly = verify;
    submit.textContent = verify ? 'Verify & start application' : 'Email me a code';
    error.hidden = true;
    code.value = '';
    (verify ? code : email).focus();
  }
  let sending = false;
  async function send(verify) {
    if (sending) return;
    sending = true;
    error.hidden = true;
    fullName.readOnly = email.readOnly = true;
    for (const button of form.querySelectorAll('button')) button.disabled = true;
    try {
      if (verify) {
        await post('/auth/expert/verify',{email:email.value.trim(),name:fullName.value.trim(),code:code.value});
        await afterSignIn();
      } else {
        const result = await post('/auth/expert/request',{email:email.value.trim()});
        if (!form.isConnected) return;
        note.textContent = result.message + (result.devCode ? ' Demo code ' + result.devCode : '');
        stage(true);
      }
    } catch (err) {
      error.hidden = false;
      error.textContent = err.message;
      if (panel.hidden) fullName.readOnly = email.readOnly = false;
      else code.select();
    } finally {
      for (const button of form.querySelectorAll('button')) button.disabled = false;
      sending = false;
    }
  }
  form.onsubmit = event => { event.preventDefault(); send(!panel.hidden); };
  $('#expertResend',form).onclick = () => send(false);
  $('#expertEdit',form).onclick = () => stage(false);
}
