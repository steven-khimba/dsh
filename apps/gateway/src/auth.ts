import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import type { MiddlewareHandler } from 'hono';
import type { AppBindings, Env, Principal } from './types.js';
import { boundedBody, hash, now, randomToken, seal, unseal, requireSameOrigin } from './security.js';
import { audit } from './db.js';
import { loginConfig, loginConfigured, verifyLoginToken, type LoginIdentity } from './oidc.js';

export const cookieOptions = (env: Env) => ({ httpOnly: true, secure: env.ENVIRONMENT !== 'local', sameSite: 'Lax' as const, path: '/' });
export const sessionCookie = (env: Env) => env.ENVIRONMENT === 'local' ? 'office_session' : '__Host-office_session';
const flowCookie = (env: Env) => `${env.ENVIRONMENT === 'local' ? '' : '__Host-'}office_login_auth0`;
const invitationToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const accountPage = z.enum(['work', 'files', 'scheduled', 'connections', 'settings', 'properties', 'agency-brand']);
interface LoginState { provider: 'auth0'; verifier: string; nonce: string; browserHash: string; inviteHash: string | null; returnTo?: z.infer<typeof accountPage>; }
export async function readPrincipal(env: Env, token: string | undefined): Promise<Principal | null> {
  if (!token) return null;
  const sessionHash = await hash(token);
  const row = await env.DB.prepare(`SELECT u.id AS userId,u.email,u.name,s.organisation_id AS organisationId
    FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?`)
    .bind(sessionHash, now()).first<Omit<Principal, 'sessionHash'>>();
  return row ? { ...row, sessionHash } : null;
}
export const authenticated: MiddlewareHandler<AppBindings> = async (c, next) => {
  const principal = await readPrincipal(c.env, getCookie(c, sessionCookie(c.env)));
  if (!principal) throw new HTTPException(401, { message: 'Sign in to continue' });
  c.set('principal', principal);
  if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) requireSameOrigin(c.req.raw, c.env.APP_ORIGIN);
  await next();
};

export const organisationContext: MiddlewareHandler<AppBindings> = async (c, next) => {
  const organisationId = c.get('principal').organisationId;
  const expected = c.req.header('x-office-organisation');
  if (expected !== undefined && expected !== organisationId) {
    return c.json({ code: 'organisation_changed', error: 'Your organisation changed. Refresh the page and try again.' }, 409);
  }
  // Navigation and OAuth callbacks cannot supply the header. Mutations must
  // carry the context of the account view that initiated them.
  if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && !expected) {
    return c.json({ code: 'organisation_context_required', error: 'Refresh the page before changing organisation data.' }, 428);
  }
  if (organisationId) c.header('X-Office-Organisation', organisationId);
  await next();
};

// The invitation capability authorises first enrolment. Email never discovers or
// links an existing login identity: only a verified issuer+subject can do that.
async function enrol(env: Env, identity: LoginIdentity, inviteHash: string | null): Promise<string> {
  const known = await env.DB.prepare('SELECT user_id FROM login_identities WHERE provider=? AND issuer=? AND subject=?')
    .bind(identity.provider, identity.issuer, identity.subject).first<{ user_id: string }>();
  if (!inviteHash) {
    if (!known) throw new HTTPException(403, { message: 'Open your private invitation to join this workspace, or use the account you joined with.' });
    return known.user_id;
  }
  const validInvite = `SELECT i.id FROM invitations i JOIN organisations o ON o.id=i.organisation_id
    WHERE i.token_hash=? AND i.email=? AND i.redeemed_at IS NULL AND i.expires_at>? AND o.deleted_at IS NULL`;
  const time = now();
  if (!await env.DB.prepare(validInvite).bind(inviteHash, identity.email, time).first()) throw new HTTPException(403, { message: 'This invitation has expired, was already used, or belongs to another email address.' });
  const userId = known?.user_id ?? `u_${await hash(`${identity.provider}\0${identity.issuer}\0${identity.subject}`)}`;
  const emailOwner = await env.DB.prepare('SELECT id FROM users WHERE email=?').bind(identity.email).first<{ id: string }>();
  if (emailOwner && emailOwner.id !== userId) throw new HTTPException(409, { message: 'This email already has an account. Use the account you originally signed in with.' });
  const redemptionId = randomToken();
  // D1 batches are transactional. A distinct redemption ID prevents simultaneous
  // callbacks from consuming the same invitation for different identities.
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO users(id,email,name,created_at) SELECT ?,?,?,? WHERE EXISTS(${validInvite}) ON CONFLICT(id) DO NOTHING`)
      .bind(userId, identity.email, identity.name, time, inviteHash, identity.email, time),
    env.DB.prepare(`INSERT INTO login_identities(provider,issuer,subject,user_id,created_at) SELECT ?,?,?,?,? WHERE EXISTS(${validInvite}) ON CONFLICT(provider,issuer,subject) DO NOTHING`)
      .bind(identity.provider, identity.issuer, identity.subject, userId, time, inviteHash, identity.email, time),
    env.DB.prepare(`UPDATE invitations SET redeemed_at=?,redemption_id=? WHERE id IN (${validInvite})`)
      .bind(time, redemptionId, inviteHash, identity.email, time),
    env.DB.prepare(`INSERT INTO memberships(organisation_id,user_id,role,status)
      SELECT organisation_id,?,role,'active' FROM invitations WHERE token_hash=? AND redemption_id=?
      ON CONFLICT(organisation_id,user_id) DO UPDATE SET status='active',role=CASE WHEN memberships.role='owner' THEN 'owner' ELSE excluded.role END
      WHERE memberships.status<>'active'`)
      .bind(userId, inviteHash, redemptionId),
  ]);
  if (!await env.DB.prepare('SELECT id FROM invitations WHERE token_hash=? AND redemption_id=?').bind(inviteHash, redemptionId).first()) throw new HTTPException(409, { message: 'This invitation was already used. Start sign-in again.' });
  return userId;
}

export const auth = new Hono<AppBindings>();
auth.get('/login', async c => {
  const provider = 'auth0';
  if (!loginConfigured(c.env)) throw new HTTPException(503, { message: 'Sign-in is not configured yet.' });
  const invite = c.req.query('invite'); const config = loginConfig(c.env);
  const state = randomToken(); const verifier = randomToken(); const nonce = randomToken(); const browser = randomToken();
  const returnTo = accountPage.safeParse(c.req.query('returnTo')).data;
  const payload: LoginState = { provider, verifier, nonce, browserHash: await hash(browser), inviteHash: invite ? await hash(invitationToken.parse(invite)) : null, returnTo };
  await c.env.DB.prepare('INSERT INTO oauth_states VALUES(?,?,?,?,?)')
    .bind(await hash(state), `login:${provider}`, null, await seal(payload, `login:${provider}`, c.env.TOKEN_ENCRYPTION_KEYS), now() + 600).run();
  setCookie(c, flowCookie(c.env), browser, { ...cookieOptions(c.env), maxAge: 600 });
  const url = new URL(config.authorization);
  url.search = new URLSearchParams({ client_id: config.clientId, redirect_uri: `${c.env.APP_ORIGIN}/auth/callback`,
    response_type: 'code', scope: 'openid email profile', state, nonce, code_challenge: await hash(verifier), code_challenge_method: 'S256' }).toString();
  return c.redirect(url.toString());
});
auth.get('/callback', async c => {
  let stage = 'state';
  try {
    const provider = 'auth0';
    if (!loginConfigured(c.env)) throw new HTTPException(503, { message: 'Sign-in is not configured yet.' });
    const state = c.req.query('state'); const code = c.req.query('code');
    if (!state || !code) throw new HTTPException(400, { message: 'Sign-in was cancelled or could not be completed.' });
    const row = await c.env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>? RETURNING payload')
      .bind(await hash(state), `login:${provider}`, now()).first<{ payload: string }>();
    if (!row) throw new HTTPException(400, { message: 'Sign-in expired. Please start again.' });
    stage = 'unseal';
    const stored = await unseal<LoginState>(row.payload, `login:${provider}`, c.env.TOKEN_ENCRYPTION_KEYS);
    if (stored.provider !== provider || stored.browserHash !== await hash(getCookie(c, flowCookie(c.env)) ?? '')) throw new HTTPException(403, { message: 'Sign-in browser does not match.' });
    deleteCookie(c, flowCookie(c.env), cookieOptions(c.env));
    const config = loginConfig(c.env);
    stage = 'token_exchange';
    const response = await fetch(config.token, { method: 'POST', body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret,
      grant_type: 'authorization_code', code, code_verifier: stored.verifier, redirect_uri: `${c.env.APP_ORIGIN}/auth/callback` }), redirect: 'manual', signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new HTTPException(502, { message: 'Sign-in could not be completed. Please start again.' });
    stage = 'token_response';
    const token = z.object({ id_token: z.string().min(1).max(32768) }).parse(JSON.parse(new TextDecoder().decode(await boundedBody(response, 262144))));
    stage = 'verify_identity';
    const identity = await verifyLoginToken(c.env, token.id_token, stored.nonce);
    stage = 'enrol';
    const userId = await enrol(c.env, identity, stored.inviteHash);
    const organisations = await c.env.DB.prepare(`SELECT m.organisation_id FROM memberships m JOIN organisations o ON o.id=m.organisation_id
      WHERE m.user_id=? AND m.status='active' AND o.deleted_at IS NULL`).bind(userId).all<{ organisation_id: string }>();
    if (!organisations.results.length) throw new HTTPException(403, { message: 'An active organisation invitation is required.' });
    const organisationId = organisations.results.length === 1 ? organisations.results[0]!.organisation_id : null;
    stage = 'issue_session';
    const session = randomToken();
    const saved = await c.env.DB.prepare(`INSERT INTO sessions(token_hash,user_id,organisation_id,expires_at,created_at)
      SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM memberships m JOIN organisations o ON o.id=m.organisation_id WHERE m.user_id=? AND m.status='active' AND o.deleted_at IS NULL AND (? IS NULL OR m.organisation_id=?)) RETURNING token_hash`)
      .bind(await hash(session), userId, organisationId, now() + 8 * 3600, now(), userId, organisationId, organisationId).first();
    if (!saved) throw new HTTPException(403, { message: 'Organisation access has been removed.' });
    await audit(c.env, 'login', 'success', { userId, organisationId });
    setCookie(c, sessionCookie(c.env), session, { ...cookieOptions(c.env), maxAge: 8 * 3600 });
    const returnTo = accountPage.safeParse(stored.returnTo).data;
    const accountURL = `${c.env.APP_ORIGIN}${c.env.WORKSPACE_ROUTING === 'shared' ? '/account' : '/'}`;
    return c.redirect(returnTo ? `${accountURL}#${returnTo}` : c.env.APP_ORIGIN);
  } catch (error) {
    // Stage metadata makes production failures diagnosable without logging codes,
    // identity claims, encrypted state, secrets or provider response bodies.
    console.error(JSON.stringify({ event: 'auth_callback_failed', stage, category: error instanceof Error ? error.name : 'Unknown' }));
    throw error;
  }
});
auth.post('/logout', authenticated, async c => {
  const p = c.get('principal');
  await c.env.DB.prepare('DELETE FROM sessions WHERE token_hash=?').bind(p.sessionHash).run();
  deleteCookie(c, sessionCookie(c.env), cookieOptions(c.env));
  const spaces = await c.env.DB.prepare('SELECT id FROM workspaces WHERE user_id=? AND deleted_at IS NULL').bind(p.userId).all<{ id: string }>();
  await Promise.all(spaces.results.map(s => c.env.WORKSPACES.getByName(s.id).revokeBrowserSessions()));
  return c.json({ ok: true, url: c.env.APP_ORIGIN });
});
