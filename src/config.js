// Central configuration. Reads .env (if present) then process.env.
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
try { process.loadEnvFile(path.join(ROOT, '.env')); } catch { /* no .env file */ }

const env = process.env;
const bool = (v, d = false) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));
const isProd = env.NODE_ENV === 'production';
const isTest = env.NODE_ENV === 'test';

function secret(name, devFallback) {
  if (env[name]) return env[name];
  if (isProd) throw new Error(`${name} must be set in production`);
  return devFallback;
}

export const config = {
  root: ROOT,
  isProd,
  isTest,
  port: Number(env.PORT || 3000),
  baseUrl: (env.APP_BASE_URL || `http://localhost:${env.PORT || 3000}`).replace(/\/$/, ''),
  databaseUrl: env.DATABASE_URL || 'postgres://innoclique_app:app_dev_pw@127.0.0.1:5432/innoclique',
  migrationDatabaseUrl: env.MIGRATION_DATABASE_URL || 'postgres://innoclique_owner:owner_dev_pw@127.0.0.1:5432/innoclique',
  jwtSecret: secret('JWT_SECRET', 'dev-only-jwt-secret-change-me'),
  // 32-byte key for AES-256-GCM field encryption (webhook secrets, calendar tokens, bank details).
  encryptionKey: crypto.createHash('sha256').update(secret('APP_ENCRYPTION_KEY', 'dev-only-encryption-key')).digest(),
  sessionHours: Number(env.SESSION_HOURS || 12),

  // Development conveniences — forced off in production.
  expertSignup: bool(env.EXPERT_SIGNUP, !isProd),
  devLogin: !isProd && bool(env.DEV_LOGIN, true),
  devShowOtp: !isProd && bool(env.DEV_SHOW_OTP, true),
  workerInline: bool(env.WORKER_INLINE, !isProd),
  // Room events cross app instances over PostgreSQL LISTEN/NOTIFY; 'memory' keeps them in one process.
  realtime: { bus: env.REALTIME_BUS === 'memory' ? 'memory' : 'postgres' },

  ai: {
    smsModel: env.SMS_CLAUDE_MODEL || 'claude-haiku-4-5-20251001',
    callbackTargets: JSON.parse(env.AI_CALLBACK_TARGETS || '{}'),
    apiKey: env.ANTHROPIC_API_KEY || '',
    resumeMatching: bool(env.RESUME_CLAUDE_ENABLED),
    get resumeClaude() { return this.resumeMatching && this.enabled && (!config.devLogin || isTest); },
    model: env.AI_MODEL || 'claude-opus-5-5',
    get enabled() { return Boolean(this.apiKey); }
  },
  email: {
    sesRegion: env.AWS_REGION || 'ap-south-1',
    from: env.SES_FROM_EMAIL || '',
    get enabled() { return Boolean(this.from); }
  },
  twilio: {
    accountSid: env.TWILIO_ACCOUNT_SID || '',
    authToken: env.TWILIO_AUTH_TOKEN || '',
    smsFrom: env.TWILIO_SMS_FROM || '',
    voiceFrom: env.TWILIO_VOICE_FROM || '',
    get voiceEnabled() {
      return this.enabled && /^\+[1-9]\d{7,14}$/.test(this.voiceFrom) && config.baseUrl.startsWith('https://');
    },
    whatsappFrom: env.TWILIO_WHATSAPP_FROM || '',
    get enabled() { return Boolean(this.accountSid && this.authToken); }
  },
  videosdk: {
    apiKey: env.VIDEOSDK_API_KEY || '',
    secret: env.VIDEOSDK_SECRET || '',
    apiBase: env.VIDEOSDK_API_BASE || 'https://api.videosdk.live',
    get enabled() { return Boolean(this.apiKey && this.secret); }
  },
  storage: {
    s3Bucket: env.S3_BUCKET || '',
    s3Region: env.AWS_REGION || 'ap-south-1',
    kmsKeyId: env.S3_KMS_KEY_ID || '',
    localDir: path.join(ROOT, env.LOCAL_STORAGE_DIR || 'storage'),
    get driver() { return this.s3Bucket ? 's3' : 'local'; }
  },
  razorpay: {
    keyId: env.RAZORPAY_KEY_ID || '',
    keySecret: env.RAZORPAY_KEY_SECRET || '',
    webhookSecret: env.RAZORPAY_WEBHOOK_SECRET || '',
    get mode() {
      if (isProd) return 'disabled';
      if (env.BILLING_MODE === 'razorpay_test') {
        return this.keyId.startsWith('rzp_test_') && this.keySecret && this.webhookSecret ? 'razorpay_test' : 'disabled';
      }
      return (isTest || env.NODE_ENV === 'development') && (!env.BILLING_MODE || env.BILLING_MODE === 'demo') ? 'demo' : 'disabled';
    },
    get enabled() { return this.mode === 'razorpay_test'; }
  }
};

if (isProd && (env.DEV_LOGIN || env.DEV_SHOW_OTP)) {
  console.warn('[config] DEV_LOGIN / DEV_SHOW_OTP are ignored in production.');
}
