import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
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
    const { env, grants } = await environment();
    const fetch = vi.fn().mockResolvedValueOnce(first());
    if (second) fetch.mockResolvedValueOnce(second());
    vi.stubGlobal('fetch', fetch);
    const response = await app.fetch(await googleCallback(env), env);
    expect(response.status).toBe(502);
    expect(grants.save).not.toHaveBeenCalled();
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
    expect(grants.save).toHaveBeenCalledOnce();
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
    expect(grants.save).toHaveBeenCalledOnce();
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
    expect(grants.save).toHaveBeenCalledOnce();
    expect(stub.stopWorkspace).toHaveBeenCalledWith(false);
  });

  it('does not reserve a grant after the initiating session is revoked during provider I/O', async () => {
    const { env, db, grants } = await environment();
    vi.stubGlobal('fetch', googleResponses(() => { db.raw.prepare('DELETE FROM sessions WHERE user_id=?').run('alice'); }));

    const response = await app.fetch(await googleCallback(env), env);

    expect(response.status).toBe(409);
    expect(grants.save).not.toHaveBeenCalled();
    expect(db.raw.prepare("SELECT id FROM connections WHERE organisation_id='org-a' AND user_id='alice' AND provider='google'").get()).toBeUndefined();
  });

  it('discards a saved grant when membership is revoked before the final connection commit', async () => {
    const { env, db, grants } = await environment();
    grants.save.mockImplementationOnce(async () => { db.raw.prepare("UPDATE memberships SET status='inactive' WHERE organisation_id='org-a' AND user_id='alice'").run(); });
    vi.stubGlobal('fetch', googleResponses());

    const response = await app.fetch(await googleCallback(env), env);

    expect(response.status).toBe(409);
    const connection = db.raw.prepare("SELECT id,status,generation FROM connections WHERE organisation_id='org-a' AND user_id='alice' AND provider='google'").get() as { id: string; status: string; generation: number };
    expect(connection.status).toBe('needs_auth');
    expect(grants.disconnect).toHaveBeenCalledWith(connection.id, connection.generation);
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
  });
});

describe('office connection authorisation', () => {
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
  it('preserves immediate local disconnect and tells the user when Google revocation needs manual action', async () => {
    const { env, db, grants, stub } = await environment();
    db.raw.prepare('INSERT INTO connections VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run('google-connection', 'org-a', 'alice', 'google', 'subject', 'alice@example.com', '[]', 'connected', 1, now(), now());
    db.raw.prepare('INSERT INTO workspaces(id,organisation_id,user_id,created_at) VALUES(?,?,?,?)')
      .run('a'.repeat(32), 'org-a', 'alice', now());
    grants.disconnect.mockRejectedValueOnce(new Error('Google revocation unavailable'));

    const response = await app.fetch(accountRequest('/connections/google/disconnect', 'POST', {}), env);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      providerRevocation: expect.stringContaining('Google Account'),
    });
    expect(db.raw.prepare('SELECT status,generation FROM connections WHERE id=?').get('google-connection'))
      .toEqual({ status: 'disconnected', generation: 2 });
    expect(grants.disconnect).toHaveBeenCalledWith('google-connection', 2);
    expect(stub.stopWorkspace).toHaveBeenCalledWith(true);
    expect(db.raw.prepare("SELECT outcome FROM audit_events WHERE action='connection.revoke'").get())
      .toEqual({ outcome: 'manual_action_required' });
  });
});
