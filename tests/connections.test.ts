import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { googleConsentMarker } from '../apps/gateway/src/providers.js';
import { accountRequest, environment } from './helpers.js';
import { now } from '../apps/gateway/src/security.js';

async function googleCallback(env: Awaited<ReturnType<typeof environment>>['env']) {
  const started = await app.fetch(accountRequest('/connections/google/connect', 'POST', { capabilities: ['mail'] }), env);
  expect(started.status).toBe(200);
  const state = new URL((await started.json() as { url: string }).url).searchParams.get('state');
  const flowCookie = started.headers.get('set-cookie')?.split(';')[0];
  expect(state).toBeTruthy(); expect(flowCookie).toContain('office_google_flow=');
  return new Request(`https://office.example.com/connections/google/callback?state=${encodeURIComponent(state!)}&code=provider-code`, {
    headers: { cookie: `__Host-office_session=alice; ${flowCookie}` },
  });
}

async function microsoftSharePointCallback(env: Awaited<ReturnType<typeof environment>>['env']) {
  const started = await app.fetch(accountRequest('/connections/microsoft/connect', 'POST', { capabilities: ['sharepoint'] }), env);
  expect(started.status).toBe(200);
  const state = new URL((await started.json() as { url: string }).url).searchParams.get('state');
  const flowCookie = started.headers.get('set-cookie')?.split(';')[0];
  expect(state).toBeTruthy(); expect(flowCookie).toContain('office_microsoft_flow=');
  return new Request(`https://office.example.com/connections/microsoft/callback?state=${encodeURIComponent(state!)}&code=provider-code`, {
    headers: { cookie: `__Host-office_session=alice; ${flowCookie}` },
  });
}

function googleResponses(onToken?: () => void | Promise<void>) {
  return vi.fn()
    .mockImplementationOnce(async () => {
      await onToken?.();
      return Response.json({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600, scope: 'https://www.googleapis.com/auth/gmail.readonly' });
    })
    .mockResolvedValueOnce(Response.json({ sub: 'google-subject', email: 'alice@example.com', email_verified: true }));
}

describe('office connection callback', () => {
  it.each([
    ['unreadable token', () => new Response('{'), undefined],
    ['invalid token', () => Response.json({ access_token: 'access' }), undefined],
    ['oversized token', () => new Response('x'.repeat(1024 * 1024 + 1)), undefined],
    ['unreadable identity', () => Response.json({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 }), () => new Response('{')],
    ['invalid identity', () => Response.json({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 }), () => Response.json({ email_verified: 'yes' })],
  ])('treats %s as a provider failure', async (_case, first, second) => {
    const { env, db, grants } = await environment();
    const fetch = vi.fn().mockResolvedValueOnce(first());
    if (second) fetch.mockResolvedValueOnce(second());
    vi.stubGlobal('fetch', fetch);
    const response = await app.fetch(await googleCallback(env), env);
    expect(response.status).toBe(502);
    expect(grants.save).not.toHaveBeenCalled();
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='connection.oauth_abandoned'").get())
      .toEqual({ count: second ? 1 : 0 });
  });
  it.each(['token', 'identity'])('reports a failed %s request as a provider failure', async stage => {
    const { env, grants } = await environment();
    const fetch = vi.fn();
    if (stage === 'identity') fetch.mockResolvedValueOnce(Response.json({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 }));
    fetch.mockRejectedValueOnce(new Error('provider unavailable'));
    vi.stubGlobal('fetch', fetch);
    const response = await app.fetch(await googleCallback(env), env);
    expect(response.status).toBe(502);
    expect(grants.save).not.toHaveBeenCalled();
  });
  it('records a valid token response that omits offline access without changing the callback error', async () => {
    const { env, db, grants } = await environment();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ access_token: 'access', expires_in: 3600 })));

    const response = await app.fetch(await googleCallback(env), env);

    expect(response.status).toBe(409);
    expect(grants.save).not.toHaveBeenCalled();
    expect(db.raw.prepare("SELECT outcome,target_id FROM audit_events WHERE action='connection.oauth_abandoned'").get())
      .toEqual({ outcome: 'provider_grant_preserved', target_id: 'google' });
  });
  it('preserves the OAuth state after a callback from the wrong browser', async () => {
    const { env, db, grants } = await environment();
    const callback = await googleCallback(env);
    const fetch = googleResponses();
    vi.stubGlobal('fetch', fetch);

    const wrongBrowser = await app.fetch(new Request(callback.url, {
      headers: { cookie: '__Host-office_session=alice; __Host-office_google_flow=wrong-browser' },
    }), env);

    expect(wrongBrowser.status).toBe(403);
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM oauth_states').get()).toEqual({ count: 1 });
    expect(fetch).not.toHaveBeenCalled();

    const correctBrowser = await app.fetch(callback, env);

    expect(correctBrowser.status).toBe(302);
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM oauth_states').get()).toEqual({ count: 0 });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(grants.stage).toHaveBeenCalledOnce();
    expect(grants.promote).toHaveBeenCalledOnce();
  });

  it('allows only one of two concurrent callbacks to consume the OAuth state', async () => {
    const { env, db, grants } = await environment();
    const callback = await googleCallback(env);
    const fetch = googleResponses();
    vi.stubGlobal('fetch', fetch);
    const request = () => new Request(callback.url, { headers: callback.headers });

    const responses = await Promise.all([
      app.fetch(request(), env),
      app.fetch(request(), env),
    ]);

    expect(responses.map(response => response.status).sort()).toEqual([302, 400]);
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM oauth_states').get()).toEqual({ count: 0 });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(grants.stage).toHaveBeenCalledOnce();
    expect(grants.promote).toHaveBeenCalledOnce();
  });

  it('does not follow redirects from the credential-bearing token exchange', async () => {
    const { env, grants } = await environment();
    const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 307, headers: { location: 'https://untrusted.example/token' } }));
    vi.stubGlobal('fetch', fetch);
    const response = await app.fetch(await googleCallback(env), env);
    expect(response.status).toBe(502);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual' });
    expect(grants.save).not.toHaveBeenCalled();
  });
  it('reports a committed connection while a safe workspace restart is pending', async () => {
    const { env, db, grants, stub } = await environment();
    db.raw.prepare('INSERT INTO workspaces(id,organisation_id,user_id,created_at) VALUES(?,?,?,?)')
      .run('a'.repeat(32), 'org-a', 'alice', now());
    stub.stopWorkspace.mockRejectedValueOnce(Object.assign(new Error('Workspace save is incomplete. Retry this operation before leaving.'), { name: 'WorkspaceSaveIncompleteError' }));
    vi.stubGlobal('fetch', googleResponses());

    const response = await app.fetch(await googleCallback(env), env);

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://office.example.com/?connected=google&workspaceRestart=pending');
    expect(db.raw.prepare("SELECT status FROM connections WHERE organisation_id='org-a' AND user_id='alice' AND provider='google'").get()).toEqual({ status: 'connected' });
    expect(grants.stage).toHaveBeenCalledOnce();
    expect(grants.promote).toHaveBeenCalledOnce();
    expect(stub.stopWorkspace).toHaveBeenCalledWith(false);
  });

  it('does not reserve a grant after the initiating session is revoked during provider I/O', async () => {
    const { env, db, grants } = await environment();
    vi.stubGlobal('fetch', googleResponses(() => { db.raw.prepare('DELETE FROM sessions WHERE user_id=?').run('alice'); }));

    const response = await app.fetch(await googleCallback(env), env);

    expect(response.status).toBe(409);
    expect(grants.save).not.toHaveBeenCalled();
    expect(db.raw.prepare("SELECT id FROM connections WHERE organisation_id='org-a' AND user_id='alice' AND provider='google'").get()).toBeUndefined();
    expect(db.raw.prepare("SELECT outcome,target_id FROM audit_events WHERE action='connection.oauth_abandoned'").get())
      .toEqual({ outcome: 'provider_grant_preserved', target_id: 'google' });
  });

  it('does not revoke or replace a live Google connection when a reconnect fails after token exchange', async () => {
    const { env, db, grants } = await environment();
    db.raw.prepare('INSERT INTO connections VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run('google-connection', 'org-a', 'alice', 'google', 'prior-subject', 'alice@example.com', '[]', 'connected', 1, now(), now());
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600,
        scope: 'https://www.googleapis.com/auth/gmail.readonly',
      }))
      .mockResolvedValueOnce(Response.json({ email_verified: 'yes' }));
    vi.stubGlobal('fetch', fetch);

    const response = await app.fetch(await googleCallback(env), env);

    expect(response.status).toBe(502);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(grants.save).not.toHaveBeenCalled();
    expect(grants.disconnect).not.toHaveBeenCalled();
    expect(db.raw.prepare('SELECT id,subject,status,generation FROM connections WHERE id=?').get('google-connection'))
      .toEqual({ id: 'google-connection', subject: 'prior-subject', status: 'connected', generation: 1 });
    expect(db.raw.prepare("SELECT outcome,target_id FROM audit_events WHERE action='connection.oauth_abandoned'").get())
      .toEqual({ outcome: 'provider_grant_preserved', target_id: 'google' });
  });

  it('discards only the staged grant when membership is revoked before the connection commit', async () => {
    const { env, db, grants } = await environment();
    grants.stage.mockImplementationOnce(async () => { db.raw.prepare("UPDATE memberships SET status='inactive' WHERE organisation_id='org-a' AND user_id='alice'").run(); });
    vi.stubGlobal('fetch', googleResponses());

    const response = await app.fetch(await googleCallback(env), env);

    expect(response.status).toBe(409);
    expect(db.raw.prepare("SELECT id FROM connections WHERE organisation_id='org-a' AND user_id='alice' AND provider='google'").get()).toBeUndefined();
    expect(grants.discard).toHaveBeenCalledOnce();
    expect(grants.disconnect).not.toHaveBeenCalled();
  });

  it('retains a staged grant for alarm recovery when the committed D1 batch response is lost', async () => {
    const { env, db, grants } = await environment();
    const batch = env.DB.batch.bind(env.DB);
    let loseResponse = true;
    env.DB.batch = (async statements => {
      const result = await batch(statements);
      if (loseResponse) { loseResponse = false; throw new Error('D1 response lost after commit'); }
      return result;
    }) as typeof env.DB.batch;
    vi.stubGlobal('fetch', googleResponses());

    const response = await app.fetch(await googleCallback(env), env);

    expect(response.status).toBe(409);
    expect(db.raw.prepare("SELECT status,generation FROM connections WHERE organisation_id='org-a' AND user_id='alice' AND provider='google'").get())
      .toEqual({ status: 'connected', generation: 1 });
    expect(db.raw.prepare("SELECT state_hash FROM oauth_states WHERE purpose='grant:google'").get()).toBeUndefined();
    expect(grants.stage).toHaveBeenCalledOnce();
    expect(grants.promote).not.toHaveBeenCalled();
    expect(grants.discard).not.toHaveBeenCalled();
    expect(grants.disconnect).not.toHaveBeenCalled();
  });

  it('records manual action without masking a failed staged-grant cleanup', async () => {
    const { env, db, grants } = await environment();
    grants.stage.mockImplementationOnce(async () => { db.raw.prepare("UPDATE memberships SET status='inactive' WHERE organisation_id='org-a' AND user_id='alice'").run(); });
    grants.discard.mockRejectedValueOnce(new Error('Vault cleanup unavailable'));
    vi.stubGlobal('fetch', googleResponses());

    const response = await app.fetch(await googleCallback(env), env);

    expect(response.status).toBe(409);
    expect(grants.discard).toHaveBeenCalledOnce();
    expect(grants.disconnect).not.toHaveBeenCalled();
    expect(db.raw.prepare("SELECT outcome,target_id FROM audit_events WHERE action='connection.oauth_abandoned'").get())
      .toEqual({ outcome: 'manual_action_required', target_id: 'google' });
  });

  it('does not let abandonment audit failure replace the provider error', async () => {
    const { env, db, grants } = await environment();
    db.raw.exec(`CREATE TRIGGER reject_oauth_abandonment BEFORE INSERT ON audit_events
      WHEN NEW.action='connection.oauth_abandoned' BEGIN SELECT RAISE(ABORT,'audit unavailable'); END`);
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 }))
      .mockResolvedValueOnce(new Response('{')));

    const response = await app.fetch(await googleCallback(env), env);

    expect(response.status).toBe(502);
    expect(grants.save).not.toHaveBeenCalled();
  });

  it('does not save a SharePoint grant after the initiating administrator is downgraded', async () => {
    const { env, db, grants } = await environment();
    const callback = await microsoftSharePointCallback(env);
    vi.stubGlobal('fetch', vi.fn()
      .mockImplementationOnce(async () => {
        db.raw.prepare("UPDATE memberships SET role='member' WHERE organisation_id='org-a' AND user_id='alice'").run();
        return Response.json({
          access_token: 'access', refresh_token: 'refresh', expires_in: 3600,
          scope: 'openid offline_access User.Read Sites.Read.All',
        });
      })
      .mockResolvedValueOnce(Response.json({ id: 'microsoft-subject', mail: 'alice@example.com' })));

    const response = await app.fetch(callback, env);

    expect(response.status).toBe(403);
    expect(grants.save).not.toHaveBeenCalled();
    expect(db.raw.prepare("SELECT id FROM connections WHERE organisation_id='org-a' AND user_id='alice' AND provider='microsoft'").get()).toBeUndefined();
    expect(db.raw.prepare("SELECT outcome,target_id FROM audit_events WHERE action='connection.oauth_abandoned'").get())
      .toEqual({ outcome: 'manual_action_required', target_id: 'microsoft' });
  });
});

describe('office connection authorisation', () => {
  it('requires fresh consent for previous Google permissions and requests only the selected capability', async () => {
    const { env, db } = await environment();
    db.raw.prepare('INSERT INTO connections VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
      'old-google', 'org-a', 'alice', 'google', 'google-subject', 'alice@example.com',
      JSON.stringify(['https://www.googleapis.com/auth/calendar.events']), 'connected', 1, now(), now());
    const listed = await app.fetch(accountRequest('/connections'), env);
    expect(await listed.json()).toMatchObject({ connections: [{ id: 'old-google', status: 'needs_auth', scopes: [] }] });
    const started = await app.fetch(accountRequest('/connections/google/connect', 'POST', { capabilities: ['mail'] }), env);
    const parameters = new URL((await started.json() as { url: string }).url).searchParams;
    expect(parameters.get('include_granted_scopes')).toBe('false');
    expect(parameters.get('scope')?.split(' ')).toEqual(['openid', 'email', 'profile', 'https://www.googleapis.com/auth/gmail.readonly']);
  });

  it('rejects provider permissions outside the selected Google connection', async () => {
    const { env, db, grants } = await environment();
    const callback = await googleCallback(env);
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600,
        scope: 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.events' }))
      .mockResolvedValueOnce(Response.json({ sub: 'google-subject', email: 'alice@example.com', email_verified: true })));
    expect((await app.fetch(callback, env)).status).toBe(409);
    expect(grants.stage).not.toHaveBeenCalled();
    expect(db.raw.prepare('SELECT id FROM connections').get()).toBeUndefined();
  });

  it('requests delegated read access for the signed-in user and shared Microsoft mailboxes', async () => {
    const { env } = await environment();
    const response = await app.fetch(accountRequest('/connections/microsoft/connect', 'POST', { capabilities: ['mail'] }), env);
    expect(response.status).toBe(200);
    const scope = new URL((await response.json() as { url: string }).url).searchParams.get('scope')?.split(' ');
    expect(scope).toEqual(expect.arrayContaining([
      'https://graph.microsoft.com/Mail.Read',
      'https://graph.microsoft.com/Mail.Read.Shared',
    ]));
  });

  it('does not let a member retain SharePoint scope through a mail-only reconnect', async () => {
    const { env, db } = await environment();
    db.raw.prepare('INSERT INTO connections VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run('microsoft-connection', 'org-a', 'alice', 'microsoft', 'subject', 'alice@example.com', JSON.stringify(['Sites.Read.All']), 'connected', 1, now(), now());
    db.raw.prepare("UPDATE memberships SET role='member' WHERE organisation_id='org-a' AND user_id='alice'").run();

    const response = await app.fetch(accountRequest('/connections/microsoft/connect', 'POST', { capabilities: ['mail'] }), env);

    expect(response.status).toBe(403);
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM oauth_states').get()).toEqual({ count: 0 });
  });
});

describe('office connection disconnect', () => {
  it('disconnects Google only in the selected organisation without revoking the shared provider grant', async () => {
    const { env, db, grants, stub } = await environment();
    db.raw.prepare('INSERT INTO connections VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run('google-connection-a', 'org-a', 'alice', 'google', 'shared-google-subject', 'shared@example.com', '[]', 'connected', 1, now(), now());
    db.raw.prepare('INSERT INTO connections VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run('google-connection-b', 'org-b', 'bob', 'google', 'shared-google-subject', 'shared@example.com', JSON.stringify([googleConsentMarker]), 'connected', 1, now(), now());
    db.raw.prepare('INSERT INTO workspaces(id,organisation_id,user_id,created_at) VALUES(?,?,?,?)')
      .run('a'.repeat(32), 'org-a', 'alice', now());
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);

    const response = await app.fetch(accountRequest('/connections/google/disconnect', 'POST', {}), env);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      providerRevocation: expect.stringContaining('across all organisations'),
    });
    expect(db.raw.prepare('SELECT status,generation FROM connections WHERE id=?').get('google-connection-a'))
      .toEqual({ status: 'disconnected', generation: 2 });
    expect(db.raw.prepare('SELECT status,generation FROM connections WHERE id=?').get('google-connection-b'))
      .toEqual({ status: 'connected', generation: 1 });
    expect(grants.disconnectLocal).toHaveBeenCalledWith('google-connection-a', 2);
    expect(grants.disconnect).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(stub.stopWorkspace).toHaveBeenCalledWith(true);
    expect(db.raw.prepare("SELECT outcome FROM audit_events WHERE action='connection.disconnected'").get())
      .toEqual({ outcome: 'success' });
    const otherOrganisation = await app.fetch(accountRequest('/connections', 'GET', undefined, 'bob'), env);
    expect((await otherOrganisation.json() as {connections:Array<{id:string;status:string}>}).connections)
      .toEqual([expect.objectContaining({ id: 'google-connection-b', status: 'connected' })]);
  });

  it('reports local credential cleanup failure and permits an idempotent disconnect retry', async () => {
    const { env, db, grants, stub } = await environment();
    db.raw.prepare('INSERT INTO connections VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run('google-cleanup-retry', 'org-a', 'alice', 'google', 'subject', 'alice@example.com', '[]', 'connected', 1, now(), now());
    db.raw.prepare('INSERT INTO workspaces(id,organisation_id,user_id,created_at) VALUES(?,?,?,?)')
      .run('b'.repeat(32), 'org-a', 'alice', now());
    grants.disconnectLocal.mockRejectedValueOnce(new Error('Vault temporarily unavailable'));

    const first = await app.fetch(accountRequest('/connections/google/disconnect', 'POST', {}), env);

    expect(first.status).toBe(503);
    expect(db.raw.prepare("SELECT status,generation FROM connections WHERE id='google-cleanup-retry'").get())
      .toEqual({ status: 'disconnected', generation: 2 });
    expect(db.raw.prepare("SELECT outcome FROM audit_events WHERE action='connection.local_cleanup'").get())
      .toEqual({ outcome: 'retry_required' });
    expect(db.raw.prepare("SELECT outcome FROM audit_events WHERE action='connection.disconnected'").get())
      .toEqual({ outcome: 'local_cleanup_pending' });
    expect(stub.stopWorkspace).toHaveBeenCalledWith(true);

    const retried = await app.fetch(accountRequest('/connections/google/disconnect', 'POST', {}), env);

    expect(retried.status).toBe(200);
    expect(grants.disconnectLocal).toHaveBeenNthCalledWith(2, 'google-cleanup-retry', 3);
    expect(db.raw.prepare("SELECT status,generation FROM connections WHERE id='google-cleanup-retry'").get())
      .toEqual({ status: 'disconnected', generation: 3 });
  });

  it('force-stops the workspace even when disconnect auditing is unavailable', async () => {
    const { env, db, grants, stub } = await environment();
    db.raw.prepare('INSERT INTO connections VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run('google-audit-failure', 'org-a', 'alice', 'google', 'subject', 'alice@example.com', '[]', 'connected', 1, now(), now());
    db.raw.prepare('INSERT INTO workspaces(id,organisation_id,user_id,created_at) VALUES(?,?,?,?)')
      .run('c'.repeat(32), 'org-a', 'alice', now());
    db.raw.exec(`CREATE TRIGGER reject_disconnect_audit BEFORE INSERT ON audit_events
      WHEN NEW.action IN ('connection.local_cleanup','connection.disconnected') BEGIN SELECT RAISE(ABORT,'audit unavailable'); END`);

    const response = await app.fetch(accountRequest('/connections/google/disconnect', 'POST', {}), env);

    expect(response.status).toBe(200);
    expect(grants.disconnectLocal).toHaveBeenCalledWith('google-audit-failure', 2);
    expect(stub.stopWorkspace).toHaveBeenCalledWith(true);
    expect(db.raw.prepare("SELECT status,generation FROM connections WHERE id='google-audit-failure'").get())
      .toEqual({ status: 'disconnected', generation: 2 });
  });
});
