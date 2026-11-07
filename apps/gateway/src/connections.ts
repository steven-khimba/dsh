import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { authenticated, cookieOptions } from './auth.js';
import { membership, audit } from './db.js';
import { hash, now, randomToken, seal, unseal } from './security.js';
import { providerConfig, requestedScopes } from './providers.js';
import type { AppBindings, ConnectionRecord, Provider } from './types.js';

const connectInput = z.object({ capabilities: z.array(z.enum(['mail', 'calendar', 'files', 'sharepoint'])).min(1).max(4) }).strict();
const tokenSchema = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1).optional(), expires_in: z.number().positive(), scope: z.string().optional() });
interface ConnectionState { provider: Provider; verifier: string; browserHash: string; scopes: string[]; organisationId: string; userId: string; expectedGeneration: number; }
export const connections = new Hono<AppBindings>();
connections.use('*', authenticated);
connections.get('/', async c => {
  const p = c.get('principal'); await membership(c.env, p);
  const rows = await c.env.DB.prepare('SELECT id,provider,email,scopes,status,updated_at FROM connections WHERE organisation_id=? AND user_id=?')
    .bind(p.organisationId, p.userId).all();
  return c.json({ connections: rows.results.map(r => ({ ...r, scopes: JSON.parse(String(r.scopes)) })) });
});
connections.post('/:provider/connect', async c => {
  const provider = z.enum(['google', 'microsoft']).parse(c.req.param('provider'));
  const input = connectInput.parse(await c.req.json());
  const p = c.get('principal'); await membership(c.env, p);
  if (input.capabilities.includes('sharepoint')) {
    if (provider !== 'microsoft') throw new HTTPException(400, { message: 'SharePoint requires a Microsoft connection' });
    await membership(c.env, p, ['owner', 'admin']);
  }
  const config = providerConfig(c.env, provider);
  if (!config.clientId || !config.clientSecret) throw new HTTPException(503, { message: 'This connection is not configured yet' });
  const previous = await c.env.DB.prepare('SELECT * FROM connections WHERE organisation_id=? AND user_id=? AND provider=?')
    .bind(p.organisationId, p.userId, provider).first<ConnectionRecord>();
  const scopes = [...new Set([...requestedScopes(c.env, provider, input.capabilities), ...JSON.parse(previous?.status === 'connected' ? previous.scopes : '[]') as string[]])];
  const state = randomToken(); const verifier = randomToken(); const browser = randomToken();
  const payload: ConnectionState = { provider, verifier, browserHash: await hash(browser), scopes, organisationId: p.organisationId!, userId: p.userId, expectedGeneration: previous?.generation ?? 0 };
  await c.env.DB.prepare('INSERT INTO oauth_states VALUES(?,?,?,?,?)')
    .bind(await hash(state), provider, p.sessionHash, await seal(payload, 'connector-oauth', c.env.TOKEN_ENCRYPTION_KEYS), now() + 600).run();
  setCookie(c, `${c.env.ENVIRONMENT === 'local' ? '' : '__Host-'}office_${provider}_flow`, browser, { ...cookieOptions(c.env), maxAge: 600 });
  const url = new URL(config.authorization);
  url.search = new URLSearchParams({ client_id: config.clientId, redirect_uri: `${c.env.APP_ORIGIN}/connections/${provider}/callback`,
    response_type: 'code', scope: scopes.join(' '), state, code_challenge: await hash(verifier), code_challenge_method: 'S256',
    ...(provider === 'google' ? { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' } : { prompt: 'select_account' }),
  }).toString();
  return c.json({ url: url.toString() });
});
connections.get('/:provider/callback', async c => {
  const provider = z.enum(['google', 'microsoft']).parse(c.req.param('provider'));
  const p = c.get('principal'); await membership(c.env, p);
  const state = c.req.query('state'); const code = c.req.query('code');
  if (!state || !code) throw new HTTPException(400, { message: 'Connection cancelled. Return to Connections to try again' });
  const row = await c.env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=? AND purpose=? AND session_hash=? AND expires_at>? RETURNING payload')
    .bind(await hash(state), provider, p.sessionHash, now()).first<{ payload: string }>();
  if (!row) throw new HTTPException(400, { message: 'Connection request expired' });
  const stored = await unseal<ConnectionState>(row.payload, 'connector-oauth', c.env.TOKEN_ENCRYPTION_KEYS);
  const flowCookie = `${c.env.ENVIRONMENT === 'local' ? '' : '__Host-'}office_${provider}_flow`;
  if (stored.provider !== provider || stored.userId !== p.userId || stored.organisationId !== p.organisationId || stored.browserHash !== await hash(getCookie(c, flowCookie) ?? '')) throw new HTTPException(403, { message: 'Connection request does not match this account' });
  deleteCookie(c, flowCookie, cookieOptions(c.env));
  const config = providerConfig(c.env, provider);
  const response = await fetch(config.token, { method: 'POST', body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret,
    grant_type: 'authorization_code', code, redirect_uri: `${c.env.APP_ORIGIN}/connections/${provider}/callback`, code_verifier: stored.verifier }), signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new HTTPException(502, { message: 'Office sign-in could not be completed. Please reconnect' });
  const token = tokenSchema.parse(await response.json());
  if (!token.refresh_token) throw new HTTPException(409, { message: 'Offline access was not granted. Reconnect and allow continuing access' });
  const identityResponse = await fetch(provider === 'google' ? 'https://openidconnect.googleapis.com/v1/userinfo' : 'https://graph.microsoft.com/v1.0/me?$select=id,mail,userPrincipalName', {
    headers: { Authorization: `Bearer ${token.access_token}` }, signal: AbortSignal.timeout(15000), redirect: 'error',
  });
  if (!identityResponse.ok) throw new HTTPException(502, { message: 'Could not verify the connected account' });
  const identity = z.object({ sub: z.string().optional(), id: z.string().optional(), email: z.string().optional(), email_verified: z.boolean().optional(), mail: z.string().nullable().optional(), userPrincipalName: z.string().optional() }).parse(await identityResponse.json());
  const subject = provider === 'google' ? identity.sub : identity.id;
  const email = provider === 'google' ? identity.email : identity.mail ?? identity.userPrincipalName;
  if (!subject || !email || (provider === 'google' && identity.email_verified !== true)) throw new HTTPException(403, { message: 'The office account could not be verified' });
  const existing = await c.env.DB.prepare('SELECT * FROM connections WHERE organisation_id=? AND user_id=? AND provider=?').bind(p.organisationId, p.userId, provider).first<ConnectionRecord>();
  if ((existing?.generation ?? 0) !== stored.expectedGeneration) throw new HTTPException(409, { message: 'Connection changed while signing in. Start again' });
  if (existing && existing.subject !== subject && existing.status !== 'disconnected') throw new HTTPException(409, { message: 'Disconnect the existing account before choosing a different one' });
  const id = existing?.id ?? crypto.randomUUID(); const generation = stored.expectedGeneration + 1;
  const scopes = token.scope?.split(' ') ?? stored.scopes;
  const reserved = await c.env.DB.prepare(`INSERT INTO connections VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(organisation_id,user_id,provider)
    DO UPDATE SET subject=excluded.subject,email=excluded.email,scopes=excluded.scopes,status='connecting',generation=excluded.generation,updated_at=excluded.updated_at
    WHERE connections.generation=? RETURNING id`)
    .bind(id, p.organisationId, p.userId, provider, subject, email, JSON.stringify(scopes), 'connecting', generation, now(), now(), stored.expectedGeneration).first<{ id: string }>();
  if (!reserved || reserved.id !== id) throw new HTTPException(409, { message: 'Connection changed while signing in. Start again' });
  try {
    await c.env.GRANTS.getByName(id).save({ provider, connectionId: id, generation, accessToken: token.access_token, refreshToken: token.refresh_token, expiresAt: now() + token.expires_in, scopes });
    const connected = await c.env.DB.prepare("UPDATE connections SET status='connected' WHERE id=? AND generation=? AND status='connecting' RETURNING id").bind(id, generation).first();
    if (!connected) throw new Error('Connection changed');
  } catch {
    await c.env.DB.prepare("UPDATE connections SET status='needs_auth' WHERE id=? AND generation=? AND status='connecting'").bind(id, generation).run();
    throw new HTTPException(409, { message: 'Connection changed or could not be saved. Reconnect to try again' });
  }
  await restartUserWorkspace(c.env, p.userId, p.organisationId!);
  await audit(c.env, 'connection.connected', 'success', p, id);
  return c.redirect(`${c.env.APP_ORIGIN}/?connected=${provider}`);
});
connections.post('/:provider/disconnect', async c => {
  const provider = z.enum(['google', 'microsoft']).parse(c.req.param('provider'));
  const p = c.get('principal'); await membership(c.env, p);
  const row = await c.env.DB.prepare(`UPDATE connections SET status='disconnected',generation=generation+1,updated_at=?
    WHERE organisation_id=? AND user_id=? AND provider=? RETURNING id,generation`).bind(now(), p.organisationId, p.userId, provider).first<{ id: string; generation: number }>();
  if (row) {
    try { await c.env.GRANTS.getByName(row.id).disconnect(row.id, row.generation); }
    catch { await audit(c.env, 'connection.revoke', 'provider_retry_required', p, row.id); }
    await audit(c.env, 'connection.disconnected', 'success', p, row.id);
    await restartUserWorkspace(c.env, p.userId, p.organisationId!);
  }
  return c.json({ ok: true, providerRevocation: provider === 'microsoft' ? 'Remove consent in your Microsoft account to revoke the provider grant as well.' : undefined });
});
async function restartUserWorkspace(env: import('./types.js').Env, userId: string, organisationId: string) {
  const rows = await env.DB.prepare('SELECT id FROM workspaces WHERE user_id=? AND organisation_id=? AND deleted_at IS NULL').bind(userId, organisationId).all<{ id: string }>();
  await Promise.all(rows.results.map(row => env.WORKSPACES.getByName(row.id).stopWorkspace()));
}
