import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import {
  liveVoiceExpectedReleaseHeader, liveVoiceOwnerReleaseHeader, liveVoiceReleaseId,
} from '../apps/gateway/src/live-voice-admission.js';
import { hash, now } from '../apps/gateway/src/security.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

class UpgradeResponse extends Response {
  constructor(headers: HeadersInit, webSocket: unknown) {
    super(null, { headers });
    Object.defineProperties(this, { status: { value: 101 }, webSocket: { value: webSocket } });
  }
}

describe('live voice release admission', () => {
  it('accepts bounded release metadata and rejects unsafe header values', () => {
    expect(liveVoiceReleaseId({ ENVIRONMENT: 'production', RELEASE_ID: 'deploy-production-14738' })).toBe('deploy-production-14738');
    expect(liveVoiceReleaseId({ ENVIRONMENT: 'production', RELEASE_ID: 'contains spaces' })).toBeUndefined();
    expect(liveVoiceReleaseId({ ENVIRONMENT: 'production', RELEASE_ID: `r${'x'.repeat(128)}` })).toBeUndefined();
  });

  it('fails closed inside the workspace owner before opening a stale production socket', async () => {
    const { workspace, env } = await createWorkspaceFixture();
    env.ENVIRONMENT = 'production';
    env.RELEASE_ID = 'release-current';
    env.LIVE_VOICE_OPENAI_API_KEY = 'fixture-only';
    env.LIVE_VOICE_ORGANISATIONS = 'org-a';
    const pair = vi.fn();
    vi.stubGlobal('WebSocketPair', pair);
    const request = (release?: string) => new Request('https://workspace.test/api/voice/live', { headers: {
      upgrade: 'websocket', ...(release ? { [liveVoiceExpectedReleaseHeader]: release } : {}),
    } });

    expect((await (workspace as any).liveVoiceRequest(request(), 'a'.repeat(43), 'b'.repeat(43))).status).toBe(503);
    const mismatch = await (workspace as any).liveVoiceRequest(request('release-previous'), 'a'.repeat(43), 'b'.repeat(43));
    expect(mismatch.status).toBe(503);
    expect(mismatch.headers.get('retry-after')).toBe('5');
    expect(pair).not.toHaveBeenCalled();
  });

  it('stamps a matching workspace owner upgrade', async () => {
    vi.useFakeTimers();
    const { workspace, env } = await createWorkspaceFixture();
    env.ENVIRONMENT = 'production';
    env.RELEASE_ID = 'release-current';
    env.LIVE_VOICE_OPENAI_API_KEY = 'fixture-only';
    env.LIVE_VOICE_ORGANISATIONS = 'org-a';
    vi.spyOn(workspace as any, 'browserAuthorised').mockResolvedValue(true);
    const client = { close: vi.fn() };
    const owner = { accept: vi.fn(), addEventListener: vi.fn(), send: vi.fn(), close: vi.fn(), readyState: 1 };
    vi.stubGlobal('WebSocketPair', class { 0 = client; 1 = owner; });
    vi.stubGlobal('Response', class WorkerResponse extends Response {
      constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
        if (init?.status === 101) {
          super(body, { headers: init.headers });
          Object.defineProperties(this, { status: { value: 101 }, webSocket: { value: init.webSocket } });
        } else super(body, init);
      }
    });
    const response = await (workspace as any).liveVoiceRequest(new Request('https://workspace.test/api/voice/live', { headers: {
      upgrade: 'websocket', [liveVoiceExpectedReleaseHeader]: 'release-current',
    } }), 'a'.repeat(43), 'b'.repeat(43));

    expect(response.status).toBe(101);
    expect(response.headers.get(liveVoiceOwnerReleaseHeader)).toBe('release-current');
    expect(owner.accept).toHaveBeenCalledOnce();
    await (workspace as any).liveVoice.close(false);
  });

  it('rejects an unstamped stale browser owner and closes its unused socket', async () => {
    const { env, db, row, stub } = await createWorkspaceFixture();
    env.ENVIRONMENT = 'production';
    env.WORKSPACE_ROUTING = 'subdomain';
    env.LIVE_VOICE_OPENAI_API_KEY = 'fixture-only';
    env.LIVE_VOICE_ORGANISATIONS = 'org-a';
    const grant = 'workspace-live-voice-release-grant';
    db.raw.prepare('INSERT INTO workspace_sessions(token_hash,workspace_id,session_hash,expires_at,launch_intent) VALUES(?,?,?,?,NULL)')
      .run(await hash(grant), row.id, await hash('alice'), now() + 3600);
    const staleSocket = { close: vi.fn() };
    stub.fetch.mockResolvedValue(new UpgradeResponse({}, staleSocket));
    const origin = `https://w-${row.id}.${env.WORKSPACE_DOMAIN}`;
    const request = () => new Request(`${origin}/api/voice/live`, { headers: {
      origin, upgrade: 'websocket', cookie: `__Host-office_workspace=${grant}`,
    } });

    const unversioned = await app.fetch(request(), env);
    expect(unversioned.status).toBe(503);
    expect(stub.fetch).not.toHaveBeenCalled();

    env.RELEASE_ID = 'release-current';
    const response = await app.fetch(request(), env);

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    expect(staleSocket.close).toHaveBeenCalledExactlyOnceWith(1012, 'Live voice is updating');
    expect(stub.fetch.mock.calls[0]![0].headers.get(liveVoiceExpectedReleaseHeader)).toBe('release-current');
  });
});
