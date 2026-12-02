import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseLiveVoiceClientEvent } from '../apps/gateway/src/live-voice.js';
import { parseRealtimeVoiceEvent, type microphoneStatusUpdate } from '../apps/gateway/src/live-voice-realtime.js';
import { LiveVoiceMicrophoneStatus } from '../apps/gateway/src/live-voice-microphone-status.js';
import { baseConnection } from './live-voice-gateway-fixture.js';

const start = { type: 'start', workspaceId: 'a'.repeat(32), organisationId: 'org-a' };
const calls: Array<{ close(stopRuntime: boolean): Promise<void> }> = [];

class ProviderSocket extends EventTarget {
  readonly readyState = 1;
  readonly accept = vi.fn();
  readonly close = vi.fn();
  automaticUpdates = true;
  readonly send = vi.fn((data: string) => {
    if (JSON.parse(data).type === 'session.update' && this.automaticUpdates) {
      queueMicrotask(() => this.emit('session.updated'));
    }
  });

  emit(type: string, fields: Record<string, unknown> = {}): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type, ...fields }) }));
  }

  messages() {
    return this.send.mock.calls.map(([data]) => JSON.parse(data));
  }
}

async function connected({ native = true, requestProviderTurns = true } = {}) {
  const { connection, browser } = baseConnection({ state: 'opening' });
  calls.push(connection);
  if (native) connection.options.nativeGreeting = true;
  const provider = new ProviderSocket();
  vi.stubGlobal('WebSocket', { OPEN: provider.readyState });
  vi.stubGlobal('fetch', vi.fn(async () => ({ status: 101, webSocket: provider })));
  const command = async (message: Record<string, unknown>) => connection.receive({ data: JSON.stringify(message) });
  await command({ ...start, ...(requestProviderTurns ? { serverTurns: true } : {}) });
  const events = () => browser.send.mock.calls.flatMap(([data]) => typeof data === 'string' ? [JSON.parse(data)] : []);
  return { browser, command, connection, events, provider };
}

afterEach(async () => {
  for (const connection of calls.splice(0)) await connection.close(true);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('OpenAI turn detection in native live voice', () => {
  it('negotiates OpenAI detection while leaving reply creation and cancellation under gateway control', async () => {
    expect(parseLiveVoiceClientEvent(JSON.stringify({ ...start, serverTurns: true })))
      .toEqual({ ...start, serverTurns: true });
    expect(parseLiveVoiceClientEvent(JSON.stringify({ ...start, serverTurns: false }))).toBeUndefined();
    const { events, provider } = await connected();
    expect(events()).toContainEqual({ type: 'ready', playbackTiming: true, playbackEvidence: true, serverTurns: true, microphoneStatus: true });
    expect(provider.messages()[0]).toMatchObject({
      type: 'session.update',
      session: { audio: { input: { turn_detection: {
        type: 'semantic_vad', create_response: false, interrupt_response: false,
      } } } },
    });
  });

  it('coalesces microphone transitions until the matching session state is reported', async () => {
    expect(parseLiveVoiceClientEvent(JSON.stringify({ type: 'microphone_status', muted: true })))
      .toEqual({ type: 'microphone_status', muted: true });
    expect(parseLiveVoiceClientEvent(JSON.stringify({ type: 'microphone_status', muted: 'true' }))).toBeUndefined();
    const { command, connection, events, provider } = await connected();
    provider.automaticUpdates = false;
    const focusedUpdated = vi.fn();
    connection.focusedCapture = { updated: focusedUpdated, close: vi.fn() };
    const originalInstructions = provider.messages()[0].session.instructions as string;

    await command({ type: 'microphone_status', muted: true });
    await command({ type: 'microphone_status', muted: false });
    let updates = provider.messages().filter(event => event.type === 'session.update');
    expect(updates).toHaveLength(2);
    expect(updates[1].session.instructions).toContain('microphone is muted');

    provider.emit('session.updated', { session: {
      instructions: originalInstructions,
      audio: { input: { turn_detection: null } },
    } });
    expect(focusedUpdated).toHaveBeenCalledWith(false);
    expect(provider.messages().filter(event => event.type === 'session.update')).toHaveLength(2);

    provider.emit('session.updated', { session: { instructions: updates[1].session.instructions } });
    updates = provider.messages().filter(event => event.type === 'session.update');
    expect(updates).toHaveLength(3);
    expect(updates[2].session.instructions).toContain('microphone is on');
    provider.emit('session.updated', { session: { instructions: updates[2].session.instructions } });
    expect(events().map(event => event.type)).toEqual(['ready']);
  });

  it('logs a rejected microphone update without disconnecting or retrying it in a loop', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { command, provider } = await connected();
    provider.automaticUpdates = false;

    await command({ type: 'microphone_status', muted: true });
    const update = provider.messages().at(-1);
    provider.emit('error', { error: { event_id: update.event_id, code: 'invalid_value' } });
    expect(warning).toHaveBeenCalledWith('live_voice_provider_status', {
      phase: 'microphone_status', code: 'invalid_value',
    });
    expect(provider.close).not.toHaveBeenCalled();

    await command({ type: 'microphone_status', muted: true });
    await command({ type: 'microphone_status', muted: false });
    expect(provider.messages().filter(event => event.type === 'session.update')).toHaveLength(2);
    await command({ type: 'microphone_status', muted: true });
    expect(provider.messages().filter(event => event.type === 'session.update')).toHaveLength(3);
  });

  it('sends the latest state once after an uncertain timeout and ignores only its exact stale error', () => {
    vi.useFakeTimers();
    const sent: Array<ReturnType<typeof microphoneStatusUpdate>> = [];
    const failed = vi.fn();
    const status = new LiveVoiceMicrophoneStatus({
      send: event => sent.push(event), failed, valuationJobs: false, chatHistory: false,
    });

    status.request(true);
    status.request(false);
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(3_000);
    expect(failed).toHaveBeenCalledExactlyOnceWith('timeout');
    expect(sent).toHaveLength(2);
    const [first, second] = sent;
    expect(second!.session.instructions).toContain('microphone is on');

    expect(status.rejected({ type: 'error', requestEventId: first!.event_id, code: 'invalid_value' })).toBe(true);
    expect(status.rejected({ type: 'error', requestEventId: 'microphone_status_unissued', code: 'invalid_value' })).toBe(false);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(status.updated(false)).toBe(true);
    status.close();

    const unchanged: typeof sent = [];
    const unchangedStatus = new LiveVoiceMicrophoneStatus({
      send: event => unchanged.push(event), failed, valuationJobs: false, chatHistory: false,
    });
    unchangedStatus.request(true);
    vi.advanceTimersByTime(3_000);
    expect(unchanged).toHaveLength(1);
    unchangedStatus.close();
  });

  it.each([
    { native: true, requestProviderTurns: false },
    { native: false, requestProviderTurns: false },
    { native: false, requestProviderTurns: true },
  ])('retains manual detection for legacy iOS and browser calls (%j)', async opts => {
    const { command, events, provider } = await connected(opts);
    expect(events()).toContainEqual({ type: 'ready', playbackTiming: true, ...(opts.native ? { playbackEvidence: true } : {}) });
    expect(provider.messages()[0]).toMatchObject({ session: { audio: { input: { turn_detection: null } } } });
    await command({ type: 'microphone_status', muted: true });
    expect(provider.messages()).toHaveLength(1);
  });

  it.each([
    ['input_audio_buffer.speech_started', 'speechStarted'],
    ['input_audio_buffer.speech_stopped', 'speechStopped'],
  ])('validates the item identity on %s', (type, localType) => {
    expect(parseRealtimeVoiceEvent(JSON.stringify({ type, item_id: 'utterance-1' })))
      .toEqual({ type: localType, itemId: 'utterance-1' });
    expect(parseRealtimeVoiceEvent(JSON.stringify({ type, item_id: '' }))).toBeUndefined();
  });

  it('retains bounded provider speech timing without accepting invalid timing', () => {
    expect(parseRealtimeVoiceEvent(JSON.stringify({
      type: 'input_audio_buffer.speech_started', item_id: 'utterance-1', audio_start_ms: 420,
    }))).toEqual({ type: 'speechStarted', itemId: 'utterance-1', audioStartMs: 420 });
    expect(parseRealtimeVoiceEvent(JSON.stringify({
      type: 'input_audio_buffer.speech_stopped', item_id: 'utterance-1', audio_end_ms: -1,
    }))).toEqual({ type: 'speechStopped', itemId: 'utterance-1' });
  });

  it('queues a committed provider turn until the iPhone reports playback', async () => {
    const { command, connection, events, provider } = await connected();
    await connection.receive({ data: new ArrayBuffer(4_800) });
    await command({ type: 'commit' });
    expect(provider.messages().map(event => event.type)).toEqual(['session.update', 'input_audio_buffer.append']);

    provider.emit('input_audio_buffer.speech_started', { item_id: 'utterance-1', audio_start_ms: 1_000 });
    expect(events()).toContainEqual({ type: 'speech_candidate' });
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'speech_started' }));
    provider.emit('input_audio_buffer.speech_stopped', { item_id: 'utterance-1', audio_end_ms: 1_500 });
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'speech_stopped' }));
    expect(provider.messages().some(event => event.type === 'response.create')).toBe(false);

    provider.emit('input_audio_buffer.committed', { item_id: 'utterance-1' });
    expect(events()).toContainEqual({ type: 'speech_started' });
    expect(events()).toContainEqual({ type: 'speech_stopped' });
    expect(connection.queuedTurns[0]?.providerSpeechMs).toBe(500);
    provider.emit('input_audio_buffer.committed', { item_id: 'utterance-1' });
    expect(provider.messages().some(event => event.type === 'response.create')).toBe(false);
    await command({ type: 'interrupt' });
    expect(provider.messages().filter(event => event.type === 'response.create')).toEqual([
      expect.objectContaining({ response: expect.objectContaining({
        input: [{ type: 'item_reference', id: 'utterance-1' }],
      }) }),
    ]);
  });

  it.each(['none', 'before', 'after'] as const)('cancels an interrupted default response with speculative rejection timing %s', async rejection => {
    const { command, connection, provider } = await connected();
    provider.emit('input_audio_buffer.speech_started', { item_id: 'utterance-1' });
    provider.emit('input_audio_buffer.speech_stopped', { item_id: 'utterance-1' });
    provider.emit('input_audio_buffer.committed', { item_id: 'utterance-1' });
    await command({ type: 'interrupt' });
    const firstCreate = provider.messages().find(event => event.type === 'response.create');
    expect(firstCreate).toBeDefined();

    provider.emit('input_audio_buffer.speech_started', { item_id: 'utterance-2' });
    expect(provider.messages().filter(event => event.type === 'response.cancel')).toHaveLength(0);
    provider.emit('input_audio_buffer.speech_stopped', { item_id: 'utterance-2' });
    expect(provider.messages().filter(event => event.type === 'response.cancel')).toHaveLength(0);
    provider.emit('input_audio_buffer.committed', { item_id: 'utterance-2' });
    const cancellations = provider.messages().filter(event => event.type === 'response.cancel');
    expect(cancellations).toHaveLength(1);
    expect(cancellations[0]).toMatchObject({ type: 'response.cancel', event_id: expect.any(String) });
    expect(cancellations[0]).not.toHaveProperty('response_id');
    const rejectSpeculativeCancel = () => provider.emit('error', {
      error: { event_id: cancellations[0].event_id, code: 'response_cancel_not_active' },
    });
    if (rejection === 'before') rejectSpeculativeCancel();
    expect(connection.activeTurn?.itemId).toBe('utterance-1');
    expect(provider.close).not.toHaveBeenCalled();

    await command({ type: 'interrupt' });
    provider.emit('response.created', { response: {
      id: 'out-of-band', metadata: { voice_turn: 'workspace-announcement' },
    } });
    expect(connection.activeTurn.responseId).toBeUndefined();

    provider.emit('response.created', { response: { id: 'response-1', metadata: firstCreate.response.metadata } });
    if (rejection === 'after') rejectSpeculativeCancel();
    const cancelCommands = provider.messages().filter(event => event.type === 'response.cancel');
    if (rejection === 'none') expect(cancelCommands).toHaveLength(1);
    else {
      expect(cancelCommands).toHaveLength(2);
      expect(cancelCommands[1]).toMatchObject({ response_id: 'response-1' });
      rejectSpeculativeCancel();
      expect(provider.messages().filter(event => event.type === 'response.cancel')).toHaveLength(2);
    }
    expect(provider.close).not.toHaveBeenCalled();
    provider.emit('response.done', { response: { id: 'response-1', status: 'cancelled', output: [] } });

    expect(connection.activeTurn?.itemId).toBe('utterance-2');
    expect(provider.messages().filter(event => event.type === 'response.create')).toHaveLength(2);
  });

  it('rejects a provider candidate that never ends and can admit the next utterance', async () => {
    const { command, events, provider } = await connected();
    vi.useFakeTimers();
    try {
      provider.emit('input_audio_buffer.speech_started', { item_id: 'stuck-candidate' });
      await vi.advanceTimersByTimeAsync(45_000);
      expect(events()).toContainEqual({ type: 'speech_rejected' });
      expect(provider.messages()).toContainEqual(expect.objectContaining({ type: 'input_audio_buffer.clear' }));
      provider.emit('input_audio_buffer.cleared');
      await vi.advanceTimersByTimeAsync(501);
      provider.emit('input_audio_buffer.speech_started', { item_id: 'next-utterance' });
      provider.emit('input_audio_buffer.speech_stopped', { item_id: 'next-utterance' });
      provider.emit('input_audio_buffer.committed', { item_id: 'next-utterance' });
      await command({ type: 'interrupt' });
      expect(provider.messages()).toContainEqual(expect.objectContaining({ type: 'response.create' }));
    } finally { vi.useRealTimers(); }
  });

  it('ignores unsolicited interruptions and truncates only after OpenAI reports new speech', async () => {
    const { command, events, provider } = await connected();
    provider.emit('input_audio_buffer.speech_started', { item_id: 'utterance-1' });
    provider.emit('input_audio_buffer.speech_stopped', { item_id: 'utterance-1' });
    provider.emit('input_audio_buffer.committed', { item_id: 'utterance-1' });
    await command({ type: 'interrupt' });
    const response = provider.messages().find(event => event.type === 'response.create');
    provider.emit('response.created', { response: { id: 'response-1', metadata: response.response.metadata } });
    provider.emit('response.output_audio.delta', {
      response_id: 'response-1', item_id: 'assistant-1', content_index: 0, delta: Buffer.alloc(4_800).toString('base64'),
    });
    const segment = events().find(event => event.type === 'speaking')?.playbackSegment;
    expect(segment).toBeDefined();
    const report = { type: 'interrupt', playedMs: 25, playbackSegment: segment };
    await command(report);
    expect(provider.messages().some(event => ['response.cancel', 'conversation.item.truncate'].includes(event.type))).toBe(false);

    provider.emit('input_audio_buffer.speech_started', { item_id: 'utterance-2' });
    expect(provider.messages().filter(event => event.type === 'response.cancel')).toHaveLength(0);
    provider.emit('input_audio_buffer.speech_stopped', { item_id: 'utterance-2' });
    provider.emit('input_audio_buffer.committed', { item_id: 'utterance-2' });
    expect(provider.messages().filter(event => event.type === 'response.cancel')).toEqual([
      expect.objectContaining({ response_id: 'response-1' }),
    ]);
    expect(provider.messages().some(event => event.type === 'conversation.item.truncate')).toBe(false);
    await command(report);
    await command(report);
    expect(provider.messages().filter(event => event.type === 'response.cancel')).toHaveLength(1);
    expect(provider.messages().filter(event => event.type === 'conversation.item.truncate')).toEqual([
      expect.objectContaining({ item_id: 'assistant-1', content_index: 0, audio_end_ms: 25 }),
    ]);
  });

  it('rejects short provider noise without interrupting an active reply', async () => {
    const { command, connection, events, provider } = await connected();
    provider.emit('input_audio_buffer.speech_started', { item_id: 'utterance-1' });
    provider.emit('input_audio_buffer.speech_stopped', { item_id: 'utterance-1' });
    provider.emit('input_audio_buffer.committed', { item_id: 'utterance-1' });
    await command({ type: 'interrupt' });
    const response = provider.messages().find(event => event.type === 'response.create');
    provider.emit('response.created', { response: { id: 'response-1', metadata: response.response.metadata } });

    provider.emit('input_audio_buffer.speech_started', {
      item_id: 'background-noise', audio_start_ms: 4_000,
    });
    provider.emit('input_audio_buffer.speech_stopped', {
      item_id: 'background-noise', audio_end_ms: 4_100,
    });
    provider.emit('input_audio_buffer.committed', { item_id: 'background-noise' });

    expect(events()).toContainEqual({ type: 'speech_candidate' });
    expect(events()).toContainEqual({ type: 'speech_rejected' });
    expect(provider.messages().filter(event => event.type === 'response.cancel')).toHaveLength(0);
    expect(provider.messages()).toContainEqual(expect.objectContaining({
      type: 'conversation.item.delete', item_id: 'background-noise',
    }));
    expect(connection.activeTurn.itemId).toBe('utterance-1');
  });

  it.each([false, true])('clears a capture gap and suppresses its late provider turn (candidate=%s)', async candidate => {
    const { command, connection, events, provider } = await connected();
    expect(parseLiveVoiceClientEvent(JSON.stringify({ type: 'capture_gap' }))).toEqual({ type: 'capture_gap' });
    if (candidate) provider.emit('input_audio_buffer.speech_started', { item_id: 'clipped-input' });

    await command({ type: 'capture_gap' });
    expect(provider.messages()).toContainEqual(expect.objectContaining({ type: 'input_audio_buffer.clear' }));
    expect(events()).toContainEqual({ type: 'speech_rejected' });
    provider.emit('input_audio_buffer.cleared');
    if (!candidate) provider.emit('input_audio_buffer.speech_started', { item_id: 'clipped-input' });
    provider.emit('input_audio_buffer.speech_stopped', { item_id: 'clipped-input' });
    provider.emit('input_audio_buffer.committed', { item_id: 'clipped-input' });

    expect(provider.messages().some(event => event.type === 'response.create')).toBe(false);
    expect(provider.messages()).toContainEqual(expect.objectContaining({
      type: 'conversation.item.delete', item_id: 'clipped-input',
    }));
    expect(connection.activeTurn).toBeUndefined();
  });
});
