// Test harness: points the app at the innoclique_test database, resets and seeds
// it, starts the HTTP server on a fixed port and offers a cookie-aware client.
// Environment is set BEFORE any src/ module is loaded (they are imported lazily).
const TEST_PORT = Number(process.env.TEST_PORT || 3999);

Object.assign(process.env, {
  NODE_ENV: 'test',
  PORT: String(TEST_PORT),
  APP_BASE_URL: `http://127.0.0.1:${TEST_PORT}`,
  DATABASE_URL: process.env.TEST_DATABASE_URL || 'postgres://innoclique_app:app_dev_pw@127.0.0.1:5432/innoclique_test',
  MIGRATION_DATABASE_URL: process.env.TEST_MIGRATION_DATABASE_URL || 'postgres://innoclique_owner:owner_dev_pw@127.0.0.1:5432/innoclique_test',
  WORKER_INLINE: 'false',
  DEV_LOGIN: 'true',
  DEV_SHOW_OTP: 'true',
  // Tests are deterministic: no external providers, Claude falls back to the rules engine.
  ANTHROPIC_API_KEY: '',
  RESUME_CLAUDE_ENABLED:'false',
  GOOGLE_CLIENT_ID:'', GOOGLE_CLIENT_SECRET:'',
  AI_CALLBACK_TARGETS: '{}',
  VIDEOSDK_API_KEY: '',
  VIDEOSDK_SECRET: '',
  SES_FROM_EMAIL: '',
  BILLING_MODE:'demo', RAZORPAY_KEY_ID:'', RAZORPAY_KEY_SECRET:'', RAZORPAY_WEBHOOK_SECRET:'',
  TWILIO_ACCOUNT_SID: '',
  TWILIO_SMS_FROM: '',
  SMS_CLAUDE_MODEL: 'claude-haiku-4-5-20251001',
  TWILIO_AUTH_TOKEN: '',
  TWILIO_VOICE_FROM: '',
  S3_BUCKET: '',
  LOCAL_STORAGE_DIR: 'storage-test'
});

export const BASE = process.env.APP_BASE_URL;

let server;
let mods;

/** Resets + seeds the test DB, starts the server. Call from `before()`. */
export async function startTestServer() {
  const [{ migrate }, seedMod, serverMod, dbMod, workerMod, realtimeMod] = await Promise.all([
    import('../scripts/migrate.js'),
    import('../scripts/seed.js'),
    import('../src/server.js'),
    import('../src/db.js'),
    import('../src/worker.js'),
    import('../src/services/realtime.js')
  ]);
  const quiet = () => {};
  await migrate({ reset: true, log: quiet });
  await seedMod.seed({ log: quiet });
  const app = serverMod.createApp();
  await new Promise((resolve, reject) => {
    server = app.listen(TEST_PORT, '127.0.0.1', resolve);
    server.on('error', reject);
  });
  mods = { db: dbMod, worker: workerMod, seed: seedMod, realtime: realtimeMod };
  return mods;
}

export async function stopTestServer() {
  if (server) {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
  await mods?.realtime.stopRealtime({ silent: true });
  await mods?.db.closePools();
  const { rm } = await import('node:fs/promises');
  await rm(new URL('../storage-test', import.meta.url), { recursive: true, force: true });
}

/** Runs due background jobs and publishes the outbox (the worker, synchronously). */
export const runWorker = () => mods.worker.tick();

/** Minimal fetch client that keeps the session cookie. */
export class Client {
  constructor() { this.cookies = new Map(); }

  async request(method, path, { body, raw, headers = {}, redirect = 'manual' } = {}) {
    const h = { ...headers };
    if (this.cookies.size) h.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    let payload;
    if (raw !== undefined) {
      payload = raw;
    } else if (body !== undefined) {
      h['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(BASE + path, { method, headers: h, body: payload, redirect });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i);
      const value = pair.slice(i + 1);
      if (!value || /expires=Thu, 01 Jan 1970/i.test(c)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    const type = res.headers.get('content-type') || '';
    const binary = /^(application\/(pdf|octet-stream|vnd\.openxml))/.test(type);
    const data = type.includes('json') ? await res.json() : binary ? Buffer.from(await res.arrayBuffer()) : await res.text();
    return { status: res.status, body: data, headers: res.headers };
  }

  /** Sends a file the way the web app does: raw bytes, name in X-File-Name. */
  upload(p, buffer, fileName, contentType = 'application/octet-stream') {
    return this.request('POST', p, { raw: buffer, headers: { 'content-type': contentType, 'x-file-name': encodeURIComponent(fileName) } });
  }

  get(p, o) { return this.request('GET', p, o); }
  post(p, body, o = {}) { return this.request('POST', p, { ...o, body: body ?? {} }); }
  patch(p, body, o = {}) { return this.request('PATCH', p, { ...o, body }); }
  put(p, body, o = {}) { return this.request('PUT', p, { ...o, body }); }
  del(p, o) { return this.request('DELETE', p, o); }
}

let devDirectory;
/** The seeded users/candidates as listed by the dev sign-in card. */
export async function directory() {
  if (!devDirectory) {
    const { body } = await new Client().get('/api/auth/me');
    devDirectory = body.dev;
  }
  return devDirectory;
}

export async function userId(name) {
  const u = (await directory()).users.find((x) => x.name === name);
  if (!u) throw new Error(`No seeded user named ${name}`);
  return u.id;
}

/** Signs in as a seeded staff user (by full name) or candidate ({ candidate: name }). */
export async function signIn(who) {
  const c = new Client();
  const dir = await directory();
  let res;
  if (typeof who === 'object' && who.candidate) {
    const cand = dir.candidates.find((x) => x.name === who.candidate);
    if (!cand) throw new Error(`No seeded candidate named ${who.candidate}`);
    res = await c.post('/api/auth/dev-login', { candidateId: cand.id });
  } else {
    res = await c.post('/api/auth/dev-login', { userId: await userId(who) });
  }
  if (res.status !== 200) throw new Error(`dev-login failed for ${JSON.stringify(who)}: ${res.status} ${JSON.stringify(res.body)}`);
  return c;
}

/** YYYY-MM-DD n days from now (UTC date is fine: tests pick times well inside the day). */
export const daysAhead = (n) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

export const ALL_CONSENTS = { recording_transcription: true, data_processing_dpdp: true, ai_face_anti_spoof: true };
export const DEVICE = { camera: true, microphone: true, speaker: true, latencyMs: 42, browser: 'node-test' };

/** Deterministic seed id, e.g. seedId('job-1'), seedId('org-2'). */
export const seedId = (key) => mods.seed.sid(key);
/** Direct DB access (app role, RLS enforced) for isolation tests. */
export const db = () => mods.db;
export const realtime = () => mods.realtime;
