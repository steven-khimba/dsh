import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveVoiceTranscriptCapture } from '../apps/gateway/src/live-voice-transcript-capture.js';
import { baseConnection } from './live-voice-gateway-fixture.js';

function speak(connection: ReturnType<typeof baseConnection>['connection']) {
  const receive = (input: object) => connection.receiveProvider(JSON.stringify(input));
  connection.bufferedAudio = true;
  connection.commit();
  receive({ type: 'input_audio_buffer.committed', item_id: 'caller-item' });
  receive({ type: 'response.created', response: { id: 'response-1' } });
  return receive;
}

const speechDone = { type: 'response.done', response: { id: 'response-1', status: 'completed', output: [
  { type: 'message', id: 'assistant-item', role: 'assistant', content: [{ type: 'output_audio' }] },
] } };

function hangUpDone(args = '{}') {
  return { ...speechDone, response: { ...speechDone.response, output: [...speechDone.response.output,
    { type: 'function_call', id: 'hangup-item', call_id: 'hangup-call', name: 'hang_up', arguments: args },
  ] } };
}

function pcm(bytes: number) {
  return { type: 'response.output_audio.delta', response_id: 'response-1', item_id: 'assistant-item', content_index: 0,
    delta: btoa('\0'.repeat(bytes)) };
}

afterEach(() => vi.useRealTimers());

describe('live voice transcript capture', () => {
  it('finalises while accepted workspace work is still draining', async () => {
    let settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve; });
    const sink = { write: vi.fn(async () => {}), finish: vi.fn(async () => {}) };
    const { connection, runtime } = baseConnection({
      transcript: new LiveVoiceTranscriptCapture(sink), activeTurn: { settled },
    });

    connection.finish('client_end');
    await vi.waitFor(() => expect(sink.finish).toHaveBeenCalledWith({ status: 'complete', reason: 'client_end' }));
    expect(runtime.end).not.toHaveBeenCalled();

    connection.activeTurn = undefined;
    settle();
    await connection.finalising;
    expect(runtime.end).toHaveBeenCalledOnce();
  });

  it('persists the terminal status before a slow workspace runtime drain completes', async () => {
    let finishRuntime!: (value: { draining: false }) => void;
    const runtimeEnd = new Promise<{ draining: false }>(resolve => { finishRuntime = resolve; });
    const sink = { write: vi.fn(async () => {}), finish: vi.fn(async () => {}) };
    const { connection, runtime } = baseConnection({ transcript: new LiveVoiceTranscriptCapture(sink) });
    runtime.end.mockReturnValue(runtimeEnd);

    connection.finish('client_end');
    await vi.waitFor(() => expect(sink.finish).toHaveBeenCalledWith({ status: 'complete', reason: 'client_end' }));
    expect(runtime.end).toHaveBeenCalledExactlyOnceWith({ voiceId: 'voice-test' });
    expect(connection.state).toBe('draining');

    finishRuntime({ draining: false });
    await connection.finalising;
    expect(connection.state).toBe('closed');
  });

  it('retries a transient terminal persistence failure before runtime shutdown', async () => {
    vi.useFakeTimers();
    const sink = {
      write: vi.fn(async () => {}),
      finish: vi.fn().mockRejectedValueOnce(new Error('temporary')).mockResolvedValue(undefined),
    };
    const { connection, runtime } = baseConnection({ transcript: new LiveVoiceTranscriptCapture(sink) });
    connection.finish('client_end');
    await vi.advanceTimersByTimeAsync(100);
    await connection.finalising;

    expect(sink.finish).toHaveBeenCalledTimes(2);
    expect(runtime.end).toHaveBeenCalledOnce();
  });

  it('retains both speakers in call order when caller transcription finishes late', async () => {
    const sink = { write: vi.fn(async () => {}), finish: vi.fn(async () => {}) };
    const { connection, browser } = baseConnection({ transcript: new LiveVoiceTranscriptCapture(sink) });
    const receive = speak(connection);
    receive(pcm(2));
    receive({ type: 'response.output_audio_transcript.done', response_id: 'response-1', item_id: 'assistant-item', content_index: 0, transcript: 'I can check that.' });
    receive(speechDone);
    connection.finish('client_end');
    receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'caller-item', content_index: 0, transcript: 'Please check W91 Y04D.' });
    await connection.finalising;

    expect(sink.write.mock.calls).toEqual([
      [{ itemId: 'assistant-item', part: 0, speaker: 'assistant', turn: 1, order: 1, text: 'I can check that.' }],
      [{ itemId: 'caller-item', part: 0, speaker: 'user', turn: 1, order: 0, text: 'Please check W91 Y04D.' }],
    ]);
    expect(sink.finish).toHaveBeenCalledWith({ status: 'complete', reason: 'client_end' });
    expect(browser.send.mock.calls.flat().filter(value => typeof value === 'string').join()).not.toMatch(/check that|W91 Y04D|transcript/);
  });

  it('retains an available partial segment and reports incomplete capture on shutdown', async () => {
    const sink = { write: vi.fn(async () => {}), finish: vi.fn(async () => {}) };
    const { connection } = baseConnection({ transcript: new LiveVoiceTranscriptCapture(sink) });
    const receive = speak(connection);
    receive({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'caller-item', content_index: 0, delta: 'Please check' });
    await connection.stop();
    expect(sink.write).toHaveBeenCalledExactlyOnceWith({
      itemId: 'caller-item', part: 0, speaker: 'user', turn: 1, order: 0, text: 'Please check', incomplete: true,
    });
    expect(sink.finish).toHaveBeenCalledWith({ status: 'incomplete', reason: 'stopped' });
  });

  it('marks an unacknowledged committed buffer incomplete before Stop snapshots status', async () => {
    const sink = { write: vi.fn(async () => {}), finish: vi.fn(async () => {}) };
    const { connection } = baseConnection({ transcript: new LiveVoiceTranscriptCapture(sink), bufferedAudio: true });
    connection.commit();

    await connection.stop();

    expect(sink.finish).toHaveBeenCalledWith({ status: 'incomplete', reason: 'stopped' });
  });

  it('captures a caller turn acknowledged within the graceful end window', async () => {
    vi.useFakeTimers();
    const sink = { write: vi.fn(async () => {}), finish: vi.fn(async () => {}) };
    const { connection } = baseConnection({ transcript: new LiveVoiceTranscriptCapture(sink), bufferedAudio: true });
    const receive = (event: object) => connection.receiveProvider(JSON.stringify(event));
    connection.commit();
    connection.finish('client_end');
    await vi.advanceTimersByTimeAsync(500);
    expect(sink.finish).not.toHaveBeenCalled();

    receive({ type: 'input_audio_buffer.committed', item_id: 'caller-item' });
    receive({ type: 'response.created', response: { id: 'response-1' } });
    receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'caller-item',
      content_index: 0, transcript: 'It’s for probate.' });
    receive(speechDone);
    await connection.finalising;

    expect(sink.write).toHaveBeenCalledWith(expect.objectContaining({ speaker: 'user', text: 'It’s for probate.' }));
    expect(sink.finish).toHaveBeenCalledWith({ status: 'complete', reason: 'client_end' });
  });
});

describe('assistant hang-up', () => {
  it('allows the goodbye to play, then gracefully ends the runtime and socket', async () => {
    vi.useFakeTimers();
    const { connection, browser, runtime } = baseConnection();
    const receive = speak(connection);
    receive(pcm(48_000));
    receive(hangUpDone());
    await vi.advanceTimersByTimeAsync(800);
    expect(runtime.end).not.toHaveBeenCalled();
    expect(browser.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    expect(runtime.end).toHaveBeenCalledExactlyOnceWith({ voiceId: 'voice-test' });
    expect(runtime.stop).not.toHaveBeenCalled();
    expect(browser.close).toHaveBeenCalledExactlyOnceWith(1000, 'Closed');
  });

  it('keeps listening when the caller interrupts the goodbye', async () => {
    vi.useFakeTimers();
    const { connection, browser, runtime } = baseConnection();
    const receive = speak(connection);
    receive(pcm(48_000));
    receive(hangUpDone());
    connection.interrupt(100);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(runtime.end).not.toHaveBeenCalled();
    expect(browser.close).not.toHaveBeenCalled();
  });

  it('rejects malformed hang-up arguments without ending voice', async () => {
    vi.useFakeTimers();
    const { connection, browser, runtime } = baseConnection();
    const receive = speak(connection);
    receive(hangUpDone('{"unexpected":true}'));
    await vi.advanceTimersByTimeAsync(8_000);
    expect(runtime.end).not.toHaveBeenCalled();
    expect(browser.close).not.toHaveBeenCalled();
  });
});

describe('live voice idle timeout', () => {
  it('starts counting idle time after pending work and playback settle', async () => {
    vi.useFakeTimers();
    const { connection, runtime } = baseConnection({ activityAt: Date.now(), playbackUntil: 0 });
    const receive = speak(connection);
    vi.setSystemTime(Date.now() + 100_000);
    connection.checkIdle();
    expect(runtime.end).not.toHaveBeenCalled();
    receive(pcm(48_000));
    receive(speechDone);
    vi.setSystemTime(Date.now() + 90_500);
    connection.checkIdle();
    expect(runtime.end).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 500);
    connection.checkIdle();
    await connection.finalising;
    expect(runtime.end).toHaveBeenCalledOnce();
  });
});
