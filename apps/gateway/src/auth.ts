import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { readDirectory, transientDirectoryFailure } from './crm-directory-retry.js';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import type { Context, MiddlewareHandler } from 'hono';
import type { AppBindings, Env, Principal } from './types.js';
import { boundedBody, boundedJson, hash, now, randomToken, seal, unbase64url, unseal, requireSameOrigin } from './security.js';
import { audit, privateWorkspace } from './db.js';
import { loginConfig, loginConfigured, verifyLoginToken, type LoginIdentity } from './oidc.js';
import { ServerTiming } from './server-timing.js';
import { loginRateLimited } from './login-rate-limit.js';
import { issueNativeSession, nativeLoginEnabled, nativeOrganisationEnabled } from './native-sessions.js';
import {
  appleLinkGoogleCookie, appleLinkGooglePurpose, completeAppleLinkGoogle, nativeApple,
  type AppleLinkGoogleState,
} from './native-apple.js';
import { nativeAppleInvitation } from './native-apple-invitation.js';
import {
  accountFreshGoogleCookie, accountFreshGooglePurpose, completeAccountFreshGoogle,
  nativeAccountAuth, type AccountFreshGoogleState,
} from './native-account.js';
import {
  consumeWebsiteEditorContinuation, issueWebsiteEditorCode, resolveWebsiteEditorOrganisation,
  websiteEditorAuthorization, websiteEditorErrorUrl, type WebsiteEditorRequest,
} from './website-editor-auth.js';

export const cookieOptions = (env: Env) => ({ httpOnly: true, secure: env.ENVIRONMENT !== 'local', sameSite: 'Lax' as const, path: '/' });
export const sessionCookie = (env: Env) => env.ENVIRONMENT === 'local' ? 'office_session' : '__Host-office_session';
const oidcReturnPurpose = 'oidc:return';
const oidcReturnCookie = (env: Env) => `${env.ENVIRONMENT === 'local' ? '' : '__Host-'}office_oidc_return`;
/** Remembers a validated /oidc/authorize query across sign-in, so the browser returns to the requesting app. */
export async function setOidcReturn(c: Context<AppBindings>, query: string): Promise<void> {
  setCookie(c, oidcReturnCookie(c.env), await seal({ query }, oidcReturnPurpose, c.env.TOKEN_ENCRYPTION_KEYS),
    { ...cookieOptions(c.env), maxAge: 600 });
}
export async function takeOidcReturn(c: Context<AppBindings>): Promise<string | undefined> {
  const value = getCookie(c, oidcReturnCookie(c.env));
  if (!value) return undefined;
  deleteCookie(c, oidcReturnCookie(c.env), cookieOptions(c.env));
  try { return (await unseal<{ query: string }>(value, oidcReturnPurpose, c.env.TOKEN_ENCRYPTION_KEYS)).query; } catch { return undefined; }
}
const flowCookie = (env: Env) => `${env.ENVIRONMENT === 'local' ? '' : '__Host-'}office_login_google`;
const nativeFlowCookie = (env: Env) => `${env.ENVIRONMENT === 'local' ? '' : '__Host-'}office_login_google_native`;
const loginPurpose = 'login:google';
const nativeLoginPurpose = 'login:native:google';
const nativeExchangePurpose = 'login:native:exchange';
const invitationToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const nativeStateToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const pkceVerifier = z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/);
const accountIdentifier = '[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}';
const accountRecordPage = new RegExp(`^(?:(?:properties|catalogue|legacy-properties)/(${accountIdentifier})/${accountIdentifier}(?:/(?:overview|work|documents|marketing|activity|details|assets|campaign|history)|/marketing/(?:sources|facts|campaign|video)|/instructions/${accountIdentifier}(?:/(?:overview|work|documents|marketing|activity|details|assets|campaign|history))?)?|people/(${accountIdentifier})/${accountIdentifier})$`, 'u');
const accountConversationPage = /^work\/conversation\/([A-Za-z0-9_-]{1,400})\/([A-Za-z0-9_-]{1,800})$/u;

function conversationHandoff(value: string): { organisationId: string; sessionId: string } | undefined {
  const match = accountConversationPage.exec(value);
  if (!match) return undefined;
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const organisationId = decoder.decode(unbase64url(match[1]!));
    const sessionId = decoder.decode(unbase64url(match[2]!));
    if (!organisationId || organisationId.length > 100 || !sessionId || sessionId.length > 200) return undefined;
    return { organisationId, sessionId };
  } catch { return undefined; }
}

const accountPage = z.union([
  z.enum([
    'today', 'properties/new', 'work', 'work/files', 'scheduled', 'email', 'settings', 'properties', 'people', 'agency-brand',
    'files', 'chats', 'connections', 'catalogue', 'legacy-properties',
  ]),
  z.string().regex(accountRecordPage),
  z.string().regex(accountConversationPage).refine(value => conversationHandoff(value) !== undefined),
]);
interface LoginState {
  verifier: string; nonce: string; browserHash: string; inviteHash: string | null;
  returnTo?: z.infer<typeof accountPage>;
  websiteEditor?: WebsiteEditorRequest;
}
interface NativeLoginState {
  verifier: string; nonce: string; browserHash: string; inviteHash: string | null;
  nativeState: string; appChallenge: string;
}
interface NativeExchangeState { userId: string; appChallenge: string; }

async function prewarmWorkspace(env: Env, principal: Principal): Promise<void> {
  if (!principal.organisationId || env.SETUP_ONLY === 'true') return;
  try {
    const workspace = await privateWorkspace(env, principal);
    const stub = env.WORKSPACES.getByName(workspace.id);
    await stub.initialise(workspace.id);
    // Only await the durable enqueue. Container startup runs in its alarm,
    // independently of the sign-in response and its background-task lifetime.
    await stub.prewarm(principal.sessionHash);
  } catch (error) {
    console.warn(JSON.stringify({ event: 'workspace_prewarm_enqueue_failed', category: error instanceof Error ? error.name : 'Unknown' }));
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
    FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=? AND s.expires_at>? AND s.token_kind='browser'`)
    .bind(sessionHash, now()).first<Omit<Principal, 'sessionHash'>>();
  return row ? { ...row, sessionHash } : null;
}
export const authenticated: MiddlewareHandler<AppBindings> = async (c, next) => {
  const path = c.req.path;
  // Compute CRM membership for every CRM route so a future route outside the
  // historical prefixes cannot silently skip (or break) the actor() check.
  const checkCrmMembership = path.startsWith('/api/crm/') || path.startsWith('/api/document-previews');
  const readSession = () => readPrincipal(c.env, getCookie(c, sessionCookie(c.env)), checkCrmMembership);
  const operationTiming = path.startsWith('/api/crm/operations/') ? new ServerTiming() : undefined;
  let directoryAttempts = 0;
  const readCrmSession = () => readDirectory(readSession, () => { directoryAttempts += 1; });
  const principal = path.startsWith('/api/crm/') ? await (operationTiming
    ? operationTiming.measure('crm_auth', readCrmSession)
    : readCrmSession()).catch((error: unknown) => {
    if (transientDirectoryFailure(error)) throw new HTTPException(503, { message: 'The account directory is temporarily unavailable.' });
    throw error;
  }) : await readSession();
  if (!principal) throw new HTTPException(401, { message: 'Sign in to continue' });
  c.set('principal', principal);
  if (operationTiming) {
    operationTiming.describe('crm_auth_attempts', String(directoryAttempts));
    c.set('serverTiming', operationTiming);
  }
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

// Invitations grant membership; sign-ins require the verified provider subject.
async function enrol(env: Env, identity: LoginIdentity, inviteHash: string | null): Promise<string> {
  const known = await env.DB.prepare('SELECT user_id FROM login_identities WHERE provider=? AND issuer=? AND subject=?')
    .bind(identity.provider, identity.issuer, identity.subject).first<{ user_id: string }>();
  if (!inviteHash) {
    if (!known) throw new HTTPException(403, { message: 'Open your private invitation to join this workspace, or use the account you joined with.' });
    return known.user_id;
  }
  const validInvite = `SELECT i.id FROM invitations i JOIN organisations o ON o.id=i.organisation_id
    WHERE i.token_hash=? AND i.email=? AND i.redeemed_at IS NULL AND i.expires_at>? AND o.deleted_at IS NULL
      AND ((i.role='owner' AND i.created_by='deployment-bootstrap') OR EXISTS (
        SELECT 1 FROM memberships issuer WHERE issuer.organisation_id=i.organisation_id
          AND issuer.user_id=i.created_by AND issuer.status='active'
          AND (issuer.role='owner' OR (issuer.role='admin' AND i.role='member'))
      ))`;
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
      ON CONFLICT(organisation_id,user_id) DO UPDATE SET status='active',
        role=CASE WHEN memberships.role='owner' THEN 'owner' ELSE excluded.role END,
        access_generation=memberships.access_generation+1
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

export { loginRateLimited } from './login-rate-limit.js';

export const auth = new Hono<AppBindings>();
auth.route('/native/apple', nativeApple);
auth.route('/native/apple', nativeAppleInvitation);
auth.route('/native/account', nativeAccountAuth);
auth.get('/native/google', async c => {
  if (!loginConfigured(c.env) || !nativeLoginEnabled(c.env)) {
    throw new HTTPException(503, { message: 'Native sign-in is unavailable.' });
  }
  if (new URL(c.env.APP_ORIGIN).protocol !== 'https:') {
    throw new HTTPException(503, { message: 'Native sign-in requires a secure application origin.' });
  }
  const nativeState = nativeStateToken.parse(c.req.query('state'));
  const appChallenge = nativeStateToken.parse(c.req.query('code_challenge'));
  const invite = c.req.query('invite');
  const clientKey = c.req.header('cf-connecting-ip');
  if (clientKey && loginRateLimited(`native-login:${clientKey}`)) {
    throw new HTTPException(429, { message: 'Too many sign-in attempts. Try again shortly.' });
  }
  const config = loginConfig(c.env);
  const providerState = randomToken();
  const verifier = randomToken();
  const nonce = randomToken();
  const browser = randomToken();
  const payload: NativeLoginState = { verifier, nonce, browserHash: await hash(browser),
    inviteHash: invite ? await hash(invitationToken.parse(invite)) : null, nativeState, appChallenge };
  await c.env.DB.prepare('INSERT INTO oauth_states(state_hash,purpose,session_hash,payload,expires_at) VALUES(?,?,?,?,?)')
    .bind(await hash(providerState), nativeLoginPurpose, null,
      await seal(payload, nativeLoginPurpose, c.env.TOKEN_ENCRYPTION_KEYS), now() + 600).run();
  setCookie(c, nativeFlowCookie(c.env), browser, { ...cookieOptions(c.env), maxAge: 600 });
  const url = new URL(config.authorization);
  url.search = new URLSearchParams({ client_id: config.clientId, redirect_uri: config.redirectUri,
    response_type: 'code', scope: 'openid email profile', state: providerState, nonce,
    code_challenge: await hash(verifier), code_challenge_method: 'S256' }).toString();
  return c.redirect(url.toString());
});

auth.get('/login', async c => {
  // Cloudflare always sets this in production; without it (local/tests) there
  // is no trustworthy client key to throttle on.
  const clientKey = c.req.header('cf-connecting-ip');
  if (clientKey && loginRateLimited(`login:${clientKey}`)) throw new HTTPException(429, { message: 'Too many sign-in attempts. Try again shortly.' });
  const provider = z.enum(['google', 'microsoft']).optional().parse(c.req.query('provider'));
  if (provider === 'microsoft') throw new HTTPException(501, { message: 'Microsoft sign-in is coming soon.' });
  if (!loginConfigured(c.env)) throw new HTTPException(503, { message: 'Google sign-in is unavailable.' });
  const invite = c.req.query('invite');
  const config = loginConfig(c.env);
  const state = randomToken(); const verifier = randomToken(); const nonce = randomToken(); const browser = randomToken();
  const returnTo = accountPage.safeParse(c.req.query('returnTo')).data;
  const editorContinuation = c.req.query('editorContinuation');
  const websiteEditor = editorContinuation
    ? await consumeWebsiteEditorContinuation(c.env, editorContinuation)
    : undefined;
  const payload: LoginState = { verifier, nonce, browserHash: await hash(browser),
    inviteHash: invite ? await hash(invitationToken.parse(invite)) : null, returnTo, websiteEditor };
  await c.env.DB.prepare('INSERT INTO oauth_states(state_hash,purpose,session_hash,payload,expires_at) VALUES(?,?,?,?,?)')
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
  let websiteEditor: WebsiteEditorRequest | undefined;
  let nativeState: NativeLoginState | undefined;
  let nativeBrowserBound = false;
  let appleLinkState: AppleLinkGoogleState | undefined;
  let appleLinkBrowserBound = false;
  let accountFreshState: AccountFreshGoogleState | undefined;
  let accountFreshBrowserBound = false;
  try {
    if (!loginConfigured(c.env)) throw new HTTPException(503, { message: 'Google sign-in is unavailable.' });
    const state = c.req.query('state');
    if (!state) throw new HTTPException(400, { message: 'Sign-in was cancelled or could not be completed.' });
    stage = 'state';
    const stateHash = await hash(state);
    const row = await c.env.DB.prepare(`SELECT purpose,payload FROM oauth_states
      WHERE state_hash=? AND purpose IN (?,?,?,?) AND expires_at>?`)
      .bind(stateHash, loginPurpose, nativeLoginPurpose, appleLinkGooglePurpose, accountFreshGooglePurpose, now())
      .first<{ purpose: string; payload: string }>();
    if (!row) throw new HTTPException(400, { message: 'Sign-in expired. Please start again.' });
    stage = 'unseal';
    const stored = row.purpose === nativeLoginPurpose
      ? await unseal<NativeLoginState>(row.payload, nativeLoginPurpose, c.env.TOKEN_ENCRYPTION_KEYS)
      : row.purpose === appleLinkGooglePurpose
        ? await unseal<AppleLinkGoogleState>(row.payload, appleLinkGooglePurpose, c.env.TOKEN_ENCRYPTION_KEYS)
        : row.purpose === accountFreshGooglePurpose
          ? await unseal<AccountFreshGoogleState>(row.payload, accountFreshGooglePurpose, c.env.TOKEN_ENCRYPTION_KEYS)
        : await unseal<LoginState>(row.payload, loginPurpose, c.env.TOKEN_ENCRYPTION_KEYS);
    if ('link' in stored) throw new HTTPException(400, { message: 'Start a new Google sign-in to continue.' });
    if (row.purpose === accountFreshGooglePurpose) {
      accountFreshState = stored as AccountFreshGoogleState;
      if (accountFreshState.browserHash !== await hash(getCookie(c, accountFreshGoogleCookie(c.env)) ?? '')) {
        throw new HTTPException(403, { message: 'Sign-in browser does not match.' });
      }
      accountFreshBrowserBound = true;
      if (!nativeLoginEnabled(c.env)) throw new HTTPException(503, { message: 'Account reauthentication is unavailable.' });
    } else if (row.purpose === appleLinkGooglePurpose) {
      appleLinkState = stored as AppleLinkGoogleState;
      if (appleLinkState.browserHash !== await hash(getCookie(c, appleLinkGoogleCookie(c.env)) ?? '')) {
        throw new HTTPException(403, { message: 'Sign-in browser does not match.' });
      }
      appleLinkBrowserBound = true;
      if (!nativeLoginEnabled(c.env)) throw new HTTPException(503, { message: 'Apple account linking is unavailable.' });
    } else if (row.purpose === nativeLoginPurpose) {
      nativeState = stored as NativeLoginState;
      if (nativeState.browserHash !== await hash(getCookie(c, nativeFlowCookie(c.env)) ?? '')) {
        throw new HTTPException(403, { message: 'Sign-in browser does not match.' });
      }
      nativeBrowserBound = true;
      if (!nativeLoginEnabled(c.env)) throw new HTTPException(503, { message: 'Native sign-in is unavailable.' });
    } else {
      const webState = stored as LoginState;
      if (webState.browserHash !== await hash(getCookie(c, flowCookie(c.env)) ?? '')) {
        throw new HTTPException(403, { message: 'Sign-in browser does not match.' });
      }
      returnTo = accountPage.safeParse(webState.returnTo).data;
      websiteEditor = webState.websiteEditor;
    }
    const code = c.req.query('code');
    if (!code) { stage = 'request'; throw new HTTPException(400, { message: 'Sign-in was cancelled or could not be completed.' }); }
    stage = 'state';
    // A callback from the wrong browser must leave the original attempt usable.
    // Only one matching callback can consume the state and exchange the code.
    const consumed = await c.env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>? AND payload=? RETURNING state_hash')
      .bind(stateHash, row.purpose, now(), row.payload).first();
    if (!consumed) throw new HTTPException(400, { message: 'Sign-in expired. Please start again.' });
    const completedCookie = row.purpose === nativeLoginPurpose ? nativeFlowCookie(c.env)
      : row.purpose === appleLinkGooglePurpose ? appleLinkGoogleCookie(c.env)
        : row.purpose === accountFreshGooglePurpose ? accountFreshGoogleCookie(c.env) : flowCookie(c.env);
    deleteCookie(c, completedCookie, cookieOptions(c.env));
    const config = loginConfig(c.env);
    stage = 'token_exchange';
    const response = await fetch(config.token, { method: 'POST', body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret,
      grant_type: 'authorization_code', code, code_verifier: stored.verifier, redirect_uri: config.redirectUri }), redirect: 'manual', signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new HTTPException(502, { message: 'Sign-in could not be completed. Please start again.' });
    stage = 'token_response';
    const token = z.object({ id_token: z.string().min(1).max(32768) }).parse(JSON.parse(new TextDecoder().decode(await boundedBody(response, 262144))));
    stage = 'verify_identity';
    const identity = await verifyLoginToken(c.env, token.id_token, stored.nonce);
    if (accountFreshState) {
      stage = 'fresh_identity';
      const fresh = await completeAccountFreshGoogle(c.env, accountFreshState, identity);
      const callback = new URL('/ios/auth/callback', c.env.APP_ORIGIN);
      callback.search = new URLSearchParams(fresh).toString();
      return c.redirect(callback.toString(), 303);
    }
    if (appleLinkState) {
      stage = 'link_identity';
      const link = await completeAppleLinkGoogle(c.env, appleLinkState, identity);
      const callback = new URL('/ios/auth/callback', c.env.APP_ORIGIN);
      callback.search = new URLSearchParams(link).toString();
      return c.redirect(callback.toString(), 303);
    }
    stage = 'enrol';
    const loginState = stored as LoginState | NativeLoginState;
    if (nativeState?.inviteHash) {
      const invited = await c.env.DB.prepare('SELECT organisation_id FROM invitations WHERE token_hash=? AND email=?')
        .bind(nativeState.inviteHash, identity.email).first<{ organisation_id: string }>();
      if (invited && !nativeOrganisationEnabled(c.env, invited.organisation_id)) {
        throw new HTTPException(403, { message: 'This organisation is not enabled for the native app.' });
      }
    }
    const userId = await enrol(c.env, identity, loginState.inviteHash);
    if (nativeState) {
      const memberships = await c.env.DB.prepare(`SELECT m.organisation_id FROM memberships m
        JOIN organisations o ON o.id=m.organisation_id
        WHERE m.user_id=? AND m.status='active' AND o.deleted_at IS NULL`)
        .bind(userId).all<{ organisation_id: string }>();
      if (!memberships.results.some(row => nativeOrganisationEnabled(c.env, row.organisation_id))) {
        throw new HTTPException(403, { message: 'This account is not enabled for the native app.' });
      }
      const exchangeCode = randomToken();
      const exchange: NativeExchangeState = { userId, appChallenge: nativeState.appChallenge };
      await c.env.DB.prepare('INSERT INTO oauth_states(state_hash,purpose,session_hash,payload,expires_at) VALUES(?,?,?,?,?)')
        .bind(await hash(exchangeCode), nativeExchangePurpose, null,
          await seal(exchange, nativeExchangePurpose, c.env.TOKEN_ENCRYPTION_KEYS), now() + 60).run();
      const callback = new URL('/ios/auth/callback', c.env.APP_ORIGIN);
      callback.search = new URLSearchParams({ state: nativeState.nativeState, code: exchangeCode }).toString();
      return c.redirect(callback.toString(), 303);
    }
    const organisations = await c.env.DB.prepare(`SELECT m.organisation_id,e.enabled AS estate_enabled
      FROM memberships m JOIN organisations o ON o.id=m.organisation_id
      LEFT JOIN estate_settings e ON e.organisation_id=o.id
      WHERE m.user_id=? AND m.status='active' AND o.deleted_at IS NULL`)
      .bind(userId).all<{ organisation_id: string; estate_enabled: number | null }>();
    if (!organisations.results.length) throw new HTTPException(403, { message: 'An active organisation invitation is required.' });
    const linkedRecord = returnTo ? accountRecordPage.exec(returnTo) : null;
    const linkedOrganisation = linkedRecord?.[1] ?? linkedRecord?.[2]
      ?? (returnTo ? conversationHandoff(returnTo)?.organisationId : undefined);
    const organisation = linkedOrganisation
      ? organisations.results.find(org => org.organisation_id === linkedOrganisation)
      : organisations.results.length === 1 ? organisations.results[0] : undefined;
    const editorOrganisation = websiteEditor ? await resolveWebsiteEditorOrganisation(c.env, userId) : null;
    const organisationId = websiteEditor ? editorOrganisation!.organisationId : organisation?.organisation_id ?? null;
    stage = 'issue_session';
    const session = randomToken();
    const sessionHash = await hash(session);
    const saved = await c.env.DB.prepare(`INSERT INTO sessions(token_hash,user_id,organisation_id,expires_at,created_at,token_kind)
      SELECT ?,?,?,?,?, 'browser' WHERE EXISTS(SELECT 1 FROM memberships m JOIN organisations o ON o.id=m.organisation_id WHERE m.user_id=? AND m.status='active' AND o.deleted_at IS NULL AND (? IS NULL OR m.organisation_id=?)) RETURNING token_hash`)
      .bind(sessionHash, userId, organisationId, now() + 8 * 3600, now(), userId, organisationId, organisationId).first();
    if (!saved) throw new HTTPException(403, { message: 'Organisation access has been removed.' });
    await audit(c.env, 'login', 'success', { userId, organisationId });
    setCookie(c, sessionCookie(c.env), session, { ...cookieOptions(c.env), maxAge: 8 * 3600 });
    await prewarmWorkspace(c.env, { userId, organisationId, sessionHash, email: identity.email, name: identity.name });
    if (websiteEditor) {
      if (editorOrganisation?.error) return c.redirect(websiteEditorErrorUrl(c.env, websiteEditor, editorOrganisation.error), 303);
      return c.redirect(await issueWebsiteEditorCode(c.env, websiteEditor,
        { userId, organisationId, sessionHash, email: identity.email, name: identity.name }), 303);
    }
    const oidcReturn = await takeOidcReturn(c);
    if (oidcReturn) return c.redirect(`${c.env.APP_ORIGIN}/oidc/authorize?${oidcReturn}`, 303);
    if (returnTo) return c.redirect(`${linkedOrganisation ? `${c.env.APP_ORIGIN}/account` : accountURL}#${returnTo}`);
    return c.redirect(organisation?.estate_enabled === 1 ? accountURL : c.env.APP_ORIGIN);
  } catch (error) {
    // Stage metadata makes production failures diagnosable without logging codes,
    // identity claims, encrypted state, secrets or provider response bodies.
    console.error(JSON.stringify({ event: 'auth_callback_failed', stage, category: error instanceof Error ? error.name : 'Unknown' }));
    if (accountFreshState && accountFreshBrowserBound) {
      deleteCookie(c, accountFreshGoogleCookie(c.env), cookieOptions(c.env));
      const callback = new URL('/ios/auth/callback', c.env.APP_ORIGIN);
      callback.search = new URLSearchParams({ state: accountFreshState.nativeState, error: 'sign_in_failed' }).toString();
      return c.redirect(callback.toString(), 303);
    }
    if (appleLinkState && appleLinkBrowserBound) {
      deleteCookie(c, appleLinkGoogleCookie(c.env), cookieOptions(c.env));
      const callback = new URL('/ios/auth/callback', c.env.APP_ORIGIN);
      callback.search = new URLSearchParams({ state: appleLinkState.nativeState, error: 'sign_in_failed' }).toString();
      return c.redirect(callback.toString(), 303);
    }
    if (nativeState && nativeBrowserBound) {
      deleteCookie(c, nativeFlowCookie(c.env), cookieOptions(c.env));
      const callback = new URL('/ios/auth/callback', c.env.APP_ORIGIN);
      callback.search = new URLSearchParams({ state: nativeState.nativeState, error: 'sign_in_failed' }).toString();
      return c.redirect(callback.toString(), 303);
    }
    if (websiteEditor) return c.redirect(websiteEditorErrorUrl(c.env, websiteEditor, 'sign_in_failed'), 303);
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

auth.post('/native/token', async c => {
  if (!loginConfigured(c.env) || !nativeLoginEnabled(c.env)) {
    throw new HTTPException(503, { message: 'Native sign-in is unavailable.' });
  }
  const input = z.object({ code: nativeStateToken, codeVerifier: pkceVerifier })
    .strict().parse(await boundedJson(c.req.raw, 4096));
  const codeHash = await hash(input.code);
  const row = await c.env.DB.prepare('SELECT payload FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>?')
    .bind(codeHash, nativeExchangePurpose, now()).first<{ payload: string }>();
  if (!row) throw new HTTPException(400, { message: 'The native sign-in exchange expired. Start again.' });
  const exchange = await unseal<NativeExchangeState>(row.payload, nativeExchangePurpose, c.env.TOKEN_ENCRYPTION_KEYS);
  if (exchange.appChallenge !== await hash(input.codeVerifier)) {
    throw new HTTPException(403, { message: 'The native sign-in exchange could not be verified.' });
  }
  const consumed = await c.env.DB.prepare(`DELETE FROM oauth_states
    WHERE state_hash=? AND purpose=? AND expires_at>? AND payload=? RETURNING state_hash`)
    .bind(codeHash, nativeExchangePurpose, now(), row.payload).first();
  if (!consumed) throw new HTTPException(400, { message: 'The native sign-in exchange expired. Start again.' });
  const credentials = await issueNativeSession(c.env, exchange.userId);
  const selected = await c.env.DB.prepare(`SELECT organisation_id FROM sessions
    WHERE token_kind='ios' AND user_id=? AND device_id=?`).bind(exchange.userId, credentials.deviceId)
    .first<{ organisation_id: string | null }>();
  try {
    await audit(c.env, 'login', 'success', { userId: exchange.userId, organisationId: selected?.organisation_id ?? null });
  } catch (error) {
    await c.env.DB.prepare(`DELETE FROM sessions WHERE token_kind='ios' AND user_id=? AND device_id=?`)
      .bind(exchange.userId, credentials.deviceId).run();
    throw error;
  }
  return c.json(credentials);
});
auth.post('/logout', authenticated, async c => {
  const p = c.get('principal');
  await c.env.DB.prepare('DELETE FROM sessions WHERE token_hash=?').bind(p.sessionHash).run();
  deleteCookie(c, sessionCookie(c.env), cookieOptions(c.env));
  const spaces = await c.env.DB.prepare('SELECT id FROM workspaces WHERE user_id=? AND deleted_at IS NULL').bind(p.userId).all<{ id: string }>();
  await Promise.all(spaces.results.map(s => c.env.WORKSPACES.getByName(s.id).revokeBrowserSessions()));
  return c.json({ ok: true, url: c.env.APP_ORIGIN });
});
auth.route('/website-editor', websiteEditorAuthorization);
auth.all('*', c => c.notFound());
