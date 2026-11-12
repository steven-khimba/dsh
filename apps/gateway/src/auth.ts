import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { readDirectory, transientDirectoryFailure } from './crm-directory-retry.js';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import type { MiddlewareHandler } from 'hono';
import type { AppBindings, Env, Principal } from './types.js';
import { boundedBody, hash, now, randomToken, seal, unseal, requireSameOrigin } from './security.js';
import { audit, membership } from './db.js';
import { loginConfig, loginConfigured, verifyLoginToken, type LoginIdentity } from './oidc.js';

export const cookieOptions = (env: Env) => ({ httpOnly: true, secure: env.ENVIRONMENT !== 'local', sameSite: 'Lax' as const, path: '/' });
export const sessionCookie = (env: Env) => env.ENVIRONMENT === 'local' ? 'office_session' : '__Host-office_session';
const flowCookie = (env: Env) => `${env.ENVIRONMENT === 'local' ? '' : '__Host-'}office_login_google`;
const loginPurpose = 'login:google';
const invitationToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const mobileToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const accountRecordPage = /^(?:properties|catalogue|people)\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})(?:\/(?:details|assets|campaign|history))?$/u;
const accountPage = z.union([
  z.enum(['today', 'chats', 'properties/new', 'work', 'files', 'scheduled', 'email', 'connections', 'settings', 'properties', 'catalogue', 'legacy-properties', 'people', 'agency-brand']),
  z.string().regex(accountRecordPage),
]);
interface LoginState {
  verifier: string; nonce: string; browserHash: string; inviteHash: string | null;
  returnTo?: z.infer<typeof accountPage>;
}
interface MobileLoginState { userId: string; organisationId: string; }

async function mobileTokenBody(request: Request): Promise<string> {
  let input: unknown;
  try {
    input = JSON.parse(new TextDecoder().decode(await boundedBody(request, 4096)));
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    throw new HTTPException(400, { message: 'Invalid mobile sign-in request.' });
  }
  return z.object({ token: mobileToken }).strict().parse(input).token;
}

async function mobileLoginGrant(env: Env, token: string) {
  const row = await env.DB.prepare(`SELECT os.session_hash,os.payload,os.expires_at,u.email,u.name,o.name AS organisation_name,
      s.user_id,s.organisation_id,s.expires_at AS session_expires_at
    FROM oauth_states os
    JOIN sessions s ON s.token_hash=os.session_hash AND s.expires_at>?
    JOIN users u ON u.id=s.user_id
    JOIN memberships m ON m.user_id=s.user_id AND m.organisation_id=s.organisation_id AND m.status='active'
    JOIN organisations o ON o.id=s.organisation_id AND o.deleted_at IS NULL
    WHERE os.state_hash=? AND os.purpose='mobile-login' AND os.expires_at>?`)
    .bind(now(), await hash(token), now()).first<{
      session_hash: string; payload: string; expires_at: number; email: string; name: string;
      organisation_name: string; user_id: string; organisation_id: string; session_expires_at: number;
    }>();
  if (!row) throw new HTTPException(400, { message: 'This mobile sign-in link has expired or was already used.' });
  const state = await unseal<MobileLoginState>(row.payload, 'mobile-login', env.TOKEN_ENCRYPTION_KEYS);
  if (state.userId !== row.user_id || state.organisationId !== row.organisation_id) {
    throw new HTTPException(400, { message: 'This mobile sign-in link is no longer valid.' });
  }
  return { ...row, state };
}

async function requireCompatibleRecipient(env: Env, grant: Awaited<ReturnType<typeof mobileLoginGrant>>, cookie: string | undefined): Promise<void> {
  const recipient = await readPrincipal(env, cookie);
  if (recipient && (recipient.userId !== grant.state.userId || recipient.organisationId !== grant.state.organisationId)) {
    throw new HTTPException(409, { message: 'Sign out of the current account before using this mobile sign-in link.' });
  }
}
export async function readPrincipal(env: Env, token: string | undefined, checkCrmMembership = false): Promise<Principal | null> {
  if (!token) return null;
  const sessionHash = await hash(token);
  const crmMembershipColumn = checkCrmMembership ? `, EXISTS(
      SELECT 1 FROM memberships m JOIN organisations o ON o.id=m.organisation_id AND o.deleted_at IS NULL
      WHERE m.organisation_id=s.organisation_id AND m.user_id=s.user_id AND m.status='active'
        AND m.role IN ('owner','admin','member')
    ) AS activeCrmMembership` : '';
  const row = await env.DB.prepare(`SELECT u.id AS userId,u.email,u.name,s.organisation_id AS organisationId${crmMembershipColumn}
    FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?`)
    .bind(sessionHash, now()).first<Omit<Principal, 'sessionHash'>>();
  return row ? { ...row, sessionHash } : null;
}
export const authenticated: MiddlewareHandler<AppBindings> = async (c, next) => {
  const path = c.req.path;
  const checkCrmMembership = path === '/api/crm/openapi.json' || path.startsWith('/api/crm/operations/') || path.startsWith('/api/crm/properties/');
  const readSession = () => readPrincipal(c.env, getCookie(c, sessionCookie(c.env)), checkCrmMembership);
  const principal = path.startsWith('/api/crm/') ? await readDirectory(readSession).catch((error: unknown) => {
    if (transientDirectoryFailure(error)) throw new HTTPException(503, { message: 'The account directory is temporarily unavailable.' });
    throw error;
  }) : await readSession();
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
  await next();
  // Stamp the final response. A route may return a raw Response, replacing
  // headers queued on the context before the handler ran.
  if (organisationId) c.header('X-Office-Organisation', organisationId);
};

async function claimGoogleTransfer(env: Env, identity: LoginIdentity): Promise<{ user_id: string } | null> {
  // Only operator-approved Gmail accounts can transfer. Their verified Google
  // subject becomes the credential for every subsequent sign-in.
  if (!identity.email.endsWith('@gmail.com')) return null;
  const time = now();
  const [claimed] = await env.DB.batch<{ user_id: string }>([
    env.DB.prepare(`INSERT INTO login_identities(provider,issuer,subject,user_id,created_at)
      SELECT 'google',?,?,t.user_id,? FROM google_login_transfers t JOIN users u ON u.id=t.user_id AND u.email=t.email
      WHERE t.email=? AND t.expires_at>?
        AND EXISTS(SELECT 1 FROM memberships m JOIN organisations o ON o.id=m.organisation_id
          WHERE m.user_id=t.user_id AND m.status='active' AND o.deleted_at IS NULL)
        AND NOT EXISTS(SELECT 1 FROM login_identities l WHERE l.user_id=t.user_id AND l.provider='google')
      ON CONFLICT(provider,issuer,subject) DO NOTHING RETURNING user_id`)
      .bind(identity.issuer, identity.subject, time, identity.email, time),
    env.DB.prepare(`DELETE FROM google_login_transfers WHERE email=? AND EXISTS(
      SELECT 1 FROM login_identities l WHERE l.provider='google' AND l.issuer=? AND l.subject=? AND l.user_id=google_login_transfers.user_id)`)
      .bind(identity.email, identity.issuer, identity.subject),
  ]);
  if (claimed?.results[0]) return claimed.results[0];
  return env.DB.prepare("SELECT user_id FROM login_identities WHERE provider='google' AND issuer=? AND subject=?")
    .bind(identity.issuer, identity.subject).first<{ user_id: string }>();
}

// An invitation grants organisation membership. Existing sign-ins use the
// verified provider subject, with a separate one-time path for approved transfers.
async function enrol(env: Env, identity: LoginIdentity, inviteHash: string | null): Promise<string> {
  const known = await env.DB.prepare('SELECT user_id FROM login_identities WHERE provider=? AND issuer=? AND subject=?')
    .bind(identity.provider, identity.issuer, identity.subject).first<{ user_id: string }>() ?? await claimGoogleTransfer(env, identity);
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
    env.DB.prepare(`INSERT INTO workspaces(id,organisation_id,user_id,created_at)
      SELECT ?,organisation_id,?,? FROM invitations WHERE token_hash=? AND redemption_id=?
      ON CONFLICT(organisation_id,user_id) WHERE deleted_at IS NULL DO NOTHING`)
      .bind(crypto.randomUUID().replaceAll('-', ''), userId, time, inviteHash, redemptionId),
  ]);
  if (!await env.DB.prepare('SELECT id FROM invitations WHERE token_hash=? AND redemption_id=?').bind(inviteHash, redemptionId).first()) throw new HTTPException(409, { message: 'This invitation was already used. Start sign-in again.' });
  return userId;
}

export const auth = new Hono<AppBindings>();
auth.post('/mobile-link', authenticated, organisationContext, async c => {
  const principal = c.get('principal');
  await membership(c.env, principal);
  const pairedSession = await c.env.DB.prepare(`SELECT state_hash FROM oauth_states
    WHERE state_hash=? AND session_hash=? AND purpose='mobile-session' AND expires_at>?`)
    .bind(principal.sessionHash, principal.sessionHash, now()).first();
  if (pairedSession) {
    throw new HTTPException(403, { message: 'Sign in with Google before creating another mobile sign-in link.' });
  }
  const token = randomToken();
  const expiresAt = now() + 300;
  const payload = await seal({ userId: principal.userId, organisationId: principal.organisationId! } satisfies MobileLoginState, 'mobile-login', c.env.TOKEN_ENCRYPTION_KEYS);
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM oauth_states WHERE purpose='mobile-login' AND session_hash=?").bind(principal.sessionHash),
    c.env.DB.prepare('INSERT INTO oauth_states(state_hash,purpose,session_hash,payload,expires_at) VALUES(?,?,?,?,?)')
      .bind(await hash(token), 'mobile-login', principal.sessionHash, payload, expiresAt),
  ]);
  await audit(c.env, 'mobile_login.created', 'success', principal);
  return c.json({ url: `${c.env.APP_ORIGIN}/auth/mobile#${token}`, expiresAt });
});

auth.get('/mobile', c => c.env.ASSETS.fetch(new Request(`${c.env.APP_ORIGIN}/mobile-login`, c.req.raw)));

auth.post('/mobile-info', async c => {
  requireSameOrigin(c.req.raw, c.env.APP_ORIGIN);
  const token = await mobileTokenBody(c.req.raw);
  const grant = await mobileLoginGrant(c.env, token);
  await requireCompatibleRecipient(c.env, grant, getCookie(c, sessionCookie(c.env)));
  return c.json({ email: grant.email, name: grant.name, organisationName: grant.organisation_name, expiresAt: grant.expires_at });
});

auth.post('/mobile-redeem', async c => {
  requireSameOrigin(c.req.raw, c.env.APP_ORIGIN);
  const token = await mobileTokenBody(c.req.raw);
  const preview = await mobileLoginGrant(c.env, token);
  await requireCompatibleRecipient(c.env, preview, getCookie(c, sessionCookie(c.env)));
  const session = randomToken();
  const sessionHash = await hash(session);
  const time = now();
  const expiresAt = Math.min(time + 8 * 3600, preview.session_expires_at);
  const stateHash = await hash(token);
  const marker = await seal(preview.state, 'mobile-session', c.env.TOKEN_ENCRYPTION_KEYS);
  // D1 batches are transactional. The grant remains usable if any session, marker,
  // audit or consume statement fails, while DELETE makes concurrent redemption single-use.
  const [saved] = await c.env.DB.batch<{ token_hash: string }>([
    c.env.DB.prepare(`INSERT INTO sessions(token_hash,user_id,organisation_id,expires_at,created_at)
    SELECT ?,s.user_id,s.organisation_id,?,? FROM oauth_states os
    JOIN sessions s ON s.token_hash=os.session_hash
    JOIN memberships m ON m.user_id=s.user_id AND m.organisation_id=s.organisation_id AND m.status='active'
    JOIN organisations o ON o.id=s.organisation_id AND o.deleted_at IS NULL
    WHERE os.state_hash=? AND os.purpose='mobile-login' AND os.session_hash=? AND os.payload=? AND os.expires_at>?
      AND s.expires_at>? AND s.user_id=? AND s.organisation_id=?
    RETURNING token_hash`)
      .bind(sessionHash, expiresAt, time, stateHash, preview.session_hash, preview.payload, time, time, preview.state.userId, preview.state.organisationId),
    c.env.DB.prepare(`INSERT INTO oauth_states(state_hash,purpose,session_hash,payload,expires_at)
      SELECT ?,'mobile-session',?,?,? WHERE EXISTS(SELECT 1 FROM sessions WHERE token_hash=?)`)
      .bind(sessionHash, sessionHash, marker, expiresAt, sessionHash),
    c.env.DB.prepare(`INSERT INTO audit_events(id,organisation_id,user_id,action,target_id,outcome,created_at)
      SELECT ?,?,?,'mobile_login.redeemed',NULL,'success',? WHERE EXISTS(SELECT 1 FROM sessions WHERE token_hash=?)`)
      .bind(crypto.randomUUID(), preview.state.organisationId, preview.state.userId, time, sessionHash),
    c.env.DB.prepare(`DELETE FROM oauth_states WHERE state_hash=? AND purpose='mobile-login' AND session_hash=?
      AND payload=? AND expires_at>? AND EXISTS(SELECT 1 FROM sessions WHERE token_hash=?)`)
      .bind(stateHash, preview.session_hash, preview.payload, time, sessionHash),
  ]);
  if (!saved?.results.length) {
    const grantExists = await c.env.DB.prepare("SELECT state_hash FROM oauth_states WHERE state_hash=? AND purpose='mobile-login' AND expires_at>?")
      .bind(stateHash, time).first();
    if (!grantExists) throw new HTTPException(400, { message: 'This mobile sign-in link has expired or was already used.' });
    await audit(c.env, 'mobile_login.redeemed', 'denied', preview.state);
    throw new HTTPException(403, { message: 'Access for this mobile sign-in link is no longer available.' });
  }
  setCookie(c, sessionCookie(c.env), session, { ...cookieOptions(c.env), maxAge: expiresAt - time });
  const accountURL = `${c.env.APP_ORIGIN}${c.env.WORKSPACE_ROUTING === 'shared' ? '/account' : '/'}`;
  return c.json({ ok: true, url: accountURL });
});

auth.get('/login', async c => {
  const provider = z.enum(['google', 'microsoft']).optional().parse(c.req.query('provider'));
  if (provider === 'microsoft') throw new HTTPException(501, { message: 'Microsoft sign-in is coming soon.' });
  if (!loginConfigured(c.env)) throw new HTTPException(503, { message: 'Google sign-in is unavailable.' });
  const invite = c.req.query('invite');
  const config = loginConfig(c.env);
  const state = randomToken(); const verifier = randomToken(); const nonce = randomToken(); const browser = randomToken();
  const returnTo = accountPage.safeParse(c.req.query('returnTo')).data;
  const payload: LoginState = { verifier, nonce, browserHash: await hash(browser), inviteHash: invite ? await hash(invitationToken.parse(invite)) : null, returnTo };
  await c.env.DB.prepare('INSERT INTO oauth_states VALUES(?,?,?,?,?)')
    .bind(await hash(state), loginPurpose, null, await seal(payload, loginPurpose, c.env.TOKEN_ENCRYPTION_KEYS), now() + 600).run();
  setCookie(c, flowCookie(c.env), browser, { ...cookieOptions(c.env), maxAge: 600 });
  const url = new URL(config.authorization);
  url.search = new URLSearchParams({ client_id: config.clientId, redirect_uri: config.redirectUri,
    response_type: 'code', scope: 'openid email profile', state, nonce, code_challenge: await hash(verifier), code_challenge_method: 'S256' }).toString();
  return c.redirect(url.toString());
});

auth.get('/callback/google', async c => {
  const accountURL = `${c.env.APP_ORIGIN}${c.env.WORKSPACE_ROUTING === 'shared' ? '/account' : '/'}`;
  let stage = 'request';
  let returnTo: z.infer<typeof accountPage> | undefined;
  try {
    if (!loginConfigured(c.env)) throw new HTTPException(503, { message: 'Google sign-in is unavailable.' });
    const state = c.req.query('state'); const code = c.req.query('code');
    if (!state || !code) throw new HTTPException(400, { message: 'Sign-in was cancelled or could not be completed.' });
    stage = 'state';
    const stateHash = await hash(state);
    const row = await c.env.DB.prepare('SELECT payload FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>?')
      .bind(stateHash, loginPurpose, now()).first<{ payload: string }>();
    if (!row) throw new HTTPException(400, { message: 'Sign-in expired. Please start again.' });
    stage = 'unseal';
    const stored = await unseal<LoginState>(row.payload, loginPurpose, c.env.TOKEN_ENCRYPTION_KEYS);
    if ('link' in stored) throw new HTTPException(400, { message: 'Start a new Google sign-in to continue.' });
    if (stored.browserHash !== await hash(getCookie(c, flowCookie(c.env)) ?? '')) throw new HTTPException(403, { message: 'Sign-in browser does not match.' });
    returnTo = accountPage.safeParse(stored.returnTo).data;
    stage = 'state';
    // A callback from the wrong browser must leave the original attempt usable.
    // Only one matching callback can consume the state and exchange the code.
    const consumed = await c.env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>? AND payload=? RETURNING state_hash')
      .bind(stateHash, loginPurpose, now(), row.payload).first();
    if (!consumed) throw new HTTPException(400, { message: 'Sign-in expired. Please start again.' });
    deleteCookie(c, flowCookie(c.env), cookieOptions(c.env));
    const config = loginConfig(c.env);
    stage = 'token_exchange';
    const response = await fetch(config.token, { method: 'POST', body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret,
      grant_type: 'authorization_code', code, code_verifier: stored.verifier, redirect_uri: config.redirectUri }), redirect: 'manual', signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new HTTPException(502, { message: 'Sign-in could not be completed. Please start again.' });
    stage = 'token_response';
    const token = z.object({ id_token: z.string().min(1).max(32768) }).parse(JSON.parse(new TextDecoder().decode(await boundedBody(response, 262144))));
    stage = 'verify_identity';
    const identity = await verifyLoginToken(c.env, token.id_token, stored.nonce);
    stage = 'enrol';
    const userId = await enrol(c.env, identity, stored.inviteHash);
    const organisations = await c.env.DB.prepare(`SELECT m.organisation_id,e.enabled AS estate_enabled
      FROM memberships m JOIN organisations o ON o.id=m.organisation_id
      LEFT JOIN estate_settings e ON e.organisation_id=o.id
      WHERE m.user_id=? AND m.status='active' AND o.deleted_at IS NULL`)
      .bind(userId).all<{ organisation_id: string; estate_enabled: number | null }>();
    if (!organisations.results.length) throw new HTTPException(403, { message: 'An active organisation invitation is required.' });
    const linkedOrganisation = returnTo ? accountRecordPage.exec(returnTo)?.[1] : undefined;
    const organisation = linkedOrganisation
      ? organisations.results.find(org => org.organisation_id === linkedOrganisation)
      : organisations.results.length === 1 ? organisations.results[0] : undefined;
    const organisationId = organisation?.organisation_id ?? null;
    stage = 'issue_session';
    const session = randomToken();
    const saved = await c.env.DB.prepare(`INSERT INTO sessions(token_hash,user_id,organisation_id,expires_at,created_at)
      SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM memberships m JOIN organisations o ON o.id=m.organisation_id WHERE m.user_id=? AND m.status='active' AND o.deleted_at IS NULL AND (? IS NULL OR m.organisation_id=?)) RETURNING token_hash`)
      .bind(await hash(session), userId, organisationId, now() + 8 * 3600, now(), userId, organisationId, organisationId).first();
    if (!saved) throw new HTTPException(403, { message: 'Organisation access has been removed.' });
    await audit(c.env, 'login', 'success', { userId, organisationId });
    setCookie(c, sessionCookie(c.env), session, { ...cookieOptions(c.env), maxAge: 8 * 3600 });
    if (returnTo) return c.redirect(`${linkedOrganisation ? `${c.env.APP_ORIGIN}/account` : accountURL}#${returnTo}`);
    return c.redirect(organisation?.estate_enabled === 1 ? accountURL : c.env.APP_ORIGIN);
  } catch (error) {
    // Stage metadata makes production failures diagnosable without logging codes,
    // identity claims, encrypted state, secrets or provider response bodies.
    console.error(JSON.stringify({ event: 'auth_callback_failed', stage, category: error instanceof Error ? error.name : 'Unknown' }));
    if (c.req.header('accept')?.includes('text/html')) {
      const target = new URL(returnTo && accountRecordPage.test(returnTo) ? '/account' : accountURL, c.env.APP_ORIGIN);
      const status = error instanceof HTTPException ? error.status : 500;
      const reason = stage === 'state' && status === 400 ? 'expired'
        : stage === 'request' && status === 400 ? 'cancelled'
        : stage === 'enrol' && (status === 403 || status === 409) ? 'invitation'
        : 'retry';
      target.searchParams.set('signIn', reason);
      if (returnTo) target.hash = returnTo;
      return c.redirect(target.toString(), 303);
    }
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
auth.all('*', c => c.notFound());
