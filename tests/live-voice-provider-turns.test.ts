import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseLiveVoiceClientEvent } from '../apps/gateway/src/live-voice.js';
import { parseRealtimeVoiceEvent } from '../apps/gateway/src/live-voice-realtime.js';
import { baseConnection } from './live-voice-gateway-fixture.js';

const start = { type: 'start', workspaceId: 'a'.repeat(32), organisationId: 'org-a' };
const calls: Array<{ close(stopRuntime: boolean): Promise<void> }> = [];

class ProviderSocket extends EventTarget {
  readonly readyState = 1;
  readonly accept = vi.fn();
  readonly close = vi.fn();
  readonly send = vi.fn((data: string) => {
    if (JSON.parse(data).type === 'session.update') {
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
  vi.unstubAllGlobals();
});

describe('OpenAI turn detection in native live voice', () => {
  it('negotiates OpenAI detection while leaving reply creation and cancellation under gateway control', async () => {
    expect(parseLiveVoiceClientEvent(JSON.stringify({ ...start, serverTurns: true })))
      .toEqual({ ...start, serverTurns: true });
    expect(parseLiveVoiceClientEvent(JSON.stringify({ ...start, serverTurns: false }))).toBeUndefined();
    const { events, provider } = await connected();
    expect(events()).toContainEqual({ type: 'ready', playbackTiming: true, serverTurns: true, microphoneStatus: true });
    expect(provider.messages()[0]).toMatchObject({
      type: 'session.update',
      session: { audio: { input: { turn_detection: {
        type: 'semantic_vad', create_response: false, interrupt_response: false,
      } } } },
    });
  });

  it('sends mute transitions as OpenAI session context without requesting a response', async () => {
    const { command, events, provider } = await connected();
    const original = provider.messages()[0].session.instructions;
    await command({ type: 'microphone_status', muted: true });
    await command({ type: 'microphone_status', muted: true });
    const update = provider.messages()[1];
    expect(update).toMatchObject({ type: 'session.update', session: { type: 'realtime' } });
    expect(update.session.instructions).toContain(original);
    expect(update.session.instructions).toContain('microphone is muted');
    provider.emit('error', { error: { event_id: update.event_id, code: 'invalid_value' } });
    await command({ type: 'microphone_status', muted: false });
    const messages = provider.messages();
    expect(messages.map(event => event.type)).toEqual(['session.update', 'session.update', 'session.update']);
    expect(messages[2].session).toEqual({ type: 'realtime', instructions: original });
    expect(events().map(event => event.type)).toEqual(['ready']);
    expect(provider.close).not.toHaveBeenCalled();
  });

  it.each([
    { native: true, requestProviderTurns: false },
    { native: false, requestProviderTurns: false },
    { native: false, requestProviderTurns: true },
  ])('retains manual detection for legacy iOS and browser calls (%j)', async opts => {
    const { command, events, provider } = await connected(opts);
    expect(events()).toContainEqual({ type: 'ready', playbackTiming: true });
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

  it('queues a committed provider turn until the iPhone reports playback', async () => {
    const { command, connection, events, provider } = await connected();
    await connection.receive({ data: new ArrayBuffer(4_800) });
    await command({ type: 'commit' });
    expect(provider.messages().map(event => event.type)).toEqual(['session.update', 'input_audio_buffer.append']);

    provider.emit('input_audio_buffer.speech_started', { item_id: 'utterance-1' });
    expect(events()).toContainEqual(expect.objectContaining({ type: 'speech_started' }));
    provider.emit('input_audio_buffer.speech_stopped', { item_id: 'utterance-1' });
    expect(events()).toContainEqual(expect.objectContaining({ type: 'speech_stopped' }));
    expect(provider.messages().some(event => event.type === 'response.create')).toBe(false);

    provider.emit('input_audio_buffer.committed', { item_id: 'utterance-1' });
    provider.emit('input_audio_buffer.committed', { item_id: 'utterance-1' });
    expect(provider.messages().some(event => event.type === 'response.create')).toBe(false);
    await command({ type: 'interrupt' });
    expect(provider.messages().filter(event => event.type === 'response.create')).toEqual([
      expect.objectContaining({ response: expect.objectContaining({
        input: [{ type: 'item_reference', id: 'utterance-1' }],
      }) }),
    ]);
  });

  it('ignores unsolicited interruptions and truncates only after OpenAI reports new speech', async () => {
    const { command, events, provider } = await connected();
    provider.emit('input_audio_buffer.speech_started', { item_id: 'utterance-1' });
    await command({ type: 'interrupt' });
    provider.emit('input_audio_buffer.speech_stopped', { item_id: 'utterance-1' });
    provider.emit('input_audio_buffer.committed', { item_id: 'utterance-1' });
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
});
