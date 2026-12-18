import { spawn } from 'node:child_process';
import path from 'node:path';
import { config } from '../config.js';
import { HttpError } from '../lib/util.js';

const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
export function hasLocalSpeech(req) {
  return process.platform === 'win32' && config.devLogin && process.env.NODE_ENV !== 'test'
    && loopback.has(req.socket.remoteAddress) && ['127.0.0.1', 'localhost', '[::1]'].includes(req.hostname)
    && !req.headers['x-forwarded-for'];
}

let running = 0;
export async function renderSpeech(req, res) {
  const { mode } = req.params;
  const speak = mode === 'speak';
  const input = speak ? req.body?.text : req.body;
  if (speak ? typeof input !== 'string' || !input.trim() || input.length > 2000
    : mode !== 'listen' || !Buffer.isBuffer(input) || input.length < 3200 || input.length % 2) {
    throw new HttpError(400, 'Expected plain question text or 16 kHz mono audio.');
  }
  if (running >= 2) throw new HttpError(429, 'Speech service is busy. Please try again.');
  running++;
  // Only fixed script arguments. Audio and plain text stay in memory and go through stdin.
  const result = await new Promise((resolve, reject) => {
    const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
      path.join(config.root, 'scripts', 'local-speech.ps1'), mode],
      { windowsHide: true, timeout: speak ? 15000 : 45000, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks = [];
    let size = 0;
    const stop = () => proc.kill();
    res.once('close', stop);
    proc.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > 12 * 1024 * 1024) stop();
      else chunks.push(chunk);
    });
    proc.stdin.on('error', stop);
    proc.on('error', () => reject(new HttpError(503, 'Local speech engine unavailable.')));
    proc.on('close', code => {
      res.off('close', stop);
      if (code !== 0) reject(new HttpError(503, 'Local speech engine unavailable.'));
      else resolve(Buffer.concat(chunks));
    });
    proc.stdin.end(input);
  }).finally(() => { running--; });
  res.set('Cache-Control', 'private, no-store');
  if (speak) res.type('audio/wav').send(result);
  else res.json({ text: result.toString('utf8').trim() });
}
