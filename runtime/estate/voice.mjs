import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const maximumBytes = 50 * 1024 * 1024;
const maximumDuration = 1200;
const formats = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mp3,wav';

/** @param {string} message @param {number} [status] */
function invalid(message, status = 422) {
  return Object.assign(new Error(message), { permanent: true, status });
}

/** @param {string} command @param {string[]} args @param {AbortSignal} signal @returns {Promise<string>} */
function mediaCommand(command, args, signal) {
  return new Promise((resolve, reject) => {
    const timeout = AbortSignal.timeout(120_000);
    const child = spawn(command, args, { signal: AbortSignal.any([signal, timeout]), stdio: ['ignore', 'pipe', 'ignore'] });
    let result = '';
    child.stdout.on('data', chunk => { result = (result + String(chunk)).slice(0, 4096); });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve(result);
      else reject(invalid('The file does not contain a supported, playable recording.'));
    });
  });
}

/** @param {string} source @param {string} target @param {AbortSignal} signal */
export async function normaliseAudio(source, target, signal) {
  const count = await mediaCommand('ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'file,pipe', '-format_whitelist', formats,
    '-select_streams', 'a:0', '-show_entries', 'stream=index', '-of', 'csv=p=0', source,
  ], signal);
  if (!count.trim()) throw invalid('The file does not contain an audio track.');
  await mediaCommand('ffmpeg', [
    '-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-format_whitelist', formats,
    '-threads', '1', '-i', source, '-map', '0:a:0', '-vn', '-sn', '-dn',
    '-t', String(maximumDuration + 1), '-ac', '1', '-ar', '16000', '-sample_fmt', 's16',
    '-c:a', 'flac', '-threads', '1', '-f', 'flac', target,
  ], signal);
  const duration = Number(await mediaCommand('ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'flac',
    '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', target,
  ], signal));
  if (!Number.isFinite(duration) || duration <= 0 || duration > maximumDuration) {
    throw invalid('Choose a recording with audio and a duration of at most 20 minutes.');
  }
  return duration;
}

/** @param {string} work @param {AbortSignal} signal */
export async function transcribeVoice(work, signal) {
  const gateway = process.env.ESTATE_VOICE_URL ?? 'http://office.internal/voice/';
  const source = resolve(work, 'source.audio'), target = resolve(work, 'normalised.flac');
  const response = await fetch(new URL('source', gateway), { signal, redirect: 'error' });
  if (!response.ok || !response.body) {
    if ([403, 404, 422].includes(response.status)) throw invalid('The original recording is no longer available.');
    throw new Error('The original recording could not be restored.');
  }
  let bytes = 0;
  const limit = new Transform({
    transform(chunk, _encoding, done) {
      bytes += chunk.length;
      if (bytes > maximumBytes) done(invalid('The recording exceeds 50 MB.', 413));
      else done(null, chunk);
    },
  });
  const body = /** @type {import('node:stream/web').ReadableStream<Uint8Array>} */ (/** @type {unknown} */ (response.body));
  await pipeline(Readable.fromWeb(body), limit, createWriteStream(source, { flags: 'wx', mode: 0o600 }), { signal });
  const duration = await normaliseAudio(source, target, signal);
  const { size } = await stat(target);
  if (!size || size > maximumBytes) throw invalid('The normalised recording exceeds the processing limit.', 413);
  /** @type {RequestInit & { duplex: 'half' }} */
  const upload = {
    method: 'POST', headers: { 'content-type': 'audio/flac', 'content-length': String(size), 'x-audio-duration': String(duration) },
    body: /** @type {BodyInit} */ (/** @type {unknown} */ (createReadStream(target))), duplex: 'half', signal, redirect: 'error',
  };
  const transcript = await fetch(new URL('transcribe', gateway), upload);
  if ([403, 404].includes(transcript.status)) throw invalid('Transcription is no longer available for this recording.');
  if (transcript.status === 422) {
    const detail = await transcript.json().catch(() => ({}));
    throw invalid(typeof detail.error === 'string' ? detail.error : 'The recording could not be transcribed.');
  }
  if (!transcript.ok) throw new Error('The transcription service is temporarily unavailable.');
  return { result: await transcript.json(), files: [] };
}
