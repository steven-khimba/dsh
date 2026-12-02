import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { hash, now } from '../apps/gateway/src/security.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('live voice workspace lifecycle', () => {
  it('requires the workspace origin for a mixed-case WebSocket upgrade as well', async () => {
    const { env, db, row, stub } = await createWorkspaceFixture();
    env.WORKSPACE_ROUTING = 'subdomain';
    env.LIVE_VOICE_OPENAI_API_KEY = 'voice-secret';
    env.LIVE_VOICE_ORGANISATIONS = 'org-a';
    const grant = 'workspace-live-voice-grant';
    db.raw.prepare('INSERT INTO workspace_sessions(token_hash,workspace_id,session_hash,expires_at,launch_intent) VALUES(?,?,?,?,NULL)')
      .run(await hash(grant), row.id, await hash('alice'), now() + 3600);
    const origin = `https://w-${row.id}.${env.WORKSPACE_DOMAIN}`;
    const upgrade = (requestOrigin: string) => app.fetch(new Request(`${origin}/api/voice/live`, { headers: {
      origin: requestOrigin, upgrade: 'WebSocket', cookie: `__Host-office_workspace=${grant}`,
    } }), env);

    expect((await upgrade('https://different.example')).status).toBe(403);
    expect(stub.fetch).not.toHaveBeenCalled();
    expect((await upgrade(origin)).status).toBe(200);
    expect(stub.fetch).toHaveBeenCalledOnce();
  });

  it('answers direct voice without starting Harness and fences a later replacement runtime', async () => {
    const { workspace, row, values } = await createWorkspaceFixture();
    const connection = workspace as any;
    const launch = vi.spyOn(workspace, 'launch').mockResolvedValue();
    const checkpoint = vi.fn<(url: string, init: RequestInit) => Promise<Response>>().mockImplementation(async () => Response.json({}));
    connection.checkpointRuntime = checkpoint;
    const voiceId = `voice-${crypto.randomUUID()}`;
    await connection.startLiveVoiceRun({ voiceId, workspaceId: row.id, organisationId: row.organisation_id }, async () => true);
    const lease = connection.liveVoiceRuns.get(voiceId);
    expect(lease.epoch).toBeUndefined();
    expect(launch).not.toHaveBeenCalled();
    expect(checkpoint).not.toHaveBeenCalled();

    await expect(connection.liveVoiceRuntimeRequest('turn', { voiceId, turnId: 'one', text: 'look it up' })).resolves.toEqual({});
    expect(lease.epoch).toBe('current');
    values.set('epoch', 'replacement');
    await expect(connection.liveVoiceRuntimeRequest('turn', { voiceId, turnId: 'two', text: 'again' })).rejects.toThrow(/expired/u);

    expect(launch).toHaveBeenCalledOnce();
    expect(checkpoint).toHaveBeenCalledTimes(2);
    expect(checkpoint.mock.calls.map(([url]) => url)).toEqual([
      'http://container/__office/live-voice/start', 'http://container/__office/live-voice/turn',
    ]);
  });

  it('coalesces simultaneous first workspace turns behind one cold runtime start', async () => {
    const { workspace, row } = await createWorkspaceFixture();
    const connection = workspace as any;
    let finishLaunch!: () => void;
    const launching = new Promise<void>(resolve => { finishLaunch = resolve; });
    const launch = vi.spyOn(workspace, 'launch').mockImplementation(() => launching);
    const checkpoint = vi.fn<(url: string) => Promise<Response>>().mockImplementation(async () => Response.json({}));
    connection.checkpointRuntime = checkpoint;
    const voiceId = `voice-${crypto.randomUUID()}`;
    await connection.startLiveVoiceRun({ voiceId, workspaceId: row.id, organisationId: row.organisation_id }, async () => true);

    const first = connection.liveVoiceRuntimeRequest('turn', { voiceId, turnId: 'one', text: 'first' });
    const second = connection.liveVoiceRuntimeRequest('turn', { voiceId, turnId: 'two', text: 'second' });
    await vi.waitFor(() => { expect(launch).toHaveBeenCalledOnce(); });
    expect(checkpoint).not.toHaveBeenCalled();
    finishLaunch();
    await expect(Promise.all([first, second])).resolves.toEqual([{}, {}]);
    expect(checkpoint.mock.calls.map(([url]) => url)).toEqual([
      'http://container/__office/live-voice/start',
      'http://container/__office/live-voice/turn',
      'http://container/__office/live-voice/turn',
    ]);
  });

  it('does not submit an interrupted query after a shared cold start completes', async () => {
    const { workspace, row } = await createWorkspaceFixture();
    const connection = workspace as any;
    let finishLaunch!: () => void;
    vi.spyOn(workspace, 'launch').mockImplementation(() => new Promise<void>(resolve => { finishLaunch = resolve; }));
    const checkpoint = vi.fn<(url: string) => Promise<Response>>().mockImplementation(async () => Response.json({}));
    connection.checkpointRuntime = checkpoint;
    const voiceId = `voice-${crypto.randomUUID()}`;
    await connection.startLiveVoiceRun({ voiceId, workspaceId: row.id, organisationId: row.organisation_id }, async () => true);
    const controller = new AbortController();
    const turn = connection.liveVoiceRuntimeRequest(
      'turn', { voiceId, turnId: 'obsolete', text: 'old request' }, controller.signal,
    );
    await vi.waitFor(() => expect(workspace.launch).toHaveBeenCalledOnce());
    controller.abort();
    finishLaunch();
    await expect(turn).rejects.toThrow(/abort/iu);
    expect(checkpoint.mock.calls.map(([url]) => url)).toEqual([
      'http://container/__office/live-voice/start',
    ]);
  });

  it('allows a scoped voice Eircode lookup and rejects valuation writes or a revoked lease', async () => {
    const { env, workspace, row } = await createWorkspaceFixture({ runtimeMocks: false });
    const connection = workspace as any;
    const get = vi.fn(async () => null);
    env.FILES = { get } as unknown as R2Bucket;
    const voiceId = `voice-${crypto.randomUUID()}`;
    let authorised = true;
    await connection.startLiveVoiceRun({ voiceId, workspaceId: row.id, organisationId: row.organisation_id }, async () => authorised);
    const read = '/estate-agents/valuations/property-price-register/eircode';
    const request = (path: string) => workspace.runtimeRequest(new Request(`http://office.internal${path}`, {
      method: 'POST', headers: { 'x-office-session-id': voiceId },
      body: JSON.stringify({ eircode: 'W91 X0T2', local_only: true }),
    }), 'current');

    const lookup = await request(read);
    expect(lookup.status).toBe(200);
    expect(await lookup.json()).toMatchObject({ eircode: 'W91 X0T2' });
    expect((await request('/estate-agents/valuations/learning/feedback')).status).toBe(403);
    authorised = false;
    expect((await request(read)).status).toBe(403);
    expect(get).toHaveBeenCalledExactlyOnceWith('property-price-register/current.json');
  });

  it('ends and stops direct voice without waking Harness', async () => {
    const { workspace, row } = await createWorkspaceFixture();
    const connection = workspace as any;
    const launch = vi.spyOn(workspace, 'launch').mockResolvedValue();
    const checkpoint = vi.fn();
    connection.checkpointRuntime = checkpoint;

    for (const operation of ['end', 'stop'] as const) {
      const voiceId = `voice-${crypto.randomUUID()}`;
      await connection.startLiveVoiceRun({ voiceId, workspaceId: row.id, organisationId: row.organisation_id }, async () => true);
      const result = await connection.liveVoiceRuntimeRequest(operation, { voiceId });
      expect(result).toEqual(operation === 'end' ? { draining: false } : undefined);
    }
    expect(launch).not.toHaveBeenCalled();
    expect(checkpoint).not.toHaveBeenCalled();
    expect(connection.liveVoiceRuns.size).toBe(0);
  });

  it('stops a call while its first workspace request is still starting Harness', async () => {
    const { workspace, row } = await createWorkspaceFixture();
    const connection = workspace as any;
    let finishLaunch!: () => void;
    vi.spyOn(workspace, 'launch').mockImplementation(() => new Promise<void>(resolve => { finishLaunch = resolve; }));
    const checkpoint = vi.fn();
    connection.checkpointRuntime = checkpoint;
    const voiceId = `voice-${crypto.randomUUID()}`;
    await connection.startLiveVoiceRun({ voiceId, workspaceId: row.id, organisationId: row.organisation_id }, async () => true);

    const turn = connection.liveVoiceRuntimeRequest('turn', { voiceId, turnId: 'one', text: 'look it up' });
    await vi.waitFor(() => { expect(workspace.launch).toHaveBeenCalledOnce(); });
    const stop = connection.liveVoiceRuntimeRequest('stop', { voiceId });
    await expect(stop).resolves.toBeUndefined();
    expect(connection.liveVoiceRuns.size).toBe(0);
    finishLaunch();
    await expect(turn).rejects.toThrow(/authority expired/u);
    expect(checkpoint).not.toHaveBeenCalled();
  });

  it('allows an immediate redial while the previous call cold-start is unwinding', async () => {
    const { workspace, row } = await createWorkspaceFixture();
    const connection = workspace as any;
    let finishLaunch!: () => void;
    const launching = new Promise<void>(resolve => { finishLaunch = resolve; });
    const launch = vi.spyOn(workspace, 'launch').mockImplementation(() => launching);
    const checkpoint = vi.fn<(url: string) => Promise<Response>>().mockImplementation(async () => Response.json({}));
    connection.checkpointRuntime = checkpoint;
    const firstVoice = `voice-${crypto.randomUUID()}`;
    await connection.startLiveVoiceRun({ voiceId: firstVoice, workspaceId: row.id, organisationId: row.organisation_id }, async () => true);
    const firstTurn = connection.liveVoiceRuntimeRequest('turn', { voiceId: firstVoice, turnId: 'one', text: 'first' });
    await vi.waitFor(() => { expect(launch).toHaveBeenCalledOnce(); });
    await expect(connection.liveVoiceRuntimeRequest('stop', { voiceId: firstVoice })).resolves.toBeUndefined();

    const secondVoice = `voice-${crypto.randomUUID()}`;
    await connection.startLiveVoiceRun({ voiceId: secondVoice, workspaceId: row.id, organisationId: row.organisation_id }, async () => true);
    const secondTurn = connection.liveVoiceRuntimeRequest('turn', { voiceId: secondVoice, turnId: 'two', text: 'second' });
    finishLaunch();
    await expect(firstTurn).rejects.toThrow(/authority expired/u);
    await expect(secondTurn).resolves.toEqual({});
    expect(launch).toHaveBeenCalledTimes(2);
    expect(checkpoint.mock.calls.map(([url]) => url)).toEqual([
      'http://container/__office/live-voice/start',
      'http://container/__office/live-voice/turn',
    ]);
  });

  it('admits a new socket while an older runtime finishes cancellation', async () => {
    const { workspace, row, env } = await createWorkspaceFixture();
    const owner = workspace as any;
    env.LIVE_VOICE_OPENAI_API_KEY = 'voice-secret';
    env.LIVE_VOICE_ORGANISATIONS = row.organisation_id;
    vi.spyOn(owner, 'browserAuthorised').mockResolvedValue(true);
    vi.spyOn(workspace, 'launch').mockResolvedValue();
    let completeStart!: (response: Response) => void;
    const start = new Promise<Response>(resolve => { completeStart = resolve; });
    const checkpoint = vi.fn<(url: string) => Promise<Response>>()
      .mockImplementationOnce(() => start)
      .mockImplementationOnce(async () => new Response(null, { status: 404 }))
      .mockImplementationOnce(async () => Response.json({ ok: true }));
    owner.checkpointRuntime = checkpoint;
    vi.stubGlobal('WebSocketPair', class {
      0 = {};
      1 = { accept: vi.fn(), addEventListener: vi.fn(), send: vi.fn(), close: vi.fn() };
    });
    const NativeResponse = Response;
    vi.stubGlobal('Response', class extends NativeResponse {
      constructor(body?: BodyInit | null, options?: ResponseInit) {
        super(body, options?.status === 101 ? {} : options);
        if (options?.status === 101) Object.defineProperty(this, 'status', { value: 101 });
      }
    });
    const request = new Request('https://workspace.test/api/voice/live', { headers: { Upgrade: 'websocket' } });
    const upgrade = () => owner.liveVoiceRequest(request, 'a'.repeat(43), 'b'.repeat(43)) as Promise<Response>;
    expect((await upgrade()).status).toBe(101);
    const first = owner.liveVoice;
    await first.options.runtime.start({ voiceId: first.voiceId, workspaceId: row.id, organisationId: row.organisation_id });
    const turn = first.options.runtime.turn({ voiceId: first.voiceId, turnId: 'one', text: 'look it up' });
    const cancelled = expect(turn).rejects.toThrow(/authority expired/u);
    await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledOnce());

    const stopping = first.stop();
    expect(first.isClosed).toBe(true);
    expect((await upgrade()).status).toBe(101);
    const next = owner.liveVoice;
    try {
      await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledTimes(2));
      completeStart(Response.json({ ok: true }));
      await stopping;
      await cancelled;
      expect(owner.liveVoice).toBe(next);
      expect(checkpoint.mock.calls.map(([url]) => url.split('/').at(-1))).toEqual(['start', 'stop', 'stop']);
    } finally {
      await next.close(false);
    }
  });

  it('retries a transient bridge-start failure within the same voice call', async () => {
    const { workspace, row } = await createWorkspaceFixture();
    const connection = workspace as any;
    const launch = vi.spyOn(workspace, 'launch').mockResolvedValue();
    let failStart = true;
    const checkpoint = vi.fn<(url: string) => Promise<Response>>().mockImplementation(async url => {
      if (url.endsWith('/start') && failStart) {
        failStart = false;
        return new Response('Unavailable', { status: 503 });
      }
      return Response.json({});
    });
    connection.checkpointRuntime = checkpoint;
    const voiceId = `voice-${crypto.randomUUID()}`;
    await connection.startLiveVoiceRun({ voiceId, workspaceId: row.id, organisationId: row.organisation_id }, async () => true);

    await expect(connection.liveVoiceRuntimeRequest('turn', { voiceId, turnId: 'one', text: 'first' }))
      .rejects.toThrow(/runtime request failed/u);
    await expect(connection.liveVoiceRuntimeRequest('turn', { voiceId, turnId: 'two', text: 'retry' })).resolves.toEqual({});
    expect(launch).toHaveBeenCalledTimes(2);
    expect(checkpoint.mock.calls.map(([url]) => url)).toEqual([
      'http://container/__office/live-voice/start',
      'http://container/__office/live-voice/start',
      'http://container/__office/live-voice/turn',
    ]);
  });

  it('cleans up a failed bridge start without ending a session that never became ready', async () => {
    const { workspace, row } = await createWorkspaceFixture();
    const connection = workspace as any;
    connection.ctx.waitUntil = vi.fn((task: Promise<unknown>) => { void task.catch(() => undefined); });
    vi.spyOn(workspace, 'launch').mockResolvedValue();
    const checkpoint = vi.fn<(url: string) => Promise<Response>>().mockImplementation(async url => (
      url.endsWith('/start') ? new Response('Unavailable', { status: 503 }) : Response.json({})
    ));
    connection.checkpointRuntime = checkpoint;
    const voiceId = `voice-${crypto.randomUUID()}`;
    await connection.startLiveVoiceRun({ voiceId, workspaceId: row.id, organisationId: row.organisation_id }, async () => true);
    await expect(connection.liveVoiceRuntimeRequest('turn', { voiceId, turnId: 'one', text: 'first' }))
      .rejects.toThrow(/runtime request failed/u);

    await expect(connection.liveVoiceRuntimeRequest('end', { voiceId })).resolves.toEqual({ draining: false });
    await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledTimes(2));
    expect(checkpoint.mock.calls.map(([url]) => url)).toEqual([
      'http://container/__office/live-voice/start',
      'http://container/__office/live-voice/stop',
    ]);
    expect(connection.liveVoiceRuns.size).toBe(0);
  });

  it('ends a temporary voice lookup promptly while its runtime is still cold', async () => {
    const { workspace, row } = await createWorkspaceFixture();
    const connection = workspace as any;
    connection.ctx.waitUntil = vi.fn((task: Promise<unknown>) => { void task.catch(() => undefined); });
    let finishLaunch!: () => void;
    vi.spyOn(workspace, 'launch').mockImplementation(() => new Promise<void>(resolve => { finishLaunch = resolve; }));
    const checkpoint = vi.fn<(url: string) => Promise<Response>>().mockResolvedValue(Response.json({}));
    connection.checkpointRuntime = checkpoint;
    const voiceId = `voice-${crypto.randomUUID()}`;
    await connection.startLiveVoiceRun({ voiceId, workspaceId: row.id, organisationId: row.organisation_id }, async () => true);
    const turn = connection.liveVoiceRuntimeRequest('turn', { voiceId, turnId: 'cold', text: 'look this up' });
    await vi.waitFor(() => expect(workspace.launch).toHaveBeenCalledOnce());

    await expect(connection.liveVoiceRuntimeRequest('end', { voiceId })).resolves.toEqual({ draining: false });
    expect(connection.liveVoiceRuns.size).toBe(0);
    finishLaunch();
    await expect(turn).rejects.toThrow(/expired/u);
    expect(checkpoint).not.toHaveBeenCalled();
  });

  it('interrupts a pending provider call immediately when the voice lease is stopped', async () => {
    const { workspace, row } = await createWorkspaceFixture({ runtimeMocks: false });
    const connection = workspace as any;
    vi.spyOn(workspace, 'launch').mockResolvedValue();
    connection.checkpointRuntime = vi.fn<() => Promise<Response>>().mockImplementation(() => {
      return Promise.resolve(Response.json({}));
    });
    const voiceId = `voice-${crypto.randomUUID()}`;
    await connection.startLiveVoiceRun({ voiceId, workspaceId: row.id, organisationId: row.organisation_id }, async () => true);
    let reportSignal!: (signal: AbortSignal) => void;
    const providerSignal = new Promise<AbortSignal>(resolve => { reportSignal = resolve; });
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise<Response>(resolve => {
      const signal = init.signal!;
      reportSignal(signal);
      signal.addEventListener('abort', () => resolve(new Response(null, { status: 204 })), { once: true });
    })));
    const pending = workspace.runtimeRequest(new Request('http://office.internal/anthropic/v1/messages', {
      method: 'POST', headers: { 'x-deepseek-harness-session-id': voiceId },
      body: JSON.stringify({ model: 'deepseek-flash', max_tokens: 1024, stream: true,
        messages: [{ role: 'user', content: 'Hello' }] }),
    }), 'current');
    const signal = await providerSignal;
    expect(signal.aborted).toBe(false);

    const stopping = connection.liveVoiceRuntimeRequest('stop', { voiceId });
    expect(signal.aborted).toBe(true);
    expect((await pending).status).toBe(403);
    await stopping;
    expect(connection.checkpointRuntime).not.toHaveBeenCalled();
  });

  it('revokes active voice and fences negotiations already waiting on a grant check', async () => {
    const { workspace, env } = await createWorkspaceFixture();
    const connection = workspace as any;
    const close = vi.fn(async () => {});
    connection.liveVoice = { close };
    await workspace.revokeBrowserSessions();
    expect(close).toHaveBeenCalledWith(true, 'Please sign in again.');
    connection.liveVoice = undefined;

    env.LIVE_VOICE_OPENAI_API_KEY = 'voice-secret';
    env.LIVE_VOICE_ORGANISATIONS = 'org-a';
    let reportGrantCheck!: () => void;
    const grantCheck = new Promise<void>(resolve => { reportGrantCheck = resolve; });
    let authorise!: (allowed: boolean) => void;
    connection.browserAuthorised = vi.fn<() => Promise<boolean>>().mockImplementation(() => {
      reportGrantCheck();
      return new Promise<boolean>(resolve => { authorise = resolve; });
    });
    const opening = connection.liveVoiceRequest(new Request('https://workspace.test/api/voice/live', {
      headers: { upgrade: 'websocket' },
    }), 'a'.repeat(43), 'b'.repeat(43));
    await grantCheck;
    await workspace.revokeBrowserSessions();
    authorise(true);
    expect((await opening).status).toBe(401);
    expect(connection.liveVoice).toBeUndefined();
  });

  it('retires the stopped epoch without closing a new voice that is still bootstrapping', async () => {
    const { workspace, values } = await createWorkspaceFixture();
    const connection = workspace as any;
    const startInput = { voiceId: `voice-${crypto.randomUUID()}`, workspaceId: 'workspace', organisationId: 'org-a' };
    const first = { epoch: 'current', lifetime: new AbortController(), authorised: async () => true, startInput };
    const next = { lifetime: new AbortController(), authorised: async () => true, startInput };
    connection.liveVoiceRuns.set(`voice-${crypto.randomUUID()}`, first);
    connection.liveVoiceRuns.set(`voice-${crypto.randomUUID()}`, next);
    await workspace.onStop();
    expect(first.lifetime.signal.aborted).toBe(true);
    expect(next.lifetime.signal.aborted).toBe(false);
    expect(values.has('epoch')).toBe(false);

    const close = vi.fn(async () => {});
    connection.liveVoice = { close };
    connection.bootstrappingEpoch = 'replacement';
    values.set('epoch', 'replacement');
    await workspace.onStop();
    expect(close).not.toHaveBeenCalled();
    expect(values.get('epoch')).toBe('replacement');
  });

  it('keeps an authorised direct voice call alive before Harness has started', async () => {
    const { workspace, values } = await createWorkspaceFixture();
    const connection = workspace as any;
    const renew = vi.fn();
    connection.renewActivityTimeout = renew;
    const stop = vi.spyOn(workspace, 'stopWorkspace').mockResolvedValue();
    const lease = { lifetime: new AbortController(), authorised: async () => true,
      startInput: { voiceId: `voice-${crypto.randomUUID()}`, workspaceId: 'workspace', organisationId: 'org-a' } };
    connection.liveVoiceRuns.set(`voice-${crypto.randomUUID()}`, lease);
    expect(values.has('run')).toBe(false);

    await workspace.onActivityExpired();
    expect(renew).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();

    lease.lifetime.abort();
    await workspace.onActivityExpired();
    expect(renew).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
  });

  it('rejects voice identities in the ordinary prompt route before persisting a prompt grant', async () => {
    const { workspace } = await createWorkspaceFixture();
    const connection = workspace as any;
    vi.spyOn(connection, 'browserAuthorised').mockResolvedValue(true);
    vi.spyOn(workspace, 'launch').mockResolvedValue();
    const grant = vi.spyOn(connection.store, 'todoTransaction');
    const forward = vi.fn();
    connection.containerFetch = forward;
    const response = await workspace.proxy(new Request('https://workspace.test/api/session/prompt', {
      method: 'POST', body: JSON.stringify({ payload: { args: { request: {
        sessionId: `voice-${crypto.randomUUID()}`, requestId: 'prompt',
      } } } }),
    }), 'a'.repeat(43), 'b'.repeat(43));
    expect(response.status).toBe(404);
    expect(grant).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });
});
