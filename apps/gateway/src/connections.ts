import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { authenticated, organisationContext, cookieOptions } from './auth.js';
import { membership, audit } from './db.js';
import { boundedBody, boundedJson, hash, now, randomToken, seal, unseal, decodeJsonBytes } from './security.js';
import { loginRateLimitedForRequest } from './login-rate-limit.js';
import { googleConsentMarker, googleConsentScopes, hasScope, localConnectionScopes, providerConfig, requestedScopes } from './providers.js';
import type { AppBindings, ConnectionRecord, Env, Principal, Provider } from './types.js';

const connectInput = z.object({ capabilities: z.array(z.enum(['mail', 'calendar', 'calendar-write', 'calendar-shared-write', 'files', 'sharepoint'])).min(1).max(6) }).strict();
const connectionJsonMaximumBytes = 64 * 1024;
const tokenSchema = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1).optional(), expires_in: z.number().positive(), scope: z.string().optional() });
const identitySchema = z.object({ sub: z.string().optional(), id: z.string().optional(), email: z.string().optional(), email_verified: z.boolean().optional(), mail: z.string().nullable().optional(), userPrincipalName: z.string().optional() });
const storedScopesSchema = z.array(z.string());
async function providerResponse<T>(response: Response, schema: z.ZodType<T>, message: string, requestSignal: AbortSignal): Promise<T> {
  try {
    const bytes = await boundedBody(response, 1024 * 1024);
    return schema.parse(decodeJsonBytes(bytes));
  } catch { requestSignal.throwIfAborted(); throw new HTTPException(502, { message }); }
}
async function providerFetch(url: string, options: RequestInit, requestSignal: AbortSignal, timeout: number, message: string): Promise<Response> {
  try { return await fetch(url, { ...options, signal: AbortSignal.any([requestSignal, AbortSignal.timeout(timeout)]), redirect: 'manual' }); }
  catch { requestSignal.throwIfAborted(); throw new HTTPException(502, { message }); }
}
async function recordAbandonedGrant(
  env: Env, principal: Pick<Principal, 'userId' | 'organisationId'>, provider: Provider,
  outcome = provider === 'microsoft' ? 'manual_action_required' : 'provider_grant_preserved',
): Promise<void> {
  try { await audit(env, 'connection.oauth_abandoned', outcome, principal, provider); }
  catch (error) {
    console.error(JSON.stringify({
      event: 'connection_oauth_abandoned_audit_failed', provider,
      category: error instanceof Error ? error.name : 'Unknown',
    }));
  }
}
interface ConnectionState { provider: Provider; verifier: string; browserHash: string; scopes: string[]; organisationId: string; userId: string; expectedGeneration: number; googleConsentVersion?: string; }
export const connections = new Hono<AppBindings>();
connections.use('*', authenticated);
connections.use('*', organisationContext);
connections.get('/', async c => {
  const p = c.get('principal'); await membership(c.env, p);
  const rows = await c.env.DB.prepare('SELECT id,provider,email,scopes,status,updated_at FROM connections WHERE organisation_id=? AND user_id=?')
    .bind(p.organisationId, p.userId).all();
  return c.json({ connections: rows.results.map(r => {
    const scopes = localConnectionScopes(r.provider, storedScopesSchema.parse(JSON.parse(String(r.scopes))));
    return { ...r, status: !scopes && r.status === 'connected' ? 'needs_auth' : r.status, scopes: scopes ?? [] };
  }) });
});
connections.post('/:provider/connect', async c => {
  const provider = z.enum(['google', 'microsoft']).parse(c.req.param('provider'));
  const input = connectInput.parse(await boundedJson(c.req.raw, connectionJsonMaximumBytes));
  const p = c.get('principal'); await membership(c.env, p);
  if (await loginRateLimitedForRequest(p.userId, c.env, 'connection-connect')) {
    throw new HTTPException(429, { message: 'Too many connection attempts. Try again shortly.' });
  }
  if (provider !== 'microsoft' && input.capabilities.includes('calendar-shared-write')) {
    throw new HTTPException(400, { message: 'Shared Outlook calendar access requires a Microsoft connection' });
  }
  if (input.capabilities.includes('sharepoint')) {
    if (provider !== 'microsoft') throw new HTTPException(400, { message: 'SharePoint requires a Microsoft connection' });
  }
  const config = providerConfig(c.env, provider);
  if (!config.clientId || !config.clientSecret) throw new HTTPException(503, { message: 'This connection is not configured yet' });
  const previous = await c.env.DB.prepare('SELECT * FROM connections WHERE organisation_id=? AND user_id=? AND provider=?')
    .bind(p.organisationId, p.userId, provider).first<ConnectionRecord>();
  const priorScopes = storedScopesSchema.parse(JSON.parse(previous?.status === 'connected' ? previous.scopes : '[]'));
  const retainedScopes = localConnectionScopes(provider, priorScopes) ?? [];
  const scopes = [...new Set([...requestedScopes(c.env, provider, input.capabilities), ...retainedScopes])];
  if (provider === 'microsoft' && hasScope(scopes, 'Sites.Read.All')) await membership(c.env, p, ['owner', 'admin']);
  const state = randomToken(); const verifier = randomToken(); const browser = randomToken();
  const payload: ConnectionState = { provider, verifier, browserHash: await hash(browser), scopes, organisationId: p.organisationId!, userId: p.userId, expectedGeneration: previous?.generation ?? 0,
    ...(provider === 'google' ? { googleConsentVersion: googleConsentMarker } : {}) };
  await c.env.DB.prepare('INSERT INTO oauth_states(state_hash,purpose,session_hash,payload,expires_at) VALUES(?,?,?,?,?)')
    .bind(await hash(state), provider, p.sessionHash, await seal(payload, 'connector-oauth', c.env.TOKEN_ENCRYPTION_KEYS), now() + 600).run();
  setCookie(c, `${c.env.ENVIRONMENT === 'local' ? '' : '__Host-'}office_${provider}_flow`, browser, { ...cookieOptions(c.env), maxAge: 600 });
  const url = new URL(config.authorization);
  url.search = new URLSearchParams({ client_id: config.clientId, redirect_uri: `${c.env.APP_ORIGIN}/connections/${provider}/callback`,
    response_type: 'code', scope: scopes.join(' '), state, code_challenge: await hash(verifier), code_challenge_method: 'S256',
    ...(provider === 'google' ? { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false' } : { prompt: 'select_account' }),
  }).toString();
  return c.json({ url: url.toString() });
});
connections.get('/:provider/callback', async c => {
  const provider = z.enum(['google', 'microsoft']).parse(c.req.param('provider'));
  const p = c.get('principal'); await membership(c.env, p);
  const state = c.req.query('state'); const code = c.req.query('code');
  if (!state || !code) throw new HTTPException(400, { message: 'Connection cancelled. Return to Connections to try again' });
  const stateHash = await hash(state);
  const row = await c.env.DB.prepare('SELECT payload FROM oauth_states WHERE state_hash=? AND purpose=? AND session_hash=? AND expires_at>?')
    .bind(stateHash, provider, p.sessionHash, now()).first<{ payload: string }>();
  if (!row) throw new HTTPException(400, { message: 'Connection request expired' });
  const stored = await unseal<ConnectionState>(row.payload, 'connector-oauth', c.env.TOKEN_ENCRYPTION_KEYS);
  const flowCookie = `${c.env.ENVIRONMENT === 'local' ? '' : '__Host-'}office_${provider}_flow`;
  if (stored.provider !== provider || stored.userId !== p.userId || stored.organisationId !== p.organisationId || stored.browserHash !== await hash(getCookie(c, flowCookie) ?? '')) throw new HTTPException(403, { message: 'Connection request does not match this account' });
  if (provider === 'google' && stored.googleConsentVersion !== googleConsentMarker) throw new HTTPException(409, { message: 'Start a new Google connection request.' });
  const commitPurpose = `grant:${provider}`;
  const consumed = await c.env.DB.prepare("UPDATE oauth_states SET purpose=?,payload='committing',expires_at=? WHERE state_hash=? AND purpose=? AND session_hash=? AND expires_at>? AND payload=? RETURNING state_hash")
    .bind(commitPurpose, now() + 600, stateHash, provider, p.sessionHash, now(), row.payload).first<{ state_hash: string }>();
  if (!consumed) throw new HTTPException(400, { message: 'Connection request expired' });
  deleteCookie(c, flowCookie, cookieOptions(c.env));
  const config = providerConfig(c.env, provider);
  const response = await providerFetch(config.token, { method: 'POST', body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret,
    grant_type: 'authorization_code', code, redirect_uri: `${c.env.APP_ORIGIN}/connections/${provider}/callback`, code_verifier: stored.verifier }) }, c.req.raw.signal, 20000, 'Office sign-in could not be completed. Please reconnect');
  if (!response.ok) throw new HTTPException(502, { message: 'Office sign-in could not be completed. Please reconnect' });
  const token = await providerResponse(response, tokenSchema, 'Office sign-in returned an invalid response. Please reconnect', c.req.raw.signal);
  if (!token.refresh_token) {
    await recordAbandonedGrant(c.env, p, provider);
    throw new HTTPException(409, { message: 'Offline access was not granted. Reconnect and allow continuing access' });
  }
  let grantCommitted = false;
  let abandonmentRecorded = false;
  try {
  const identityResponse = await providerFetch(provider === 'google' ? 'https://openidconnect.googleapis.com/v1/userinfo' : 'https://graph.microsoft.com/v1.0/me?$select=id,mail,userPrincipalName', {
    headers: { Authorization: `Bearer ${token.access_token}` },
  }, c.req.raw.signal, 15000, 'Could not verify the connected account');
  if (!identityResponse.ok) throw new HTTPException(502, { message: 'Could not verify the connected account' });
  const identity = await providerResponse(identityResponse, identitySchema, 'Could not verify the connected account', c.req.raw.signal);
  const subject = provider === 'google' ? identity.sub : identity.id;
  const email = provider === 'google' ? identity.email : identity.mail ?? identity.userPrincipalName;
  if (!subject || !email || (provider === 'google' && identity.email_verified !== true)) throw new HTTPException(403, { message: 'The office account could not be verified' });
  const existing = await c.env.DB.prepare('SELECT * FROM connections WHERE organisation_id=? AND user_id=? AND provider=?').bind(p.organisationId, p.userId, provider).first<ConnectionRecord>();
  if ((existing?.generation ?? 0) !== stored.expectedGeneration) throw new HTTPException(409, { message: 'Connection changed while signing in. Start again' });
  if (existing && existing.subject !== subject && existing.status !== 'disconnected') throw new HTTPException(409, { message: 'Disconnect the existing account before choosing a different one' });
  const id = existing?.id ?? crypto.randomUUID(); const generation = stored.expectedGeneration + 1;
  const scopes = provider === 'google' ? googleConsentScopes(stored.scopes, token.scope) : token.scope?.split(' ') ?? stored.scopes;
  if (!scopes) throw new HTTPException(409, { message: 'Google returned permissions outside this connection request. Reconnect and select the permissions for this organisation.' });
  const localScopes = provider === 'google' ? [...scopes, googleConsentMarker] : scopes;
  const requiresAdmin = provider === 'microsoft' && hasScope(scopes, 'Sites.Read.All');
  if (requiresAdmin) await membership(c.env, p, ['owner', 'admin']);
  const vault = c.env.GRANTS.getByName(id);
  let grantStaged = false;
  let connectionCommitAmbiguous = false;
  try {
    await vault.stage({ provider, connectionId: id, generation, accessToken: token.access_token, refreshToken: token.refresh_token, expiresAt: now() + token.expires_in, scopes: localScopes }, stateHash, commitPurpose, p.sessionHash);
    grantStaged = true;
    let connected: { id: string } | undefined;
    try {
      const [written] = await c.env.DB.batch<{ id: string }>([
        c.env.DB.prepare(`INSERT INTO connections(id,organisation_id,user_id,provider,subject,email,scopes,status,generation,created_at,updated_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,?
      WHERE EXISTS(
        SELECT 1 FROM sessions s
        JOIN memberships m ON m.organisation_id=s.organisation_id AND m.user_id=s.user_id
        JOIN organisations o ON o.id=m.organisation_id
        WHERE s.token_hash=? AND s.user_id=? AND s.organisation_id=? AND s.expires_at>? AND m.status='active' AND o.deleted_at IS NULL
        AND (?=0 OR m.role IN ('owner','admin'))
      ) AND EXISTS(SELECT 1 FROM oauth_states WHERE state_hash=? AND purpose=? AND session_hash=? AND expires_at>?)
      ON CONFLICT(organisation_id,user_id,provider)
      DO UPDATE SET subject=excluded.subject,email=excluded.email,scopes=excluded.scopes,status='connected',generation=excluded.generation,updated_at=excluded.updated_at
      WHERE connections.generation=? RETURNING id`)
        .bind(id, p.organisationId, p.userId, provider, subject, email, JSON.stringify(localScopes), 'connected', generation, now(), now(),
          p.sessionHash, p.userId, p.organisationId, now(), Number(requiresAdmin), stateHash, commitPurpose, p.sessionHash, now(), stored.expectedGeneration),
        c.env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=? AND purpose=? AND session_hash=?')
          .bind(stateHash, commitPurpose, p.sessionHash),
      ]);
      connected = written?.results[0];
    } catch {
      connectionCommitAmbiguous = true;
      throw new Error('Connection commit outcome is pending reconciliation');
    }
    if (!connected || connected.id !== id) throw new Error('Connection changed');
    grantCommitted = true;
  } catch {
    if (grantStaged && !grantCommitted && !connectionCommitAmbiguous) {
      try {
        await vault.discard(id, generation);
      }
      catch (error) {
        await recordAbandonedGrant(c.env, p, provider, 'manual_action_required');
        abandonmentRecorded = true;
        console.error(JSON.stringify({ event: 'connection_staged_grant_cleanup_pending', provider, category: error instanceof Error ? error.name : 'Unknown' }));
      }
    }
    throw new HTTPException(409, { message: 'Connection changed or could not be saved. Reconnect to try again' });
  }
  let grantPromotionPending = false;
  try { await vault.promote(id, generation); }
  catch (error) {
    grantPromotionPending = true;
    console.error(JSON.stringify({ event: 'connection_grant_promotion_pending', provider, category: error instanceof Error ? error.name : 'Unknown' }));
  }
  let workspaceRestartPending = false;
  try { await restartUserWorkspace(c.env, p.userId, p.organisationId!); }
  catch (error) {
    workspaceRestartPending = true;
    console.error(JSON.stringify({ event: 'connection_workspace_restart_pending', provider, category: error instanceof Error ? error.name : 'Unknown' }));
  }
  try { await audit(c.env, 'connection.connected', grantPromotionPending ? 'grant_promotion_pending' : workspaceRestartPending ? 'workspace_restart_pending' : 'success', p, id); }
  catch (error) { console.error(JSON.stringify({ event: 'connection_audit_failed', provider, category: error instanceof Error ? error.name : 'Unknown' })); }
  return c.redirect(`${c.env.APP_ORIGIN}${c.env.WORKSPACE_ROUTING === 'shared' ? '/account' : '/'}?connected=${provider}${workspaceRestartPending ? '&workspaceRestart=pending' : ''}`);
  } catch (error) {
    if (!grantCommitted && !abandonmentRecorded) {
      // Google revocation invalidates the user's combined project grant, which
      // can break a still-live prior connection. Preserve that grant and record
      // the abandoned callback without retaining or logging either token.
      await recordAbandonedGrant(c.env, p, provider);
    }
    throw error;
  }
});
connections.post('/:provider/disconnect', async c => {
  const provider = z.enum(['google', 'microsoft']).parse(c.req.param('provider'));
  const p = c.get('principal'); await membership(c.env, p);
  const providerRevocation = provider === 'google'
    ? 'Local access is disconnected. To remove DSH Office access across all organisations, remove it in your Google Account.'
    : 'Remove consent in your Microsoft account to revoke the provider grant as well.';
  const row = await c.env.DB.prepare(`UPDATE connections SET status='disconnected',generation=generation+1,updated_at=?
    WHERE organisation_id=? AND user_id=? AND provider=? RETURNING id,generation`).bind(now(), p.organisationId, p.userId, provider).first<{ id: string; generation: number }>();
  if (row) {
    let cleanupPending = false;
    try { await c.env.GRANTS.getByName(row.id).disconnectLocal(row.id, row.generation); }
    catch { cleanupPending = true; }
    let restartPending = false;
    try { await restartUserWorkspace(c.env, p.userId, p.organisationId!, true); }
    catch { restartPending = true; }
    try {
      if (cleanupPending) await audit(c.env, 'connection.local_cleanup', 'retry_required', p, row.id);
      if (restartPending) await audit(c.env, 'connection.workspace_restart', 'retry_required', p, row.id);
      await audit(c.env, 'connection.disconnected', cleanupPending ? 'local_cleanup_pending' : restartPending ? 'restart_pending' : 'success', p, row.id);
    } catch (error) {
      console.error(JSON.stringify({ event: 'connection_disconnect_audit_failed', provider, category: error instanceof Error ? error.name : 'Unknown' }));
    }
    if (cleanupPending || restartPending) throw new HTTPException(503, { message: 'Local access is disconnected, but cleanup is pending. Retry disconnect.' });
  }
  return c.json({ ok: true, providerRevocation });
});
async function restartUserWorkspace(env: Env, userId: string, organisationId: string, force = false) {
  const rows = await env.DB.prepare('SELECT id FROM workspaces WHERE user_id=? AND organisation_id=? AND deleted_at IS NULL').bind(userId, organisationId).all<{ id: string }>();
  const stops = await Promise.allSettled(rows.results.map(row => env.WORKSPACES.getByName(row.id).stopWorkspace(force)));
  const failures = stops.filter(result => result.status === 'rejected').length;
  if (failures) throw new Error(`Failed to stop ${failures} workspace(s) after connection change`);
}
