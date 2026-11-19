/** Browser-only microphone capture for a composer draft. */

export type ComposerVoiceRecordingErrorCode =
  | 'unavailable'
  | 'permission-denied'
  | 'cancelled'
  | 'not-recording'
  | 'empty'
  | 'too-large'
  | 'interrupted';

const ERROR_MESSAGES: Readonly<Record<ComposerVoiceRecordingErrorCode, string>> = {
  unavailable: 'Voice recording is unavailable in this browser.',
  'permission-denied': 'Microphone access was not allowed. Check the browser and device permissions.',
  cancelled: 'Voice recording was cancelled.',
  'not-recording': 'There is no voice recording to stop.',
  empty: 'No audio was captured. Try recording again.',
  'too-large': 'The voice recording is too large. Record a shorter note.',
  interrupted: 'The voice recording was interrupted. Try recording again.',
};

export const COMPOSER_VOICE_MAX_DURATION_MS = 5 * 60 * 1_000;
export const COMPOSER_VOICE_MAX_BYTES = 25 * 1024 * 1024;

const STOP_EVENT_TIMEOUT_MS = 1_500;
const AUDIO_MIME_TYPES = [
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4',
  'audio/webm;codecs=opus',
  'audio/webm',
] as const;

/** Stable, user-presentable capture failure returned by start() and result. */
export class ComposerVoiceRecordingError extends Error {
  constructor(readonly code: ComposerVoiceRecordingErrorCode, options?: ErrorOptions) {
    super(ERROR_MESSAGES[code], options);
    this.name = 'ComposerVoiceRecordingError';
  }
}

export interface ComposerVoiceRecording {
  /** Settles after explicit stop, automatic duration stop, failure, or cancellation. */
  readonly result: Promise<File>;
  /** Acquire the microphone and begin recording. Call directly from the user's click. */
  start(signal?: AbortSignal): Promise<void>;
  /** Finish capture and return the same promise exposed by result. */
  stop(): Promise<File>;
  /** Discard all buffered audio and release the microphone. */
  cancel(): void;
}

function captureError(code: ComposerVoiceRecordingErrorCode, cause?: unknown): ComposerVoiceRecordingError {
  return new ComposerVoiceRecordingError(code, cause === undefined ? undefined : { cause });
}

function mapStartError(error: unknown): ComposerVoiceRecordingError {
  if (error instanceof ComposerVoiceRecordingError) return error;
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
      return captureError('permission-denied', error);
    }
    if (error.name === 'NotFoundError' || error.name === 'NotReadableError' || error.name === 'OverconstrainedError') {
      return captureError('unavailable', error);
    }
  }
  return captureError('unavailable', error);
}

function stopTracks(stream: MediaStream | undefined): void {
  for (const track of stream?.getTracks() ?? []) track.stop();
}

function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted ?? false;
}

function createRecorder(Recorder: typeof MediaRecorder, stream: MediaStream): MediaRecorder {
  let lastFailure: unknown;
  if (typeof Recorder.isTypeSupported === 'function') {
    for (const mimeType of AUDIO_MIME_TYPES) {
      if (!Recorder.isTypeSupported(mimeType)) continue;
      try {
        return new Recorder(stream, { mimeType });
      } catch (error) {
        lastFailure = error;
      }
    }
  }
  try {
    return new Recorder(stream);
  } catch (error) {
    throw lastFailure ?? error;
  }
}

function fileExtension(mediaType: string): string {
  const base = mediaType.split(';', 1)[0]?.trim().toLowerCase();
  if (base === 'audio/mp4' || base === 'audio/x-m4a') return 'm4a';
  if (base === 'audio/mpeg') return 'mp3';
  if (base === 'audio/ogg') return 'ogg';
  if (base === 'audio/wav' || base === 'audio/x-wav') return 'wav';
  return 'webm';
}

/** Create one private, in-memory recording with no upload or persistence side effects. */
export function createComposerVoiceRecording(): ComposerVoiceRecording {
  type State = 'idle' | 'requesting' | 'recording' | 'stopping' | 'settled';
  let state: State = 'idle';
  let stream: MediaStream | undefined;
  let recorder: MediaRecorder | undefined;
  let chunks: Blob[] = [];
  let bytes = 0;
  let failure: ComposerVoiceRecordingError | undefined;
  let settled = false;
  let durationTimer: ReturnType<typeof setTimeout> | undefined;
  let stopFallback: ReturnType<typeof setTimeout> | undefined;
  let abortSignal: AbortSignal | undefined;
  let abortListener: (() => void) | undefined;
  let resolveResult: (file: File) => void = () => undefined;
  let rejectResult: (error: ComposerVoiceRecordingError) => void = () => undefined;
  const result = new Promise<File>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  // A device can fail before the UI awaits result. Keep that rejection
  // observable through result without creating an unhandled rejection.
  result.catch(() => undefined);

  const clearTimers = (): void => {
    if (durationTimer !== undefined) clearTimeout(durationTimer);
    if (stopFallback !== undefined) clearTimeout(stopFallback);
    durationTimer = undefined;
    stopFallback = undefined;
  };
  const cleanup = (): void => {
    clearTimers();
    stopTracks(stream);
    stream = undefined;
    if (abortSignal !== undefined && abortListener !== undefined) {
      abortSignal.removeEventListener('abort', abortListener);
    }
    abortSignal = undefined;
    abortListener = undefined;
  };
  const reject = (error: ComposerVoiceRecordingError): void => {
    if (settled) return;
    settled = true;
    state = 'settled';
    failure = error;
    chunks = [];
    bytes = 0;
    cleanup();
    rejectResult(error);
  };
  const finish = (): void => {
    if (settled) return;
    cleanup();
    if (failure !== undefined) {
      reject(failure);
      return;
    }
    if (bytes === 0) {
      reject(captureError('empty'));
      return;
    }
    const mediaType = recorder?.mimeType || chunks.find(chunk => chunk.type !== '')?.type || 'audio/webm';
    const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-');
    const file = new File(chunks, `Voice note ${stamp}.${fileExtension(mediaType)}`, { type: mediaType });
    chunks = [];
    bytes = 0;
    settled = true;
    state = 'settled';
    resolveResult(file);
  };
  const requestStop = (): void => {
    if (settled || state === 'stopping') return;
    if (state !== 'recording') {
      reject(captureError('not-recording'));
      return;
    }
    state = 'stopping';
    if (durationTimer !== undefined) clearTimeout(durationTimer);
    durationTimer = undefined;
    try {
      if (recorder !== undefined && recorder.state !== 'inactive') recorder.stop();
    } catch (error) {
      failure ??= captureError('interrupted', error);
    }
    stopTracks(stream);
    stream = undefined;
    // Some WebKit error and interruption paths omit the terminal stop event.
    if (!settled) stopFallback = setTimeout(finish, STOP_EVENT_TIMEOUT_MS);
  };
  const cancel = (): void => {
    if (settled) return;
    const error = captureError('cancelled', abortSignal?.reason);
    failure = error;
    try {
      if (recorder !== undefined && recorder.state !== 'inactive') recorder.stop();
    } catch { /* Track cleanup below is the privacy boundary. */ }
    reject(error);
  };

  return {
    result,
    async start(signal?: AbortSignal): Promise<void> {
      if (state !== 'idle') {
        const error = captureError('not-recording');
        reject(error);
        throw error;
      }
      if (signalAborted(signal)) {
        abortSignal = signal;
        const error = captureError('cancelled', signal?.reason);
        reject(error);
        throw error;
      }
      const Recorder = globalThis.MediaRecorder;
      const mediaDevices = globalThis.navigator?.mediaDevices;
      if (typeof Recorder !== 'function' || mediaDevices?.getUserMedia === undefined) {
        const error = captureError('unavailable');
        reject(error);
        throw error;
      }
      state = 'requesting';
      abortSignal = signal;
      if (signal !== undefined) {
        abortListener = cancel;
        signal.addEventListener('abort', abortListener, { once: true });
      }
      let acquired: MediaStream | undefined;
      try {
        acquired = await mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true },
          video: false,
        });
        if (settled || signalAborted(signal)) {
          stopTracks(acquired);
          acquired = undefined;
          throw failure ?? captureError('cancelled', signal?.reason);
        }
        stream = acquired;
        recorder = createRecorder(Recorder, acquired);
        recorder.addEventListener('dataavailable', (event: BlobEvent) => {
          if (settled || event.data.size === 0) return;
          chunks.push(event.data);
          bytes += event.data.size;
          if (bytes > COMPOSER_VOICE_MAX_BYTES) {
            failure ??= captureError('too-large');
            requestStop();
          }
        });
        recorder.addEventListener('stop', finish, { once: true });
        recorder.addEventListener('error', (event) => {
          failure ??= captureError('interrupted', event);
          requestStop();
        }, { once: true });
        for (const track of acquired.getAudioTracks()) {
          track.addEventListener('ended', () => {
            if (state !== 'recording') return;
            failure ??= captureError('interrupted');
            requestStop();
          }, { once: true });
        }
        recorder.start(1_000);
        state = 'recording';
        durationTimer = setTimeout(requestStop, COMPOSER_VOICE_MAX_DURATION_MS);
      } catch (cause) {
        const error = settled ? (failure ?? captureError('cancelled', cause)) : mapStartError(cause);
        reject(error);
        throw error;
      }
    },
    stop(): Promise<File> {
      requestStop();
      return result;
    },
    cancel,
  };
}
