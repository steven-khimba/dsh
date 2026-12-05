import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { issueNativeSession, type NativeCredentials } from '../apps/gateway/src/native-sessions.js';
import { hash, now, randomToken } from '../apps/gateway/src/security.js';
import { accountRequest, database, environment } from './helpers.js';

const api = '/api/mobile/v1';

async function fixture() {
  const f = await environment();
  f.env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  const call = (path: string, options: RequestInit = {}) => app.fetch(new Request(`${f.env.APP_ORIGIN}${path}`, options), f.env);
  const profile = (accessToken: string, headers: Record<string, string> = {}) => call(`${api}/profile`, {
    headers: { Authorization: `Bearer ${accessToken}`, ...headers },
  });
  const refresh = (refreshToken: string, requestId = crypto.randomUUID()) => call('/auth/native/refresh', {
    method: 'POST', body: JSON.stringify({ refreshToken, requestId }), headers: { 'Content-Type': 'application/json' },
  });
  return { ...f, call, profile, refresh };
}

describe('native device sessions', () => {
  it('requires an active pilot membership and isolates bearer and browser credentials', async () => {
    const f = await fixture();
    f.env.WORKSPACE_ROUTING = 'shared';
    await expect(issueNativeSession(f.env, 'bob')).rejects.toMatchObject({ status: 403 });
    const pair = await issueNativeSession(f.env, 'alice');
    const response = await f.profile(pair.accessToken);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(await response.json()).toMatchObject({ deviceId: pair.deviceId, user: { id: 'alice' }, organisationId: 'org-a',
      workspaceId: expect.stringMatching(/^[a-f0-9]{32}$/u), organisations: [{ id: 'org-a' }] });
    expect((await f.profile(pair.accessToken, { Cookie: '__Host-office_session=alice' })).status).toBe(400);
    expect((await app.fetch(accountRequest(`${api}/profile`), f.env)).status).toBe(400);
    const saved = f.db.raw.prepare('SELECT * FROM sessions WHERE device_id=?').get(pair.deviceId);
    expect(saved).toMatchObject({ access_hash: await hash(pair.accessToken), refresh_hash: await hash(pair.refreshToken), token_kind: 'ios' });
    expect(JSON.stringify(saved)).not.toContain(pair.accessToken);
    expect(JSON.stringify(saved)).not.toContain(pair.refreshToken);
    const webResponse = await f.call('/api/me', { headers: { Cookie: `__Host-office_session=${pair.accessToken}` } });
    expect(await webResponse.json()).toMatchObject({ authenticated: false });
    expect(await (await app.fetch(accountRequest('/api/me'), f.env)).json()).toMatchObject({ authenticated: true });
    f.env.NATIVE_IOS_ORGANISATIONS = undefined;
    expect((await f.profile(pair.accessToken)).status).toBe(404);
  });

  it('rotates credentials once for concurrent same-request retries and limits refresh recovery', async () => {
    const f = await fixture();
    const pair = await issueNativeSession(f.env, 'alice');
    const requestId = crypto.randomUUID();
    const responses = await Promise.all([f.refresh(pair.refreshToken, requestId), f.refresh(pair.refreshToken, requestId.toUpperCase())]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    const [rotated, repeated] = await Promise.all(responses.map(async response => await response.json() as NativeCredentials));
    if (!rotated) throw new Error('The refresh returned no credentials');
    expect(rotated).toEqual(repeated);
    expect(rotated).toMatchObject({ deviceId: pair.deviceId, accessExpiresAt: expect.any(Number), refreshExpiresAt: expect.any(Number) });
    expect(rotated.accessToken).not.toBe(pair.accessToken);
    expect(rotated.refreshToken).not.toBe(pair.refreshToken);
    expect((await f.profile(pair.accessToken)).status).toBe(401);
    expect((await f.profile(rotated.accessToken)).status).toBe(200);
    f.db.raw.prepare('UPDATE sessions SET refresh_recovery_until=? WHERE device_id=?').run(now() - 1, pair.deviceId);
    expect((await f.refresh(pair.refreshToken, requestId)).status).toBe(401);
    expect((await f.profile(rotated.accessToken)).status).toBe(200);
  });

  it('revokes reuse with a different request ID without affecting other devices', async () => {
    const f = await fixture();
    const pair = await issueNativeSession(f.env, 'alice');
    const other = await issueNativeSession(f.env, 'alice');
    const rotated = await (await f.refresh(pair.refreshToken)).json() as NativeCredentials;
    expect((await f.refresh(randomToken())).status).toBe(401);
    expect((await f.profile(rotated.accessToken)).status).toBe(200);
    const rejected = await f.refresh(pair.refreshToken);
    expect(rejected.status).toBe(401);
    expect(await rejected.json()).toMatchObject({ code: 'authentication_required', retryable: false, requestId: expect.any(String) });
    expect((await f.profile(rotated.accessToken)).status).toBe(401);
    expect((await f.profile(other.accessToken)).status).toBe(200);
  });

  it('expires credentials and caps access and refresh at the absolute lifetime', async () => {
    const f = await fixture();
    const pair = await issueNativeSession(f.env, 'alice');
    const expiry = now() + 30;
    f.db.raw.prepare('UPDATE sessions SET access_expires_at=?,absolute_expires_at=? WHERE device_id=?').run(now(), expiry, pair.deviceId);
    expect((await f.profile(pair.accessToken)).status).toBe(401);
    const rotated = await (await f.refresh(pair.refreshToken)).json() as NativeCredentials;
    expect(rotated).toMatchObject({ accessExpiresAt: expiry, refreshExpiresAt: expiry });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(expiry * 1000);
      expect((await f.profile(rotated.accessToken)).status).toBe(401);
      expect((await f.refresh(rotated.refreshToken)).status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it('requires a permitted organisation and can revoke only devices owned by the account', async () => {
    const f = await fixture();
    f.env.NATIVE_IOS_ORGANISATIONS = 'org-a, org-b';
    f.db.raw.exec("INSERT INTO memberships(organisation_id,user_id,role,status) VALUES('org-b','alice','member','active')");
    const alice = await issueNativeSession(f.env, 'alice');
    const secondDevice = await issueNativeSession(f.env, 'alice');
    const bob = await issueNativeSession(f.env, 'bob');
    const headers = { Authorization: `Bearer ${alice.accessToken}` };
    expect(await (await f.profile(alice.accessToken)).json()).toMatchObject({ organisationId: null, workspaceId: null });
    const select = (organisationId: string) => f.call(`${api}/organisation`, {
      method: 'POST', body: JSON.stringify({ organisationId }), headers: { ...headers, 'Content-Type': 'application/json' },
    });
    const selected = await select('org-b');
    expect(selected.status).toBe(200);
    expect(selected.headers.get('x-office-organisation')).toBe('org-b');
    f.db.raw.exec("UPDATE memberships SET status='inactive' WHERE organisation_id='org-b' AND user_id='alice'");
    expect(await (await f.profile(alice.accessToken)).json()).toMatchObject({ organisationId: null, workspaceId: null });
    expect((await select('org-b')).status).toBe(403);
    const listed = await (await f.call(`${api}/devices`, { headers })).json() as { devices: unknown[] };
    expect(listed.devices).toHaveLength(2);
    expect(listed.devices).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: alice.deviceId, current: true }), expect.objectContaining({ id: secondDevice.deviceId, current: false }),
    ]));
    expect((await f.call(`${api}/devices/${bob.deviceId}`, { method: 'DELETE', headers })).status).toBe(404);
    expect((await f.call(`${api}/devices/${secondDevice.deviceId}`, { method: 'DELETE', headers })).status).toBe(204);
    expect((await f.call(`${api}/devices/current`, { method: 'DELETE', headers })).status).toBe(204);
    expect((await f.profile(alice.accessToken)).status).toBe(401);
    expect((await f.profile(secondDevice.accessToken)).status).toBe(401);
    expect((await f.profile(bob.accessToken)).status).toBe(200);
  });

  it('publishes the configured app association for callback, invitation and conversation links', async () => {
    const f = await fixture();
    f.env.WORKSPACE_ROUTING = 'shared';
    const path = '/.well-known/apple-app-site-association';
    expect((await f.call(path)).status).toBe(404);
    f.env.NATIVE_IOS_APP_ID = 'ABCDEF1234.ie.reagent.office';
    expect(await (await f.call(path)).json()).toEqual({ applinks: { details: [{
      appIDs: ['ABCDEF1234.ie.reagent.office'], components: [
        { '/': '/ios/auth/callback' }, { '/': '/ios/open/organisations/*/workspaces/*/conversations/*' },
        { '/': '/account', '?': { invite: '?'.repeat(43) } }, { '/': '/', '?': { invite: '?'.repeat(43) } },
      ],
    }] }, webcredentials: { apps: ['ABCDEF1234.ie.reagent.office'] } });
    const callback = await f.call('/ios/auth/callback?code=private-code');
    expect(callback.status).toBe(200);
    expect(await callback.text()).toBe('Return to the Reagent app to finish signing in.');
    const fallback = await f.call('/ios/open/organisations/org-a/workspaces/workspace-a/conversations/conversation-a');
    expect(fallback.status).toBe(200);
    expect(fallback.headers.get('Cache-Control')).toBe('no-store');
    expect(await fallback.text()).toBe('Open this conversation in Reagent on your iPhone.');
  });

  it('applies the organisation guard to the mounted workspace and subroutes', async () => {
    const f = await fixture();
    const pair = await issueNativeSession(f.env, 'alice');
    const authorization = `Bearer ${pair.accessToken}`;
    for (const path of ['/workspace', '/workspace/conversations']) {
      expect((await f.call(`${api}${path}`, { headers: { authorization } })).status).toBe(428);
      expect((await f.call(`${api}${path}`, { headers: { authorization, 'X-Office-Organisation': 'org-b' } })).status).toBe(409);
    }
    expect(f.stub.status).not.toHaveBeenCalled();
    const ready = await f.call(`${api}/workspace`, { headers: { authorization, 'X-Office-Organisation': 'org-a' } });
    expect(ready.status).toBe(200);
    expect(ready.headers.get('X-Office-Organisation')).toBe('org-a');
    expect(await ready.json()).toMatchObject({ workspace: { readiness: 'stopped' }, conversations: { items: [] } });
  });

  it('binds the mounted event stream to the signed device and organisation', async () => {
    const f = await fixture();
    const pair = await issueNativeSession(f.env, 'alice');
    const authorisation = { Authorization: `Bearer ${pair.accessToken}`, 'X-Office-Organisation': 'org-a' };
    const stream = vi.fn(async (_conversationId: string, _sessionHash: string, _accessHash: string) =>
      new Response('event: snapshot\ndata: {}\n\n', { headers: { 'Content-Type': 'text/event-stream' } }));
    Object.assign(f.stub, { nativeConversationStream: stream });
    const path = `${api}/workspace/conversations/session-owner-test/stream`;
    expect((await f.call(path, { headers: { ...authorisation, 'X-Office-Organisation': 'org-b' } })).status).toBe(409);
    expect(stream).not.toHaveBeenCalled();
    const accepted = await f.call(path, { headers: authorisation });
    expect(accepted.status).toBe(200);
    expect(accepted.headers.get('x-office-organisation')).toBe('org-a');
    expect(accepted.headers.get('content-type')).toBe('text/event-stream');
    expect(await accepted.text()).toContain('event: snapshot');
    expect(stream).toHaveBeenCalledExactlyOnceWith('session-owner-test', expect.any(String), await hash(pair.accessToken), pair.accessExpiresAt);
  });
});

it('migrates existing browser sessions to the canonical additive schema', () => {
  const legacy = database().raw;
  const fresh = database().raw;
  legacy.exec(`CREATE TABLE users(id TEXT PRIMARY KEY);
    CREATE TABLE sessions(token_hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),
      organisation_id TEXT,expires_at INTEGER NOT NULL,created_at INTEGER NOT NULL);
    CREATE INDEX sessions_expiry ON sessions(expires_at);
    INSERT INTO users VALUES('alice');
    INSERT INTO sessions VALUES('browser-token','alice','org-a',901,1);`);
  legacy.exec(readFileSync('db/operations/add-ios-device-sessions.sql', 'utf8'));
  fresh.exec(readFileSync('db/schema.sql', 'utf8'));
  expect(legacy.prepare('PRAGMA table_info(sessions)').all()).toEqual(fresh.prepare('PRAGMA table_info(sessions)').all());
  expect(legacy.prepare('PRAGMA index_list(sessions)').all()).toEqual(fresh.prepare('PRAGMA index_list(sessions)').all());
  expect(legacy.prepare('SELECT token_hash,user_id,organisation_id,expires_at,created_at,token_kind FROM sessions').all()).toEqual([
    { token_hash: 'browser-token', user_id: 'alice', organisation_id: 'org-a', expires_at: 901, created_at: 1, token_kind: 'browser' },
  ]);
});
