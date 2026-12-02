import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLiveVoiceAudio, liveVoiceBrowserUrl, resamplePcm16 } from '../packages/hosted-office/src/client/live-voice-audio.js';
import { parseLiveVoiceServerEvent } from '../packages/hosted-office/src/client/live-voice.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('live voice protocol', () => {
  it('keeps only allowlisted workflow handoffs and derives their trusted labels', () => {
    expect(parseLiveVoiceServerEvent({
      type: 'reply',
      text: 'I found the property.',
      handoffs: [
        { label: 'Untrusted label', destination: '#properties' },
        { label: 'Leave Reagent', destination: 'https://example.test' },
      ],
    })).toEqual({
      type: 'reply',
      text: 'I found the property.',
      handoffs: [{ label: 'Open Properties', destination: '#properties' }],
    });
  });

  it('accepts the playback timing capability only as a boolean', () => {
    expect(parseLiveVoiceServerEvent({ type: 'ready', playbackTiming: true, playbackSegment: 'voice-segment-1' }))
      .toEqual({ type: 'ready', playbackTiming: true, playbackSegment: 'voice-segment-1' });
    expect(parseLiveVoiceServerEvent({ type: 'ready', playbackTiming: 'yes' }))
      .toEqual({ type: 'ready' });
    expect(parseLiveVoiceServerEvent({ type: 'speaking', playbackSegment: '' })).toBeUndefined();
  });

  it('accepts only boolean workspace activity sound controls', () => {
    expect(parseLiveVoiceServerEvent({
      type: 'working', workspacePending: true, activitySound: true,
    })).toEqual({ type: 'working', workspacePending: true, activitySound: true });
    expect(parseLiveVoiceServerEvent({
      type: 'working', workspacePending: 'yes', activitySound: 'yes',
    })).toEqual({ type: 'working' });
  });

  it('accepts a bounded task draft only on the canonical chat handoff', () => {
    expect(parseLiveVoiceServerEvent({
      type: 'reply',
      handoffs: [{ destination: '#today', taskPrompt: 'Draft the valuation follow-up.' }],
    })?.handoffs).toEqual([{
      label: 'Review task in chat', destination: '#today', taskPrompt: 'Draft the valuation follow-up.',
    }]);
    expect(parseLiveVoiceServerEvent({
      type: 'reply',
      handoffs: [{ destination: '#email', taskPrompt: 'Send it.' }],
    })?.handoffs).toEqual([]);
  });

  it('rejects unknown event types and oversized text', () => {
    expect(parseLiveVoiceServerEvent({ type: 'tool', text: 'run this' })).toBeUndefined();
    expect(parseLiveVoiceServerEvent({ type: 'reply', text: 'x'.repeat(24_001) })).toBeUndefined();
  });

  it('bounds handoffs to four trusted destinations', () => {
    expect(parseLiveVoiceServerEvent({
      type: 'reply',
      handoffs: [
        { destination: '#properties' },
        { destination: '#people' },
        { destination: '#email' },
        { destination: '#calendar' },
        { destination: '#today' },
      ],
    })?.handoffs).toHaveLength(4);
  });
});

describe('live voice browser audio', () => {
  it('keeps native voice routes under the local workspace base', () => {
    expect(liveVoiceBrowserUrl('api/voice/live', 'http://localhost:8787/workspace/'))
      .toBe('http://localhost:8787/workspace/api/voice/live');
    expect(liveVoiceBrowserUrl('api/voice/live-worklet.js', 'https://workspace.example/'))
      .toBe('https://workspace.example/api/voice/live-worklet.js');
  });

  it('resamples float audio to PCM16 LE at 24 kHz', () => {
    const source = new Float32Array(480).fill(0.5);
    const bytes = resamplePcm16(source, 48_000);
    const samples = new Int16Array(bytes);

    expect(samples).toHaveLength(240);
    expect(samples[0]).toBe(16_384);
    expect(samples.at(-1)).toBe(16_384);
  });

  it('sends a bounded speech turn and releases every media resource', async () => {
    const track = new EventTarget() as MediaStreamTrack;
    Object.assign(track, { stop: vi.fn() });
    const stream = {
      getTracks: () => [track],
      getAudioTracks: () => [track],
    } as unknown as MediaStream;
    const port = { onmessage: null as ((event: MessageEvent<Float32Array | ArrayBuffer>) => void) | null };
    const processor = {
      port,
      connect: vi.fn(),
      disconnect: vi.fn(),
    } as unknown as AudioWorkletNode;
    const source = { connect: vi.fn(), disconnect: vi.fn() } as unknown as MediaStreamAudioSourceNode;
    const close = vi.fn(async () => undefined);
    const createBufferSource = vi.fn();
    class TestAudioContext {
      sampleRate = 48_000;
      currentTime = 0;
      destination = {} as AudioDestinationNode;
      resume = vi.fn(async () => undefined);
      close = close;
      audioWorklet = { addModule: vi.fn(async () => undefined) };
      createMediaStreamSource = vi.fn(() => source);
      createBuffer = vi.fn();
      createBufferSource = createBufferSource;
    }
    class TestAudioWorkletNode {
      port = port;
      connect = processor.connect.bind(processor);
      disconnect = processor.disconnect.bind(processor);
    }
    const getUserMedia = vi.fn(async () => stream);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    vi.stubGlobal('window', { AudioContext: TestAudioContext });
    vi.stubGlobal('AudioWorkletNode', TestAudioWorkletNode);
    const callbacks = { audio: vi.fn(), speechStarted: vi.fn(), speechEnded: vi.fn(), interrupted: vi.fn() };
    const audio = createLiveVoiceAudio(callbacks);

    audio.prepare();
    expect(getUserMedia).not.toHaveBeenCalled();
    await audio.start();
    const quiet = new Float32Array(4_096);
    port.onmessage?.({ data: quiet } as MessageEvent<Float32Array>);
    const steadyBackground = new Float32Array(4_096).fill(0.01);
    for (let index = 0; index < 80; index += 1) {
      port.onmessage?.({ data: steadyBackground } as MessageEvent<Float32Array>);
    }
    const moderateBackground = new Float32Array(4_096).fill(0.016);
    port.onmessage?.({ data: moderateBackground } as MessageEvent<Float32Array>);
    port.onmessage?.({ data: moderateBackground } as MessageEvent<Float32Array>);
    expect(callbacks.speechStarted).not.toHaveBeenCalled();
    const loud = new Float32Array(4_096).fill(0.1);
    // One short loud sound is held as a candidate and rejected before it can
    // interrupt playback or create a turn.
    port.onmessage?.({ data: loud } as MessageEvent<Float32Array>);
    port.onmessage?.({ data: quiet } as MessageEvent<Float32Array>);
    expect(callbacks.speechStarted).not.toHaveBeenCalled();
    expect(callbacks.audio).not.toHaveBeenCalled();

    // Sustained speech is admitted with its bounded pre-roll.
    port.onmessage?.({ data: loud } as MessageEvent<Float32Array>);
    port.onmessage?.({ data: loud } as MessageEvent<Float32Array>);
    audio.startActivitySound();
    expect(createBufferSource).not.toHaveBeenCalled();
    for (let index = 0; index < 5; index += 1) {
      port.onmessage?.({ data: quiet } as MessageEvent<Float32Array>);
    }
    expect(callbacks.speechEnded).not.toHaveBeenCalled();
    port.onmessage?.({ data: quiet } as MessageEvent<Float32Array>);
    audio.release();

    expect(getUserMedia).toHaveBeenCalledWith({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
    expect(callbacks.speechStarted).toHaveBeenCalledOnce();
    expect(callbacks.audio).toHaveBeenCalled();
    expect(new DataView(callbacks.audio.mock.calls[0]![0]).getInt16(0, true)).toBe(0);
    expect(callbacks.speechEnded).toHaveBeenCalledOnce();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(processor.disconnect).toHaveBeenCalledOnce();
    expect(source.disconnect).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it('reports the playing segment when a later response is already queued', () => {
    let currentTime = 0;
    class TestAudioContext {
      sampleRate = 48_000;
      get currentTime() { return currentTime; }
      set currentTime(value: number) { currentTime = value; }
      destination = {} as AudioDestinationNode;
      audioWorklet = { addModule: vi.fn(async () => undefined) };
      resume = vi.fn(async () => undefined);
      close = vi.fn(async () => undefined);
      createBuffer = vi.fn((_channels: number, length: number, rate: number) => ({
        duration: length / rate, getChannelData: () => new Float32Array(length),
      } as unknown as AudioBuffer));
      createBufferSource = vi.fn(() => Object.assign(new EventTarget(), {
        buffer: undefined, connect: vi.fn(), start: vi.fn(), stop: vi.fn(),
      }) as unknown as AudioBufferSourceNode);
    }
    vi.stubGlobal('window', { AudioContext: TestAudioContext });
    const audio = createLiveVoiceAudio({
      audio: vi.fn(), speechStarted: vi.fn(), speechEnded: vi.fn(), interrupted: vi.fn(),
    });
    audio.prepare();
    audio.beginPlaybackSegment('segment-a');
    audio.play(new ArrayBuffer(48_000));
    audio.beginPlaybackSegment('segment-b');
    audio.play(new ArrayBuffer(48_000));
    currentTime = 0.315;
    expect(audio.stopPlayback()).toEqual({ playedMs: 300, playbackSegment: 'segment-a' });

    currentTime = 2;
    audio.beginPlaybackSegment('segment-a');
    audio.play(new ArrayBuffer(48_000));
    audio.beginPlaybackSegment('segment-b');
    audio.play(new ArrayBuffer(48_000));
    currentTime = 3.215;
    expect(audio.stopPlayback()).toEqual({ playedMs: 200, playbackSegment: 'segment-b' });
    audio.release();
  });

  it('loops a quiet activity melody and fades it out promptly', () => {
    const sources: Array<EventTarget & { loop: boolean; stop: ReturnType<typeof vi.fn> }> = [];
    let renderedSamples = new Float32Array(0);
    const gain = {
      value: 1,
      setValueAtTime: vi.fn(),
      linearRampToValueAtTime: vi.fn(),
      cancelScheduledValues: vi.fn(),
    };
    class TestAudioContext {
      sampleRate = 24_000;
      currentTime = 2;
      destination = {} as AudioDestinationNode;
      resume = vi.fn(async () => undefined);
      close = vi.fn(async () => undefined);
      createBuffer = vi.fn((_channels: number, length: number, rate: number) => ({
        duration: length / rate, getChannelData: () => (renderedSamples = new Float32Array(length)),
      } as unknown as AudioBuffer));
      createBufferSource = vi.fn(() => {
        const source = Object.assign(new EventTarget(), {
          buffer: undefined, loop: false, connect: vi.fn(), start: vi.fn(), stop: vi.fn(),
        });
        sources.push(source);
        return source as unknown as AudioBufferSourceNode;
      });
      createGain = vi.fn(() => ({ gain, connect: vi.fn() }) as unknown as GainNode);
    }
    vi.stubGlobal('window', { AudioContext: TestAudioContext });
    const audio = createLiveVoiceAudio({
      audio: vi.fn(), speechStarted: vi.fn(), speechEnded: vi.fn(), interrupted: vi.fn(),
    });
    audio.prepare();
    audio.startActivitySound();
    expect(sources).toHaveLength(1);
    expect(sources[0]!.loop).toBe(true);
    expect(gain.linearRampToValueAtTime).toHaveBeenCalledWith(1, 2.08);
    const crossings = (from: number, to: number) => {
      let count = 0;
      for (let index = from + 1; index < to; index += 1) {
        if ((renderedSamples[index - 1] ?? 0) < 0 !== (renderedSamples[index] ?? 0) < 0) count += 1;
      }
      return count;
    };
    const c4Crossings = crossings(7_200, 19_200);
    const a4Crossings = crossings(79_200, 91_200);
    expect(renderedSamples.reduce((peak, sample) => Math.max(peak, sample), 0)).toBeGreaterThan(0.02);
    expect(a4Crossings).toBeGreaterThan(c4Crossings * 1.3);

    audio.stopActivitySound();
    expect(gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(0, 2.08);
    expect(sources[0]!.stop).toHaveBeenCalledWith(2.08);
    audio.release();
  });
});
