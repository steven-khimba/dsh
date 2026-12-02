const TARGET_SAMPLE_RATE = 24_000;
const MIN_SPEECH_LEVEL = 0.014;
const NOISE_MULTIPLIER = 2.8;
const MAX_SPEECH_LEVEL = 0.05;
const SPEECH_START_MS = 120;
const SPEECH_START_GAP_MS = 80;
const MAX_SPEECH_CANDIDATE_MS = 400;
const END_OF_SPEECH_MS = 500;
const PRE_ROLL_MS = 120;

export interface LiveVoiceAudio {
  readonly playing: boolean;
  prepare(): void;
  start(): Promise<void>;
  startActivitySound(): void;
  stopActivitySound(): void;
  beginPlaybackSegment(playbackSegment?: string): void;
  play(bytes: ArrayBuffer): void;
  stopPlayback(): LiveVoicePlaybackPosition;
  release(): void;
}

export interface LiveVoicePlaybackPosition {
  playedMs: number;
  playbackSegment?: string;
}

export interface LiveVoiceAudioCallbacks {
  audio(bytes: ArrayBuffer): void;
  speechStarted(): void;
  speechEnded(): void;
  interrupted(): void;
}

interface ScheduledPlaybackSegment {
  token?: string;
  startedAt?: number;
  scheduledUntil: number;
}

const ACTIVITY_SOUND_SECONDS = 6;
const ACTIVITY_SOUND_LEVEL = 0.026;
const ACTIVITY_FADE_SECONDS = 0.08;

function activitySoundBuffer(context: AudioContext): AudioBuffer {
  const sampleRate = context.sampleRate;
  const frames = Math.round(sampleRate * ACTIVITY_SOUND_SECONDS);
  const buffer = context.createBuffer(1, frames, sampleRate);
  const output = buffer.getChannelData(0);
  const notes = [261.63, 329.63, 392, 440, 392, 329.63];
  const noteFrames = frames / notes.length;
  for (let index = 0; index < frames; index += 1) {
    const notePosition = index / noteFrames;
    const noteIndex = Math.min(notes.length - 1, Math.floor(notePosition));
    const phase = notePosition - noteIndex;
    const envelope = Math.sin(Math.PI / 2 * Math.min(1, phase / 0.18))
      * Math.sin(Math.PI / 2 * Math.min(1, (1 - phase) / 0.3));
    const seconds = index / sampleRate;
    const frequency = notes[noteIndex]!;
    const bell = Math.sin(2 * Math.PI * frequency * seconds)
      + 0.28 * Math.sin(2 * Math.PI * frequency * 2 * seconds);
    const pad = Math.sin(2 * Math.PI * 130.81 * seconds) * 0.18;
    const loopEnvelope = Math.min(1, index / (sampleRate * 0.08), (frames - index - 1) / (sampleRate * 0.08));
    output[index] = (bell * envelope + pad) * loopEnvelope * ACTIVITY_SOUND_LEVEL;
  }
  return buffer;
}

/** Resolve native workspace routes through the document base (including local /workspace/). */
export function liveVoiceBrowserUrl(path: string, base?: string): string {
  const documentBase = typeof document === 'undefined' ? 'http://localhost/' : document.baseURI;
  return new URL(path.replace(/^\//u, ''), base ?? documentBase).href;
}

/** Convert Web Audio float samples into the provider's PCM16 LE 24 kHz format. */
export function resamplePcm16(input: Float32Array, sourceRate: number): ArrayBuffer {
  if (!Number.isFinite(sourceRate) || sourceRate <= 0 || input.length === 0) return new ArrayBuffer(0);
  const length = Math.max(1, Math.round(input.length * TARGET_SAMPLE_RATE / sourceRate));
  const output = new ArrayBuffer(length * 2);
  const view = new DataView(output);
  const scale = sourceRate / TARGET_SAMPLE_RATE;
  for (let index = 0; index < length; index += 1) {
    const position = index * scale;
    const before = Math.min(input.length - 1, Math.floor(position));
    const after = Math.min(input.length - 1, before + 1);
    const mix = position - before;
    const sample = Math.max(-1, Math.min(1, (input[before] ?? 0) * (1 - mix) + (input[after] ?? 0) * mix));
    view.setInt16(index * 2, sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff), true);
  }
  return output;
}

function rootMeanSquare(input: Float32Array): number {
  if (input.length === 0) return 0;
  let total = 0;
  for (const sample of input) total += sample * sample;
  return Math.sqrt(total / input.length);
}

function stopTracks(stream: MediaStream | undefined): void {
  for (const track of stream?.getTracks() ?? []) track.stop();
}

/** One browser-memory microphone and player. No audio is recorded or retained. */
export function createLiveVoiceAudio(callbacks: LiveVoiceAudioCallbacks): LiveVoiceAudio {
  let context: AudioContext | undefined;
  let playbackReady: Promise<boolean> | undefined;
  let stream: MediaStream | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let processor: AudioWorkletNode | undefined;
  let speech = false;
  let noiseFloor = 0.004;
  let candidateSpeechMs = 0;
  let candidateGapMs = 0;
  let candidateWindowMs = 0;
  let trailingSilenceMs = 0;
  let candidateSamples: Float32Array[] = [];
  let released = false;
  let nextPlaybackAt = 0;
  let activePlaybackSegment: ScheduledPlaybackSegment | undefined;
  let playbackSegments: ScheduledPlaybackSegment[] = [];
  let pendingSamples = new Float32Array(0);
  let pendingLength = 0;
  let preRollSamples = new Float32Array(0);
  let preRollLength = 0;
  let activityRequested = false;
  let activitySource: AudioBufferSourceNode | undefined;
  let activityGain: GainNode | undefined;
  let cachedActivitySound: AudioBuffer | undefined;
  const playback = new Set<AudioBufferSourceNode>();

  const beginActivitySound = (): void => {
    if (!activityRequested || activitySource || released || !context || playback.size > 0) return;
    const node = context.createBufferSource();
    const gain = context.createGain();
    cachedActivitySound ??= activitySoundBuffer(context);
    node.buffer = cachedActivitySound;
    node.loop = true;
    gain.gain.setValueAtTime(0, context.currentTime);
    gain.gain.linearRampToValueAtTime(1, context.currentTime + ACTIVITY_FADE_SECONDS);
    node.connect(gain);
    gain.connect(context.destination);
    activitySource = node;
    activityGain = gain;
    node.start();
  };

  const stopActivitySound = (): void => {
    activityRequested = false;
    const node = activitySource;
    const gain = activityGain;
    activitySource = undefined;
    activityGain = undefined;
    if (!node || !context) return;
    const stopAt = context.currentTime + ACTIVITY_FADE_SECONDS;
    gain?.gain.cancelScheduledValues(context.currentTime);
    gain?.gain.setValueAtTime(gain.gain.value, context.currentTime);
    gain?.gain.linearRampToValueAtTime(0, stopAt);
    try { node.stop(stopAt); } catch { /* The sound may already have ended. */ }
  };

  const stopPlayback = (): LiveVoicePlaybackPosition => {
    const now = context?.currentTime ?? 0;
    const interrupted = playbackSegments
      .filter(segment => segment.startedAt !== undefined && segment.scheduledUntil > now)
      .sort((left, right) => left.startedAt! - right.startedAt!)[0];
    const playedMs = interrupted?.startedAt === undefined ? 0
      : Math.round(Math.max(0, Math.min(now, interrupted.scheduledUntil) - interrupted.startedAt) * 1_000);
    nextPlaybackAt = 0;
    activePlaybackSegment = undefined;
    playbackSegments = [];
    for (const node of playback) {
      try { node.stop(); } catch { /* The node may already have ended. */ }
    }
    playback.clear();
    return { playedMs, ...(interrupted?.token ? { playbackSegment: interrupted.token } : {}) };
  };

  const release = (): void => {
    if (released) return;
    released = true;
    speech = false;
    candidateSpeechMs = 0;
    candidateGapMs = 0;
    candidateWindowMs = 0;
    trailingSilenceMs = 0;
    candidateSamples = [];
    pendingSamples = new Float32Array(0);
    pendingLength = 0;
    preRollSamples = new Float32Array(0);
    preRollLength = 0;
    stopActivitySound();
    stopPlayback();
    processor?.disconnect();
    source?.disconnect();
    processor = undefined;
    source = undefined;
    stopTracks(stream);
    stream = undefined;
    const activeContext = context;
    context = undefined;
    playbackReady = undefined;
    cachedActivitySound = undefined;
    if (activeContext) void activeContext.close().catch(() => undefined);
  };

  // WebKit may require a user gesture to unlock playback. Only the audio
  // context is opened on click; microphone capture waits for server admission.
  const prepare = () => {
    if (released) throw new Error('The live voice audio session has ended.');
    if (context) return context;
    const Audio = window.AudioContext;
    if (typeof Audio !== 'function') throw new Error('Live voice is unavailable in this browser.');
    context = new Audio({ latencyHint: 'interactive' });
    playbackReady = context.resume().then(() => true, () => false);
    return context;
  };

  return {
    get playing() { return playback.size > 0; },
    prepare() { prepare(); },
    async start() {
      const mediaDevices = navigator.mediaDevices;
      if (!mediaDevices?.getUserMedia) {
        throw new Error('Live voice is unavailable in this browser.');
      }
      const activeContext = prepare();
      if (!await playbackReady || released) throw new Error('The live voice audio session could not start.');
      const acquired = await mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
      if (released) {
        stopTracks(acquired);
        throw new Error('The live voice audio session has ended.');
      }
      stream = acquired;
      source = activeContext.createMediaStreamSource(acquired);
      await activeContext.audioWorklet.addModule(liveVoiceBrowserUrl('api/voice/live-worklet.js'));
      if (released) throw new Error('The live voice audio session has ended.');
      processor = new AudioWorkletNode(activeContext, 'dsh-live-voice-capture', {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1,
      });
      const chunkLength = Math.max(1, Math.round(activeContext.sampleRate / 25));
      const preRollLimit = Math.max(1, Math.round(activeContext.sampleRate * PRE_ROLL_MS / 1_000));
      pendingSamples = new Float32Array(chunkLength);
      preRollSamples = new Float32Array(preRollLimit);
      const emit = (samples: Float32Array) => {
        let sourceOffset = 0;
        while (sourceOffset < samples.length) {
          const copied = Math.min(samples.length - sourceOffset, pendingSamples.length - pendingLength);
          pendingSamples.set(samples.subarray(sourceOffset, sourceOffset + copied), pendingLength);
          pendingLength += copied;
          sourceOffset += copied;
          if (pendingLength === pendingSamples.length) {
            callbacks.audio(resamplePcm16(pendingSamples, activeContext.sampleRate));
            pendingLength = 0;
          }
        }
      };
      const retainPreRoll = (samples: Float32Array) => {
        if (samples.length >= preRollSamples.length) {
          preRollSamples.set(samples.subarray(samples.length - preRollSamples.length));
          preRollLength = preRollSamples.length;
          return;
        }
        const overflow = Math.max(0, preRollLength + samples.length - preRollSamples.length);
        if (overflow > 0) {
          preRollSamples.copyWithin(0, overflow, preRollLength);
          preRollLength -= overflow;
        }
        preRollSamples.set(samples, preRollLength);
        preRollLength += samples.length;
      };
      const resetCandidate = () => {
        candidateSpeechMs = 0;
        candidateGapMs = 0;
        candidateWindowMs = 0;
        candidateSamples = [];
      };
      processor.port.onmessage = event => {
        if (released || !context) return;
        const samples = event.data instanceof Float32Array ? event.data
          : event.data instanceof ArrayBuffer ? new Float32Array(event.data) : undefined;
        if (!samples) return;
        const level = rootMeanSquare(samples);
        const threshold = Math.min(MAX_SPEECH_LEVEL, Math.max(MIN_SPEECH_LEVEL, noiseFloor * NOISE_MULTIPLIER));
        const audible = level >= threshold;
        const durationMs = samples.length / activeContext.sampleRate * 1_000;
        if (speech) {
          emit(samples);
          trailingSilenceMs = audible ? 0 : trailingSilenceMs + durationMs;
          if (trailingSilenceMs >= END_OF_SPEECH_MS) {
            speech = false;
            trailingSilenceMs = 0;
            if (pendingLength > 0) callbacks.audio(resamplePcm16(pendingSamples.subarray(0, pendingLength), context.sampleRate));
            pendingLength = 0;
            preRollLength = 0;
            callbacks.speechEnded();
          }
          return;
        }
        if (candidateSamples.length > 0 || audible) {
          candidateSamples.push(samples.slice());
          candidateWindowMs += durationMs;
          if (audible) {
            candidateSpeechMs += durationMs;
            candidateGapMs = 0;
          } else {
            candidateSpeechMs = Math.max(0, candidateSpeechMs - durationMs);
            candidateGapMs += durationMs;
          }
          if (candidateSpeechMs >= SPEECH_START_MS) {
            speech = true;
            trailingSilenceMs = 0;
            callbacks.speechStarted();
            if (preRollLength > 0) emit(preRollSamples.subarray(0, preRollLength));
            preRollLength = 0;
            for (const candidate of candidateSamples) emit(candidate);
            resetCandidate();
          } else if (candidateGapMs >= SPEECH_START_GAP_MS || candidateWindowMs >= MAX_SPEECH_CANDIDATE_MS) {
            resetCandidate();
            preRollLength = 0;
            retainPreRoll(samples);
          }
          return;
        }
        retainPreRoll(samples);
        const adjustment = level < noiseFloor ? 0.08 : 0.015;
        noiseFloor += (Math.min(level, MIN_SPEECH_LEVEL) - noiseFloor) * adjustment;
      };
      source.connect(processor);
      processor.connect(activeContext.destination);
      for (const track of acquired.getAudioTracks()) track.addEventListener('ended', () => {
        if (released) return;
        callbacks.interrupted();
        release();
      }, { once: true });
    },
    startActivitySound() {
      if (speech) return;
      activityRequested = true;
      beginActivitySound();
    },
    stopActivitySound,
    beginPlaybackSegment(playbackSegment) {
      const now = context?.currentTime ?? 0;
      playbackSegments = playbackSegments.filter(segment => segment.scheduledUntil > now);
      activePlaybackSegment = { ...(playbackSegment ? { token: playbackSegment } : {}), scheduledUntil: now };
    },
    play(bytes) {
      if (released || !context || bytes.byteLength < 2) return;
      const sampleCount = Math.floor(bytes.byteLength / 2);
      const samples = new DataView(bytes, 0, sampleCount * 2);
      const buffer = context.createBuffer(1, sampleCount, TARGET_SAMPLE_RATE);
      const channel = buffer.getChannelData(0);
      for (let index = 0; index < sampleCount; index += 1) channel[index] = samples.getInt16(index * 2, true) / 0x8000;
      const node = context.createBufferSource();
      node.buffer = buffer;
      node.connect(context.destination);
      playback.add(node);
      node.addEventListener('ended', () => {
        playback.delete(node);
        if (playback.size === 0) beginActivitySound();
      }, { once: true });
      const startAt = Math.max(context.currentTime + 0.015, nextPlaybackAt);
      nextPlaybackAt = startAt + buffer.duration;
      if (activePlaybackSegment) {
        if (activePlaybackSegment.startedAt === undefined) {
          activePlaybackSegment.startedAt = startAt;
          playbackSegments.push(activePlaybackSegment);
        }
        activePlaybackSegment.scheduledUntil = nextPlaybackAt;
      }
      node.start(startAt);
    },
    stopPlayback,
    release,
  };
}
