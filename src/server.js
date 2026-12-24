// HTTP server: security headers, sessions, API routes, the candidate invite
// redirect, static frontend and a single error handler.
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { catalog, submitInquiry } from './services/sales.js';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { webhook as razorpayWebhook } from './services/billing.js';
import { callback as ivrCallback } from './services/ivr.js';
import { webhook as smsWebhook } from './services/sms.js';
import { config } from './config.js';
import { pool, closePools, withSystem } from './db.js';
import { HttpError } from './lib/util.js';
import { authRouter, sessionMiddleware, exchangeInviteToken } from './auth.js';
import { api } from './routes.js';
import { ats, devSink } from './ats.js';
import { startWorker, stopWorker } from './worker.js';
import { stopRealtime } from './services/realtime.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? true : process.env.TRUST_PROXY);

  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        'script-src': ["'self'", "'wasm-unsafe-eval'", 'https://sdk.videosdk.live'],
        'style-src': ["'self'", "'unsafe-inline'"],
        'img-src': ["'self'", 'data:', 'blob:'],
        'media-src': ["'self'", 'blob:', 'mediastream:'],
        'connect-src': ["'self'", 'https://*.videosdk.live', 'wss://*.videosdk.live'],
        'frame-ancestors': ["'none'"],
        'upgrade-insecure-requests': config.isProd ? [] : null
      }
    },
    crossOriginEmbedderPolicy: false,
    // Camera/microphone are needed on our own origin for the interview room.
    permittedCrossDomainPolicies: false
  }));
  app.use((req, res, next) => {
    res.set('Permissions-Policy', 'camera=(self), microphone=(self), display-capture=(self), geolocation=()');
    req.requestId = req.get('x-request-id')?.slice(0, 64) || crypto.randomUUID();
    res.set('X-Request-Id', req.requestId);
    next();
  });

  app.get('/healthz', (_req, res) => res.json({ ok: true }));
  app.get('/readyz', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ ok: true });
    } catch (err) {
      res.status(503).json({ ok: false, error: err.message });
    }
  });

  // Public ATS API (API-key auth) and the dev webhook receiver come before cookie sessions.
  app.use('/api/v1/ats', express.json({ limit: '1mb' }), ats);
  if (!config.isProd) app.use('/api/dev', devSink);

  app.post('/api/billing/razorpay/webhook',express.raw({type:'application/json',limit:'256kb',inflate:false}),razorpayWebhook);
  app.post('/api/ivr/:id/:action', express.urlencoded({extended:false,limit:'16kb',inflate:false}), ivrCallback);
  app.post('/api/sms/inbound', express.urlencoded({extended:false,limit:'32kb',inflate:false}), smsWebhook);
  app.get('/api/public/interviews',async (_req,res)=>{
    res.set('Cache-Control','no-store').json({...await withSystem(catalog),preview:config.devLogin});
  });
  app.post('/api/public/inquiries',
    rateLimit({windowMs:15*60*1000,limit:8,standardHeaders:'draft-7',legacyHeaders:false,
      message:{error:'Too many requests. Please try again in 15 minutes.'}}),
    express.json({limit:'12kb',inflate:false}),async (req,res)=>{
      const result=await withSystem(db=>submitInquiry(db,req.body));
      res.status(201).set('Cache-Control','no-store').json(result);
    });
  app.use(express.json({ limit: '8mb' }));
  app.use(cookieParser());
  app.use(sessionMiddleware);

  app.use('/api/auth', authRouter);
  app.use('/api', api);

  // Candidate invitation links: exchange the token for a candidate session, then open the room lobby.
  app.get('/join/:token', async (req, res) => {
    try {
      const hit = await exchangeInviteToken(res, req.params.token);
      res.redirect(hit.booking_from ? `/#/interviews?book=${hit.interview_id}` : `/#/room/${hit.interview_id}`);
    } catch {
      res.redirect('/#/invite-invalid');
    }
  });

  app.use('/three', express.static(path.join(config.root, 'node_modules', 'three', 'build'), { index: false }));
  app.use('/vision', express.static(path.join(config.root, 'node_modules', '@mediapipe', 'tasks-vision'), { index: false }));
  app.use(express.static(path.join(config.root, 'public'), { index: 'index.html', maxAge: config.isProd ? '1h' : 0 }));
  app.get('/', (_req, res) => res.sendFile(path.join(config.root, 'public', 'index.html')));

  app.use((req, _res, next) => next(new HttpError(404, 'Not found')));
  app.use(errorHandler);
  return app;
}

const PG_MESSAGES = {
  excl_interviewer_overlap: 'That interviewer already has an interview in this time slot.',
  excl_candidate_overlap: 'That candidate already has an interview in this time slot.',
  uq_candidates_tenant_email: 'A candidate with that email already exists.',
  uq_candidates_tenant_phone: 'A candidate with that phone number already exists.'
};

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, _next) {
  let status = err.status || err.statusCode || 500;
  let message = err.message || 'Something went wrong.';
  if (err.type === 'entity.parse.failed') { status = 400; message = 'Request body is not valid JSON.'; }
  else if (err.type === 'entity.too.large') { status = 413; message = 'That upload is too large.'; }
  else if (err.code && typeof err.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code)) {
    // PostgreSQL errors
    const byConstraint = PG_MESSAGES[err.constraint];
    switch (err.code) {
      case '23P01': status = 409; message = byConstraint || 'That time slot overlaps another interview.'; break;
      case '23505': status = 409; message = byConstraint || 'That record already exists.'; break;
      case '23503': status = 400; message = 'A referenced record does not exist.'; break;
      case '23514': status = 400; message = 'A value is outside the allowed range.'; break;
      case '22P02': case '22007': case '22008': status = 400; message = 'A value has the wrong format.'; break;
      case '42501': status = 403; message = 'You do not have access to that.'; break;
      case 'P0001': status = 400; break; // raised by our triggers (e.g. append-only ledgers)
      default: status = 500;
    }
  }
  if (status >= 500) {
    console.error(`[error] ${req.method} ${req.originalUrl} (${req.requestId})`, err);
    if (config.isProd) message = 'Something went wrong. Please try again.';
  }
  if (res.headersSent) return;
  const body = { error: message, requestId: req.requestId };
  if (err.owner) body.owner = err.owner;
  if (err.mergedInto) body.mergedInto = err.mergedInto;
  res.status(status).json(body);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = createApp();
  const server = app.listen(config.port, () => {
    console.log(`Senoryx running at ${config.baseUrl}`);
    console.log(`  AI: ${config.ai.enabled ? `Claude (${config.ai.model})` : 'rules engine (set ANTHROPIC_API_KEY for Claude)'}`);
    console.log(`  Video: ${config.videosdk.enabled ? 'VideoSDK' : 'local browser room (set VIDEOSDK_API_KEY/SECRET for VideoSDK)'}`);
    console.log(`  Email/SMS: ${config.email.enabled || config.twilio.enabled ? [config.email.enabled && 'SES', config.twilio.enabled && 'Twilio'].filter(Boolean).join(' + ') : 'dev outbox (printed to this console)'}`);
    if (config.devLogin) console.log('  Dev login is ON (one-click user switcher). Never enable in production.');
  });
  if (config.workerInline) startWorker();
  const stop = () => {
    stopWorker();
    server.closeAllConnections?.(); // SSE streams would otherwise hold close() open
    server.close(() => stopRealtime().then(closePools).then(() => process.exit(0)));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
