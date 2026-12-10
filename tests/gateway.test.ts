import { readFileSync, readdirSync } from 'node:fs';
import { buildFrontend } from '../scripts/build-frontend.mjs';
import { describe, it, expect, vi } from 'vitest';
import upstreamVersion from '../upstream.lock.json';
import { app } from '../apps/gateway/src/index.js';
import { WorkspaceSaveIncompleteError } from '../apps/gateway/src/workspace.js';
import { environment, accountRequest } from './helpers.js';
import { hash, now } from '../apps/gateway/src/security.js';
import { parseOfficeProfileBootstrap } from '../apps/frontend/src/adapters/profile-bootstrap.js';
import type * as ThemeModule from '../apps/gateway/src/theme.js';
// HTMLRewriter is a Workers API; its appearance injection has dedicated tests.
// Gateway tests assert routing, authentication and cache boundaries separately.
vi.mock('../apps/gateway/src/theme.js', async importOriginal => ({
  ...await importOriginal<typeof ThemeModule>(),
  themeWorkspace: vi.fn((response: Response) => response),
}));
describe('gateway authorisation', () => {
  it('caches hashed public bundles while keeping documents, stable assets and failures uncached', async () => {
    const { env } = await environment();
    env.WORKSPACE_ROUTING = 'shared';
    env.ASSETS.fetch = async request => {
      const path = new URL((request as Request).url).pathname;
      return new Response(path.includes('missing') ? '<html>Account</html>' : '/* public asset */', {
        status: path.includes('failed') ? 404 : 200,
        headers: { 'content-type': path.includes('missing') || path === '/' ? 'text/html' : path.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8' },
      });
    };
    for (const path of ['/office-assets/account-ABCD1234.js', '/office-assets/chunk-EFGH5678.js', '/office-assets/account-ABCD1234.css']) {
      const response = await app.fetch(new Request(`${env.APP_ORIGIN}${path}`), env);
      expect(response.headers.get('cache-control'), path).toBe('public, max-age=31536000, immutable');
    }
    for (const path of ['/account', '/appearance.js', '/office-theme.css', '/office-assets/unhashed.js', '/office-assets/missing-ABCD1234.js', '/office-assets/failed-ABCD1234.js', '/api/me']) {
      const response = await app.fetch(new Request(`${env.APP_ORIGIN}${path}`), env);
      expect(response.headers.get('cache-control'), path).toBe('no-store');
    }
  });
  it('opens the authenticated native shell while the runtime is still starting', async () => {
    const { env, stub } = await environment();
    env.WORKSPACE_ROUTING = 'shared';
    stub.launch.mockImplementation(() => new Promise(() => {}));
    stub.fetch.mockImplementation(() => new Promise(() => {}));
    const entry = await app.fetch(accountRequest('/'), env);
    const cookie = `__Host-office_session=alice; ${entry.headers.get('set-cookie')!.split(';')[0]!}`;
    const assets = vi.fn(async (_request: Request) => new Response('native shell', {
      headers: { 'content-type': 'text/html', 'set-cookie': 'unexpected=build-cookie', 'cache-control': 'public' },
    }));
    env.ASSETS = { fetch: assets } as unknown as typeof env.ASSETS;
    const shell = await app.fetch(new Request(`${env.APP_ORIGIN}/`, { headers: { cookie } }), env);
    expect(await shell.text()).toBe('native shell');
    expect(shell.headers.get('cache-control')).toBe('private, no-store');
    expect(shell.headers.get('set-cookie')).toBeNull();
    expect(shell.headers.get('content-security-policy')).toBe("frame-ancestors 'self'");
    expect(new URL(assets.mock.calls[0]![0].url).pathname).toBe('/workspace-shell');
    const head = await app.fetch(new Request(`${env.APP_ORIGIN}/`, { method: 'HEAD', headers: { cookie } }), env);
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(stub.warm).toHaveBeenCalledOnce();
    expect(stub.launch).not.toHaveBeenCalled();
    expect(stub.fetch).not.toHaveBeenCalled();
  }, 5000);

  it('does not expose the exported owner document through account asset paths', async () => {
    const { env } = await environment();
    for (const path of ['/workspace-shell', '/workspace-shell.html', '/account/workspace-shell', '/account/workspace-shell.html',
      '/%77orkspace-shell', '/account/%77orkspace-shell', '/account/workspace-shell%2ehtml', '/account/%2fworkspace-shell',
      '/account/.%2fworkspace-shell', '/acc%6funt/workspace-shell']) {
      expect((await app.fetch(new Request(`${env.APP_ORIGIN}${path}`), env)).status, path).toBe(404);
    }
  });

  it('fails closed when the exported native shell is missing instead of blocking on the runtime', async () => {
    const { env, stub } = await environment();
    env.WORKSPACE_ROUTING = 'shared';
    const entry = await app.fetch(accountRequest('/'), env);
    const cookie = `__Host-office_session=alice; ${entry.headers.get('set-cookie')!.split(';')[0]!}`;
    env.ASSETS = { fetch: async () => new Response('Not found', { status: 404 }) } as unknown as typeof env.ASSETS;
    const response = await app.fetch(new Request(`${env.APP_ORIGIN}/`, { headers: { cookie } }), env);
    expect(response.status).toBe(503);
    expect(stub.fetch).not.toHaveBeenCalled();
  });

  it('binds native email POSTs to the original private workspace after switching users', async () => {
    const { env, db, stub } = await environment();
    env.WORKSPACE_ROUTING = 'shared';
    db.raw.exec("INSERT INTO memberships(organisation_id,user_id,role,status) VALUES ('org-a','bob','member','active');");
    await app.fetch(accountRequest('/'), env);
    await app.fetch(accountRequest('/api/organisation', 'POST', { organisationId: 'org-a' }, 'bob'), env);
    const entry = await app.fetch(accountRequest('/', 'GET', undefined, 'bob', 'org-a'), env);
    const cookie = `__Host-office_session=bob; ${entry.headers.get('set-cookie')!.split(';')[0]!}`;
    const workspace = (user: string) => String(db.raw.prepare('SELECT id FROM workspaces WHERE user_id=? AND organisation_id=?').get(user, 'org-a')?.id);
    const aliceWorkspace = workspace('alice'), bobWorkspace = workspace('bob');
    expect(bobWorkspace).not.toBe(aliceWorkspace);

    for (const path of ['/api/dsh-email/mailbox', '/api/dsh-email/drafts', '/api/dsh-email/drafts/upload']) {
      const send = (workspaceId?: string, organisationId = 'org-a') => app.fetch(new Request(`${env.APP_ORIGIN}${path}`, {
        method: 'POST', headers: { cookie, origin: env.APP_ORIGIN, 'x-office-organisation': organisationId, ...(workspaceId === undefined ? {} : { 'x-office-workspace-id': workspaceId }) },
      }), env);
      stub.fetch.mockClear();
      for (const result of [await send(), await send(aliceWorkspace), await send(bobWorkspace, 'org-b')]) {
        expect(result.status, path).toBe(409);
        expect(result.headers.get('cache-control')).toBe('private, no-store');
        expect(await result.json()).toMatchObject({ error: { code: 'workspace_changed' } });
      }
      expect(stub.fetch).not.toHaveBeenCalled();
      expect((await send(bobWorkspace)).status).toBe(200);
      expect(stub.fetch).toHaveBeenCalledOnce();
      expect(stub.fetch.mock.calls[0]?.[0].headers.get('x-office-workspace-id')).toBeNull();
    }
  });

  it('keeps attachment preview links in the workspace that created their receipts', async () => {
    const { env, db, stub } = await environment();
    env.WORKSPACE_ROUTING = 'shared';
    const entry = await app.fetch(accountRequest('/'), env);
    const cookie = `__Host-office_session=alice; ${entry.headers.get('set-cookie')!.split(';')[0]!}`;
    const workspaceId = String(db.raw.prepare("SELECT id FROM workspaces WHERE user_id='alice'").get()?.id);
    const link = `/api/dsh-email/drafts?preview=preview-id&attachment=file-id`;
    const download = (suffix = '') => app.fetch(new Request(`${env.APP_ORIGIN}${link}${suffix}`, { headers: { cookie } }), env);
    for (const suffix of ['', `&workspace=${'0'.repeat(32)}`, `&workspace=${workspaceId}&workspace=${workspaceId}`]) {
      expect((await download(suffix)).status).toBe(409);
    }
    expect(stub.fetch).not.toHaveBeenCalled();
    expect((await download(`&workspace=${workspaceId}`)).status).toBe(200);
    expect(stub.fetch).toHaveBeenCalledOnce();
    expect(new URL(stub.fetch.mock.calls[0]![0].url).searchParams.get('attachment')).toBe('file-id');
  });

  it('caches only versioned native build assets and keeps account documents private', async () => {
    const { env } = await environment();
    env.WORKSPACE_ROUTING = 'shared';
    env.ASSETS.fetch = async request => {
      const path = new URL((request as Request).url).pathname;
      return new Response(path.endsWith('.js') ? '/* native asset */' : 'account ui', {
        headers: { 'content-type': path.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8' },
      });
    };
    const asset = await app.fetch(new Request(`${env.APP_ORIGIN}/office-assets/native/0123456789abcdef/assets/index-test.js`), env);
    expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    const unversioned = await app.fetch(new Request(`${env.APP_ORIGIN}/office-assets/native/assets/index-test.js`), env);
    expect(unversioned.headers.get('cache-control')).toBe('no-store');
    const account = await app.fetch(accountRequest('/account'), env);
    expect(account.headers.get('cache-control')).toBe('no-store');
  });
  it('serves bundled help video ranges to a workspace without forwarding its grant', async () => {
    const { env, stub } = await environment();
    const launched = await app.fetch(accountRequest('/api/workspace/launch', 'POST', {}), env);
    const { url } = await launched.json() as { url: string };
    const entered = await app.fetch(new Request(url), env);
    const cookie = entered.headers.get('set-cookie')!.split(';')[0]!;
    const assets = vi.fn(async (_request: Request) => new Response('a', { status: 206, headers: { 'content-type': 'video/mp4' } }));
    env.ASSETS = { fetch: assets } as unknown as typeof env.ASSETS;
    const response = await app.fetch(new Request(new URL('/office-assets/help/brochure.mp4', url), {
      headers: { cookie, range: 'bytes=0-0' },
    }), env);
    expect(response.status).toBe(206);
    expect(assets).toHaveBeenCalledOnce();
    const assetRequest = assets.mock.calls[0]![0];
    expect(assetRequest.url).toBe(`${env.APP_ORIGIN}/office-assets/help/brochure.mp4`);
    expect(assetRequest.headers.get('range')).toBe('bytes=0-0');
    expect(assetRequest.headers.has('cookie')).toBe(false);
    expect(stub.fetch).not.toHaveBeenCalled();
  });
  it('caches the public estate illustration on the shared host without caching account responses', async () => {
    const { env, stub } = await environment();
    env.WORKSPACE_ROUTING = 'shared';
    const image = await app.fetch(new Request(`${env.APP_ORIGIN}/images/estate-welcome.webp`), env);
    expect(image.status).toBe(200);
    expect(image.headers.get('cache-control')).toBe('public, max-age=86400');
    expect(stub.fetch).not.toHaveBeenCalled();
    const account = await app.fetch(accountRequest('/account'), env);
    expect(account.headers.get('cache-control')).toBe('no-store');
  });
  it('serves account page assets and their local module imports on the shared host', async () => {
    const { env, stub } = await environment();
    env.WORKSPACE_ROUTING = 'shared';
    await buildFrontend();
    const files = ['appearance.js', 'paper-tokens.css', 'office-theme.css',
      ...readdirSync('dist/frontend/office-assets').map(name => `office-assets/${name}`)];
    for (const page of ['index.html']) {
      const html = readFileSync(`dist/frontend/${page}`, 'utf8');
      expect(html).not.toMatch(/__ACCOUNT_/u);
      for (const match of html.matchAll(/(?:src|href)="\/([^"?#]+\.(?:js|css))"/gu)) {
        expect(files).toContain(match[1]);
      }
    }
    for (const file of files) {
      const response = await app.fetch(new Request(`${env.APP_ORIGIN}/${file}`), env);
      expect(await response.text(), file).toBe('account ui');
    }
    expect(stub.fetch).not.toHaveBeenCalled();
  });
  it('preserves query parameters when upgrading a request to HTTPS', async () => {
    const { env } = await environment();
    const response = await app.fetch(new Request('http://office.example.com/auth/callback?code=provider-code&state=opaque-state'), env);
    expect(response.status).toBe(308);
    expect(response.headers.get('location')).toBe('https://office.example.com/auth/callback?code=provider-code&state=opaque-state');
  });
  it('serves the account on its configured host and rejects other hosts', async () => {
    const { env } = await environment();
    expect(await (await app.fetch(new Request(`${env.APP_ORIGIN}/`), env)).text()).toBe('account ui');
    for (const method of ['GET', 'HEAD', 'POST']) {
      expect((await app.fetch(new Request('https://old.example.com/', { method }), env)).status).toBe(404);
    }
  });
  it('hands recognised legacy workspace screens to the account entry without opening a workspace', async () => {
    const { env, stub } = await environment();
    env.WORKSPACE_ROUTING = 'shared';
    const workspaceHost = `w-${'a'.repeat(32)}.${env.WORKSPACE_DOMAIN}`;
    for (const method of ['GET', 'HEAD']) {
      const response = await app.fetch(new Request(`https://${workspaceHost}/settings/profile?source=bookmark&screen=people`, {
        method, headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
      }), env);
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe(`${env.APP_ORIGIN}/account?source=bookmark&screen=people#settings`);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('set-cookie')).toBeNull();
      const account = await app.fetch(new Request(response.headers.get('location')!, {
        headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
      }), env);
      expect(await account.text()).toBe('account ui');
    }
    const property = await app.fetch(new Request(
      `https://${workspaceHost}/properties/org-a/property-1/activity?source=bookmark`,
    ), env);
    expect(property.headers.get('location')).toBe(
      `${env.APP_ORIGIN}/account?source=bookmark#properties/org-a/property-1/activity`,
    );
    const nonUi = await app.fetch(new Request(`https://${workspaceHost}/api/remote.mux`), env);
    expect(nonUi.status).toBe(404);
    expect(nonUi.headers.get('location')).toBeNull();
    expect(stub.fetch).not.toHaveBeenCalled();
    expect(stub.initialise).not.toHaveBeenCalled();
    expect(stub.launch).not.toHaveBeenCalled();
  });
  it('refuses mutations sent to a legacy workspace host in shared mode', async () => {
    const { env, stub } = await environment();
    env.WORKSPACE_ROUTING = 'shared';
    const workspaceHost = `w-${'a'.repeat(32)}.${env.WORKSPACE_DOMAIN}`;
    const response = await app.fetch(new Request(`https://${workspaceHost}/api/workspace/stop`, { method: 'POST' }), env);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'conflict', message: expect.stringContaining('Reagent address') } });
    expect(stub.stopWorkspace).not.toHaveBeenCalled();
  });
  it('keeps setup-only publication closed even when credentials and a valid session exist', async () => {
    const { env, stub } = await environment(); env.SETUP_ONLY = 'true'; env.WORKSPACE_ROUTING = 'shared';
    expect(await (await app.fetch(accountRequest('/api/me'),env)).json()).toMatchObject({ authenticated:false, loginConfigured:false, setupRequired:true });
    for(const path of ['/auth/login','/auth/callback','/connections','/api/files/secret','/api/workspace/launch'])expect((await app.fetch(accountRequest(path),env)).status).toBe(503);
    expect((await app.fetch(new Request(`https://w-${'a'.repeat(32)}.${env.WORKSPACE_DOMAIN}/`),env)).status).toBe(503);
    expect(stub.fetch).not.toHaveBeenCalled(); expect(stub.launch).not.toHaveBeenCalled();
    expect((await app.fetch(new Request(`${env.APP_ORIGIN}/`),env)).status).toBe(200);
    const health = await app.fetch(new Request(`${env.APP_ORIGIN}/health`), env);
    expect(health.headers.get('cache-control')).toBe('no-store');
    expect(await health.json()).toMatchObject({ status: 'ok', harness: upstreamVersion.npmVersion, setupRequired: true });
  });
  it.each(['subdomain', 'shared'] as const)('keeps file mutations scoped to the signed-in private workspace in %s routing', async routing => {
    const { env, stub } = await environment(); env.WORKSPACE_ROUTING = routing;
    const upload = accountRequest('/api/workspace/upload', 'POST', undefined);
    upload.headers.set('content-type', 'text/plain');
    upload.headers.set('x-filename', encodeURIComponent('source notes.txt'));
    const request = new Request(upload, { body: 'private source' });
    expect(await (await app.fetch(request, env)).json()).toMatchObject({ id: 'artifact', filename: 'source notes.txt' });
    expect(stub.initialise).toHaveBeenCalledWith(expect.any(String));
    expect(stub.putArtifact).toHaveBeenCalledWith('source notes.txt', new TextEncoder().encode('private source'), 'text/plain', 'source');
    expect(stub.fetch).not.toHaveBeenCalled();

    const deletion = accountRequest('/api/files/old-file', 'DELETE');
    deletion.headers.set('x-file-version', '7');
    expect((await app.fetch(deletion, env)).status).toBe(200);
    expect(stub.deleteArtifact).toHaveBeenCalledWith('old-file', 7);
  });
  it('rejects malformed encoded upload filenames as a client error', async () => {
    const { env, stub } = await environment();
    const upload = accountRequest('/api/workspace/upload', 'POST', undefined);
    upload.headers.set('x-filename', '%E0%A4%A');
    const response = await app.fetch(new Request(upload, { body: 'private source' }), env);
    expect(response.status).toBe(400);
    expect(stub.putArtifact).not.toHaveBeenCalled();
  });
  it('returns a conflict when a file changes before confirmed deletion', async () => {
    const { env, stub } = await environment();
    stub.deleteArtifact.mockResolvedValueOnce(false);
    const deletion = accountRequest('/api/files/stale-file', 'DELETE');
    deletion.headers.set('x-file-version', '3');
    const response = await app.fetch(deletion, env);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('changed') });
  });
  it.each([
    ['file', '/api/files/deleted-file', 'file.deleted'],
    ['conversation', '/api/conversations/deleted-conversation', 'conversation.deleted'],
    ['workspace', '/api/workspace', 'workspace.deleted'],
  ])('reports a completed %s deletion even when its audit write fails', async (kind, path, action) => {
    const { env, db, stub } = await environment();
    db.raw.exec(`CREATE TRIGGER reject_completed_delete_audit BEFORE INSERT ON audit_events
      WHEN NEW.action='${action}' BEGIN SELECT RAISE(ABORT,'synthetic audit failure'); END`);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const request = accountRequest(path, 'DELETE');
    if (kind === 'file') request.headers.set('x-file-version', '1');

    const response = await app.fetch(request, env);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(log).toHaveBeenCalledWith(JSON.stringify({ event: 'completed_mutation_audit_failed', action, category: 'Error' }));
    if (kind === 'file') expect(stub.deleteArtifact).toHaveBeenCalledOnce();
    if (kind === 'conversation') expect(stub.deleteHistory).toHaveBeenCalledOnce();
    if (kind === 'workspace') expect(stub.deleteWorkspace).toHaveBeenCalledOnce();
  });
  it('keeps required conversation draft cleanup retryable before recording success', async () => {
    const { env, db, stub } = await environment();
    db.raw.prepare(`INSERT INTO office_drafts(organisation_id,user_id,id,kind,resource_id,base_revision,revision,data_json,updated_at)
      VALUES('org-a','alice','draft-one','chat','conversation-one','null',?,'{}',?)`).run(crypto.randomUUID(), now());
    db.raw.exec(`CREATE TRIGGER reject_conversation_draft_cleanup BEFORE DELETE ON office_drafts
      BEGIN SELECT RAISE(ABORT,'synthetic draft cleanup failure'); END`);
    const request = () => accountRequest('/api/conversations/conversation-one', 'DELETE');

    expect((await app.fetch(request(), env)).status).toBe(500);
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='conversation.deleted'").get()).toEqual({ count: 0 });
    db.raw.exec('DROP TRIGGER reject_conversation_draft_cleanup');
    expect((await app.fetch(request(), env)).status).toBe(200);
    expect(stub.deleteHistory).toHaveBeenCalledTimes(2);
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM office_drafts WHERE resource_id='conversation-one'").get()).toEqual({ count: 0 });
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='conversation.deleted'").get()).toEqual({ count: 1 });
  });
  it('serves a configured-off sign-in state without exposing secrets', async () => {
    const { env } = await environment(); env.GOOGLE_LOGIN_CLIENT_SECRET=''; const response = await app.fetch(new Request(`${env.APP_ORIGIN}/api/me`),env);
    expect(await response.json()).toMatchObject({ authenticated:false, loginConfigured:false }); expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });
  it('keeps shared-host account routes separate while opening the private workspace at root', async () => {
    const { env, db, stub } = await environment();
    env.WORKSPACE_ROUTING = 'shared';

    const signedOut = await app.fetch(new Request(`${env.APP_ORIGIN}/`), env);
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.get('location')).toBe(`${env.APP_ORIGIN}/account`);
    expect(await (await app.fetch(new Request(`${env.APP_ORIGIN}/account`), env)).text()).toBe('account ui');
    expect(await (await app.fetch(new Request(`${env.APP_ORIGIN}/office-assets/account-test.js`), env)).text()).toBe('account ui');
    for (const path of ['/office-assets/chunk-test.js', '/appearance.js']) {
      expect(await (await app.fetch(new Request(`${env.APP_ORIGIN}${path}`), env)).text()).toBe('account ui');
    }
    expect((await app.fetch(new Request(`${env.APP_ORIGIN}/api/email/mock/inbox`), env)).status).toBe(401);

    const entry = await app.fetch(accountRequest('/'), env);
    expect(entry.status).toBe(303);
    expect(entry.headers.get('location')).toBe('/');
    expect(entry.headers.get('set-cookie')).toContain('__Host-office_workspace=');
    expect(stub.initialise).toHaveBeenCalledOnce();
    expect(stub.warm).toHaveBeenCalledOnce();
    expect(stub.launch).not.toHaveBeenCalled();

    const workspaceCookie = entry.headers.get('set-cookie')!.split(';')[0]!;
    const workspacePage = new Request(`${env.APP_ORIGIN}/`, { headers: {
      cookie: `__Host-office_session=alice; ${workspaceCookie}`,
      origin: env.APP_ORIGIN,
    } });
    expect(await (await app.fetch(workspacePage, env)).text()).toBe('native ui');
    expect(stub.fetch).not.toHaveBeenCalled();
    const nativeApi = new Request(`${env.APP_ORIGIN}/api/session/list`, { headers: {
      cookie: `__Host-office_session=alice; ${workspaceCookie}`, origin: env.APP_ORIGIN,
    } });
    expect((await app.fetch(nativeApi, env)).status).toBe(200);
    const forwarded = stub.fetch.mock.calls.at(-1)![0] as Request;
    expect(forwarded.url).toBe(`${env.APP_ORIGIN}/api/session/list`);
    expect(forwarded.headers.get('cookie')).toBeNull();

    const sharedCookies = `__Host-office_session=alice; ${workspaceCookie}`;
    for (const path of ['/', '/office-context']) {
      const externalFetch = await app.fetch(new Request(`${env.APP_ORIGIN}${path}`, { headers: {
        cookie: sharedCookies, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty',
      } }), env);
      expect(externalFetch.status).toBe(403);
    }
    const context = await app.fetch(new Request(`${env.APP_ORIGIN}/office-context`, { headers: { cookie: sharedCookies } }), env);
    expect(await context.json()).toMatchObject({ accountURL: `${env.APP_ORIGIN}/account`, accountName: 'alice', accountEmail: 'alice@example.com', workspaceId: expect.any(String) });
    const guard = await app.fetch(new Request(`${env.APP_ORIGIN}/office-storage-guard.js`, { headers: { cookie: sharedCookies } }), env);
    expect(guard.headers.get('content-type')).toContain('text/javascript');
    expect(await guard.text()).toContain("startsWith('dsh.')");

    const mismatchedLogin = await app.fetch(new Request(`${env.APP_ORIGIN}/`, { headers: {
      cookie: `__Host-office_session=bob; ${workspaceCookie}`,
      origin: env.APP_ORIGIN,
    } }), env);
    expect(mismatchedLogin.status).toBe(303);
    expect(mismatchedLogin.headers.get('set-cookie')).toContain('__Host-office_workspace=');
    expect(db.raw.prepare('SELECT user_id FROM workspaces ORDER BY user_id').all()).toEqual([{ user_id: 'alice' }, { user_id: 'bob' }]);
  });
  it('routes external shared-host document links through the account page without opening private data', async () => {
    const { env, stub } = await environment();
    env.WORKSPACE_ROUTING = 'shared';
    for (const cookie of ['', '__Host-office_session=alice']) {
      const response = await app.fetch(new Request(`${env.APP_ORIGIN}/?screen=properties`, { headers: {
        cookie, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document',
      } }), env);
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe(`${env.APP_ORIGIN}/account?screen=properties#properties`);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('set-cookie')).toBeNull();
    }
    expect(stub.initialise).not.toHaveBeenCalled();
    expect(stub.launch).not.toHaveBeenCalled();
    expect(stub.fetch).not.toHaveBeenCalled();
  });
  it.each(['none', 'same-site'])('retains a requested screen through account launch when a shared grant is absent (%s)', async site => {
    const { env, db, stub } = await environment();
    env.WORKSPACE_ROUTING = 'shared';
    const screen = 'calendar/day/2026-11-13';
    const entry = accountRequest(`/?screen=${encodeURIComponent(screen)}`);
    entry.headers.set('sec-fetch-site', site);
    entry.headers.set('sec-fetch-mode', 'navigate');
    entry.headers.set('sec-fetch-dest', 'document');
    const response = await app.fetch(entry, env);
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`${env.APP_ORIGIN}/account?screen=${encodeURIComponent(screen)}#${screen}`);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(stub.initialise).not.toHaveBeenCalled();
    expect(stub.launch).not.toHaveBeenCalled();
    expect(await (await app.fetch(new Request(response.headers.get('location')!), env)).text()).toBe('account ui');

    const launch = await app.fetch(accountRequest('/api/workspace/launch', 'POST', {
      intent: 'account', section: 'calendar', destination: `#${screen}`,
    }), env);
    expect(launch.status).toBe(200);
    expect(JSON.parse(String(db.raw.prepare("SELECT launch_intent FROM workspace_sessions WHERE kind='ticket' ORDER BY rowid DESC").get()?.launch_intent)))
      .toEqual({ intent: 'account', section: 'calendar', destination: `#${screen}` });
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM workspace_sessions WHERE kind='session'").get()).toEqual({ count: 0 });
    expect(stub.warm).toHaveBeenCalledOnce();
    expect(stub.launch).not.toHaveBeenCalled();
  });
  it('retains a requested screen through account launch when a shared grant has expired', async () => {
    const { env, db, stub } = await environment();
    env.WORKSPACE_ROUTING = 'shared';
    const initial = await app.fetch(accountRequest('/'), env);
    const workspaceCookie = initial.headers.get('set-cookie')!.split(';')[0]!;
    db.raw.prepare('UPDATE workspace_sessions SET expires_at=0').run();
    stub.initialise.mockClear();
    stub.launch.mockClear(); stub.warm.mockClear();

    const screen = 'calendar/week/2026-11-13';
    const request = new Request(`${env.APP_ORIGIN}/?screen=${encodeURIComponent(screen)}`, { headers: {
      cookie: `__Host-office_session=alice; ${workspaceCookie}`,
      'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document',
    } });
    const response = await app.fetch(request, env);
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`${env.APP_ORIGIN}/account?screen=${encodeURIComponent(screen)}#${screen}`);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(stub.initialise).not.toHaveBeenCalled();
    expect(stub.launch).not.toHaveBeenCalled();

    const launch = await app.fetch(accountRequest('/api/workspace/launch', 'POST', {
      intent: 'account', section: 'calendar', destination: `#${screen}`,
    }), env);
    expect(launch.status).toBe(200);
    expect(JSON.parse(String(db.raw.prepare("SELECT launch_intent FROM workspace_sessions WHERE kind='ticket' ORDER BY rowid DESC").get()?.launch_intent)))
      .toEqual({ intent: 'account', section: 'calendar', destination: `#${screen}` });
    expect(stub.warm).toHaveBeenCalledOnce();
    expect(stub.launch).not.toHaveBeenCalled();
  });
  it('consumes shared-host launch tickets without exposing a workspace identifier in the hostname', async () => {
    const { env, stub } = await environment();
    env.WORKSPACE_ROUTING = 'shared';

    const launch = await app.fetch(accountRequest('/api/workspace/launch', 'POST', { intent: 'new' }), env);
    const { url } = await launch.json() as { url: string };
    expect(new URL(url).origin).toBe(env.APP_ORIGIN);
    expect(new URL(url).pathname).toBe('/__office/enter');

    const ticket = new URL(url).searchParams.get('ticket')!;
    const asCookie = await app.fetch(new Request(`${env.APP_ORIGIN}/api/remote.mux`, {
      headers: { cookie: `__Host-office_session=alice; __Host-office_workspace=${ticket}` },
    }), env);
    expect(asCookie.status).toBe(401);
    expect((await app.fetch(new Request(url, { headers: { cookie: '__Host-office_session=bob' } }), env)).status).toBe(401);
    const enter = () => app.fetch(new Request(url, { headers: { cookie: '__Host-office_session=alice' } }), env);
    const attempts = await Promise.all([enter(), enter()]);
    expect(attempts.map(result => result.status).sort()).toEqual([303, 401]);
    const entered = attempts.find(result => result.status === 303)!;
    const workspaceCookie = entered.headers.get('set-cookie')!.split(';')[0]!;
    const runtimeAPI = new Request(`${env.APP_ORIGIN}/api/remote.mux`, { headers: { cookie: `__Host-office_session=alice; ${workspaceCookie}` } });
    expect((await app.fetch(runtimeAPI, env)).status).toBe(200);
    expect(stub.fetch).toHaveBeenCalled();
  });
  it('keeps account workspace actions local while forwarding native workspace controller RPCs', async () => {
    const { env, stub } = await environment();
    env.WORKSPACE_ROUTING = 'shared';
    const launch = await app.fetch(accountRequest('/api/workspace/launch', 'POST', {}), env);
    const { url } = await launch.json() as { url: string };
    const entered = await app.fetch(new Request(url, { headers: { cookie: '__Host-office_session=alice' } }), env);
    const workspaceCookie = entered.headers.get('set-cookie')!.split(';')[0]!;
    stub.fetch.mockClear();

    expect((await app.fetch(accountRequest('/api/workspace'), env)).status).toBe(200);
    expect((await app.fetch(accountRequest('/api/workspace/stop', 'POST', {}), env)).status).toBe(200);
    expect(stub.fetch).not.toHaveBeenCalled();

    const noGrant = await app.fetch(accountRequest('/api/workspace/initializeDefault', 'POST', {
      type: 'client-request', rpcId: 'rpc-no-grant', method: 'workspace/initializeDefault', payload: { args: {} },
    }), env);
    expect(noGrant.status).toBe(401);
    expect(stub.fetch).not.toHaveBeenCalled();

    const evilOrigin = await app.fetch(new Request(`${env.APP_ORIGIN}/api/workspace/initializeDefault`, {
      method: 'POST',
      headers: {
        cookie: `__Host-office_session=alice; ${workspaceCookie}`,
        origin: 'https://evil.invalid',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ type: 'client-request', rpcId: 'rpc-evil', method: 'workspace/initializeDefault', payload: { args: {} } }),
    }), env);
    expect(evilOrigin.status).toBe(403);
    expect(stub.fetch).not.toHaveBeenCalled();

    const encodedSeparator = await app.fetch(new Request(`${env.APP_ORIGIN}/api/workspace%2Fstop`, {
      method: 'POST',
      headers: {
        cookie: `__Host-office_session=alice; ${workspaceCookie}`,
        origin: env.APP_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ type: 'client-request', rpcId: 'rpc-encoded', method: 'workspace/not-real', payload: { args: {} } }),
    }), env);
    expect(encodedSeparator.status).toBe(200);
    expect(stub.fetch).toHaveBeenCalledOnce();
    expect(new URL(stub.fetch.mock.calls[0]![0].url).pathname).toBe('/api/workspace%2Fstop');
    stub.fetch.mockClear();

    const native = await app.fetch(new Request(`${env.APP_ORIGIN}/api/workspace/initializeDefault`, {
      method: 'POST',
      headers: {
        cookie: `__Host-office_session=alice; ${workspaceCookie}`,
        origin: env.APP_ORIGIN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ type: 'client-request', rpcId: 'rpc-1', method: 'workspace/initializeDefault', payload: { args: {} } }),
    }), env);

    expect(native.status).toBe(200);
    expect(await native.text()).toBe('native ui');
    expect(stub.fetch).toHaveBeenCalledOnce();
    expect(new URL(stub.fetch.mock.calls[0]![0].url).pathname).toBe('/api/workspace/initializeDefault');
  });
  it('opens an enabled agency in the shared workspace shell on its static home panel', async () => {
    const { env, db, stub } = await environment();
    env.WORKSPACE_ROUTING = 'shared';
    env.ESTATE_GUIDED_ORGANISATIONS = 'org-a';
    delete (env as Partial<typeof env>).DEEPSEEK_API_KEY;
    db.raw.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by,active_brand_id) VALUES(?,?,?,?,NULL)').run('org-a', 1, 1, 'alice');

    const response = await app.fetch(accountRequest('/'), env);
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/');
    expect(stub.warm).toHaveBeenCalledOnce();
    expect(stub.launch).not.toHaveBeenCalled();
    expect(JSON.parse(String(db.raw.prepare('SELECT launch_intent FROM workspace_sessions').get()?.launch_intent)))
      .toEqual({ intent: 'account', section: 'today', destination: '#today' });
    expect(await (await app.fetch(accountRequest('/api/me'), env)).json())
      .toMatchObject({ estateAgents: { enabled: true } });
    expect(await (await app.fetch(accountRequest('/api/me', 'GET', undefined, 'bob'), env)).json())
      .toMatchObject({ estateAgents: { enabled: false } });
  });
  it('returns a session with a retired workspace to the account app for selection', async () => {
    const { env, db, stub } = await environment();
    env.WORKSPACE_ROUTING = 'shared';
    db.raw.prepare("INSERT INTO memberships(organisation_id,user_id,role,status) VALUES('org-b','alice','member','active')").run();
    db.raw.prepare("UPDATE organisations SET deleted_at=1 WHERE id='org-a'").run();

    const entry = await app.fetch(accountRequest('/'), env);
    expect(entry.status).toBe(303);
    expect(entry.headers.get('location')).toBe(`${env.APP_ORIGIN}/account`);
    expect(stub.launch).not.toHaveBeenCalled();
    expect(await (await app.fetch(accountRequest('/api/me'), env)).json())
      .toMatchObject({ organisationId: null, organisations: [{ id: 'org-b' }] });

    const selected = await app.fetch(accountRequest('/api/organisation', 'POST', { organisationId: 'org-b' }), env);
    expect(selected.status).toBe(200);
    expect(await (await app.fetch(accountRequest('/api/me'), env)).json()).toMatchObject({ organisationId: 'org-b' });
  });
  it('reports coarse account-profile stages without response data in Server-Timing', async () => {
    const { env } = await environment();
    const response = await app.fetch(accountRequest('/api/me'), env);
    const header = response.headers.get('server-timing');
    for (const stage of ['profile_session', 'profile_orgs', 'profile_theme', 'profile_crm', 'total']) {
      expect(header).toMatch(new RegExp(`(?:^|, )${stage};dur=\\d+\\.\\d(?:, |$)`, 'u'));
    }
    expect(header).not.toContain('alice');
    expect(header).not.toContain('org-a');
  });
  it('refuses unauthenticated file and workspace access', async () => {
    const { env, stub } = await environment(); expect((await app.fetch(new Request(`${env.APP_ORIGIN}/api/files/secret`),env)).status).toBe(401); expect(stub.artifact).not.toHaveBeenCalled();
  });
  it('allows the account pane only in the signed-in user’s current workspace', async () => {
    const { env, db } = await environment();
    env.ASSETS.fetch = async () => new Response('<html><body>account ui</body></html>');
    const workspace = 'a'.repeat(32);
    db.raw.prepare('INSERT INTO workspaces(id,organisation_id,user_id,created_at) VALUES(?,?,?,?)').run(workspace, 'org-a', 'alice', 1);
    const path = `/office-panel?workspace=${workspace}`;
    const panel = await app.fetch(accountRequest(path), env);
    const panelHTML = await panel.text();
    const timing = panel.headers.get('server-timing');
    for (const stage of [
      'panel_session', 'panel_membership', 'panel_workspace', 'profile_orgs',
      'profile_theme', 'profile_crm', 'panel_document', 'total',
    ]) {
      expect(timing).toMatch(new RegExp(`(?:^|, )${stage};dur=\\d+\\.\\d(?:, |$)`, 'u'));
    }
    expect(panelHTML).toContain('data-office-user-id="alice" data-office-organisation-id="org-a"');
    const encodedProfile = /data-office-profile="([A-Za-z0-9_-]+)"/u.exec(panelHTML)?.[1];
    expect(parseOfficeProfileBootstrap(encodedProfile, 'alice', 'org-a')).toMatchObject({
      authenticated: true, user: { id: 'alice' }, organisationId: 'org-a',
      organisations: [{ id: 'org-a' }],
    });
    expect(panel.headers.get('content-security-policy')).toContain(`frame-ancestors https://w-${workspace}.${env.WORKSPACE_DOMAIN};`);
    expect(panel.headers.get('content-security-policy')).toContain("frame-src 'self' blob:;");
    expect(panel.headers.get('content-security-policy')).toContain("style-src 'self' 'sha256-diXFayxDGCv0DZ6u8PkV3IjpeX5V7jx4CQuxFFa6GsM='");

    db.raw.prepare("UPDATE organisations SET name='Refreshed agency' WHERE id='org-a'").run();
    expect(await (await app.fetch(accountRequest('/api/me'), env)).json()).toMatchObject({
      organisationId: 'org-a', organisations: [{ id: 'org-a', name: 'Refreshed agency' }],
    });

    const unauthenticated = await app.fetch(new Request(`${env.APP_ORIGIN}${path}`), env);
    const anotherUser = await app.fetch(accountRequest(path, 'GET', undefined, 'bob'), env);
    const accountPage = await app.fetch(accountRequest('/'), env);
    expect(unauthenticated.status).toBe(401);
    expect(anotherUser.status).toBe(404);
    for (const response of [unauthenticated, anotherUser, accountPage]) {
      expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none';");
    }
  });
  it('keeps an authorised panel recoverable when profile bootstrap fails', async () => {
    const { env, db } = await environment();
    env.ASSETS.fetch = async () => new Response('<html><body>account ui</body></html>');
    const workspace = 'a'.repeat(32);
    db.raw.prepare('INSERT INTO workspaces(id,organisation_id,user_id,created_at) VALUES(?,?,?,?)').run(workspace, 'org-a', 'alice', 1);
    const prepare = env.DB.prepare.bind(env.DB);
    const failure = vi.spyOn(env.DB, 'prepare').mockImplementation(query => {
      if (query.includes('SELECT o.id,o.name,m.role,e.enabled')) throw new Error('Profile temporarily unavailable');
      return prepare(query);
    });
    const panel = await app.fetch(accountRequest(`/office-panel?workspace=${workspace}`), env);
    expect(panel.status).toBe(200);
    expect(await panel.text()).not.toContain('data-office-profile=');
    failure.mockRestore();
    expect(await (await app.fetch(accountRequest('/api/me'), env)).json()).toMatchObject({ authenticated: true, organisationId: 'org-a' });
  });
  it('refuses spoofed hosts and cross-origin mutations', async () => {
    const { env, stub } = await environment(); expect((await app.fetch(new Request('https://evil.test/api/me'),env)).status).toBe(404);
    const request = accountRequest('/api/workspace/launch','POST',{}); request.headers.set('origin','https://evil.test'); expect((await app.fetch(request,env)).status).toBe(403); expect(stub.launch).not.toHaveBeenCalled();
  });
  it('prevents switching into another customer organisation', async () => {
    const { env } = await environment(); expect((await app.fetch(accountRequest('/api/organisation','POST',{ organisationId:'org-b' }),env)).status).toBe(403);
  });
  it('rejects team actions from a view for a different organisation', async () => {
    const { env, db } = await environment();
    db.raw.exec("INSERT INTO memberships(organisation_id,user_id,role,status) VALUES ('org-b','alice','admin','active'), ('org-a','bob','member','active')");
    const oldTeam = await app.fetch(accountRequest('/api/members'), env);
    expect(await oldTeam.json()).toMatchObject({ organisationId: 'org-a' });
    expect((await app.fetch(accountRequest('/api/organisation', 'POST', { organisationId: 'org-b' }), env)).status).toBe(200);
    db.raw.exec("UPDATE memberships SET role='member' WHERE organisation_id='org-b' AND user_id='bob'");
    const remove = accountRequest('/api/members/bob', 'DELETE');
    remove.headers.set('x-office-organisation', 'org-a');
    expect((await app.fetch(remove, env)).status).toBe(409);
    expect(db.raw.prepare("SELECT status FROM memberships WHERE organisation_id='org-b' AND user_id='bob'").get()?.status).toBe('active');
  });
  it('binds workspace reads and organisation mutations to the initiating tab', async () => {
    const { env, db, stub } = await environment();
    db.raw.exec("INSERT INTO memberships(organisation_id,user_id,role,status) VALUES ('org-b','alice','member','active')");
    const a = accountRequest('/api/workspace');
    a.headers.set('x-office-organisation', 'org-a');
    const oldView = await app.fetch(a, env);
    expect(oldView.status).toBe(200);
    expect(oldView.headers.get('x-office-organisation')).toBe('org-a');
    expect((await app.fetch(accountRequest('/api/organisation', 'POST', { organisationId: 'org-b' }), env)).status).toBe(200);

    const staleRead = await app.fetch(a, env);
    expect(staleRead.status).toBe(409);
    expect(await staleRead.json()).toMatchObject({ code: 'organisation_changed' });
    for (const request of [
      accountRequest('/api/workspace', 'DELETE'),
      accountRequest('/api/workspace/stop', 'POST', {}),
      accountRequest('/api/estate-agents/properties', 'POST', { address: 'Wrong agency', marketingType: 'sale' }),
      accountRequest('/connections/google/disconnect', 'POST', {}),
    ]) expect((await app.fetch(request, env)).status).toBe(409);
    expect(stub.deleteWorkspace).not.toHaveBeenCalled();
    expect(stub.stopWorkspace).not.toHaveBeenCalled();

    const missing = accountRequest('/api/workspace', 'DELETE', undefined, 'alice', 'org-b');
    missing.headers.delete('x-office-organisation');
    expect((await app.fetch(missing, env)).status).toBe(428);
    const current = await app.fetch(accountRequest('/api/workspace', 'DELETE', undefined, 'alice', 'org-b'), env);
    expect(current.status).toBe(200);
    expect(current.headers.get('x-office-organisation')).toBe('org-b');
    expect(stub.deleteWorkspace).toHaveBeenCalledOnce();
  });
  it('rolls back an organisation switch when workspace-grant revocation fails', async () => {
    const { env, db } = await environment();
    db.raw.exec("INSERT INTO memberships(organisation_id,user_id,role,status) VALUES ('org-b','alice','member','active')");
    db.raw.exec(`INSERT INTO workspaces(id,organisation_id,user_id,created_at) VALUES('${'a'.repeat(32)}','org-a','alice',1)`);
    db.raw.exec(`INSERT INTO workspace_sessions(token_hash,workspace_id,session_hash,expires_at)
      VALUES('workspace-grant','${'a'.repeat(32)}','${await hash('alice')}',9999999999)`);
    db.raw.exec(`CREATE TRIGGER fail_workspace_grant_delete BEFORE DELETE ON workspace_sessions
      BEGIN SELECT RAISE(ABORT,'synthetic workspace grant failure'); END`);

    const response = await app.fetch(accountRequest('/api/organisation', 'POST', { organisationId: 'org-b' }), env);

    expect(response.status).toBe(500);
    expect(db.raw.prepare('SELECT organisation_id FROM sessions WHERE token_hash=?').get(await hash('alice')))
      .toEqual({ organisation_id: 'org-a' });
    expect(db.raw.prepare("SELECT token_hash FROM workspace_sessions WHERE token_hash='workspace-grant'").get())
      .toEqual({ token_hash: 'workspace-grant' });
  });
  it('reports a failed workspace save as a retriable stop failure', async () => {
    const { env, stub } = await environment();
    stub.stopWorkspace.mockRejectedValue(new Error(new WorkspaceSaveIncompleteError().message));
    const result = await app.fetch(accountRequest('/api/workspace/stop', 'POST', {}), env);
    expect(result.status).toBe(503);
    expect(await result.json()).toEqual({ error: 'Workspace save is incomplete. Retry this operation before leaving.' });
  });
  it('checks membership for every request and blocks revoked users', async () => {
    const { env, db, stub } = await environment(); db.raw.exec("UPDATE memberships SET status='inactive' WHERE user_id='alice'");
    expect((await app.fetch(accountRequest('/api/workspace/launch','POST',{}),env)).status).toBe(403); expect(stub.launch).not.toHaveBeenCalled();
  });
  it('rolls back member deactivation when session revocation fails', async () => {
    const { env, db, stub } = await environment();
    db.raw.exec("INSERT INTO memberships(organisation_id,user_id,role,status) VALUES ('org-a','bob','member','active')");
    db.raw.prepare("UPDATE sessions SET organisation_id='org-a' WHERE user_id='bob'").run();
    db.raw.exec(`CREATE TRIGGER fail_member_session_delete BEFORE DELETE ON sessions
      WHEN OLD.user_id='bob' BEGIN SELECT RAISE(ABORT,'synthetic session failure'); END`);

    const response = await app.fetch(accountRequest('/api/members/bob', 'DELETE'), env);

    expect(response.status).toBe(500);
    expect(db.raw.prepare("SELECT status FROM memberships WHERE organisation_id='org-a' AND user_id='bob'").get())
      .toEqual({ status: 'active' });
    expect(db.raw.prepare("SELECT token_hash FROM sessions WHERE user_id='bob'").get()).toBeDefined();
    expect(stub.stopWorkspace).not.toHaveBeenCalled();
  });
  it('revokes unused invitations issued by a removed administrator in that organisation', async () => {
    const { env, db } = await environment();
    db.raw.prepare("INSERT INTO memberships(organisation_id,user_id,role,status) VALUES('org-a','bob','admin','active')").run();
    const insert = db.raw.prepare(`INSERT INTO invitations(id,organisation_id,email,role,token_hash,created_by,expires_at,redeemed_at)
      VALUES(?,?,'recipient@example.com','member',?,'bob',?,?)`);
    insert.run('pending-local', 'org-a', 'pending-local-hash', now() + 60, null);
    insert.run('redeemed-local', 'org-a', 'redeemed-local-hash', now() + 60, now());
    insert.run('pending-other', 'org-b', 'pending-other-hash', now() + 60, null);
    expect((await app.fetch(accountRequest('/api/members/bob', 'DELETE'), env)).status).toBe(200);
    expect(db.raw.prepare('SELECT id FROM invitations ORDER BY id').all()).toEqual([{ id: 'pending-other' }, { id: 'redeemed-local' }]);
  });
  it('rechecks actor and target roles atomically when removing a member', async () => {
    const { env, db, stub } = await environment();
    db.raw.exec("UPDATE memberships SET role='admin' WHERE organisation_id='org-a' AND user_id='alice'");
    db.raw.exec("INSERT INTO memberships(organisation_id,user_id,role,status) VALUES ('org-a','bob','member','active')");
    const originalBatch = env.DB.batch.bind(env.DB);
    env.DB.batch = async statements => {
      db.raw.exec("UPDATE memberships SET role='admin' WHERE organisation_id='org-a' AND user_id='bob'");
      return originalBatch(statements);
    };

    const response = await app.fetch(accountRequest('/api/members/bob', 'DELETE'), env);

    expect(response.status).toBe(403);
    expect(db.raw.prepare("SELECT role,status FROM memberships WHERE organisation_id='org-a' AND user_id='bob'").get())
      .toEqual({ role: 'admin', status: 'active' });
    expect(stub.stopWorkspace).not.toHaveBeenCalled();
  });
  it('keeps file reads on the authenticated user workspace', async () => {
    const { env, db } = await environment(); await app.fetch(accountRequest('/api/files/arbitrary-other-user-file'),env);
    const row = db.raw.prepare('SELECT user_id,organisation_id FROM workspaces').get(); expect(row).toMatchObject({ user_id:'alice',organisation_id:'org-a' });
  });
  it('issues a one-use workspace ticket bound to the original session and host', async () => {
    const { env, stub } = await environment(); const launch = await app.fetch(accountRequest('/api/workspace/launch','POST',{}),env); expect(launch.status).toBe(200);
    const { url } = await launch.json() as {url:string}; const wrong = new URL(url); wrong.hostname = `w-${'b'.repeat(32)}.${env.WORKSPACE_DOMAIN}`;
    expect((await app.fetch(new Request(wrong),env)).status).toBe(401);
    const entered = await app.fetch(new Request(url),env); expect(entered.status).toBe(303); expect(entered.headers.get('set-cookie')).toContain('HttpOnly');
    expect((await app.fetch(new Request(url),env)).status).toBe(401);
    const cookie = entered.headers.get('set-cookie')!.split(';')[0]!; const origin = new URL(url).origin;
    const workspaceToken = cookie.slice(cookie.indexOf('=') + 1);
    const workspaceRequest = new Request(`${origin}/api/remote.mux`, { headers: { cookie, origin, upgrade: 'websocket', authorization: 'Bearer caller-secret', 'x-office-session-hash': 'x'.repeat(43), 'x-office-workspace-grant-hash': 'y'.repeat(43), 'x-office-admin': 'true' } });
    expect((await app.fetch(workspaceRequest,env)).status).toBe(200); expect(stub.fetch).toHaveBeenCalled();
    const forwarded = stub.fetch.mock.calls.at(-1)![0];
    expect(forwarded.headers.get('x-office-session-hash')).toBe(await hash('alice'));
    expect(forwarded.headers.get('x-office-workspace-grant-hash')).toBe(await hash(workspaceToken));
    expect(forwarded.headers.get('x-office-admin')).toBeNull();
    expect(forwarded.headers.get('cookie')).toBeNull();
    expect(forwarded.headers.get('authorization')).toBeNull();
    expect(forwarded.headers.get('upgrade')).toBe('websocket');
    expect((await app.fetch(new Request(`${origin}/__bridge/stop`,{method:'POST',headers:{cookie}}),env)).status).toBe(401);
    await app.fetch(accountRequest('/auth/logout','POST',{}),env);
    expect((await app.fetch(new Request(`${origin}/`,{headers:{cookie}}),env)).status).toBe(401); expect(stub.revokeBrowserSessions).toHaveBeenCalled();
  });
  it('does not permit a workspace cookie on a different workspace host', async () => {
    const { env } = await environment(); const { url } = await (await app.fetch(accountRequest('/api/workspace/launch','POST',{}),env)).json() as {url:string};
    const entered = await app.fetch(new Request(url),env); const cookie = entered.headers.get('set-cookie')!.split(';')[0]!;
    const response = await app.fetch(new Request(`https://w-${'b'.repeat(32)}.${env.WORKSPACE_DOMAIN}/`,{headers:{cookie}}),env); expect(response.status).toBe(401);
  });
  it('creates routing-mode-safe invitation links without opening a shared workspace', async () => {
    const { env, db, stub } = await environment();
    const response = await app.fetch(accountRequest('/api/invitations','POST',{email:'colleague@example.com',role:'member'}),env);
    expect(response.status).toBe(200); const {url} = await response.json() as {url:string}; const token = new URL(url).searchParams.get('invite')!;
    expect(url).toBe(`${env.APP_ORIGIN}/?invite=${token}`);
    const row = db.raw.prepare('SELECT token_hash FROM invitations').get(); expect(row?.token_hash).toBe(await hash(token)); expect(row?.token_hash).not.toBe(token);

    env.WORKSPACE_ROUTING = 'shared';
    const sharedResponse = await app.fetch(accountRequest('/api/invitations','POST',{email:'shared@example.com',role:'member'}),env);
    const {url:sharedUrl} = await sharedResponse.json() as {url:string};
    const sharedInvitation = new URL(sharedUrl);
    expect(sharedInvitation.origin).toBe(env.APP_ORIGIN); expect(sharedInvitation.pathname).toBe('/account');
    expect(sharedInvitation.searchParams.get('invite')).toBeTruthy();
    const noGrant = await app.fetch(new Request(sharedUrl, { headers: {
      cookie: '__Host-office_session=alice', 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document',
    } }), env);
    expect(noGrant.status).toBe(200); expect(await noGrant.text()).toBe('account ui');
    expect(stub.launch).not.toHaveBeenCalled();

    const entry = await app.fetch(accountRequest('/'), env);
    const workspaceCookie = entry.headers.get('set-cookie')!.split(';')[0]!;
    stub.initialise.mockClear(); stub.launch.mockClear();
    const withGrant = await app.fetch(new Request(sharedUrl, { headers: {
      cookie: `__Host-office_session=alice; ${workspaceCookie}`,
      'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document',
    } }), env);
    expect(withGrant.status).toBe(200); expect(await withGrant.text()).toBe('account ui');
    expect(stub.initialise).not.toHaveBeenCalled(); expect(stub.launch).not.toHaveBeenCalled();
    expect((await app.fetch(accountRequest('/api/invitations','POST',{email:'c@example.com',role:'owner'}),env)).status).toBe(400);
  });
  it('does not let invitations change active members but permits inactive-member reactivation', async () => {
    const { env, db } = await environment();
    db.raw.exec("UPDATE memberships SET role='admin' WHERE organisation_id='org-a' AND user_id='alice'");
    db.raw.exec("INSERT INTO memberships(organisation_id,user_id,role,status) VALUES ('org-a','bob','admin','active')");

    expect((await app.fetch(accountRequest('/api/invitations','POST',{email:'bob@example.com',role:'member'}),env)).status).toBe(409);
    db.raw.exec("UPDATE memberships SET role='member',status='inactive' WHERE organisation_id='org-a' AND user_id='bob'");
    expect((await app.fetch(accountRequest('/api/invitations','POST',{email:'bob@example.com',role:'member'}),env)).status).toBe(200);
  });
  it('removes the old identity webhook endpoint', async () => { const { env } = await environment(); expect((await app.fetch(accountRequest('/auth/webhook','POST',{}),env)).status).toBe(404); });
});
