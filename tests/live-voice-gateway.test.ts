import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LiveVoiceConnection, liveVoiceEnabled, liveVoiceWorkspaceSurface,
  normaliseLiveVoiceRuntimeReply, openProviderSocket,
  parseLiveVoiceClientEvent, reserveLiveVoiceAdmission, validLiveVoiceAudioFrame,
} from '../apps/gateway/src/live-voice.js';
import { activeTurn, baseConnection, liveVoiceTestEnv as enabled } from './live-voice-gateway-fixture.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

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
    expect(parseLiveVoiceClientEvent(JSON.stringify({ ...start, greet: true }))).toEqual({ ...start, greet: true });
    expect(parseLiveVoiceClientEvent(JSON.stringify({ ...start, greet: 'true' }))).toBeUndefined();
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

  it('honours usage at the old cap and allows exactly 40 starts per UTC day', async () => {
    let value: unknown = { day: '2026-11-23', admissions: 20 };
    const storage = { transaction: async <T>(operation: (tx: any) => Promise<T>) => operation({
      get: async () => value, put: async (_key: string, next: unknown) => { value = next; },
    }) };
    const dayOne = Date.UTC(2026, 10, 23, 23, 59, 59, 999);
    for (let admissions = 21; admissions <= 40; admissions += 1) {
      expect(await reserveLiveVoiceAdmission(storage, dayOne)).toBe(true);
      expect(value).toEqual({ day: '2026-11-23', admissions });
    }
    expect(await reserveLiveVoiceAdmission(storage, dayOne)).toBe(false);
    expect(value).toEqual({ day: '2026-11-23', admissions: 40 });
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

  it('reads earlier saved chat only while the owning live voice lease is authorised', async () => {
    const { workspace, row } = await createWorkspaceFixture();
    const owner = workspace as any;
    owner.store.createSession({ header: { id: 'prior-chat', createdAt: 1 } });
    owner.store.append('prior-chat', [{ seq: 0, time: 1, type: 'session/title', data: { title: 'Prior valuation' } }, {
      seq: 1, time: 2, type: 'user/message', surfaceOp: 'append',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Please prepare a property valuation.' }] },
    }]);
    const voiceId = `voice-${crypto.randomUUID()}`;
    const authorised = vi.fn(async () => true);
    await owner.startLiveVoiceRun({ voiceId, workspaceId: row.id, organisationId: row.organisation_id }, authorised);
    expect(await owner.readSavedVoiceChat(voiceId, { mode: 'latest_chat' })).toMatchObject({
      status: 'found', conversation: { conversationId: 'prior-chat', title: 'Prior valuation' },
    });
    expect(await owner.readSavedVoiceChat(voiceId, { mode: 'conversation' })).toMatchObject({ status: 'found' });
    authorised.mockResolvedValue(false);
    await expect(owner.readSavedVoiceChat(voiceId, { mode: 'conversation' })).rejects.toThrow('authority expired');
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
    values.set('liveVoiceBudget', { day: '2026-11-24', admissions: 40 });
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
    expect(close).toHaveBeenCalledExactlyOnceWith(false, 'Daily live voice limit reached (40 starts). Resets at midnight UTC.');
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

  const pendingCommit = (id: string, index: number) => {
    let resolve!: () => void;
    const acknowledge = vi.fn(() => resolve());
    return {
      id, startedAt: index, index,
      acknowledged: new Promise<void>(done => { resolve = done; }), acknowledge,
    };
  };

  const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    return { promise: new Promise<T>(done => { resolve = done; }), resolve };
  };

  it('streams provider PCM over the same socket without exposing transcript or reply text', () => {
    const send = vi.fn();
    const turn = activeTurn({ responseId: 'response-one' });
    const { connection, browser } = baseConnection({ activeTurn: turn, send });
    connection.receiveProvider(JSON.stringify({
      type: 'response.output_audio.delta', response_id: 'response-one', item_id: 'assistant-audio',
      content_index: 2, delta: btoa(String.fromCharCode(1, 0, 2, 0)),
    }));
    expect(browser.send).toHaveBeenCalledOnce();
    expect(browser.send.mock.calls[0]?.[0]).toEqual(new Uint8Array([1, 0, 2, 0]));
    expect(send).toHaveBeenCalledExactlyOnceWith({
      type: 'speaking', playbackSegment: expect.any(String),
    });
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ text: expect.anything() }));
  });

  it('runs only an exact validated workspace tool after a completed response and exposes handoffs only', async () => {
    const send = vi.fn();
    const turn = activeTurn({ responseId: 'response-one', firstAudioAt: Date.now() });
    const { connection, provider, runtime } = baseConnection({ activeTurn: turn, send });
    runtime.turn.mockResolvedValue({
      text: '€510,000 synthetic indication', handoffs: [{ label: 'Open Properties', destination: '#properties' }],
    });
    connection.receiveProvider(JSON.stringify({
      type: 'response.done', response: { id: 'response-one', status: 'completed', output: [{
        id: 'tool-item', type: 'function_call', call_id: 'call-one', name: 'ask_reagent_workspace',
        arguments: JSON.stringify({ request: 'Value 14 Example Road using current workspace facts' }),
      }] },
    }));
    await vi.waitFor(() => expect(runtime.turn).toHaveBeenCalledOnce());
    expect(send.mock.calls.slice(0, 3)).toEqual([
      [{ type: 'idle' }], [{ type: 'thinking' }], [{ type: 'working', workspacePending: true, activitySound: false }],
    ]);
    expect(runtime.turn).toHaveBeenCalledWith({
      voiceId: 'voice-test', turnId: 'commit-one', text: 'Value 14 Example Road using current workspace facts',
      signal: expect.any(AbortSignal),
    });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({
      type: 'reply', handoffs: [{ label: 'Open Properties', destination: '#properties' }],
    }));
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ text: expect.anything() }));
    await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(2));
    const output = JSON.parse(provider.send.mock.calls[0]![0]);
    expect(output).toMatchObject({
      type: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'call-one' },
    });
    expect(JSON.parse(output.item.output)).toEqual({ answer: '€510,000 synthetic indication', reviewOnScreen: true });
    expect(JSON.parse(provider.send.mock.calls[1]![0])).toMatchObject({
      type: 'response.create', response: { tool_choice: 'none' },
    });
    clearTimeout(connection.activeTurn?.responseTimer);
  });

  const navigationDone = (args: Record<string, unknown>) => JSON.stringify({
    type: 'response.done', response: { id: 'response-one', status: 'completed', output: [{
      id: 'tool-item', type: 'function_call', call_id: 'call-one', name: 'open_reagent_workflow',
      arguments: JSON.stringify(args),
    }] },
  });

  it('reports available status without accepting a notification or starting work', () => {
    const turn = activeTurn({ responseId: 'response-one' });
    const { connection, provider, runtime } = baseConnection({ activeTurn: turn });
    connection.receiveProvider(JSON.stringify({
      type: 'response.done', response: { id: 'response-one', status: 'completed', output: [{
        id: 'tool-item', type: 'function_call', call_id: 'call-status', name: 'reagent_workspace_status', arguments: '{}',
      }] },
    }));
    const output = JSON.parse(provider.send.mock.calls[0]![0]);
    expect(JSON.parse(output.item.output)).toEqual({ status: 'none', scope: 'current_call', notificationDelivery: 'unavailable' });
    expect(runtime.turn).not.toHaveBeenCalled();
    clearTimeout(connection.activeTurn?.responseTimer);
  });

  it('answers a callback about the last valuation with one scoped history read and no workspace turn', async () => {
    const turn = activeTurn({ responseId: 'response-one' });
    const { connection, provider, runtime } = baseConnection({ activeTurn: turn });
    const result = { status: 'found', conversation: { title: 'Example Road valuation', valuation: 'failed' } };
    const history = vi.fn(async () => result);
    connection.options.runtime.chatHistory = history;
    connection.receiveProvider(JSON.stringify({
      type: 'response.done', response: { id: 'response-one', status: 'completed', output: [{
        id: 'history-tool-call', type: 'function_call', call_id: 'call-history', name: 'read_reagent_chat_history',
        arguments: JSON.stringify({ mode: 'latest_chat', query: 'property valuation' }),
      }] },
    }));
    await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(2));
    expect(history).toHaveBeenCalledWith({ voiceId: 'voice-test', request: { mode: 'latest_chat', query: 'property valuation' } });
    expect(runtime.turn).not.toHaveBeenCalled();
    const output = JSON.parse(provider.send.mock.calls[0]![0]);
    expect(JSON.parse(output.item.output)).toEqual({ chatHistory: result });
    expect(JSON.parse(provider.send.mock.calls[1]![0])).toMatchObject({
      type: 'response.create', response: { tool_choice: 'none', instructions: expect.stringContaining('only as historical data') },
    });
    connection.settleTurn(turn, 'completed');
    expect(connection.contextTurns.flat()).toEqual(['user-one']);
  });

  it('withholds saved excerpts if the caller interrupts the history read', async () => {
    const turn = activeTurn({ responseId: 'response-one' });
    const { connection, provider } = baseConnection({ activeTurn: turn });
    let resolveRead!: (result: unknown) => void;
    const read = new Promise(resolve => { resolveRead = resolve; });
    connection.options.runtime.chatHistory = () => read;
    connection.receiveProvider(JSON.stringify({
      type: 'response.done', response: { id: 'response-one', status: 'completed', output: [{
        id: 'history-tool-call', type: 'function_call', call_id: 'call-history', name: 'read_reagent_chat_history',
        arguments: JSON.stringify({ mode: 'latest_call' }),
      }] },
    }));
    connection.interrupt(0, true);
    resolveRead({ status: 'found', conversation: { title: 'Private earlier call' } });
    await turn.settled;
    expect(provider.send).not.toHaveBeenCalled();
    expect(connection.contextTurns.flat()).toEqual(['user-one']);
  });

  it('offers the verified Valuations link without a workspace agent turn', async () => {
    const send = vi.fn();
    const { connection, provider, runtime } = baseConnection({ activeTurn: activeTurn({ responseId: 'response-one' }), send });
    const authorised = vi.fn(async () => true);
    connection.options.authorised = authorised;
    connection.receiveProvider(navigationDone({ workflow: 'valuations' }));
    await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(2));
    expect(authorised).toHaveBeenCalledOnce();
    expect(runtime.turn).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith({ type: 'reply', handoffs: [{ label: 'Open Valuations', destination: '#properties/valuations' }] });
    expect(JSON.parse(provider.send.mock.calls[1]![0])).toMatchObject({
      type: 'response.create', response: { tool_choice: 'none', instructions: expect.stringContaining('one short sentence') },
    });
    clearTimeout(connection.activeTurn?.responseTimer);
  });

  it('rejects a navigation workflow outside the allowlist', async () => {
    const send = vi.fn();
    const { connection, provider, runtime } = baseConnection({ activeTurn: activeTurn({ responseId: 'response-one' }), send });
    connection.receiveProvider(navigationDone({ workflow: 'https://untrusted.example/' }));
    await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(2));
    expect(runtime.turn).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'reply' }));
    expect(JSON.parse(JSON.parse(provider.send.mock.calls[0]![0]).item.output)).toEqual({
      error: 'I couldn’t complete the workspace request. You can try again.',
    });
    clearTimeout(connection.activeTurn?.responseTimer);
  });

  it('does not send the navigation link when the workspace lease has expired', async () => {
    const send = vi.fn();
    const { connection, provider, runtime } = baseConnection({ activeTurn: activeTurn({ responseId: 'response-one' }), send });
    connection.options.authorised = async () => false;
    connection.receiveProvider(navigationDone({ workflow: 'valuations' }));
    await vi.waitFor(() => expect(runtime.stop).toHaveBeenCalledOnce());
    expect(runtime.turn).not.toHaveBeenCalled();
    expect(provider.send).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'reply' }));
    expect(connection.state).toBe('closed');
  });

  it.each([
    ['failed response', 'failed', [{ id: 'tool-item', type: 'function_call', call_id: 'call', name: 'ask_reagent_workspace', arguments: '{"request":"secret"}' }]],
    ['wrong tool', 'completed', [{ id: 'tool-item', type: 'function_call', call_id: 'call', name: 'other_tool', arguments: '{"request":"secret"}' }]],
    ['multiple tools', 'completed', [
      { id: 'tool-one', type: 'function_call', call_id: 'call-one', name: 'ask_reagent_workspace', arguments: '{"request":"one"}' },
      { id: 'tool-two', type: 'function_call', call_id: 'call-two', name: 'ask_reagent_workspace', arguments: '{"request":"two"}' },
    ]],
    ['malformed extra tool', 'completed', [
      { id: 'tool-one', type: 'function_call', call_id: 'call-one', name: 'ask_reagent_workspace', arguments: '{"request":"one"}' },
      { id: 'tool-two', type: 'function_call', call_id: 'call-two', name: 'ask_reagent_workspace', arguments: '' },
    ]],
    ['invalid arguments', 'completed', [{ id: 'tool-item', type: 'function_call', call_id: 'call', name: 'ask_reagent_workspace', arguments: '{"request":"ok","extra":true}' }]],
  ])('fails safely without running a workspace request for %s', async (name, status, output) => {
    const turn = activeTurn({ responseId: 'response-one' });
    const { connection, runtime } = baseConnection({ activeTurn: turn, send: vi.fn() });
    connection.receiveProvider(JSON.stringify({ type: 'response.done', response: { id: 'response-one', status, output } }));
    await Promise.resolve();
    expect(runtime.turn).not.toHaveBeenCalled();
    if (name === 'invalid arguments') {
      await vi.waitFor(() => expect(connection.activeTurn?.continuation).toBe(true));
      clearTimeout(connection.activeTurn?.responseTimer);
    } else {
      expect(connection.activeTurn).toBeUndefined();
    }
  });

  it('evicts complete old turns while bounding prior conversation references', () => {
    const turn = activeTurn({ items: ['current-user', 'current-tool-output'], continuation: true });
    const { connection, provider } = baseConnection({
      activeTurn: turn,
      contextTurns: [
        ['evicted-user', 'evicted-tool-call', 'evicted-tool-result'],
        ...Array.from({ length: 22 }, (_, index) => [`old-${index}-user`, `old-${index}-assistant`]),
      ],
      send: vi.fn(),
    });
    connection.settleTurn(turn, 'completed');
    const retained = connection.contextTurns.flat();
    expect(retained).toHaveLength(46);
    expect(retained).not.toContain('evicted-user');
    expect(retained).not.toContain('evicted-tool-call');
    expect(retained).not.toContain('evicted-tool-result');
    expect(connection.contextTurns.at(-1)).toEqual(['current-user', 'current-tool-output']);
    const next = activeTurn({ id: 'commit-two', itemId: 'current-user-two', items: ['current-user-two'] });
    connection.activeTurn = next;
    connection.createResponse(next);
    const event = JSON.parse(provider.send.mock.calls.at(-1)![0]);
    expect(event.response.input).toHaveLength(47);
    expect(event.response.input[0]).toEqual({ type: 'item_reference', id: 'old-0-user' });
    expect(event.response.input.at(-1)).toEqual({ type: 'item_reference', id: 'current-user-two' });
  });

  it('treats a completed response with no delivered audio or tool as recoverable failure', () => {
    const send = vi.fn();
    const turn = activeTurn({ responseId: 'response-one' });
    const { connection } = baseConnection({ activeTurn: turn, send });
    connection.receiveProvider(JSON.stringify({
      type: 'response.done', response: { id: 'response-one', status: 'completed', output: [] },
    }));
    expect(send).toHaveBeenCalledWith({
      type: 'error', text: 'Reagent could not speak that reply. Please try again.',
    });
    expect(connection.activeTurn).toBeUndefined();
  });

  it('rejects duplicate or invalid commit acknowledgements without claiming another commit', () => {
    const startNextTurn = vi.fn();
    const first = pendingCommit('commit-one', 1);
    const second = pendingCommit('commit-two', 2);
    const { connection } = baseConnection({ pendingCommits: [first, second], startNextTurn });
    const acknowledgement = JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'provider-item' });
    connection.receiveProvider(acknowledgement);
    connection.receiveProvider(acknowledgement);
    connection.receiveProvider(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: '' }));
    expect(connection.pendingCommits).toEqual([second]);
    expect(connection.queuedTurns).toEqual([{ ...first, itemId: 'provider-item', acceptedAt: expect.any(Number) }]);
    expect(first.acknowledge).toHaveBeenCalledOnce();
    expect(startNextTurn).toHaveBeenCalledOnce();
  });

  it('removes only the rejected commit and leaves the next acknowledgement assignable', () => {
    const send = vi.fn();
    const startNextTurn = vi.fn();
    const first = pendingCommit('commit-one', 1);
    const second = pendingCommit('commit-two', 2);
    const { connection } = baseConnection({
      pendingCommits: [first, second], committedTurns: 2, send, startNextTurn,
    });
    const rejection = JSON.stringify({
      type: 'error', error: { event_id: 'commit-one', code: 'input_audio_buffer_commit_empty' },
    });
    connection.receiveProvider(rejection);
    connection.receiveProvider(rejection);
    expect(connection.pendingCommits).toEqual([second]);
    expect(connection.committedTurns).toBe(1);
    expect(first.acknowledge).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith({ type: 'error', text: 'I could not process that audio. Please try again.' });
    connection.receiveProvider(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'accepted-item' }));
    expect(connection.queuedTurns[0]).toMatchObject({ id: 'commit-two', itemId: 'accepted-item' });
    expect(startNextTurn).toHaveBeenCalledOnce();
  });

  it('cancels a foreground lookup promptly when the caller ends the call', async () => {
    type PropertyHandoffReply = {
      text: string;
      handoffs: Array<{ label: 'Open Properties'; destination: '#properties' }>;
    };
    let release!: (value: PropertyHandoffReply) => void;
    const workspace = new Promise<PropertyHandoffReply>(resolve => { release = resolve; });
    const send = vi.fn();
    const close = vi.fn(async () => undefined);
    const turn = activeTurn({ responseId: 'response-one' });
    const { connection, provider, runtime } = baseConnection({ activeTurn: turn, send, close });
    runtime.turn.mockReturnValue(workspace);
    connection.receiveProvider(JSON.stringify({
      type: 'response.done', response: { id: 'response-one', status: 'completed', output: [{
        id: 'tool-item', type: 'function_call', call_id: 'call-one', name: 'ask_reagent_workspace',
        arguments: '{"request":"Prepare a property review handoff"}',
      }] },
    }));
    await vi.waitFor(() => expect(runtime.turn).toHaveBeenCalledOnce());
    connection.finish('client_end');
    await connection.finalising;
    expect(runtime.turn.mock.calls[0]?.[0].signal?.aborted).toBe(true);
    release({ text: 'Prepared for review', handoffs: [{ label: 'Open Properties', destination: '#properties' }] });
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'reply' }));
    expect(provider.send.mock.calls.map(([raw]) => JSON.parse(raw).type)).toContain('conversation.item.create');
    expect(provider.send.mock.calls.map(([raw]) => JSON.parse(raw).type)).not.toContain('response.create');
    expect(runtime.end).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledWith(false);
  });

  it('starts a correction immediately and ignores the interrupted lookup result', async () => {
    const workspace = deferred<{
      text: string;
      handoffs: Array<{ label: 'Open Properties'; destination: '#properties' }>;
    }>();
    const send = vi.fn();
    const oldTurn = activeTurn({ responseId: 'old-response' });
    const { connection, provider, browser, runtime } = baseConnection({ activeTurn: oldTurn, send });
    runtime.turn.mockReturnValue(workspace.promise);
    connection.receiveProvider(JSON.stringify({
      type: 'response.done', response: { id: 'old-response', status: 'completed', output: [{
        id: 'old-tool-item', type: 'function_call', call_id: 'old-call', name: 'ask_reagent_workspace',
        arguments: '{"request":"Look up the saved property facts"}',
      }] },
    }));
    await vi.waitFor(() => expect(runtime.turn).toHaveBeenCalledOnce());
    connection.interrupt(0, true);

    const correction = pendingCommit('correction-commit', 2);
    connection.queuedTurns.push({ ...correction, itemId: 'correction-user', acceptedAt: Date.now() });
    connection.startNextTurn();
    const responseCreate = provider.send.mock.calls.map(([raw]) => JSON.parse(raw))
      .findLast(event => event.type === 'response.create');
    connection.receiveProvider(JSON.stringify({
      type: 'response.created', response: {
        id: 'correction-response', metadata: { voice_turn: responseCreate.event_id },
      },
    }));
    connection.receiveProvider(JSON.stringify({
      type: 'response.output_audio.delta', response_id: 'correction-response', item_id: 'correction-audio',
      content_index: 0, delta: btoa(String.fromCharCode(1, 0, 2, 0)),
    }));
    expect(browser.send).toHaveBeenCalledWith(new Uint8Array([1, 0, 2, 0]));
    expect(connection.detachedToolWork.size).toBe(0);

    const placeholders = provider.send.mock.calls.map(([raw]) => JSON.parse(raw))
      .filter(event => event.type === 'conversation.item.create');
    expect(placeholders).toHaveLength(1);
    expect(JSON.parse(placeholders[0].item.output)).toEqual({ status: 'interrupted' });
    const providerEvents = provider.send.mock.calls.map(([raw]) => JSON.parse(raw));
    expect(providerEvents.findIndex(event => event.type === 'conversation.item.create'))
      .toBeLessThan(providerEvents.findIndex(event => event.type === 'response.create'
        && event.event_id === responseCreate.event_id));
    const responseCount = providerEvents
      .filter(event => event.type === 'response.create').length;

    workspace.resolve({
      text: 'The lookup finished',
      handoffs: [{ label: 'Open Properties', destination: '#properties' }],
    });
    await Promise.resolve();
    expect(send).not.toHaveBeenCalledWith({
      type: 'reply', handoffs: [{ label: 'Open Properties', destination: '#properties' }],
    });
    expect(provider.send.mock.calls.map(([raw]) => JSON.parse(raw))
      .filter(event => event.type === 'conversation.item.create')).toHaveLength(1);
    expect(provider.send.mock.calls.map(([raw]) => JSON.parse(raw))
      .filter(event => event.type === 'response.create')).toHaveLength(responseCount);
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ text: expect.anything() }));
    clearTimeout(connection.activeTurn?.responseTimer);
  });

  it('waits for a detached durable admission before completing End', async () => {
    const workspace = deferred<{ conversationId: string; status: 'queued' }>();
    const startWork = vi.fn(() => workspace.promise);
    const close = vi.fn(async () => undefined);
    const oldTurn = activeTurn({ responseId: 'old-response' });
    const { connection, runtime } = baseConnection({ activeTurn: oldTurn, send: vi.fn(), close });
    Object.assign(runtime, { startWork, workStatus: startWork });
    connection.receiveProvider(JSON.stringify({
      type: 'response.done', response: { id: 'old-response', status: 'completed', output: [{
        id: 'old-tool-item', type: 'function_call', call_id: 'old-call', name: 'start_reagent_work',
        arguments: '{"request":"Prepare a property facts draft"}',
      }] },
    }));
    await vi.waitFor(() => expect(startWork).toHaveBeenCalledOnce());
    connection.interrupt(0, true);
    connection.finish('client_end');
    await Promise.resolve();
    expect(runtime.end).not.toHaveBeenCalled();
    expect(connection.detachedToolWork.size).toBe(1);
    workspace.resolve({ conversationId: `voice-work-${'a'.repeat(43)}`, status: 'queued' });
    await connection.finalising;
    expect(runtime.end).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledWith(false);
  });

  it('suppresses a late lookup handoff after Stop', async () => {
    const workspace = deferred<{
      text: string;
      handoffs: Array<{ label: 'Open Properties'; destination: '#properties' }>;
    }>();
    const send = vi.fn();
    const oldTurn = activeTurn({ responseId: 'old-response' });
    const { connection, runtime } = baseConnection({ activeTurn: oldTurn, send });
    runtime.turn.mockReturnValue(workspace.promise);
    connection.receiveProvider(JSON.stringify({
      type: 'response.done', response: { id: 'old-response', status: 'completed', output: [{
        id: 'old-tool-item', type: 'function_call', call_id: 'old-call', name: 'ask_reagent_workspace',
        arguments: '{"request":"Look up the saved property facts"}',
      }] },
    }));
    await vi.waitFor(() => expect(runtime.turn).toHaveBeenCalledOnce());
    connection.interrupt(0, true);
    await connection.stop();
    expect(connection.detachedToolWork.size).toBe(0);
    workspace.resolve({
      text: 'The lookup finished',
      handoffs: [{ label: 'Open Properties', destination: '#properties' }],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'reply' }));
  });

  it('admits a durable request committed before End', async () => {
    const send = vi.fn();
    const close = vi.fn(async () => undefined);
    const { connection, provider, runtime } = baseConnection({ bufferedAudio: true, send, close });
    const startWork = vi.fn().mockResolvedValue({ conversationId: `voice-work-${'a'.repeat(43)}`, status: 'queued' });
    Object.assign(runtime, { startWork, workStatus: startWork });
    connection.commit();
    const commitEvent = provider.send.mock.calls.map(([raw]) => JSON.parse(raw))
      .find(event => event.type === 'input_audio_buffer.commit');
    connection.finish('client_end');
    connection.receiveProvider(JSON.stringify({
      type: 'input_audio_buffer.committed', item_id: 'late-user-item',
    }));
    const responseCommand = provider.send.mock.calls.map(([raw]) => JSON.parse(raw))
      .find(event => event.type === 'response.create');
    connection.receiveProvider(JSON.stringify({
      type: 'response.created', response: {
        id: 'late-response', metadata: { voice_turn: responseCommand.event_id },
      },
    }));
    connection.receiveProvider(JSON.stringify({
      type: 'response.done', response: { id: 'late-response', status: 'completed', output: [{
        id: 'late-tool-item', type: 'function_call', call_id: 'late-call', name: 'start_reagent_work',
        arguments: '{"request":"Prepare the property review"}',
      }] },
    }));
    await connection.finalising;
    expect(commitEvent.event_id).toEqual(expect.any(String));
    expect(startWork).toHaveBeenCalledWith({
      voiceId: 'voice-test', turnId: commitEvent.event_id, text: 'Prepare the property review',
    });
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'reply' }));
    expect(runtime.end).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledWith(false);
  });

  it('closes a session when a committed audio buffer is never acknowledged', async () => {
    vi.useFakeTimers();
    try {
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { connection, provider, runtime, browser } = baseConnection({ bufferedAudio: true });
      connection.commit();
      await vi.advanceTimersByTimeAsync(8_000);
      await connection.finalising;
      expect(warning).toHaveBeenCalledWith('live_voice_provider_status', { phase: 'commit', code: 'timeout' });
      expect(provider.close).toHaveBeenCalledOnce();
      expect(runtime.end).toHaveBeenCalledOnce();
      expect(browser.close).toHaveBeenCalledOnce();
      expect(connection.state).toBe('closed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels and truncates the precise playing PCM item on interruption', () => {
    const send = vi.fn();
    const turn = activeTurn({ responseId: 'response-one' });
    const { connection, provider } = baseConnection({
      activeTurn: turn,
      playbackSegments: [{ segment: 'segment-one', turnId: 'commit-one', itemId: 'assistant-audio', contentIndex: 3, bytes: 4_800 }],
      send,
    });
    connection.interrupt(40);
    const events = provider.send.mock.calls.map(([raw]) => JSON.parse(raw));
    expect(events[0]).toMatchObject({ type: 'response.cancel', response_id: 'response-one' });
    expect(events[1]).toMatchObject({
      type: 'conversation.item.truncate', item_id: 'assistant-audio', content_index: 3, audio_end_ms: 40,
    });
    expect(turn.interrupted).toBe(true);
    expect(send).toHaveBeenCalledWith({ type: 'idle' });
  });

  it('does not cancel a newer response when delayed playback belongs to the prior turn', () => {
    const send = vi.fn();
    const turn = activeTurn({ id: 'commit-two', responseId: 'response-two' });
    const { connection, provider } = baseConnection({
      activeTurn: turn,
      playbackSegments: [{ segment: 'segment-one', turnId: 'commit-one', itemId: 'prior-audio', contentIndex: 1, bytes: 4_800 }],
      send,
    });
    connection.interrupt(40);
    const events = provider.send.mock.calls.map(([raw]) => JSON.parse(raw));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'conversation.item.truncate', item_id: 'prior-audio', content_index: 1, audio_end_ms: 40,
    });
    expect(turn.interrupted).toBeUndefined();
  });

  it('truncates the acknowledged playback segment and every later queued segment', () => {
    const send = vi.fn();
    const turn = activeTurn({ id: 'commit-two', responseId: 'response-two' });
    const { connection, provider } = baseConnection({
      activeTurn: turn,
      playbackSegments: [
        { segment: 'segment-a', turnId: 'commit-one', itemId: 'audio-a', contentIndex: 0, bytes: 4_800 },
        { segment: 'segment-b', turnId: 'commit-two', itemId: 'audio-b', contentIndex: 1, bytes: 2_400 },
      ],
      send,
    });
    connection.interrupt(40, false, 'segment-a');
    const events = provider.send.mock.calls.map(([raw]) => JSON.parse(raw));
    expect(events[0]).toMatchObject({ type: 'response.cancel', response_id: 'response-two' });
    expect(events[1]).toMatchObject({
      type: 'conversation.item.truncate', item_id: 'audio-a', content_index: 0, audio_end_ms: 40,
    });
    expect(events[2]).toMatchObject({
      type: 'conversation.item.truncate', item_id: 'audio-b', content_index: 1, audio_end_ms: 0,
    });
    expect(turn.interrupted).toBe(true);
    expect(connection.playbackSegments).toEqual([]);
  });

  it('keeps an actively progressing PCM response alive beyond the inactivity window', async () => {
    vi.useFakeTimers();
    try {
      const turn = activeTurn();
      const { connection, provider } = baseConnection({ activeTurn: turn, send: vi.fn() });
      connection.createResponse(turn);
      connection.receiveProvider(JSON.stringify({
        type: 'response.created', response: {
          id: 'response-one', metadata: { voice_turn: turn.responseCommandId },
        },
      }));
      for (let index = 0; index < 4; index += 1) {
        await vi.advanceTimersByTimeAsync(10_000);
        connection.receiveProvider(JSON.stringify({
          type: 'response.output_audio.delta', response_id: 'response-one', item_id: 'audio-one',
          content_index: 0, delta: btoa(String.fromCharCode(index, 0)),
        }));
      }
      expect(provider.close).not.toHaveBeenCalled();
      expect(connection.activeTurn).toBe(turn);
      clearTimeout(turn.responseTimer);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a pending user turn before playback and never creates its response', () => {
    const send = vi.fn();
    const { connection, provider } = baseConnection({ bufferedAudio: true, send });
    connection.commit();
    connection.interrupt(0, true);
    expect(connection.pendingCommits[0]?.interrupted).toBe(true);
    connection.receiveProvider(JSON.stringify({
      type: 'input_audio_buffer.committed', item_id: 'interrupted-user-item',
    }));
    expect(provider.send.mock.calls.map(([raw]) => JSON.parse(raw).type)).toEqual([
      'input_audio_buffer.commit',
    ]);
    expect(connection.activeTurn).toBeUndefined();
    expect(send).toHaveBeenCalledWith({ type: 'idle' });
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

  it('closes the browser immediately when runtime cleanup is slow', async () => {
    let release!: () => void;
    const stopped = new Promise<void>(resolve => { release = resolve; });
    const browser = { send: vi.fn(), close: vi.fn() };
    const onClosed = vi.fn();
    const connection = Object.create(LiveVoiceConnection.prototype) as any;
    Object.assign(connection, {
      voiceId: 'voice-test', state: 'active', gracefulEnding: false, generation: 1,
      browserOpen: true, browser, pendingCommits: [], queuedTurns: [], commitItems: new Set(),
      ignoredProviderErrors: new Set(), detachedToolWork: new Map(),
      contextItems: [], contextTurns: [], playbackSegments: [],
      options: { env: enabled, runtime: { stop: vi.fn(() => stopped) }, onClosed },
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

  it('fences audio, queued turns and late provider events before awaiting Stop', async () => {
    let release!: () => void;
    const stopped = new Promise<void>(resolve => { release = resolve; });
    const provider = { send: vi.fn(), close: vi.fn() };
    const onClosed = vi.fn();
    const connection = Object.create(LiveVoiceConnection.prototype) as any;
    Object.assign(connection, {
      voiceId: 'voice-test', state: 'active', generation: 1, browserOpen: false, bufferedAudio: true,
      pendingCommits: [pendingCommit('one', 1)], queuedTurns: [{ id: 'two' }], activeTurn: undefined,
      commitItems: new Set(), ignoredProviderErrors: new Set(), detachedToolWork: new Map(),
      contextItems: [], contextTurns: [], playbackSegments: [],
      provider, browser: { close: vi.fn() }, options: {
        runtime: { stop: vi.fn(() => stopped) }, onClosed, authorised: async () => true,
      },
    });
    const stopping = connection.stop();
    expect(connection.isClosed).toBe(true);
    expect(connection.bufferedAudio).toBe(false);
    expect(connection.pendingCommits).toEqual([]);
    expect(connection.queuedTurns).toEqual([]);
    expect(provider.close).toHaveBeenCalledOnce();
    await connection.receive({ data: new ArrayBuffer(2) });
    connection.receiveProvider(JSON.stringify({
      type: 'response.output_audio.delta', response_id: 'late-response', item_id: 'late-item',
      content_index: 0, delta: btoa(String.fromCharCode(1, 0)),
    }));
    expect(provider.send).not.toHaveBeenCalled();
    release();
    await stopping;
    expect(connection.state).toBe('closed');
    expect(onClosed).toHaveBeenCalledOnce();
  });

  it('does not resume an End drain after Stop closes the connection', async () => {
    let release!: () => void;
    const settled = new Promise<void>(resolve => { release = resolve; });
    const runtime = { end: vi.fn(async () => ({ draining: false })) };
    const connection = Object.create(LiveVoiceConnection.prototype) as any;
    Object.assign(connection, {
      state: 'ending', gracefulEnding: true, generation: 4, activeTurn: { settled },
      detachedToolWork: new Map(), startedAt: Date.now(), options: { runtime },
    });
    const drain = connection.drain(4);
    connection.state = 'closed'; connection.generation = 5;
    release();
    await drain;
    expect(connection.state).toBe('closed');
    expect(runtime.end).not.toHaveBeenCalled();
  });

  it('does not start a graceful drain when the client disconnects during Stop', async () => {
    const { connection, runtime } = baseConnection();
    let completeStop!: () => void;
    const stopped = new Promise<void>(resolve => { completeStop = resolve; });
    runtime.stop.mockReturnValue(stopped);
    const stopping = connection.stop();
    connection.clientDisconnected('close', 1000);
    await Promise.resolve();
    expect(runtime.end).not.toHaveBeenCalled();
    completeStop();
    await stopping;
    expect(runtime.stop).toHaveBeenCalledOnce();
    expect(runtime.end).not.toHaveBeenCalled();
  });

  it('starts cleanup once if the client disconnects during the draining update', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const { connection, provider, browser, runtime } = baseConnection();
    browser.send.mockImplementationOnce(() => { throw new Error('Socket disconnected'); });

    await connection.receive({ data: JSON.stringify({ type: 'end' }) });
    await connection.finalising;

    expect(provider.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: 'input_audio_buffer.clear' }));
    expect(runtime.end).toHaveBeenCalledExactlyOnceWith({ voiceId: 'voice-test' });
    expect(connection.isClosed).toBe(true);
    expect(info.mock.calls.filter(([tag, context]) => tag === 'live_voice_socket_status' && context.side === 'gateway'))
      .toEqual([['live_voice_socket_status', {
        callId: 'voice-test', side: 'gateway', event: 'client_end', phase: 'active', client: 'web', elapsedMs: expect.any(Number),
      }]]);
  });

  it('gives an accepted turn a separate settlement grace at the ten-minute capture limit', async () => {
    let release!: () => void;
    const settled = new Promise<void>(resolve => { release = resolve; });
    const runtime = { end: vi.fn(async () => ({ draining: false })) };
    const connection = Object.create(LiveVoiceConnection.prototype) as any;
    Object.assign(connection, {
      state: 'ending', gracefulEnding: true, generation: 4, activeTurn: { settled },
      startedAt: Date.now() - 10 * 60 * 1000, send: vi.fn(), close: vi.fn(),
      pendingCommits: [], queuedTurns: [], playbackSegments: [], detachedToolWork: new Map(),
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

  it('logs timing metadata without request, response or item content', () => {
    const secret = 'private valuation for 14 Example Road';
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const turn = activeTurn({ items: [secret], request: secret, response: secret, acceptedAt: 100, responseStartedAt: 150, propertyConfirmed: true });
    const { connection } = baseConnection({ activeTurn: turn, send: vi.fn() });
    connection.settleTurn(turn, 'completed');
    expect(info).toHaveBeenCalledOnce();
    expect(JSON.stringify(info.mock.calls)).not.toContain(secret);
    expect(info.mock.calls[0]).toEqual(['live_voice_turn_timing', expect.objectContaining({ propertyConfirmed: true, responseRequestMs: 50, responseAcknowledgementMs: null })]);
  });
});
