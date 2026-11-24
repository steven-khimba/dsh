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

  it('never starts or sends granular voice operations to a replacement runtime', async () => {
    const { workspace, row, values } = await createWorkspaceFixture();
    const connection = workspace as any;
    const launch = vi.spyOn(workspace, 'launch').mockResolvedValue();
    const checkpoint = vi.fn<(url: string, init: RequestInit) => Promise<Response>>().mockResolvedValue(Response.json({}));
    connection.checkpointRuntime = checkpoint;
    const voiceId = `voice-${crypto.randomUUID()}`;
    await connection.startLiveVoiceRun({ voiceId, workspaceId: row.id, organisationId: row.organisation_id }, async () => true);
    const lease = connection.liveVoiceRuns.get(voiceId);
    expect(lease.epoch).toBe('current');

    values.set('epoch', 'replacement');
    for (const operation of ['turn', 'end', 'stop']) {
      await expect(connection.liveVoiceRuntimeRequest(operation, { voiceId })).rejects.toThrow(/expired/u);
    }

    expect(launch).toHaveBeenCalledOnce();
    expect(checkpoint).toHaveBeenCalledExactlyOnceWith('http://container/__office/live-voice/start', expect.any(Object));
    expect(lease.lifetime.signal.aborted).toBe(true);
    expect(connection.liveVoiceRuns.size).toBe(0);
  });

  it('interrupts a pending provider call immediately when the voice lease is stopped', async () => {
    const { workspace, row } = await createWorkspaceFixture({ runtimeMocks: false });
    const connection = workspace as any;
    vi.spyOn(workspace, 'launch').mockResolvedValue();
    let acknowledgeStop!: (response: Response) => void;
    connection.checkpointRuntime = vi.fn<(url: string) => Promise<Response>>().mockImplementation(url => {
      if (url.endsWith('/stop')) return new Promise<Response>(resolve => { acknowledgeStop = resolve; });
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
    acknowledgeStop(Response.json({}));
    await stopping;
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
    const first = { epoch: 'current', lifetime: new AbortController(), authorised: async () => true };
    const next = { lifetime: new AbortController(), authorised: async () => true };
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

  it('keeps the workspace awake for authorised voice without a durable chat run', async () => {
    const { workspace, values } = await createWorkspaceFixture();
    const connection = workspace as any;
    const renew = vi.fn();
    connection.renewActivityTimeout = renew;
    const stop = vi.spyOn(workspace, 'stopWorkspace').mockResolvedValue();
    const lease = { epoch: 'current', lifetime: new AbortController(), authorised: async () => true };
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
