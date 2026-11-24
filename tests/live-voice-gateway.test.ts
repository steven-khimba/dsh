import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  completedLiveVoiceSpeechResponse, LiveVoiceConnection, liveVoiceEnabled, liveVoiceWorkspaceSurface,
  normaliseLiveVoiceRuntimeReply, openProviderSocket,
  parseLiveVoiceClientEvent, reserveLiveVoiceAdmission, validLiveVoiceAudioFrame,
} from '../apps/gateway/src/live-voice.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

const enabled = { LIVE_VOICE_OPENAI_API_KEY: 'server-secret', LIVE_VOICE_ORGANISATIONS: 'org-a, org-b' };
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('live voice provider upgrade', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Model the native timeout with fake timers so this also catches an uncancellable timeout signal.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(milliseconds => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), milliseconds);
      return controller.signal;
    });
  });
  afterEach(() => { vi.useRealTimers(); });

  it('keeps the upgraded socket alive beyond the handshake timeout', async () => {
    const socket = { accept: vi.fn() };
    const fetchProvider = vi.fn<typeof fetch>().mockResolvedValue({ status: 101, webSocket: socket } as unknown as Response);
    vi.stubGlobal('fetch', fetchProvider);

    expect(await openProviderSocket('https://speech.example/realtime', 'test-key')).toBe(socket);
    await vi.advanceTimersByTimeAsync(15_001);
    expect(socket.accept).toHaveBeenCalledOnce();
    expect(fetchProvider.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
  });

  it('still aborts a provider handshake that stalls', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>((_input, init) => new Promise((_resolve, reject) => {
      const signal = init?.signal;
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    })));

    const handshake = openProviderSocket('https://speech.example/realtime', 'test-key');
    const failure = expect(handshake).rejects.toThrow('Live voice provider handshake timed out');
    await vi.advanceTimersByTimeAsync(15_000);
    await failure;
  });
});

describe('live voice gateway surface', () => {
  it('is disabled unless both the server key and exact organisation allowlist entry are present', () => {
    expect(liveVoiceEnabled(enabled, 'org-a')).toBe(true);
    expect(liveVoiceEnabled(enabled, 'org')).toBe(false);
    expect(liveVoiceEnabled({ ...enabled, LIVE_VOICE_OPENAI_API_KEY: '' }, 'org-a')).toBe(false);
    expect(liveVoiceEnabled({ ...enabled, LIVE_VOICE_ORGANISATIONS: undefined }, 'org-a')).toBe(false);
  });

  it('requires trusted workspace and organisation context in the first command', () => {
    const start = { type: 'start', workspaceId: 'a'.repeat(32), organisationId: 'org-a', sourceSessionId: 'chat-1' };
    expect(parseLiveVoiceClientEvent(JSON.stringify(start))).toEqual(start);
    expect(parseLiveVoiceClientEvent(JSON.stringify({ ...start, workspaceId: 'b'.repeat(31) }))).toBeUndefined();
    expect(parseLiveVoiceClientEvent(JSON.stringify({ ...start, organisationId: '' }))).toBeUndefined();
    expect(parseLiveVoiceClientEvent(JSON.stringify({ ...start, extra: true }))).toBeUndefined();
    expect(parseLiveVoiceClientEvent('x'.repeat(2049))).toBeUndefined();
  });

  it('bounds PCM frames and exposes only the fixed same-origin worklet', async () => {
    expect(validLiveVoiceAudioFrame(new ArrayBuffer(2))).toBe(true);
    expect(validLiveVoiceAudioFrame(new ArrayBuffer(3))).toBe(false);
    expect(validLiveVoiceAudioFrame(new ArrayBuffer(64 * 1024 + 2))).toBe(false);
    expect(validLiveVoiceAudioFrame(new Uint8Array(2))).toBe(false);
    const worklet = liveVoiceWorkspaceSurface(new Request('https://workspace.test/api/voice/live-worklet.js'), enabled, 'org-a')!;
    expect(worklet.status).toBe(200);
    expect(worklet.headers.get('x-content-type-options')).toBe('nosniff');
    const source = await worklet.text();
    expect(source).toContain("registerProcessor('dsh-live-voice-capture'");
    expect(source).not.toMatch(/fetch|cookie|authorization/iu);
    expect(liveVoiceWorkspaceSurface(new Request('https://workspace.test/api/voice/live-worklet.js'), enabled, 'org-c')?.status).toBe(404);
    expect(liveVoiceWorkspaceSurface(new Request('https://workspace.test/api/voice/live'), enabled, 'org-a')?.status).toBe(426);
    expect(liveVoiceWorkspaceSurface(new Request('https://workspace.test/api/voice/live', {
      headers: { upgrade: 'websocket' },
    }), enabled, 'org-a')).toBeUndefined();
  });

  it('derives handoff labels from the fixed allowlist and discards raw URLs', () => {
    expect(normaliseLiveVoiceRuntimeReply({ text: 'Done', handoffs: [
      { label: 'Ignore me', destination: '#properties' },
      { label: 'Open attacker', destination: 'https://evil.example/' },
      { label: 'Ignore me too', destination: '#todo', todoTitle: 'Call the vendor' },
    ] })).toEqual({ text: 'Done', handoffs: [
      { label: 'Open Properties', destination: '#properties' },
      { label: 'Review to-do', destination: '#todo', todoTitle: 'Call the vendor' },
    ] });
    expect(() => normaliseLiveVoiceRuntimeReply({ text: 'x', handoffs: Array(5).fill({ destination: '#today' }) })).toThrow();
    expect(() => normaliseLiveVoiceRuntimeReply({
      text: 'Secret model fallback', handoffs: [{ destination: 'https://evil.example/' }],
    })).toThrow(/permitted handoff/u);
  });

  it('accepts only a completed Realtime response as successful speech', () => {
    expect(completedLiveVoiceSpeechResponse({ status: 'completed' })).toBe(true);
    expect(completedLiveVoiceSpeechResponse({ status: 'failed' })).toBe(false);
    expect(completedLiveVoiceSpeechResponse({ status: 'incomplete' })).toBe(false);
    expect(completedLiveVoiceSpeechResponse(null)).toBe(false);
  });

  it('honours existing admissions and allows exactly 20 per UTC day', async () => {
    let value: unknown = { day: '2026-11-23', admissions: 3 };
    const storage = { transaction: async <T>(operation: (tx: any) => Promise<T>) => operation({
      get: async () => value, put: async (_key: string, next: unknown) => { value = next; },
    }) };
    const dayOne = Date.UTC(2026, 10, 23, 23, 59, 59, 999);
    for (let admissions = 4; admissions <= 20; admissions += 1) {
      expect(await reserveLiveVoiceAdmission(storage, dayOne)).toBe(true);
      expect(value).toEqual({ day: '2026-11-23', admissions });
    }
    expect(await reserveLiveVoiceAdmission(storage, dayOne)).toBe(false);
    expect(value).toEqual({ day: '2026-11-23', admissions: 20 });
    expect(await reserveLiveVoiceAdmission(storage, dayOne + 1)).toBe(true);
    expect(value).toEqual({ day: '2026-11-24', admissions: 1 });
  });
});

describe('live voice runtime attestation', () => {
  it('reserves the one-voice negotiation slot before its first await', async () => {
    const { workspace, env } = await createWorkspaceFixture();
    env.LIVE_VOICE_OPENAI_API_KEY = 'server-secret'; env.LIVE_VOICE_ORGANISATIONS = 'org-a';
    const current = await (workspace as any).record();
    let release!: (value: unknown) => void;
    const held = new Promise(resolve => { release = resolve; });
    vi.spyOn(workspace as any, 'record').mockReturnValueOnce(held as never);
    const request = new Request('https://workspace.test/api/voice/live', { headers: { upgrade: 'websocket' } });
    const first = (workspace as any).liveVoiceRequest(request, 'a'.repeat(43), 'b'.repeat(43));
    const second = await (workspace as any).liveVoiceRequest(request, 'a'.repeat(43), 'b'.repeat(43));
    expect(second.status).toBe(409);
    release(current);
    expect((await first).status).toBe(401);
  });

  it('rejects browser-reported tenant context before reserving runtime or budget', async () => {
    const { workspace, row, values } = await createWorkspaceFixture();
    const start = (workspaceId: string, organisationId: string) => (workspace as any).startLiveVoiceRun({
      voiceId: `voice-${crypto.randomUUID()}`, workspaceId, organisationId,
    }, async () => true);
    await expect(start('b'.repeat(32), row.organisation_id)).rejects.toThrow(/another workspace/u);
    await expect(start(row.id, 'org-b')).rejects.toThrow(/another workspace/u);
    expect(values.has('liveVoiceBudget')).toBe(false);
    expect((workspace as any).liveVoiceRuns.size).toBe(0);
  });

  it('fails closed for an unreserved voice identity and never calls the provider', async () => {
    const { workspace } = await createWorkspaceFixture({ runtimeMocks: false });
    const provider = vi.fn();
    vi.stubGlobal('fetch', provider);
    const response = await workspace.runtimeRequest(new Request('http://office.internal/anthropic/v1/messages', {
      method: 'POST', headers: { 'x-deepseek-harness-session-id': `voice-${crypto.randomUUID()}` },
      body: JSON.stringify({ model: 'deepseek-flash', max_tokens: 1024, stream: true,
        messages: [{ role: 'user', content: 'Hello' }] }),
    }), 'current');
    expect(response.status).toBe(403);
    expect(provider).not.toHaveBeenCalled();
  });

  it('routes an attested voice request without preparing or persisting a trace', async () => {
    const { workspace } = await createWorkspaceFixture({ runtimeMocks: false });
    const voiceId = `voice-${crypto.randomUUID()}`;
    (workspace as any).liveVoiceRuns.set(voiceId, { epoch: 'current', lifetime: new AbortController(), authorised: async () => true });
    const prepareTrace = vi.spyOn(workspace as any, 'prepareTrace');
    const provider = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', provider);
    const response = await workspace.runtimeRequest(new Request('http://office.internal/anthropic/v1/messages', {
      method: 'POST', headers: { 'x-deepseek-harness-session-id': voiceId },
      body: JSON.stringify({ model: 'deepseek-flash', max_tokens: 1024, stream: true,
        messages: [{ role: 'user', content: 'Summarise this' }] }),
    }), 'current');
    expect(response.status).toBe(204);
    expect(provider).toHaveBeenCalledOnce();
    expect(prepareTrace).not.toHaveBeenCalled();
  });

  it('allows only attested GET reads through the owning To-Do service', async () => {
    const { workspace } = await createWorkspaceFixture();
    const created = await workspace.todoRequest(new Request('http://office.internal/todo/tasks', {
      method: 'POST', body: JSON.stringify({ title: 'Call the vendor' }),
    }));
    expect(created.status).toBe(201);
    const taskId = ((await created.json()) as { task: { id: string } }).task.id;
    const voiceId = `voice-${crypto.randomUUID()}`;
    (workspace as any).liveVoiceRuns.set(voiceId, { epoch: 'current', lifetime: new AbortController(), authorised: async () => true });
    const request = (path: string, method = 'GET') => workspace.runtimeRequest(new Request(`http://office.internal${path}`, {
      method, headers: { 'x-office-session-id': voiceId }, ...(method === 'GET' ? {} : { body: '{}' }),
    }), 'current');
    expect((await request('/todo/tasks')).status).toBe(200);
    expect((await request(`/todo/tasks/${taskId}`)).status).toBe(200);
    expect((await request('/todo/preferences')).status).toBe(200);
    expect((await request('/todo/tasks', 'POST')).status).toBe(403);
    expect((await request('/todo/tasks/due-summary')).status).toBe(403);
  });

  it('blocks browser and runtime attempts to reach the private live-voice bridge', async () => {
    const { workspace } = await createWorkspaceFixture();
    expect((await workspace.runtimeRequest(new Request('http://office.internal/__office/live-voice/start', {
      method: 'POST', body: '{}',
    }), 'current')).status).toBe(403);
    expect((await workspace.fetch(new Request('https://workspace.test/__office/live-voice/start', { headers: {
      'x-office-session-hash': 'a'.repeat(43), 'x-office-workspace-grant-hash': 'b'.repeat(43),
    } }))).status).toBe(403);
  });
});

describe('live voice connection races', () => {
  it('reports an exhausted daily allowance without launching a runtime or provider', async () => {
    const { workspace, row, values } = await createWorkspaceFixture();
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 24, 12));
    values.set('liveVoiceBudget', { day: '2026-11-24', admissions: 20 });
    const launch = vi.spyOn(workspace, 'launch');
    const provider = vi.fn();
    vi.stubGlobal('fetch', provider);
    const close = vi.fn();
    const authorised = async () => true;
    const connection = Object.create(LiveVoiceConnection.prototype) as any;
    Object.assign(connection, {
      state: 'opening', generation: 0, voiceId: `voice-${crypto.randomUUID()}`, close,
      options: { authorised, runtime: {
        start: (input: Record<string, unknown>) => (workspace as any).startLiveVoiceRun(input, authorised),
      } },
    });
    await connection.receive({ data: JSON.stringify({
      type: 'start', workspaceId: row.id, organisationId: row.organisation_id,
    }) });
    expect(close).toHaveBeenCalledExactlyOnceWith(false, 'Daily live voice limit reached (20 starts). Resets at midnight UTC.');
    expect(launch).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
  });

  it('selects ArrayBuffer delivery before accepting the browser PCM socket', async () => {
    const { env } = await createWorkspaceFixture();
    const browser = {
      binaryType: 'blob',
      accept: vi.fn(() => { expect(browser.binaryType).toBe('arraybuffer'); }),
      addEventListener: vi.fn(),
      close: vi.fn(),
    };
    vi.stubGlobal('WebSocketPair', class { 0 = {}; 1 = browser; });
    vi.stubGlobal('Response', class { readonly status = 101; });
    const connection = new LiveVoiceConnection({
      env: { ...env, ...enabled },
      runtime: {
        start: vi.fn(), turn: vi.fn(), end: vi.fn(), stop: vi.fn(),
      },
      authorised: async () => true,
      onClosed: vi.fn(),
    });
    await connection.close(false);
    expect(browser.accept).toHaveBeenCalledOnce();
  });

  it('does not let a duplicate provider item claim the next commit', () => {
    const connection = Object.create(LiveVoiceConnection.prototype) as any;
    Object.assign(connection, {
      state: 'active', browserOpen: false,
      pendingCommits: [{ turnId: 'one' }, { turnId: 'two' }],
      completedTranscripts: new Map(), failedTranscripts: new Set(), processedItems: new Set(), queuedTurns: [],
    });
    const committed = { data: JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'provider-item' }) };
    connection.receiveProvider(committed);
    connection.receiveProvider(committed);
    expect(connection.pendingCommits).toEqual([
      { turnId: 'one', itemId: 'provider-item', transcript: undefined, failed: false },
      { turnId: 'two' },
    ]);
  });

  it('does not let stale provider completions block the assigned item or surface stale deltas', () => {
    const send = vi.fn();
    const admitTurn = vi.fn();
    const connection = Object.create(LiveVoiceConnection.prototype) as any;
    Object.assign(connection, {
      state: 'active', browserOpen: true, send, admitTurn,
      pendingCommits: [{ turnId: 'one', itemId: 'assigned' }],
      completedTranscripts: new Map(Array.from({ length: 8 }, (_, index) => [`stale-${index}`, 'stale'])),
      failedTranscripts: new Set(), processedItems: new Set(), queuedTurns: [],
    });
    connection.receiveProvider({ data: JSON.stringify({
      type: 'conversation.item.input_audio_transcription.delta', item_id: 'stale-0', delta: 'ignore',
    }) });
    connection.receiveProvider({ data: JSON.stringify({
      type: 'conversation.item.input_audio_transcription.delta', item_id: 'assigned', delta: 'hel',
    }) });
    connection.receiveProvider({ data: JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed', item_id: 'assigned', transcript: 'hello',
    }) });
    expect(send).toHaveBeenCalledWith({ type: 'transcript', text: 'hel', final: false });
    expect(send).toHaveBeenCalledWith({ type: 'transcript', text: 'hello', final: true });
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ text: 'ignore' }));
    expect(admitTurn).toHaveBeenCalledWith('one', 'hello');
  });

  it('ends transcription cleanly when the provider returns an error event', () => {
    const connection = Object.create(LiveVoiceConnection.prototype) as any;
    Object.assign(connection, {
      state: 'active', fail: vi.fn(), finish: vi.fn(), pendingCommits: [],
      completedTranscripts: new Map(), failedTranscripts: new Set(), processedItems: new Set(), queuedTurns: [],
    });
    connection.receiveProvider({ data: JSON.stringify({ type: 'error', error: { message: 'internal detail' } }) });
    expect(connection.fail).toHaveBeenCalledWith('Live transcription failed.');
    expect(connection.finish).toHaveBeenCalledOnce();
  });

  it('removes only a rejected manual commit before assigning the next provider item', () => {
    const send = vi.fn();
    const admitTurn = vi.fn();
    const provider = { send: vi.fn(), close: vi.fn() };
    const connection = Object.create(LiveVoiceConnection.prototype) as any;
    Object.assign(connection, {
      state: 'active', browserOpen: true, bufferedAudio: true, committedTurns: 0, commitAttempts: 0,
      send, admitTurn, finish: vi.fn(), provider, pendingCommits: [], queuedTurns: [],
      completedTranscripts: new Map(), failedTranscripts: new Set(), processedItems: new Set(),
      failedCommitEvents: new Set(),
    });
    connection.commit();
    connection.bufferedAudio = true;
    connection.commit();
    const commits = provider.send.mock.calls.map(([raw]) => JSON.parse(raw));
    expect(commits).toHaveLength(2);
    expect(commits.every(commit => commit.type === 'input_audio_buffer.commit'
      && /^commit-[0-9a-f-]{36}$/u.test(commit.event_id))).toBe(true);
    const rejected = connection.pendingCommits[0];
    const accepted = connection.pendingCommits[1];
    const providerError = { data: JSON.stringify({
      type: 'error', error: { event_id: rejected.commitEventId, message: 'buffer too small' },
    }) };
    connection.receiveProvider(providerError);
    connection.receiveProvider(providerError);
    expect(connection.pendingCommits).toEqual([accepted]);
    expect(connection.finish).not.toHaveBeenCalled();
    connection.receiveProvider({ data: JSON.stringify({
      type: 'input_audio_buffer.committed', item_id: 'accepted-item',
    }) });
    connection.receiveProvider({ data: JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'accepted-item', transcript: 'next request',
    }) });
    expect(admitTurn).toHaveBeenCalledWith(accepted.turnId, 'next request');
    expect(connection.pendingCommits).toEqual([]);
    expect(() => connection.receiveProvider({ data: 'null' })).not.toThrow();
  });

  it('preserves accepted-turn capacity through more than 64 refused commit attempts', () => {
    const send = vi.fn();
    const admitTurn = vi.fn();
    const provider = { send: vi.fn(), close: vi.fn() };
    const connection = Object.create(LiveVoiceConnection.prototype) as any;
    Object.assign(connection, {
      state: 'active', browserOpen: true, bufferedAudio: false, committedTurns: 0, commitAttempts: 0,
      send, admitTurn, finish: vi.fn(), provider, pendingCommits: [], queuedTurns: [],
      completedTranscripts: new Map(), failedTranscripts: new Set(), processedItems: new Set(),
      failedCommitEvents: new Set(),
    });
    for (let index = 0; index < 65; index += 1) {
      connection.bufferedAudio = true;
      connection.commit();
      const rejected = connection.pendingCommits[0];
      connection.receiveProvider({ data: JSON.stringify({
        type: 'error', error: { event_id: rejected.commitEventId, message: 'buffer too small' },
      }) });
      connection.receiveProvider({ data: JSON.stringify({
        type: 'error', error: { event_id: rejected.commitEventId, message: 'duplicate' },
      }) });
    }
    expect(connection.commitAttempts).toBe(65);
    expect(connection.committedTurns).toBe(0);
    expect(connection.failedCommitEvents.size).toBe(65);
    connection.bufferedAudio = true;
    connection.commit();
    const accepted = connection.pendingCommits[0];
    connection.receiveProvider({ data: JSON.stringify({
      type: 'input_audio_buffer.committed', item_id: 'accepted-after-refusals',
    }) });
    connection.receiveProvider({ data: JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'accepted-after-refusals', transcript: 'continue',
    }) });
    expect(admitTurn).toHaveBeenCalledWith(accepted.turnId, 'continue');
    expect(connection.finish).not.toHaveBeenCalled();
  });

  it('reports the hard session limit separately from temporary backpressure', () => {
    const send = vi.fn();
    const provider = { send: vi.fn(), close: vi.fn() };
    const connection = Object.create(LiveVoiceConnection.prototype) as any;
    Object.assign(connection, {
      state: 'active', browserOpen: true, bufferedAudio: true, committedTurns: 0, commitAttempts: 128,
      send, provider, pendingCommits: [], queuedTurns: [],
    });
    connection.commit();
    expect(provider.send).toHaveBeenCalledWith(JSON.stringify({ type: 'input_audio_buffer.clear' }));
    expect(send).toHaveBeenCalledWith({
      type: 'error', text: 'This voice session has reached its turn limit. End it to start a new one.',
    });
    expect(connection.pendingCommits).toEqual([]);
  });

  it('finishes accepted turns in order when End starts a graceful drain', async () => {
    let releaseFirst!: (value: { text: string }) => void;
    const first = new Promise<{ text: string }>(resolve => { releaseFirst = resolve; });
    const runtime = {
      turn: vi.fn(({ turnId }: { turnId: string }) => turnId === 'one'
        ? first : Promise.resolve({ text: 'Second answer' })),
      end: vi.fn(async () => ({ draining: false })),
      stop: vi.fn(async () => undefined),
    };
    const events: Array<{ type: string; text?: string }> = [];
    const provider = { send: vi.fn(), close: vi.fn() };
    const onClosed = vi.fn();
    const connection = Object.create(LiveVoiceConnection.prototype) as any;
    Object.assign(connection, {
      voiceId: 'voice-test', state: 'active', gracefulEnding: false, generation: 1, speechGeneration: 1,
      browserOpen: true, browser: { send: vi.fn((value: string) => { events.push(JSON.parse(value)); }), close: vi.fn() },
      bufferedAudio: false, committedAudioBytes: 0, committedTurns: 0,
      pendingCommits: [], completedTranscripts: new Map(), failedTranscripts: new Set(), processedItems: new Set(),
      failedCommitEvents: new Set(),
      queuedTurns: [], provider, startedAt: Date.now(), options: {
        env: { LIVE_VOICE_OPENAI_API_KEY: 'server-secret' }, runtime, authorised: async () => true, onClosed,
      },
    });
    connection.speak = vi.fn();
    connection.admitTurn('one', 'first');
    connection.admitTurn('two', 'second');
    connection.finish();
    expect(connection.gracefulEnding).toBe(true);
    expect(connection.queuedTurns).toEqual([{ turnId: 'two', text: 'second' }]);
    releaseFirst({ text: 'First answer' });
    await connection.finalising;
    expect(runtime.turn.mock.calls.map(([input]) => input.turnId)).toEqual(['one', 'two']);
    expect(events.filter(event => event.type === 'reply').map(event => event.text))
      .toEqual(['First answer', 'Second answer']);
    expect(connection.speak).not.toHaveBeenCalled();
    expect(runtime.end).toHaveBeenCalledOnce();
    expect(onClosed).toHaveBeenCalledOnce();
  });

  it('treats speech playback failure as recoverable after the text reply succeeds', async () => {
    const send = vi.fn();
    const connection = Object.create(LiveVoiceConnection.prototype) as any;
    Object.assign(connection, {
      voiceId: 'voice-test', state: 'active', gracefulEnding: false, send,
      options: { runtime: { turn: vi.fn(async () => ({ text: 'The answer' })) } },
      speak: vi.fn(async () => { throw new Error('TTS unavailable'); }),
    });
    await connection.runTurn('one', 'question');
    expect(send.mock.calls.map(([event]) => event)).toEqual([
      { type: 'thinking' },
      { type: 'reply', text: 'The answer' },
      { type: 'error', text: 'Voice playback was unavailable. The answer is on screen.' },
      { type: 'idle' },
    ]);
  });

  it('closes the browser immediately when runtime cleanup is slow', async () => {
    let release!: () => void;
    const stopped = new Promise<void>(resolve => { release = resolve; });
    const browser = { send: vi.fn(), close: vi.fn() };
    const onClosed = vi.fn();
    const connection = Object.create(LiveVoiceConnection.prototype) as any;
    Object.assign(connection, {
      voiceId: 'voice-test', state: 'active', gracefulEnding: false, generation: 1, speechGeneration: 1,
      browserOpen: true, browser, pendingCommits: [], queuedTurns: [],
      completedTranscripts: new Map(), failedTranscripts: new Set(), failedCommitEvents: new Set(),
      options: { runtime: { stop: vi.fn(() => stopped) }, onClosed },
    });
    const closing = connection.close(true, 'Your workspace session ended.');
    expect(connection.state).toBe('closed');
    expect(browser.send).toHaveBeenCalledWith(JSON.stringify({
      type: 'error', text: 'Your workspace session ended.',
    }));
    expect(browser.close).toHaveBeenCalledOnce();
    expect(onClosed).not.toHaveBeenCalled();
    release();
    await closing;
    expect(onClosed).toHaveBeenCalledOnce();
  });

  it('fences audio and queued turns before awaiting Stop', async () => {
    let release!: () => void;
    const stopped = new Promise<void>(resolve => { release = resolve; });
    const provider = { send: vi.fn(), close: vi.fn() };
    const onClosed = vi.fn();
    const connection = Object.create(LiveVoiceConnection.prototype) as any;
    Object.assign(connection, {
      state: 'active', generation: 1, speechGeneration: 1, browserOpen: false, bufferedAudio: true,
      pendingCommits: [{ turnId: 'one' }], queuedTurns: [{ turnId: 'two', text: 'queued' }],
      completedTranscripts: new Map(), failedTranscripts: new Set(), processedItems: new Set(), failedCommitEvents: new Set(),
      provider, browser: { close: vi.fn() }, options: {
        runtime: { stop: vi.fn(() => stopped) }, onClosed, authorised: async () => true,
      },
    });
    const stopping = connection.stop();
    expect(connection.state).toBe('ending');
    expect(connection.bufferedAudio).toBe(false);
    expect(connection.pendingCommits).toEqual([]);
    expect(connection.queuedTurns).toEqual([]);
    expect(provider.close).toHaveBeenCalledOnce();
    await connection.receive({ data: new ArrayBuffer(2) });
    expect(provider.send).toHaveBeenCalledTimes(1);
    release();
    await stopping;
    expect(connection.state).toBe('closed');
    expect(onClosed).toHaveBeenCalledOnce();
  });

  it('does not resume an End drain after Stop closes the connection', async () => {
    let release!: () => void;
    const activeTurn = new Promise<void>(resolve => { release = resolve; });
    const runtime = { end: vi.fn(async () => ({ draining: false })) };
    const connection = Object.create(LiveVoiceConnection.prototype) as any;
    Object.assign(connection, {
      state: 'ending', gracefulEnding: true, generation: 4, activeTurn, startedAt: Date.now(), options: { runtime },
    });
    const drain = connection.drain(4);
    connection.state = 'closed'; connection.generation = 5;
    release();
    await drain;
    expect(connection.state).toBe('closed');
    expect(runtime.end).not.toHaveBeenCalled();
  });

  it('gives an accepted turn a separate settlement grace at the ten-minute capture limit', async () => {
    let release!: () => void;
    const activeTurn = new Promise<void>(resolve => { release = resolve; });
    const runtime = { end: vi.fn(async () => ({ draining: false })) };
    const connection = Object.create(LiveVoiceConnection.prototype) as any;
    Object.assign(connection, {
      state: 'ending', gracefulEnding: true, generation: 4, activeTurn,
      startedAt: Date.now() - 10 * 60 * 1000, send: vi.fn(), close: vi.fn(),
      options: { runtime, authorised: async () => true },
    });
    const drain = connection.drain(4);
    connection.activeTurn = undefined;
    release();
    await drain;
    expect(runtime.end).toHaveBeenCalledOnce();
    expect(connection.send).toHaveBeenCalledWith({ type: 'done' });
    expect(connection.close).toHaveBeenCalledWith(false);
  });
});
