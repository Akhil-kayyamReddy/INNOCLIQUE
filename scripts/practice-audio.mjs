// One-time build on Windows. Requires ffmpeg. The browser plays the resulting MP3s directly.
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { lines } from '../public/js/practice-prompts.js';

mkdirSync('public/audio/practice', { recursive: true });
for (const [name, text] of Object.entries(lines)) {
  const wav = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', 'scripts/local-speech.ps1', 'speak'], { input: text });
  if (wav.status || !wav.stdout?.includes('RIFF')) throw Error(wav.stderr?.toString() || wav.error);
  const mp3 = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', 'pipe:0', '-b:a', '64k', 'public/audio/practice/' + name + '.mp3'], { input: wav.stdout });
  if (mp3.status !== 0) throw Error(mp3.stderr?.toString() || mp3.error);
  console.log(name, wav.stdout.length);
}
