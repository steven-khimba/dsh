import { afterEach, describe, expect, it, vi } from 'vitest';
import { baseConnection } from './live-voice-gateway-fixture.js';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('native live voice greeting', () => {
  it.each([
    ['new iOS', true, true, true],
    ['old iOS', true, undefined, false],
    ['web', undefined, true, false],
  ] as const)('requests a provider greeting only when an authorised %s client opts in', async (_label, nativeGreeting, greet, expected) => {
    const provider = new EventTarget();
    const sendToProvider = vi.fn((data: string) => {
      if (JSON.parse(data).type === 'session.update') {
        provider.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'session.updated' }) }));
      }
    });
    Object.assign(provider, { send: sendToProvider, close: vi.fn(), accept: vi.fn(), readyState: WebSocket.OPEN });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue({ status: 101, webSocket: provider } as unknown as Response));
    const { connection, browser } = baseConnection({ state: 'opening', provider: undefined });
    Object.assign(connection.options, { nativeGreeting });
    try {
      await connection.receive({ data: JSON.stringify({ type: 'start', workspaceId: 'a'.repeat(32), organisationId: 'org-a', greet }) });
      expect(browser.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: 'ready', playbackTiming: true,
        ...(nativeGreeting ? { playbackEvidence: true } : {}) }));
      expect(sendToProvider).toHaveBeenCalledTimes(expected ? 2 : 1);
      if (expected) expect(JSON.parse(sendToProvider.mock.calls[1]![0])).toMatchObject({
        type: 'response.create', response: {
          conversation: 'none', input: [], tools: [], tool_choice: 'none', output_modalities: ['audio'],
        },
      });
    } finally {
      await connection.close(false);
    }
  });

  it('answers every fresh iOS call, including a redial, before accepting microphone audio', async () => {
    const attempts: Array<{ provider: EventTarget & { send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }; browser: ReturnType<typeof vi.fn> }> = [];
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => {
      const provider = new EventTarget() as EventTarget & {
        send: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
        accept: ReturnType<typeof vi.fn>;
        readyState: number;
      };
      provider.send = vi.fn((data: string) => {
        if (JSON.parse(data).type === 'session.update') {
          provider.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'session.updated' }) }));
        }
      });
      provider.close = vi.fn();
      provider.accept = vi.fn();
      provider.readyState = WebSocket.OPEN;
      return { status: 101, webSocket: provider } as unknown as Response;
    }));

    for (let call = 0; call < 2; call += 1) {
      const { connection, browser } = baseConnection({ state: 'opening', provider: undefined });
      Object.assign(connection.options, { nativeGreeting: true });
      try {
        await connection.receive({ data: JSON.stringify({
          type: 'start', workspaceId: 'a'.repeat(32), organisationId: 'org-a', greet: true,
        }) });
        const provider = connection.provider! as EventTarget & {
          send: ReturnType<typeof vi.fn>;
          close: ReturnType<typeof vi.fn>;
        };
        attempts.push({ provider, browser: browser.send });
        expect(provider.send).toHaveBeenCalledTimes(2);
        expect(JSON.parse(provider.send.mock.calls[1]![0])).toMatchObject({
          type: 'response.create', response: { conversation: 'none', input: [], tool_choice: 'none' },
        });
        expect(connection.greeting).toBeDefined();
        await connection.receive({ data: new Uint8Array([1, 0, 2, 0]).buffer });
        expect(provider.send).toHaveBeenCalledTimes(2);
      } finally {
        await connection.close(false);
      }
    }

    expect(attempts).toHaveLength(2);
    expect(attempts[0]!.provider).not.toBe(attempts[1]!.provider);
    expect(attempts.map(attempt => attempt.browser.mock.calls[0]![0])).toEqual([
      JSON.stringify({ type: 'ready', playbackTiming: true, playbackEvidence: true }),
      JSON.stringify({ type: 'ready', playbackTiming: true, playbackEvidence: true }),
    ]);
  });

  it('withholds microphone input until provider greeting audio is delivered', async () => {
    const { connection, provider, browser, runtime } = baseConnection();
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const pcm = new Uint8Array([1, 0, 2, 0]);
    connection.startGreeting(provider);
    const { event_id: commandId } = JSON.parse(provider.send.mock.calls[0]![0]);
    const receive = (message: unknown) => connection.receiveProvider(JSON.stringify(message));
    try {
      await connection.receive({ data: pcm.buffer });
      await connection.receive({ data: JSON.stringify({ type: 'commit' }) });
      expect(provider.send).toHaveBeenCalledOnce();
      receive({ type: 'response.created', response: { id: 'unrelated', metadata: { voice_turn: 'another-call' } } });
      receive({ type: 'response.created', response: { id: 'greeting', metadata: { voice_turn: commandId } } });
      receive({
        type: 'response.output_audio.delta', response_id: 'greeting', item_id: 'hello',
        content_index: 0, delta: btoa(String.fromCharCode(...pcm)),
      });
      expect(JSON.parse(browser.send.mock.calls[0]![0])).toEqual({ type: 'speaking', playbackSegment: expect.any(String) });
      expect(browser.send.mock.calls[1]![0]).toEqual(pcm);
      receive({ type: 'response.done', response: { id: 'greeting', status: 'completed', output: [
        { id: 'hello', type: 'message', role: 'assistant', content: [{ type: 'output_audio' }] },
      ] } });
      expect(browser.send.mock.calls[2]![0]).toBe(JSON.stringify({ type: 'idle' }));
      expect(connection.contextTurns).toEqual([]);
      expect(runtime.turn).not.toHaveBeenCalled();
      expect(info.mock.calls).toEqual([
        ['live_voice_greeting_status', { outcome: 'first_audio', elapsedMs: expect.any(Number), firstAudioMs: expect.any(Number) }],
        ['live_voice_greeting_status', { outcome: 'completed', elapsedMs: expect.any(Number), firstAudioMs: expect.any(Number) }],
      ]);
      await connection.receive({ data: pcm.buffer });
      expect(JSON.parse(provider.send.mock.calls[1]![0])).toMatchObject({ type: 'input_audio_buffer.append' });
    } finally {
      await connection.close(false);
    }
  });

  it('ends the call with an explicit error when the greeting finishes without audio', async () => {
    const { connection, provider, browser, runtime } = baseConnection();
    connection.startGreeting(provider);
    const { event_id: commandId } = JSON.parse(provider.send.mock.calls[0]![0]);
    connection.receiveProvider(JSON.stringify({
      type: 'response.created', response: { id: 'greeting', metadata: { voice_turn: commandId } },
    }));
    connection.receiveProvider(JSON.stringify({
      type: 'response.done', response: { id: 'greeting', status: 'completed', output: [] },
    }));
    expect(browser.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      type: 'error', text: 'Reagent could not answer the call. Please try again.',
    }));
    expect(browser.close).toHaveBeenCalledOnce();
    expect(runtime.stop).toHaveBeenCalledOnce();
    expect(connection.greeting).toBeUndefined();
  });

  it('ends the call when the provider leaves the greeting unanswered', async () => {
    vi.useFakeTimers();
    const { connection, provider, browser, runtime } = baseConnection();
    try {
      connection.startGreeting(provider);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(browser.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
        type: 'error', text: 'Reagent could not answer the call. Please try again.',
      }));
      expect(runtime.stop).toHaveBeenCalledOnce();
      expect(connection.greeting).toBeUndefined();
    } finally {
      await connection.close(false);
      vi.useRealTimers();
    }
  });
  it('logs the socket side and standard close code without the close reason or content', () => {
    const { connection, provider, runtime } = baseConnection();
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    connection.options.nativeGreeting = true;
    connection.startGreeting(provider);
    connection.providerSocketEnded(provider, 'close', 1006);
    expect(info.mock.calls).toEqual([
      ['live_voice_socket_status', { callId: 'voice-test', side: 'provider', event: 'close', code: 1006, phase: 'greeting', client: 'ios', elapsedMs: expect.any(Number) }],
      ['live_voice_socket_status', { callId: 'voice-test', side: 'gateway', event: 'close', code: 1000, phase: 'greeting', client: 'ios', elapsedMs: expect.any(Number) }],
    ]);
    expect(warning).toHaveBeenCalledExactlyOnceWith('live_voice_greeting_status', {
      outcome: 'failed', code: 'provider_disconnected', elapsedMs: expect.any(Number),
    });
    expect(runtime.stop).toHaveBeenCalledOnce();
  });

  it('closes a provider upgrade that arrives after the caller has left without configuring it', async () => {
    const { connection, browser } = baseConnection({ state: 'opening', provider: undefined });
    const provider = { accept: vi.fn(), send: vi.fn(), close: vi.fn() };
    let resolve!: (result: Response) => void;
    const fetchProvider = vi.fn<typeof fetch>(() => new Promise(done => { resolve = done; }));
    vi.stubGlobal('fetch', fetchProvider);
    const start = connection.receive({ data: JSON.stringify({ type: 'start', workspaceId: 'a'.repeat(32), organisationId: 'org-a', greet: true }) });
    await vi.waitFor(() => expect(fetchProvider).toHaveBeenCalledOnce());
    await connection.close(true);
    expect(fetchProvider.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    resolve({ status: 101, webSocket: provider } as unknown as Response);
    await start;
    expect(provider.close).toHaveBeenCalledExactlyOnceWith(1000, 'Stale');
    expect(provider.send).not.toHaveBeenCalled();
    expect(browser.send).not.toHaveBeenCalled();
  });

  it('records a configuration close before publishing ready', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const socket = new EventTarget();
    const ended = Object.assign(new Event('close'), { code: 1011, reason: 'upstream private details' });
    Object.assign(socket, { send: () => socket.dispatchEvent(ended) });
    const { connection } = baseConnection({ provider: socket, state: 'starting' });
    connection.options.nativeGreeting = true;
    await expect(connection.configureProvider(socket)).rejects.toThrow('Live voice provider disconnected');
    expect(info).toHaveBeenCalledExactlyOnceWith('live_voice_socket_status', {
      callId: 'voice-test', side: 'provider', event: 'close', code: 1011, phase: 'configure', client: 'ios', elapsedMs: expect.any(Number),
    });
  });
});
