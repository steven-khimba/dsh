import { afterEach, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { issueNativeSession, readNativePrincipal, refreshNativeSession } from '../apps/gateway/src/native-sessions.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

async function voiceFixture() {
  const fixture = await createWorkspaceFixture();
  const { env, row } = fixture;
  env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  env.LIVE_VOICE_OPENAI_API_KEY = 'provider-test-secret';
  env.LIVE_VOICE_ORGANISATIONS = 'org-a';
  const credentials = await issueNativeSession(env, 'alice');
  const headers = { Authorization: `Bearer ${credentials.accessToken}`, 'X-Office-Organisation': 'org-a' };
  const prefix = `${env.APP_ORIGIN}/api/mobile/v1`;
  const request = (path: string, init?: RequestInit) => app.fetch(new Request(`${prefix}${path}`, init), env);
  const capability = `/workspace/live-voice?expectedWorkspaceId=${row.id}`;
  const session = `/workspace/live-voice/session?expectedWorkspaceId=${row.id}`;
  const preference = '/preferences/ai';
  const consent = async (version: string) => request(preference, {
    method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ consent: true, version }),
  });
  return { ...fixture, headers, credentials, request, capability, session, preference, consent };
}

it('gates native live voice to the current private pilot workspace and disclosed providers', async () => {
  const { env, db, stub, request, headers, capability, session, preference, consent } = await voiceFixture();
  expect((await request(capability)).status).toBe(401);
  expect((await request(capability, { headers: { Authorization: headers.Authorization } })).status).toBe(428);
  expect((await request(capability, { headers: { ...headers, 'X-Office-Organisation': 'org-b' } })).status).toBe(409);
  expect((await request(capability, { headers: { ...headers, Cookie: 'browser=1' } })).status).toBe(400);
  expect(await (await request(`/workspace/live-voice?expectedWorkspaceId=${'a'.repeat(32)}`, { headers })).json()).toMatchObject({ code: 'workspace_changed' });
  expect((await request(`${capability}&expectedWorkspaceId=${'a'.repeat(32)}`, { headers })).status).toBe(400);
  expect((await request('/workspace/live-voice', { headers })).status).toBe(400);
  env.LIVE_VOICE_ORGANISATIONS = 'org-b';
  expect(await (await request(capability, { headers })).json()).toEqual({ enabled: false, consentRequired: false });
  expect((await request(session, { headers: { ...headers, Upgrade: 'websocket' } })).status).toBe(404);

  env.LIVE_VOICE_ORGANISATIONS = 'org-a';
  db.raw.prepare('INSERT INTO user_preferences(user_id,updated_at,native_ai_consent_version) VALUES(?,?,?)')
    .run('alice', 0, 'reagent-ai-v1:deepseek:deepseek-flash');
  expect(await (await request(capability, { headers })).json()).toEqual({
    enabled: true, consentRequired: true, supportsGreeting: true, transcriptionEnabled: true, valuationJobs: true, focusedCaptureEnabled: true,
  });
  expect(await (await request(session, { headers: { ...headers, Upgrade: 'websocket' } })).json()).toMatchObject({ code: 'ai_consent_required' });
  expect(stub.initialise).not.toHaveBeenCalled();
  const policy = await (await request(preference, { headers })).json() as { consented: boolean; disclosure: { version: string; data: string } };
  expect(policy.consented).toBe(true);
  expect(policy.disclosure.data).toMatch(/microphone audio.*OpenAI/u);
  expect(policy.disclosure.version).toMatch(/^reagent-ai-v4:/u);
  expect(policy.disclosure.data).toMatch(/privately saved.*review and delete/u);
  expect(policy.disclosure.data).toMatch(/raw audio is not saved/u);
  expect((await consent(policy.disclosure.version)).status).toBe(200);
  expect(db.raw.prepare('SELECT updated_at,native_ai_consented_at FROM user_preferences WHERE user_id=?').get('alice'))
    .toMatchObject({ updated_at: expect.any(Number), native_ai_consented_at: expect.any(Number) });
  expect(db.raw.prepare('SELECT updated_at FROM user_preferences WHERE user_id=?').get('alice'))
    .not.toEqual({ updated_at: 0 });
  expect(await (await request(capability, { headers })).json()).toEqual({
    enabled: true, consentRequired: false, supportsGreeting: true, transcriptionEnabled: true, valuationJobs: true, focusedCaptureEnabled: true,
  });
  expect((await request(session, { headers })).status).toBe(426);
  expect(stub.fetch).not.toHaveBeenCalled();
});

it('preserves the upgraded workspace socket and rechecks the native device session', async () => {
  const { env, db, row, workspace, stub, request, headers, credentials, session, preference, consent } = await voiceFixture();
  const policy = await (await request(preference, { headers })).json() as { disclosure: { version: string } };
  expect((await consent(policy.disclosure.version)).status).toBe(200);
  const principal = (await readNativePrincipal(env, credentials.accessToken))!;
  const clientSocket = {};
  const ownerSocket = { accept: vi.fn(), addEventListener: vi.fn(), send: vi.fn(), close: vi.fn() };
  vi.stubGlobal('WebSocketPair', class { 0 = clientSocket; 1 = ownerSocket; });
  class WorkerResponse extends Response {
    constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
      if (init?.status === 101) {
        super(body, { headers: init.headers });
        Object.defineProperties(this, { status: { value: 101 }, webSocket: { value: init.webSocket } });
      } else super(body, init);
    }
  }
  vi.stubGlobal('Response', WorkerResponse);
  vi.useFakeTimers();
  stub.fetch.mockImplementation(input => workspace.fetch(input));
  const response = await request(session, { headers: { ...headers, Upgrade: 'WebSocket',
    'X-Office-Native-Session-Hash': 'untrusted', 'X-Office-Workspace-Grant-Hash': 'untrusted' } });
  expect(response.status).toBe(101);
  expect(response.webSocket).toBe(clientSocket);
  expect(response.headers.get('X-Office-Organisation')).toBe('org-a');
  expect(response.headers.has('Set-Cookie')).toBe(false);
  expect(stub.initialise).toHaveBeenCalledExactlyOnceWith(row.id);
  const ownerRequest = stub.fetch.mock.calls[0]![0];
  expect(Object.fromEntries(ownerRequest.headers)).toEqual({ upgrade: 'websocket',
    'x-office-native-session-hash': principal.sessionHash, 'x-office-native-access-hash': principal.accessHash });
  expect(stub.launch).not.toHaveBeenCalled();

  await workspace.revokeBrowserSessions();
  expect(ownerSocket.close).not.toHaveBeenCalled();
  const rotated = await refreshNativeSession(env, credentials.refreshToken, crypto.randomUUID());
  await vi.advanceTimersByTimeAsync(30_000);
  expect(ownerSocket.close).not.toHaveBeenCalled();
  db.raw.prepare("UPDATE memberships SET status='suspended' WHERE user_id='alice' AND organisation_id='org-a'").run();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(ownerSocket.close).toHaveBeenCalledExactlyOnceWith(1000, 'Closed');
  db.raw.prepare("UPDATE memberships SET status='active' WHERE user_id='alice' AND organisation_id='org-a'").run();
  expect(await (await workspace.fetch(ownerRequest)).json()).toMatchObject({ code: 'authentication_required' });

  const rotatedHeaders = { ...headers, Authorization: `Bearer ${rotated.accessToken}` };
  const ownerContext = workspace as unknown as { ctx: { waitUntil(promise: Promise<unknown>): void } };
  ownerContext.ctx.waitUntil = vi.fn();
  stub.revokeNativeLiveVoice.mockImplementation(hash => workspace.revokeNativeLiveVoice(hash));
  ownerSocket.close.mockClear();
  expect((await request(session, { headers: { ...rotatedHeaders, Upgrade: 'websocket' } })).status).toBe(101);
  expect((await request('/devices/current', { method: 'DELETE', headers: rotatedHeaders })).status).toBe(204);
  expect(ownerSocket.close).toHaveBeenCalledExactlyOnceWith(1000, 'Closed');
  expect((await request(session, { headers: { ...rotatedHeaders, Upgrade: 'websocket' } })).status).toBe(401);
});

it('rejects an unstamped stale native voice owner without starting a call', async () => {
  const { env, stub, request, headers, session, preference, consent } = await voiceFixture();
  env.ENVIRONMENT = 'production';
  env.RELEASE_ID = 'release-current';
  const policy = await (await request(preference, { headers })).json() as { disclosure: { version: string } };
  expect((await consent(policy.disclosure.version)).status).toBe(200);
  const staleSocket = { close: vi.fn() };
  class WorkerResponse extends Response {
    constructor() {
      super(null);
      Object.defineProperties(this, { status: { value: 101 }, webSocket: { value: staleSocket } });
    }
  }
  stub.fetch.mockResolvedValue(new WorkerResponse());

  const response = await request(session, { headers: { ...headers, Upgrade: 'websocket' } });

  expect(response.status).toBe(503);
  expect(response.headers.get('retry-after')).toBe('5');
  expect(await response.json()).toMatchObject({ code: 'voice_updating', retryable: true });
  expect(staleSocket.close).toHaveBeenCalledExactlyOnceWith(1012, 'Live voice is updating');
  expect(stub.fetch.mock.calls[0]![0].headers.get('x-office-live-voice-release')).toBe('release-current');
});
