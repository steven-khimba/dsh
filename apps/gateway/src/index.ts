import { Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { auth, authenticated, cookieOptions, readPrincipal, sessionCookie } from './auth.js';
import { loginProviders } from './oidc.js';
import { connections } from './connections.js';
import { membership, privateWorkspace, audit } from './db.js';
import { boundedBody, hash, now, randomToken, requireSameOrigin, safeFilename } from './security.js';
import type { AppBindings, Env, Principal, Role, WorkspaceRecord } from './types.js';
export { Workspace, ContainerProxy } from './workspace.js';
export { GrantVault } from './vault.js';

const app = new Hono<AppBindings>();
app.onError((error, c) => {
  const status = error instanceof HTTPException ? error.status : error instanceof z.ZodError ? 400 : 500;
  const message = error instanceof HTTPException ? error.message : error instanceof z.ZodError ? 'Invalid request' : 'The operation could not be completed. Please retry.';
  // Deliberately omit request bodies, OAuth query strings and provider error objects.
  console.error(JSON.stringify({ event: 'request_failed', status, path: c.req.path, category: error.name }));
  return c.json({ error: message }, status);
});
app.use('*', async (c, next) => {
  const url = new URL(c.req.url);
  if (c.env.ENVIRONMENT !== 'local' && url.protocol !== 'https:') return c.redirect(`https://${url.host}${url.pathname}`, 308);
  const workspace = /^w-([a-f0-9]{32})\./.exec(url.hostname);
  if (workspace && url.hostname === `w-${workspace[1]}.${c.env.WORKSPACE_DOMAIN}`) return c.env.SETUP_ONLY === 'true' ? c.json({ error: 'Workspace setup is in progress' }, 503) : workspaceRequest(c.req.raw, c.env, workspace[1]!);
  if (url.origin !== c.env.APP_ORIGIN) return c.json({ error: 'Unknown host' }, 404);
  await next();
  c.header('X-Content-Type-Options', 'nosniff'); c.header('Referrer-Policy', 'no-referrer');
  c.header('Cache-Control', 'no-store');
  c.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  if (c.env.ENVIRONMENT !== 'local') c.header('Strict-Transport-Security', 'max-age=31536000');
});
app.get('/health', c => c.json({ status: 'ok', service: 'dsh-office', harness: '0.2.2-rc.1', setupRequired: c.env.SETUP_ONLY === 'true' }));
app.use('*', async (c, next) => {
  if (c.env.SETUP_ONLY !== 'true') return next();
  if (c.req.path === '/api/me') return c.json({ authenticated: false, loginConfigured: false, loginProviders: { auth0: false }, setupRequired: true, environment: c.env.ENVIRONMENT });
  if (/^\/(?:api|auth|connections|workspace)(?:\/|$)/.test(c.req.path)) return c.json({ error: 'Account setup is in progress. Sign-in is not available yet.' }, 503);
  return next();
});
app.route('/auth', auth);
app.route('/connections', connections);
app.get('/api/me', async c => {
  const p = await readPrincipal(c.env, getCookie(c, sessionCookie(c.env)));
  if (!p) { const providers = loginProviders(c.env); return c.json({ authenticated: false, loginConfigured: providers.auth0, loginProviders: providers, environment: c.env.ENVIRONMENT }); }
  const organisations = await c.env.DB.prepare(`SELECT o.id,o.name,m.role FROM memberships m JOIN organisations o ON o.id=m.organisation_id WHERE m.user_id=? AND m.status='active' AND o.deleted_at IS NULL`).bind(p.userId).all();
  return c.json({ authenticated: true, user: { email: p.email, name: p.name }, organisationId: p.organisationId, organisations: organisations.results, loginProviders: loginProviders(c.env),
    providers: { google: Boolean(c.env.GOOGLE_CLIENT_ID && c.env.GOOGLE_CLIENT_SECRET), microsoft: Boolean(c.env.MICROSOFT_CLIENT_ID && c.env.MICROSOFT_CLIENT_SECRET) }, modelConfigured: Boolean(c.env.DEEPSEEK_API_KEY) });
});
app.use('/api/*', authenticated);
app.post('/api/organisation', async c => {
  const { organisationId } = z.object({ organisationId: z.string().max(100) }).strict().parse(await c.req.json());
  const p = c.get('principal'); await membership(c.env, { ...p, organisationId });
  await c.env.DB.prepare('UPDATE sessions SET organisation_id=? WHERE token_hash=?').bind(organisationId, p.sessionHash).run();
  await c.env.DB.prepare('DELETE FROM workspace_sessions WHERE session_hash=?').bind(p.sessionHash).run();
  const spaces = await c.env.DB.prepare('SELECT id FROM workspaces WHERE user_id=? AND deleted_at IS NULL').bind(p.userId).all<{ id: string }>();
  await Promise.all(spaces.results.map(s => c.env.WORKSPACES.getByName(s.id).revokeBrowserSessions()));
  return c.json({ ok: true });
});
app.get('/api/workspace', async c => {
  const w = await privateWorkspace(c.env, c.get('principal')); const stub = c.env.WORKSPACES.getByName(w.id);
  await stub.initialise(w.id); return c.json({ id: w.id, ...await stub.status() });
});
app.post('/api/workspace/launch', async c => {
  const p = c.get('principal'); const w = await privateWorkspace(c.env, p);
  if (!c.env.DEEPSEEK_API_KEY) throw new HTTPException(503, { message: 'The model connection is not configured yet' });
  const stub = c.env.WORKSPACES.getByName(w.id); await stub.initialise(w.id); await stub.launch();
  const ticket = randomToken();
  await c.env.DB.prepare('INSERT INTO workspace_tickets VALUES(?,?,?,?)').bind(await hash(ticket), w.id, p.sessionHash, now() + 60).run();
  const origin = c.env.ENVIRONMENT === 'local' ? `http://w-${w.id}.localhost:8787` : `https://w-${w.id}.${c.env.WORKSPACE_DOMAIN}`;
  return c.json({ url: `${origin}/__office/enter?ticket=${ticket}` });
});
app.post('/api/workspace/stop', async c => {
  const w = await privateWorkspace(c.env, c.get('principal')); await c.env.WORKSPACES.getByName(w.id).stopWorkspace(); return c.json({ ok: true });
});
app.post('/api/workspace/upload', async c => {
  const w = await privateWorkspace(c.env, c.get('principal'));
  const filename = safeFilename(decodeURIComponent(c.req.header('x-filename') ?? ''));
  const bytes = await boundedBody(c.req.raw, Number(c.env.MAX_FILE_BYTES));
  const stub = c.env.WORKSPACES.getByName(w.id); await stub.initialise(w.id);
  return c.json(await stub.putArtifact(filename, bytes, c.req.header('content-type') ?? 'application/octet-stream', 'source'));
});
app.get('/api/files/:id', async c => {
  const w = await privateWorkspace(c.env, c.get('principal')); return c.env.WORKSPACES.getByName(w.id).artifact(c.req.param('id'));
});
app.delete('/api/files/:id', async c => {
  const p = c.get('principal'); const w = await privateWorkspace(c.env, p);
  await c.env.WORKSPACES.getByName(w.id).deleteArtifact(c.req.param('id')); await audit(c.env, 'file.deleted', 'success', p, c.req.param('id')); return c.json({ ok: true });
});
app.delete('/api/conversations/:id', async c => {
  const p = c.get('principal'); const w = await privateWorkspace(c.env, p);
  await c.env.WORKSPACES.getByName(w.id).deleteHistory(c.req.param('id')); await audit(c.env, 'conversation.deleted', 'success', p, c.req.param('id')); return c.json({ ok: true });
});
app.delete('/api/workspace', async c => {
  const p = c.get('principal'); const w = await privateWorkspace(c.env, p);
  await c.env.WORKSPACES.getByName(w.id).deleteWorkspace(); await audit(c.env, 'workspace.deleted', 'success', p, w.id); return c.json({ ok: true });
});
app.get('/api/members', async c => {
  const p = c.get('principal'); await membership(c.env, p, ['owner', 'admin']);
  const members = await c.env.DB.prepare(`SELECT u.id,u.name,u.email,m.role,m.status FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.organisation_id=?`).bind(p.organisationId).all();
  return c.json({ members: members.results });
});
app.post('/api/invitations', async c => {
  const p = c.get('principal'); const role = await membership(c.env, p, ['owner', 'admin']);
  const input = z.object({ email: z.email(), role: z.enum(['admin', 'member']).default('member') }).strict().parse(await c.req.json());
  if (role === 'admin' && input.role !== 'member') throw new HTTPException(403, { message: 'Only owners can invite administrators' });
  const token = randomToken(); const id = crypto.randomUUID();
  await c.env.DB.prepare('INSERT INTO invitations(id,organisation_id,email,role,token_hash,created_by,expires_at) VALUES(?,?,?,?,?,?,?)').bind(id, p.organisationId, input.email.toLowerCase(), input.role, await hash(token), p.userId, now() + 7 * 86400).run();
  await audit(c.env, 'invitation.created', 'success', p, id);
  return c.json({ url: `${c.env.APP_ORIGIN}/?invite=${token}`, expiresInDays: 7 });
});
app.delete('/api/members/:id', async c => {
  const p = c.get('principal'); const actorRole = await membership(c.env, p, ['owner', 'admin']);
  const target = await c.env.DB.prepare('SELECT role FROM memberships WHERE organisation_id=? AND user_id=?').bind(p.organisationId, c.req.param('id')).first<{ role: Role }>();
  if (!target || target.role === 'owner' || (actorRole === 'admin' && target.role !== 'member')) throw new HTTPException(403, { message: 'This membership cannot be removed here' });
  await c.env.DB.prepare(`UPDATE memberships SET status='inactive' WHERE organisation_id=? AND user_id=?`).bind(p.organisationId, c.req.param('id')).run();
  await c.env.DB.prepare('DELETE FROM invitations WHERE organisation_id=? AND email=(SELECT email FROM users WHERE id=?) AND redeemed_at IS NULL').bind(p.organisationId, c.req.param('id')).run();
  await c.env.DB.prepare('DELETE FROM sessions WHERE organisation_id=? AND user_id=?').bind(p.organisationId, c.req.param('id')).run();
  const spaces = await c.env.DB.prepare('SELECT id FROM workspaces WHERE organisation_id=? AND user_id=?').bind(p.organisationId, c.req.param('id')).all<{ id: string }>();
  await Promise.all(spaces.results.map(w => c.env.WORKSPACES.getByName(w.id).stopWorkspace()));
  return c.json({ ok: true });
});
app.all('/workspace/*', async c => {
  if (c.env.ENVIRONMENT !== 'local') return c.notFound();
  const p = await readPrincipal(c.env, getCookie(c, sessionCookie(c.env)));
  if (!p) throw new HTTPException(401);
  const w = await privateWorkspace(c.env, p);
  const url = new URL(c.req.url); url.pathname = url.pathname.replace(/^\/workspace/, '') || '/';
  return workspaceRequest(new Request(url, c.req.raw), c.env, w.id, true);
});
app.get('*', c => c.env.ASSETS.fetch(c.req.raw));

async function workspaceRequest(request: Request, env: Env, workspaceId: string, local = false): Promise<Response> {
  const url = new URL(request.url); const cookieName = env.ENVIRONMENT === 'local' ? 'office_workspace' : '__Host-office_workspace';
  const cookie = request.headers.get('cookie')?.split(';').map(v => v.trim()).find(v => v.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
  if (url.pathname === '/__office/enter') {
    const ticket = url.searchParams.get('ticket'); if (!ticket) return new Response('Invitation link expired', { status: 401 });
    const row = await env.DB.prepare(`DELETE FROM workspace_tickets WHERE token_hash=? AND workspace_id=? AND expires_at>? RETURNING session_hash`).bind(await hash(ticket), workspaceId, now()).first<{ session_hash: string }>();
    if (!row) return new Response('Workspace link expired. Open it from your account again.', { status: 401 });
    const token = randomToken(); await env.DB.prepare('INSERT INTO workspace_sessions VALUES(?,?,?,?)').bind(await hash(token), workspaceId, row.session_hash, now() + 8 * 3600).run();
    return new Response(null, { status: 303, headers: { location: local ? '/workspace/' : '/', 'set-cookie': `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800${env.ENVIRONMENT === 'local' ? '' : '; Secure'}`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
  }
  if (!cookie || url.pathname.startsWith('/__bridge') || url.pathname.startsWith('/__office')) return new Response('Open your workspace from DSH Office.', { status: 401 });
  const allowed = await env.DB.prepare(`SELECT w.*,s.token_hash AS session_hash FROM workspace_sessions ws JOIN sessions s ON s.token_hash=ws.session_hash
    JOIN workspaces w ON w.id=ws.workspace_id JOIN memberships m ON m.organisation_id=w.organisation_id AND m.user_id=w.user_id
    WHERE ws.token_hash=? AND ws.workspace_id=? AND ws.expires_at>? AND s.expires_at>? AND w.deleted_at IS NULL
    AND s.user_id=w.user_id AND s.organisation_id=w.organisation_id AND m.status='active'`)
    .bind(await hash(cookie), workspaceId, now(), now()).first<WorkspaceRecord & { session_hash: string }>();
  if (!allowed) return new Response('Your workspace session expired. Sign in again.', { status: 401 });
  if (!['GET','HEAD'].includes(request.method) || request.headers.get('upgrade') === 'websocket') requireSameOrigin(request, local ? env.APP_ORIGIN : url.origin);
  if (request.headers.get('sec-fetch-site') === 'cross-site') return new Response('Cross-site request refused', { status: 403 });
  const headers = new Headers(request.headers); headers.delete('cookie'); headers.delete('authorization');
  for (const name of [...headers.keys()]) if (name.startsWith('x-office-') || name.startsWith('cf-access-')) headers.delete(name);
  const upstream = await env.WORKSPACES.getByName(workspaceId).proxy(new Request(request, { headers }), allowed.session_hash);
  if (upstream.webSocket) return upstream;
  const outgoing = new Headers(upstream.headers); outgoing.delete('set-cookie'); outgoing.set('cache-control', 'private, no-store'); outgoing.set('referrer-policy', 'no-referrer'); outgoing.set('x-content-type-options', 'nosniff');
  if(!outgoing.has('content-security-policy'))outgoing.set('content-security-policy',"frame-ancestors 'self'");
  return new Response(upstream.body, { status: upstream.status, headers: outgoing });
}
export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: Env) {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM sessions WHERE expires_at<?').bind(now()),
      env.DB.prepare('DELETE FROM oauth_states WHERE expires_at<?').bind(now()),
      env.DB.prepare('DELETE FROM workspace_tickets WHERE expires_at<?').bind(now()),
      env.DB.prepare('DELETE FROM workspace_sessions WHERE expires_at<?').bind(now()),
    ]);
    const deleted = await env.DB.prepare('SELECT id FROM workspaces').all<{ id: string }>();
    for (const w of deleted.results) await env.WORKSPACES.getByName(w.id).purgeDeleted();
  },
} satisfies ExportedHandler<Env>;
export { app };
