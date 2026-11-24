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
    class TestAudioContext {
      sampleRate = 48_000;
      currentTime = 0;
      destination = {} as AudioDestinationNode;
      resume = vi.fn(async () => undefined);
      close = close;
      audioWorklet = { addModule: vi.fn(async () => undefined) };
      createMediaStreamSource = vi.fn(() => source);
      createBuffer = vi.fn();
      createBufferSource = vi.fn();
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
    let now = 1_000;
    vi.stubGlobal('performance', { now: () => now });
    const callbacks = { audio: vi.fn(), speechStarted: vi.fn(), speechEnded: vi.fn(), interrupted: vi.fn() };
    const audio = createLiveVoiceAudio(callbacks);

    audio.prepare();
    expect(getUserMedia).not.toHaveBeenCalled();
    await audio.start();
    const loud = new Float32Array(4_096).fill(0.1);
    port.onmessage?.({ data: loud } as MessageEvent<Float32Array>);
    now += 800;
    const quiet = new Float32Array(4_096);
    port.onmessage?.({ data: quiet } as MessageEvent<Float32Array>);
    audio.release();

    expect(getUserMedia).toHaveBeenCalledWith({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
    expect(callbacks.speechStarted).toHaveBeenCalledOnce();
    expect(callbacks.audio).toHaveBeenCalled();
    expect(callbacks.speechEnded).toHaveBeenCalledOnce();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(processor.disconnect).toHaveBeenCalledOnce();
    expect(source.disconnect).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });
});
