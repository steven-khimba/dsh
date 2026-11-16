import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import sharp from 'sharp';

const execFileAsync = promisify(execFile);

/**
 * Deterministic vertical social video rendering. Captions and cards are
 * rasterised with sharp and composited with core filters, so user content never
 * reaches an ffmpeg expression and every process runs on argument arrays.
 */

export const videoWidth = 1080;
export const videoHeight = 1920;
export const videoFrameRate = 30;
export const transitionSeconds = 0.5;
export const transitionFrames = Math.round(transitionSeconds * videoFrameRate);
export const safeArea = Object.freeze({ left: 96, right: 180, top: 220, bottom: 360 });
export const captionFontSize = 56;
export const captionLineSpacing = 12;
export const targetIntegratedLufs = -16;
export const maximumTruePeakDbTp = -1;
export const maxMp4Bytes = 40 * 1024 * 1024;
export const maxCoverBytes = 1024 * 1024;
/** Conservative caption area inside platform UI overlays. */
export const captionMaxWidth = videoWidth - safeArea.left - safeArea.right;

/** @param {string} message @param {number} [status] */
function permanent(message, status = 422) { return Object.assign(new Error(message), { status, permanent: true }); }
/** @param {unknown} condition @param {string} message @returns {asserts condition} */
function assert(condition, message) { if (!condition) throw new Error(message); }

/**
 * Run a process with argument arrays only.
 * @param {string} executable @param {string[]} args @param {AbortSignal} signal @param {{timeoutMs?: number}} [options]
 * @returns {Promise<void>}
 */
export function runProcess(executable, args, signal, options = {}) {
  return new Promise((ok, fail) => {
    const child = spawn(executable, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let diagnostic = '';
    child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk.toString()).slice(-4000); });
    const abort = () => child.kill('SIGTERM');
    signal.addEventListener('abort', abort, { once: true });
    const timer = options.timeoutMs === undefined ? undefined : setTimeout(abort, options.timeoutMs);
    child.on('error', error => { if (timer) clearTimeout(timer); fail(error); });
    child.on('exit', code => {
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (signal.aborted) fail(Object.assign(new Error('Video rendering was cancelled'), { status: 499 }));
      else if (code === 0) ok(undefined);
      else fail(permanent(`Video rendering failed: ${diagnostic || `exit ${String(code)}`}`));
    });
  });
}

/**
 * @param {string[]} args @param {AbortSignal} signal @returns {Promise<Record<string, unknown>>}
 */
export async function ffprobeJson(args, signal) {
  const { stdout } = await execFileAsync('ffprobe', ['-v', 'error', '-of', 'json', ...args], { signal });
  return JSON.parse(stdout);
}

/**
 * Measure one caption line with the same rasteriser used for card artwork.
 * @param {string} line @param {number} fontSize
 * @returns {Promise<{width: number; height: number}>}
 */
async function measureLine(line, fontSize) {
  const escaped = line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const canvasWidth = captionMaxWidth + 80, canvasHeight = fontSize * 3;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${String(canvasWidth)}" height="${String(canvasHeight)}"><rect width="${String(canvasWidth)}" height="${String(canvasHeight)}" fill="white"/><text x="20" y="${String(fontSize)}" font-family="sans-serif" font-weight="700" font-size="${String(fontSize)}" fill="black">${escaped}</text></svg>`;
  const { data, info } = await sharp(Buffer.from(svg)).raw().toBuffer({ resolveWithObject: true });
  const channels = info.channels;
  let minX = canvasWidth, maxX = -1, minY = canvasHeight, maxY = -1;
  for (let y = 0; y < info.height; y += 1) {
    for (let x = 0; x < info.width; x += 1) {
      const offset = (y * info.width + x) * channels;
      if (data[offset] < 128 && data[offset + 1] < 128 && data[offset + 2] < 128) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return { width: 0, height: 0 }; // text that renders no ink cannot overflow
  // The text starts 20px from the left edge, so add that margin back.
  return { width: maxX - minX + 1 + 20, height: maxY - minY + 1 };
}

/**
 * Caption overflow is reported before rendering rather than silently shrunk.
 * @param {readonly string[]} lines @param {number} [fontSize]
 * @returns {Promise<boolean>}
 */
export async function captionFits(lines, fontSize = captionFontSize) {
  if (!lines.length || lines.length > 2) return false;
  for (const line of lines) {
    const measured = await measureLine(line, fontSize);
    if (measured.width > captionMaxWidth) return false;
  }
  return true;
}

/**
 * Render a caption as a full-frame transparent overlay PNG, burned in through
 * the core overlay filter.
 * @param {readonly string[]} lines
 * @returns {Promise<Buffer>}
 */
export async function renderCaptionOverlay(lines) {
/** @type {(value: unknown) => string} */
  const escape = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const padding = 18;
  const lineHeight = captionFontSize + captionLineSpacing;
  const measured = await Promise.all(lines.map(line => measureLine(line, captionFontSize)));
  const boxWidth = Math.max(...measured.map(item => item.width)) + 2 * padding;
  const boxHeight = lines.length * lineHeight - captionLineSpacing + 2 * padding;
  const centerX = safeArea.left + captionMaxWidth / 2;
  const boxTop = videoHeight - safeArea.bottom - 40 - boxHeight;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${String(videoWidth)}" height="${String(videoHeight)}">
    <rect x="${String(Math.round(centerX - boxWidth / 2))}" y="${String(Math.round(boxTop))}" width="${String(Math.round(boxWidth))}" height="${String(Math.round(boxHeight))}" rx="14" fill="black" fill-opacity="0.45"/>
    ${lines.map((line, index) => `<text x="${String(centerX)}" y="${String(Math.round(boxTop + padding + captionFontSize + index * lineHeight))}" text-anchor="middle" font-family="sans-serif" font-weight="700" font-size="${String(captionFontSize)}" fill="white">${escape(line)}</text>`).join('')}
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

/** @param {string} hexColour @returns {string} */
function normaliseHexColour(hexColour) {
  const value = String(hexColour ?? '').trim();
  return /^#[0-9a-fA-F]{6}$/.test(value) ? value : '#1F252B';
}

/**
 * @param {string} text @param {number} fontSize @param {number} maxWidth @returns {string[]}
 */
function wrapLines(text, fontSize, maxWidth) {
  const words = String(text ?? '').split(/\s+/).filter(Boolean);
  const lines = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length * fontSize * 0.62 > maxWidth && current) { lines.push(current); current = word; }
    else current = candidate;
  }
  if (current) lines.push(current);
  return lines.slice(0, 3);
}

/**
 * Render a branded title card (opening or end) as a 1080×1920 PNG.
 * @param {{kind: 'opening' | 'end', headline: string, subline: string, agencyName: string, contactLines: readonly string[], background: string, foreground: string, logoBuffer: Buffer | null}} card
 * @returns {Promise<Buffer>}
 */
export async function renderTitleCard(card) {
/** @type {(value: unknown) => string} */
  const escape = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const background = normaliseHexColour(card.background), foreground = normaliseHexColour(card.foreground);
  const maxTextWidth = videoWidth - safeArea.left - safeArea.right;
  const headlineLines = wrapLines(card.headline, 72, maxTextWidth);
  const sublineLines = wrapLines(card.subline, 44, maxTextWidth);
  const contactLines = card.contactLines.slice(0, 3);
/** @type {(lines: string[], fontSize: number, y: number) => string} */
  const text = (lines, fontSize, y) => lines
    .map((line, index) => `<text x="${String(safeArea.left)}" y="${String(y + index * (fontSize + 18))}" font-family="sans-serif" font-weight="700" font-size="${String(fontSize)}" fill="${foreground}">${escape(line)}</text>`)
    .join('');
  const logo = card.logoBuffer
    ? `<image x="${String(safeArea.left)}" y="${String(videoHeight - safeArea.bottom - 260)}" width="240" height="120" preserveAspectRatio="xMidYMid meet" href="data:image/png;base64,${card.logoBuffer.toString('base64')}"/>`
    : '';
  const body = card.kind === 'opening'
    ? text(headlineLines, 72, 640) + text(sublineLines, 44, 640 + headlineLines.length * 90 + 40)
    : `<text x="${String(safeArea.left)}" y="700" font-family="sans-serif" font-weight="700" font-size="64" fill="${foreground}">${escape(card.agencyName)}</text>`
      + text(sublineLines, 44, 800)
      + contactLines.map((line, index) => `<text x="${String(safeArea.left)}" y="${String(1060 + index * 64)}" font-family="sans-serif" font-size="40" fill="${foreground}">${escape(line)}</text>`).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${String(videoWidth)}" height="${String(videoHeight)}"><rect width="${String(videoWidth)}" height="${String(videoHeight)}" fill="${background}"/>${body}${logo}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

/**
 * Distribute a frame budget across scenes with transition overlap accounted for,
 * so the final timeline is exactly `durationSeconds` long.
 * @param {30 | 60} durationSeconds @param {number} sceneCount
 */
export function framePlan(durationSeconds, sceneCount) {
  assert(sceneCount >= 1, 'A video needs at least one scene');
  const totalFrames = durationSeconds * videoFrameRate;
  const cardFrames = durationSeconds === 30 ? 3 * videoFrameRate : 4 * videoFrameRate;
  const transitions = sceneCount + 1; // opening→first scene, between scenes, last scene→end card
  const sceneBudget = totalFrames - 2 * cardFrames + transitions * transitionFrames;
  assert(sceneBudget >= sceneCount, 'The video plan leaves no room for scenes');
  const base = Math.floor(sceneBudget / sceneCount);
  let remainder = sceneBudget - base * sceneCount;
  const sceneFrames = Array.from({ length: sceneCount }, () => {
    if (remainder > 0) { remainder -= 1; return base + 1; }
    return base;
  });
  return { totalFrames, cardFrames, sceneFrames };
}

/**
 * Build and run one deterministic render pass.
 * @param {{
 *   durationSeconds: 30 | 60,
 *   scenes: Array<{framing: 'fill' | 'fit', focus: {x: number, y: number}, caption: {lines: readonly string[]}, imagePath: string}>,
 *   openingCard: Buffer, endCard: Buffer,
 *   narration: null | {audioPath: string, startAtSeconds: number},
 *   music: null | {buffer: Buffer, offsetSeconds: number},
 *   brandBackground: string, outputPath: string, work: string, signal: AbortSignal, preset: string,
 * }} render
 * @returns {Promise<void>}
 */
export async function renderSocialVideo(render) {
  const plan = framePlan(render.durationSeconds, render.scenes.length);
  const work = render.work;
  const openingPath = resolve(work, 'card-opening.png'), endPath = resolve(work, 'card-end.png');
  await writeFile(openingPath, render.openingCard);
  await writeFile(endPath, render.endCard);

  /**
   * @typedef {{path: string, frames: number, kind: 'card' | 'photo', framing?: 'fill' | 'fit', focus?: {x: number, y: number}, caption?: {lines: readonly string[]}}} RenderSegment
   */
  /** @type {RenderSegment[]} */
  const segments = [
    { path: openingPath, frames: plan.cardFrames, kind: 'card' },
    ...render.scenes.map((scene, index) => /** @type {RenderSegment} */ ({ path: scene.imagePath, frames: plan.sceneFrames[index] ?? plan.cardFrames, kind: 'photo', framing: scene.framing, focus: scene.focus, caption: scene.caption })),
    { path: endPath, frames: plan.cardFrames, kind: 'card' },
  ];
  const inputs = [];
  const filters = [];
  const segmentLabels = [];
  const padColour = normaliseHexColour(render.brandBackground).replace('#', '0x');
  /** @type {string[]} */
  const captionInputPaths = [];
  for (const [index, segment] of segments.entries()) {
    inputs.push('-loop', '1', '-t', String(segment.frames / videoFrameRate), '-framerate', String(videoFrameRate), '-i', segment.path);
    const chain = [];
    if (segment.kind === 'card') {
      chain.push(`scale=${String(videoWidth)}:${String(videoHeight)}`);
    } else if (segment.framing === 'fill') {
      const focus = segment.focus ?? { x: 0.5, y: 0.5 };
      chain.push(`scale=${String(videoWidth)}:${String(videoHeight)}:force_original_aspect_ratio=increase`);
      chain.push(`crop=${String(videoWidth)}:${String(videoHeight)}:x='(in_w-${String(videoWidth)})*${focus.x.toFixed(4)}':y='(in_h-${String(videoHeight)})*${focus.y.toFixed(4)}'`);
    } else {
      chain.push(`scale=${String(videoWidth)}:${String(videoHeight)}:force_original_aspect_ratio=decrease`);
      chain.push(`pad=${String(videoWidth)}:${String(videoHeight)}:(ow-iw)/2:(oh-ih)/2:color=${padColour}`);
    }
    // Restrained deterministic zoom: linear 1.00 → 1.06 across the segment.
    chain.push(`zoompan=z='1+0.06*on/${String(segment.frames)}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${String(videoWidth)}x${String(videoHeight)}:fps=${String(videoFrameRate)}`);
    chain.push('setsar=1');
    let label = `seg${String(index)}`;
    filters.push(`[${String(index)}:v]${chain.join(',')}[${label}]`);
    if (segment.kind === 'photo' && segment.caption && segment.caption.lines.length) {
      const captionPath = resolve(work, `caption-${String(index)}.png`);
      await writeFile(captionPath, await renderCaptionOverlay(segment.caption.lines));
      const captionInput = segments.length + captionInputPaths.length;
      captionInputPaths.push(captionPath);
      filters.push(`[${label}][${String(captionInput)}:v]overlay=0:0:eof_action=repeat[${label}cap]`);
      label = `${label}cap`;
    }
    segmentLabels.push(label);
  }
  for (const captionPath of captionInputPaths) inputs.push('-i', captionPath);

  // Chain crossfades; each xfade shortens the timeline by one transition, so the
  // merged output is exactly totalFrames long (see framePlan).
  let current = segmentLabels[0] ?? 'seg0';
  let mergedDuration = (segments[0]?.frames ?? 0) / videoFrameRate;
  for (let index = 1; index < segmentLabels.length; index += 1) {
    const next = segmentLabels[index] ?? '';
    const offset = Math.max(0, mergedDuration - transitionSeconds);
    const out = `xfade${String(index)}`;
    filters.push(`[${current}][${next}]xfade=transition=fade:duration=${String(transitionSeconds)}:offset=${offset.toFixed(4)}[${out}]`);
    current = out;
    mergedDuration = offset + (segments[index]?.frames ?? 0) / videoFrameRate;
  }
  // zoompan emits full-range frames; convert to limited-range yuv420p for social platforms.
  // FFmpeg 5 can end an xfade chain one frame before its nominal timestamp even
  // when the frame budget is exact. Pad that single boundary frame, then trim
  // to the contractual frame count so every supported FFmpeg version emits the
  // same deterministic duration.
  filters.push(`[${current}]format=yuv420p,scale=out_range=limited,format=yuv420p,fps=${String(videoFrameRate)},tpad=stop_mode=clone:stop=1,trim=end_frame=${String(plan.totalFrames)},setpts=N/(${String(videoFrameRate)}*TB)[vout]`);

  const audioBaseIndex = segments.length + captionInputPaths.length;
  const args = ['-y', '-hide_banner', ...inputs];
  if (render.music) {
    const musicPath = resolve(work, 'music.mp3');
    await writeFile(musicPath, render.music.buffer);
    args.push('-i', musicPath);
    const excerptEnd = render.music.offsetSeconds + render.durationSeconds + 1;
    const trimChain = `[${String(audioBaseIndex)}:a]atrim=start=${render.music.offsetSeconds.toFixed(4)}:end=${excerptEnd.toFixed(4)},asetpts=N/SR/TB,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,atrim=duration=${String(render.durationSeconds)},afade=t=in:st=0:d=1,afade=t=out:st=${(render.durationSeconds - 1).toFixed(4)}:d=1[mdry]`;
    if (render.narration) {
      args.push('-i', render.narration.audioPath);
      const narrationIndex = audioBaseIndex + 1;
      const delayMs = Math.round(render.narration.startAtSeconds * 1000);
      filters.push(
        trimChain,
        `[${String(narrationIndex)}:a]aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,adelay=${String(delayMs)}|${String(delayMs)},apad[nd]`,
        '[nd]asplit=2[nd1][nd2]',
        '[mdry][nd1]sidechaincompress=threshold=0.02:ratio=8:attack=40:release=500[mducked]',
        `[mducked][nd2]amix=inputs=2:duration=first:normalize=0,loudnorm=I=${String(targetIntegratedLufs)}:TP=${String(maximumTruePeakDbTp)}:LRA=11,aresample=48000[a]`,
      );
    } else {
      filters.push(trimChain, `[mdry]loudnorm=I=${String(targetIntegratedLufs)}:TP=${String(maximumTruePeakDbTp)}:LRA=11,aresample=48000[a]`);
    }
  } else {
    // A silent AAC track keeps the export contract uniform for music-less test renders.
    filters.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${String(render.durationSeconds)}[a]`);
    args.push('-f', 'lavfi', '-t', String(render.durationSeconds), '-i', 'anullsrc=r=48000:cl=stereo');
  }
  args.push(
    '-filter_complex', filters.join(';'),
    '-map', '[vout]', '-map', '[a]',
    '-c:v', 'libx264', '-preset', render.preset, '-crf', '20', '-maxrate', '6M', '-bufsize', '12M',
    '-pix_fmt', 'yuv420p', '-color_range', 'tv', '-r', String(videoFrameRate), '-frames:v', String(plan.totalFrames),
    '-c:a', 'aac', '-b:a', '128k', '-ar', '48000',
    '-movflags', '+faststart',
    '-metadata', 'comment=DSH social video',
    render.outputPath,
  );
  await runProcess('ffmpeg', args, render.signal);
}

/**
 * Stage F validation: codecs, dimensions, frame rate, exact frame count and decode checks.
 * @param {{path: string, durationSeconds: 30 | 60, bytes: number, signal: AbortSignal}} output
 */
export async function validateRenderedVideo(output) {
  if (output.bytes <= 0 || output.bytes > maxMp4Bytes) throw permanent(`The rendered video exceeds the ${String(maxMp4Bytes / 1024 / 1024)} MiB output limit`);
  const info = await ffprobeJson(['-count_frames', '-show_streams', '-show_format', output.path], output.signal);
  const streams = Array.isArray(info.streams) ? info.streams : [];
  const video = streams.find(stream => stream.codec_type === 'video');
  const audio = streams.find(stream => stream.codec_type === 'audio');
  if (!video || !audio) throw permanent('The rendered video is missing a required stream');
  if (video.codec_name !== 'h264' || video.pix_fmt !== 'yuv420p') throw permanent('The rendered video does not use H.264 yuv420p');
  if (Number(video.width) !== videoWidth || Number(video.height) !== videoHeight) throw permanent('The rendered video has the wrong dimensions');
  const frameRate = String(video.avg_frame_rate ?? video.r_frame_rate ?? '').split('/');
  const rate = frameRate.length === 2 ? Number(frameRate[0]) / Number(frameRate[1]) : Number(frameRate[0]);
  if (!Number.isFinite(rate) || Math.abs(rate - videoFrameRate) > 0.1) throw permanent('The rendered video has the wrong frame rate');
  const frames = Number(video.nb_read_frames);
  const expectedFrames = output.durationSeconds * videoFrameRate;
  if (!Number.isInteger(frames) || Math.abs(frames - expectedFrames) > 1) throw permanent(`The rendered video must contain ${String(expectedFrames)} frames`);
  const format = /** @type {{ duration?: unknown }} */ (info.format ?? {});
  const duration = Number(format.duration ?? video.duration ?? 0);
  if (Math.abs(duration - output.durationSeconds) > 1 / videoFrameRate + 0.05) throw permanent('The rendered video duration is outside the one-frame tolerance');
  if (audio.codec_name !== 'aac' || Number(audio.sample_rate) !== 48000) throw permanent('The rendered video audio must be AAC 48 kHz');
  // Decode representative frames, including a transition and the end card.
  for (const position of [0.2, output.durationSeconds / 2, output.durationSeconds - 0.6]) {
    await runProcess('ffmpeg', ['-v', 'error', '-ss', String(Math.max(0, position)), '-i', output.path, '-frames:v', '1', '-f', 'null', '-'], output.signal);
  }
  return { frames, duration, bytes: output.bytes };
}

/**
 * Extract a cover frame and bound it to the cover size limit.
 * @param {{videoPath: string, outputPath: string, work: string, signal: AbortSignal}} cover
 * @returns {Promise<number>}
 */
export async function renderCover(cover) {
  const raw = resolve(cover.work, 'cover-raw.jpg');
  await runProcess('ffmpeg', ['-y', '-v', 'error', '-ss', '1', '-i', cover.videoPath, '-frames:v', '1', '-q:v', '3', raw], cover.signal);
  let quality = 88;
  let bytes = await sharp(raw).jpeg({ quality, mozjpeg: true }).toBuffer();
  while (bytes.length > maxCoverBytes && quality > 50) {
    quality -= 10;
    bytes = await sharp(raw).jpeg({ quality, mozjpeg: true }).toBuffer();
  }
  if (bytes.length > maxCoverBytes) throw permanent('The rendered cover exceeds the 1 MiB limit');
  await writeFile(cover.outputPath, bytes);
  return bytes.length;
}

/** @param {Buffer} bytes @returns {string} */
export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}
