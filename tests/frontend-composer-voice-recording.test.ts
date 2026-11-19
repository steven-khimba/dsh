import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  COMPOSER_VOICE_MAX_BYTES,
  COMPOSER_VOICE_MAX_DURATION_MS,
  ComposerVoiceRecordingError,
  createComposerVoiceRecording,
} from '../packages/hosted-office/src/client/composer-voice-recording.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function dataEvent(data: Blob): Event {
  const event = new Event('dataavailable');
  Object.defineProperty(event, 'data', { value: data });
  return event;
}

function mediaStream() {
  const track = new EventTarget() as MediaStreamTrack;
  Object.assign(track, { stop: vi.fn() });
  const stream = {
    getTracks: () => [track],
    getAudioTracks: () => [track],
  } as unknown as MediaStream;
  return { stream, track };
}

function installRecorder(options: {
  readonly supported?: readonly string[];
  readonly finalData?: string;
  readonly omitStopEvent?: boolean;
  readonly failStart?: boolean;
} = {}) {
  const recorders: TestRecorder[] = [];
  class TestRecorder extends EventTarget {
    static isTypeSupported(type: string): boolean {
      return (options.supported ?? ['audio/webm;codecs=opus']).includes(type);
    }

    state: RecordingState = 'inactive';
    readonly mimeType: string;
    readonly start = vi.fn((timeslice?: number) => {
      void timeslice;
      if (options.failStart) throw new DOMException('Start failed', 'NotSupportedError');
      this.state = 'recording';
    });
    readonly stop = vi.fn(() => {
      if (this.state === 'inactive') throw new DOMException('Inactive', 'InvalidStateError');
      this.state = 'inactive';
      queueMicrotask(() => {
        const finalData = options.finalData ?? 'voice note';
        if (finalData !== '') this.dispatchEvent(dataEvent(new Blob([finalData], { type: this.mimeType })));
        if (!options.omitStopEvent) this.dispatchEvent(new Event('stop'));
      });
    });

    constructor(_stream: MediaStream, recorderOptions?: MediaRecorderOptions) {
      super();
      this.mimeType = recorderOptions?.mimeType ?? 'audio/webm';
      recorders.push(this);
    }

    emit(data: string): void {
      this.dispatchEvent(dataEvent(new Blob([data], { type: this.mimeType })));
    }
  }
  vi.stubGlobal('MediaRecorder', TestRecorder);
  return { recorder: () => recorders.at(-1) };
}

describe('composer voice recording', () => {
  it('captures audio only, selects WebM when supported, and returns one attachable private File', async () => {
    const { stream, track } = mediaStream();
    const getUserMedia = vi.fn(async () => stream);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    const installed = installRecorder({ supported: ['audio/webm;codecs=opus'] });
    const recording = createComposerVoiceRecording();

    await recording.start();
    const first = recording.stop();
    const second = recording.stop();
    const file = await first;

    expect(second).toBe(first);
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: { echoCancellation: true, noiseSuppression: true },
      video: false,
    });
    expect(installed.recorder()?.mimeType).toBe('audio/webm;codecs=opus');
    expect(file).toBeInstanceOf(File);
    expect(file.name).toMatch(/^Voice note \d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.webm$/u);
    expect(file.type).toBe('audio/webm;codecs=opus');
    expect(await file.text()).toBe('voice note');
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it('uses an iPhone-compatible MP4 attachment and m4a filename when that is the supported format', async () => {
    const { stream } = mediaStream();
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => stream } });
    installRecorder({ supported: ['audio/mp4'] });
    const recording = createComposerVoiceRecording();

    await recording.start();
    const file = await recording.stop();

    expect(file.type).toBe('audio/mp4');
    expect(file.name).toMatch(/\.m4a$/u);
  });

  it('does not request permission when the operation was already aborted', async () => {
    const getUserMedia = vi.fn();
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    installRecorder();
    const controller = new AbortController();
    controller.abort('left composer');
    const recording = createComposerVoiceRecording();

    await expect(recording.start(controller.signal)).rejects.toMatchObject({ code: 'cancelled' });
    expect(getUserMedia).not.toHaveBeenCalled();
    await expect(recording.result).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('releases a late permission grant after cancellation and retains no recording', async () => {
    const { stream, track } = mediaStream();
    let grantPermission: (stream: MediaStream) => void = () => undefined;
    const permission = new Promise<MediaStream>(resolve => { grantPermission = resolve; });
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => permission } });
    installRecorder();
    const controller = new AbortController();
    const recording = createComposerVoiceRecording();
    const started = recording.start(controller.signal);

    controller.abort();
    grantPermission(stream);

    await expect(started).rejects.toMatchObject({ code: 'cancelled' });
    expect(track.stop).toHaveBeenCalledOnce();
    await expect(recording.stop()).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('discards bytes and releases the microphone when the user cancels', async () => {
    const { stream, track } = mediaStream();
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => stream } });
    const installed = installRecorder();
    const recording = createComposerVoiceRecording();
    await recording.start();
    installed.recorder()?.emit('private audio');

    recording.cancel();

    expect(track.stop).toHaveBeenCalledOnce();
    await expect(recording.stop()).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('rejects rather than attaching a recording that crosses the byte limit', async () => {
    const { stream, track } = mediaStream();
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => stream } });
    const installed = installRecorder({ finalData: '' });
    const recording = createComposerVoiceRecording();
    await recording.start();

    installed.recorder()?.dispatchEvent(dataEvent({
      size: COMPOSER_VOICE_MAX_BYTES + 1,
      type: 'audio/webm',
    } as Blob));

    await expect(recording.stop()).rejects.toMatchObject({ code: 'too-large' });
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it('automatically finishes at the duration limit and leaves the result available to explicit attach', async () => {
    vi.useFakeTimers();
    const { stream, track } = mediaStream();
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => stream } });
    installRecorder();
    const recording = createComposerVoiceRecording();
    await recording.start();
    const result = recording.result;

    await vi.advanceTimersByTimeAsync(COMPOSER_VOICE_MAX_DURATION_MS);
    const file = await result;

    expect(await file.text()).toBe('voice note');
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it('maps microphone denial to a stable presentable error', async () => {
    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia: async () => { throw new DOMException('Denied', 'NotAllowedError'); } },
    });
    installRecorder();
    const recording = createComposerVoiceRecording();

    const started = recording.start();
    await expect(started).rejects.toBeInstanceOf(ComposerVoiceRecordingError);
    await expect(started).rejects.toMatchObject({
      code: 'permission-denied',
      message: 'Microphone access was not allowed. Check the browser and device permissions.',
    });
    await expect(recording.result).rejects.toMatchObject({ code: 'permission-denied' });
  });

  it('rejects result and releases the microphone when MediaRecorder cannot start', async () => {
    const { stream, track } = mediaStream();
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => stream } });
    installRecorder({ failStart: true });
    const recording = createComposerVoiceRecording();

    await expect(recording.start()).rejects.toMatchObject({ code: 'unavailable' });
    await expect(recording.result).rejects.toMatchObject({ code: 'unavailable' });
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it('settles a normal stop when WebKit omits the stop event', async () => {
    vi.useFakeTimers();
    const { stream, track } = mediaStream();
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => stream } });
    installRecorder({ omitStopEvent: true });
    const recording = createComposerVoiceRecording();
    await recording.start();

    const result = recording.stop();
    await vi.advanceTimersByTimeAsync(1_500);

    await expect(result).resolves.toMatchObject({ type: 'audio/webm;codecs=opus' });
    expect(track.stop).toHaveBeenCalledOnce();
  });
});
