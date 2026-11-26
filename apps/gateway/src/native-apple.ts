import { Hono } from 'hono';
import { setCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import type { MiddlewareHandler } from 'hono';
import { createRemoteJWKSet, importPKCS8, jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';
import { audit } from './db.js';
import { loginRateLimited } from './login-rate-limit.js';
import { loginConfig, loginConfigured, type LoginIdentity } from './oidc.js';
import {
  issueNativeSession, nativeLoginEnabled, nativeOrganisationEnabled, readNativePrincipal,
} from './native-sessions.js';
import { boundedBody, boundedJson, hash, now, randomToken, seal, unseal } from './security.js';
import type { AppBindings, Env } from './types.js';

const appleIssuer = 'https://appleid.apple.com';
const appleKeys = `${appleIssuer}/auth/keys`;
const appleTokens = `${appleIssuer}/auth/token`;
const appleAttemptPurpose = 'login:native:apple';
const appleLinkStartPurpose = 'link:native:apple:start';
export const appleLinkGooglePurpose = 'link:native:apple:google';
const appleLinkGrantPurpose = 'link:native:apple:grant';
const appleLinkAttemptPurpose = 'link:native:apple:attempt';
const appleLinkConfirmationPurpose = 'link:native:apple:confirmation';
const appleAttemptLifetime = 10 * 60;
const linkGrantLifetime = 5 * 60;
const appleTokenMaximumBytes = 32 * 1024;
const appleResponseMaximumBytes = 256 * 1024;
const token43 = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const appleCode = z.string().min(1).max(4096);
const identityToken = z.string().min(1).max(appleTokenMaximumBytes);
const appleIdentifier = z.string().min(3).max(255).regex(/^[A-Za-z0-9][A-Za-z0-9.-]+$/u);
const appleSigningIdentifier = z.string().regex(/^[A-Z0-9]{10}$/u);
const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/iu;
const appPkceVerifier = z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/u);

let appleResolver: ReturnType<typeof createRemoteJWKSet> | undefined;

export interface AppleConfiguration {
  clientId: string;
  teamId: string;
  keyId: string;
  privateKey: string;
}

interface AppleAttempt {
  nonce: string;
  clientId: string;
}

export interface AppleIdentity {
  issuer: typeof appleIssuer;
  subject: string;
}

interface DeviceBinding {
  userId: string;
  deviceId: string;
  sessionHash: string;
}

interface AppleLinkStart extends DeviceBinding {
  nativeState: string;
  appChallenge: string;
}

export interface AppleLinkGoogleState extends AppleLinkStart {
  verifier: string;
  nonce: string;
  browserHash: string;
}

interface AppleLinkGrant extends DeviceBinding { appChallenge: string; }
interface AppleLinkAttempt extends DeviceBinding { nonce: string; clientId: string; }
interface AppleLinkConfirmation extends DeviceBinding, AppleIdentity { credential: string; }

export const appleLinkGoogleCookie = (env: Env) =>
  `${env.ENVIRONMENT === 'local' ? '' : '__Host-'}office_link_google_apple`;

const linkAuthenticated: MiddlewareHandler<AppBindings> = async (c, next) => {
  if (c.req.header('cookie') !== undefined) throw new HTTPException(400, { message: 'Browser cookies are not accepted.' });
  const access = bearer.exec(c.req.header('authorization') ?? '')?.[1];
  const principal = access ? await readNativePrincipal(c.env, access) : null;
  if (!principal) throw new HTTPException(401, { message: 'Sign in to continue.' });
  c.set('nativePrincipal', principal);
  c.set('principal', principal);
  await next();
};

async function deviceBindingActive(env: Env, binding: DeviceBinding): Promise<boolean> {
  const time = now();
  const session = await env.DB.prepare(`SELECT token_hash FROM sessions
    WHERE token_kind='ios' AND token_hash=? AND user_id=? AND device_id=? AND expires_at>? AND absolute_expires_at>?`)
    .bind(binding.sessionHash, binding.userId, binding.deviceId, time, time).first();
  if (!session) return false;
  const memberships = await env.DB.prepare(`SELECT m.organisation_id FROM memberships m
    JOIN organisations o ON o.id=m.organisation_id
    WHERE m.user_id=? AND m.status='active' AND o.deleted_at IS NULL`)
    .bind(binding.userId).all<{ organisation_id: string }>();
  return memberships.results.some(row => nativeOrganisationEnabled(env, row.organisation_id));
}

async function requireUnusedAppleSlot(env: Env, userId: string, identity?: AppleIdentity): Promise<void> {
  const rows = await env.DB.prepare(`SELECT issuer,subject,user_id FROM login_identities
    WHERE provider='apple' AND (user_id=? OR (issuer=? AND subject=?)) LIMIT 2`)
    .bind(userId, identity?.issuer ?? '', identity?.subject ?? '').all<{ issuer: string; subject: string; user_id: string }>();
  if (rows.results.length) throw new HTTPException(409, { message: 'An Apple identity is already linked.' });
}

export function appleConfiguration(env: Env): AppleConfiguration | null {
  const parsed = z.object({
    clientId: appleIdentifier,
    teamId: appleSigningIdentifier,
    keyId: appleSigningIdentifier,
    privateKey: z.string().min(100).max(16384).refine(value =>
      value.startsWith('-----BEGIN PRIVATE KEY-----') && value.trimEnd().endsWith('-----END PRIVATE KEY-----')),
  }).safeParse({
    clientId: env.APPLE_LOGIN_CLIENT_ID,
    teamId: env.APPLE_LOGIN_TEAM_ID,
    keyId: env.APPLE_LOGIN_KEY_ID,
    privateKey: env.APPLE_LOGIN_PRIVATE_KEY,
  });
  return parsed.success ? parsed.data : null;
}

export async function verifyAppleIdentity(token: string, clientId: string, nonce: string): Promise<AppleIdentity> {
  try {
    appleResolver ??= createRemoteJWKSet(new URL(appleKeys), { timeoutDuration: 10000 });
    const { payload } = await jwtVerify(token, appleResolver, {
      issuer: appleIssuer,
      audience: clientId,
      algorithms: ['RS256'],
      requiredClaims: ['iss', 'sub', 'aud', 'exp', 'iat', 'nonce'],
      clockTolerance: 5,
      maxTokenAge: '10 minutes',
    });
    if (payload.iss !== appleIssuer || payload.aud !== clientId || payload.nonce !== nonce) throw new Error('Apple claims mismatch');
    return { issuer: appleIssuer, subject: z.string().min(1).max(255).parse(payload.sub) };
  } catch {
    throw new HTTPException(403, { message: 'The Apple sign-in identity could not be verified. Start again.' });
  }
}

async function appleClientSecret(config: AppleConfiguration): Promise<string> {
  const time = now();
  const key = await importPKCS8(config.privateKey, 'ES256');
  return new SignJWT({})
    .setProtectedHeader({ alg: 'ES256', kid: config.keyId })
    .setIssuer(config.teamId)
    .setSubject(config.clientId)
    .setAudience(appleIssuer)
    .setIssuedAt(time)
    .setExpirationTime(time + 5 * 60)
    .sign(key);
}

export async function validateAppleCode(config: AppleConfiguration, code: string): Promise<{ idToken: string; refreshToken: string }> {
  const response = await fetch(appleTokens, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: await appleClientSecret(config),
      code,
      grant_type: 'authorization_code',
    }),
    redirect: 'manual',
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new HTTPException(502, { message: 'Apple sign-in could not be completed. Start again.' });
  try {
    const body = JSON.parse(new TextDecoder().decode(await boundedBody(response, appleResponseMaximumBytes))) as unknown;
    const parsed = z.object({
      id_token: identityToken,
      refresh_token: z.string().min(1).max(16384),
      token_type: z.string().toLowerCase().pipe(z.literal('bearer')),
    }).loose().parse(body);
    return { idToken: parsed.id_token, refreshToken: parsed.refresh_token };
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    throw new HTTPException(502, { message: 'Apple sign-in returned an invalid response. Start again.' });
  }
}

async function eligibleLinkedUser(env: Env, identity: AppleIdentity): Promise<string> {
  const linked = await env.DB.prepare(`SELECT user_id FROM login_identities
    WHERE provider='apple' AND issuer=? AND subject=?`)
    .bind(identity.issuer, identity.subject).first<{ user_id: string }>();
  if (!linked) throw new HTTPException(403, { message: 'This Apple identity is not linked to an account.' });
  const memberships = await env.DB.prepare(`SELECT m.organisation_id FROM memberships m
    JOIN organisations o ON o.id=m.organisation_id
    WHERE m.user_id=? AND m.status='active' AND o.deleted_at IS NULL`)
    .bind(linked.user_id).all<{ organisation_id: string }>();
  if (!memberships.results.some(row => nativeOrganisationEnabled(env, row.organisation_id))) {
    throw new HTTPException(403, { message: 'This account is not enabled for the native app.' });
  }
  return linked.user_id;
}

export async function completeAppleLinkGoogle(
  env: Env,
  state: AppleLinkGoogleState,
  identity: LoginIdentity,
): Promise<{ code: string; state: string }> {
  if (!await deviceBindingActive(env, state)) throw new HTTPException(401, { message: 'Sign in to continue.' });
  const attached = await env.DB.prepare(`SELECT user_id FROM login_identities
    WHERE provider='google' AND issuer=? AND subject=? AND user_id=?`)
    .bind(identity.issuer, identity.subject, state.userId).first();
  if (!attached) throw new HTTPException(403, { message: 'Reauthenticate with the Google account attached to this user.' });
  await requireUnusedAppleSlot(env, state.userId);
  const code = randomToken();
  const grant: AppleLinkGrant = {
    userId: state.userId,
    deviceId: state.deviceId,
    sessionHash: state.sessionHash,
    appChallenge: state.appChallenge,
  };
  await env.DB.prepare('INSERT INTO oauth_states(state_hash,purpose,session_hash,payload,expires_at) VALUES(?,?,?,?,?)')
    .bind(await hash(code), appleLinkGrantPurpose, state.sessionHash,
      await seal(grant, appleLinkGrantPurpose, env.TOKEN_ENCRYPTION_KEYS), now() + linkGrantLifetime).run();
  return { code, state: state.nativeState };
}

async function issueAuditedSession(env: Env, userId: string) {
  const credentials = await issueNativeSession(env, userId);
  const selected = await env.DB.prepare(`SELECT organisation_id FROM sessions
    WHERE token_kind='ios' AND user_id=? AND device_id=?`).bind(userId, credentials.deviceId)
    .first<{ organisation_id: string | null }>();
  try {
    await audit(env, 'login', 'success', { userId, organisationId: selected?.organisation_id ?? null });
  } catch (error) {
    await env.DB.prepare(`DELETE FROM sessions WHERE token_kind='ios' AND user_id=? AND device_id=?`)
      .bind(userId, credentials.deviceId).run();
    throw error;
  }
  return credentials;
}

export const nativeApple = new Hono<AppBindings>();

nativeApple.use('/link/google/start', linkAuthenticated);
nativeApple.use('/link/start', linkAuthenticated);
nativeApple.use('/link/prepare', linkAuthenticated);
nativeApple.use('/link/confirm', linkAuthenticated);

nativeApple.post('/link/google/start', async c => {
  if (!loginConfigured(c.env) || !appleConfiguration(c.env) || !nativeLoginEnabled(c.env)) {
    throw new HTTPException(503, { message: 'Apple account linking is unavailable.' });
  }
  const clientKey = c.req.header('cf-connecting-ip');
  if (clientKey && loginRateLimited(`native-apple-link:${clientKey}`)) {
    throw new HTTPException(429, { message: 'Too many sign-in attempts. Try again shortly.' });
  }
  const input = z.object({ state: token43, codeChallenge: token43 }).strict()
    .parse(await boundedJson(c.req.raw, 2048));
  const principal = c.get('nativePrincipal')!;
  await requireUnusedAppleSlot(c.env, principal.userId);
  const startToken = randomToken();
  const start: AppleLinkStart = {
    userId: principal.userId,
    deviceId: principal.deviceId,
    sessionHash: principal.sessionHash,
    nativeState: input.state,
    appChallenge: input.codeChallenge,
  };
  await c.env.DB.prepare('INSERT INTO oauth_states(state_hash,purpose,session_hash,payload,expires_at) VALUES(?,?,?,?,?)')
    .bind(await hash(startToken), appleLinkStartPurpose, principal.sessionHash,
      await seal(start, appleLinkStartPurpose, c.env.TOKEN_ENCRYPTION_KEYS), now() + linkGrantLifetime).run();
  const authorizationURL = new URL('/auth/native/apple/link/google', c.env.APP_ORIGIN);
  authorizationURL.searchParams.set('start', startToken);
  return c.json({ authorizationURL: authorizationURL.toString() });
});

nativeApple.get('/link/google', async c => {
  if (!loginConfigured(c.env) || !appleConfiguration(c.env) || !nativeLoginEnabled(c.env)) {
    throw new HTTPException(503, { message: 'Apple account linking is unavailable.' });
  }
  const startToken = token43.parse(c.req.query('start'));
  const stateHash = await hash(startToken);
  const row = await c.env.DB.prepare('SELECT payload FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>?')
    .bind(stateHash, appleLinkStartPurpose, now()).first<{ payload: string }>();
  if (!row) throw new HTTPException(400, { message: 'The account-link request expired. Start again.' });
  const start = await unseal<AppleLinkStart>(row.payload, appleLinkStartPurpose, c.env.TOKEN_ENCRYPTION_KEYS);
  if (!await deviceBindingActive(c.env, start)) throw new HTTPException(401, { message: 'Sign in to continue.' });
  const consumed = await c.env.DB.prepare(`DELETE FROM oauth_states
    WHERE state_hash=? AND purpose=? AND expires_at>? AND payload=? RETURNING state_hash`)
    .bind(stateHash, appleLinkStartPurpose, now(), row.payload).first();
  if (!consumed) throw new HTTPException(400, { message: 'The account-link request expired. Start again.' });

  const config = loginConfig(c.env);
  const providerState = randomToken();
  const browser = randomToken();
  const provider: AppleLinkGoogleState = {
    ...start,
    verifier: randomToken(),
    nonce: randomToken(),
    browserHash: await hash(browser),
  };
  await c.env.DB.prepare('INSERT INTO oauth_states(state_hash,purpose,session_hash,payload,expires_at) VALUES(?,?,?,?,?)')
    .bind(await hash(providerState), appleLinkGooglePurpose, start.sessionHash,
      await seal(provider, appleLinkGooglePurpose, c.env.TOKEN_ENCRYPTION_KEYS), now() + appleAttemptLifetime).run();
  setCookie(c, appleLinkGoogleCookie(c.env), browser, {
    httpOnly: true, secure: c.env.ENVIRONMENT !== 'local', sameSite: 'Lax', path: '/', maxAge: appleAttemptLifetime,
  });
  const url = new URL(config.authorization);
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state: providerState,
    nonce: provider.nonce,
    code_challenge: await hash(provider.verifier),
    code_challenge_method: 'S256',
  }).toString();
  return c.redirect(url.toString());
});

nativeApple.post('/link/start', async c => {
  const config = appleConfiguration(c.env);
  if (!config || !nativeLoginEnabled(c.env)) {
    throw new HTTPException(503, { message: 'Apple account linking is unavailable.' });
  }
  const input = z.object({ code: token43, codeVerifier: appPkceVerifier }).strict()
    .parse(await boundedJson(c.req.raw, 2048));
  const codeHash = await hash(input.code);
  const row = await c.env.DB.prepare('SELECT payload FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>?')
    .bind(codeHash, appleLinkGrantPurpose, now()).first<{ payload: string }>();
  if (!row) throw new HTTPException(400, { message: 'Google reauthentication expired. Start again.' });
  const grant = await unseal<AppleLinkGrant>(row.payload, appleLinkGrantPurpose, c.env.TOKEN_ENCRYPTION_KEYS);
  const principal = c.get('nativePrincipal')!;
  if (grant.userId !== principal.userId || grant.deviceId !== principal.deviceId
    || grant.sessionHash !== principal.sessionHash) {
    throw new HTTPException(403, { message: 'This account-link grant belongs to another device.' });
  }
  if (grant.appChallenge !== await hash(input.codeVerifier)) {
    throw new HTTPException(403, { message: 'Google reauthentication could not be verified.' });
  }
  await requireUnusedAppleSlot(c.env, principal.userId);
  const consumed = await c.env.DB.prepare(`DELETE FROM oauth_states
    WHERE state_hash=? AND purpose=? AND expires_at>? AND payload=? AND session_hash=? RETURNING state_hash`)
    .bind(codeHash, appleLinkGrantPurpose, now(), row.payload, principal.sessionHash).first();
  if (!consumed) throw new HTTPException(400, { message: 'Google reauthentication expired. Start again.' });

  const attemptId = randomToken();
  const attempt: AppleLinkAttempt = {
    userId: principal.userId,
    deviceId: principal.deviceId,
    sessionHash: principal.sessionHash,
    nonce: randomToken(),
    clientId: config.clientId,
  };
  const expiresAt = now() + appleAttemptLifetime;
  await c.env.DB.prepare('INSERT INTO oauth_states(state_hash,purpose,session_hash,payload,expires_at) VALUES(?,?,?,?,?)')
    .bind(await hash(attemptId), appleLinkAttemptPurpose, principal.sessionHash,
      await seal(attempt, appleLinkAttemptPurpose, c.env.TOKEN_ENCRYPTION_KEYS), expiresAt).run();
  return c.json({ attemptId, nonce: attempt.nonce, clientId: config.clientId, expiresAt });
});

nativeApple.post('/link/prepare', async c => {
  const config = appleConfiguration(c.env);
  if (!config || !nativeLoginEnabled(c.env)) {
    throw new HTTPException(503, { message: 'Apple account linking is unavailable.' });
  }
  const input = z.object({
    attemptId: token43,
    identityToken,
    authorizationCode: appleCode,
  }).strict().parse(await boundedJson(c.req.raw, 48 * 1024));
  const attemptHash = await hash(input.attemptId);
  const row = await c.env.DB.prepare('SELECT payload FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>?')
    .bind(attemptHash, appleLinkAttemptPurpose, now()).first<{ payload: string }>();
  if (!row) throw new HTTPException(400, { message: 'The Apple link attempt expired. Start again.' });
  const attempt = await unseal<AppleLinkAttempt>(row.payload, appleLinkAttemptPurpose, c.env.TOKEN_ENCRYPTION_KEYS);
  const principal = c.get('nativePrincipal')!;
  if (attempt.userId !== principal.userId || attempt.deviceId !== principal.deviceId
    || attempt.sessionHash !== principal.sessionHash || attempt.clientId !== config.clientId) {
    throw new HTTPException(403, { message: 'This Apple link attempt belongs to another device.' });
  }
  const initialIdentity = await verifyAppleIdentity(input.identityToken, config.clientId, attempt.nonce);
  await requireUnusedAppleSlot(c.env, principal.userId, initialIdentity);
  const consumed = await c.env.DB.prepare(`DELETE FROM oauth_states
    WHERE state_hash=? AND purpose=? AND expires_at>? AND payload=? AND session_hash=? RETURNING state_hash`)
    .bind(attemptHash, appleLinkAttemptPurpose, now(), row.payload, principal.sessionHash).first();
  if (!consumed) throw new HTTPException(400, { message: 'The Apple link attempt expired. Start again.' });

  const exchanged = await validateAppleCode(config, input.authorizationCode);
  let returnedIdentity: AppleIdentity;
  try {
    returnedIdentity = await verifyAppleIdentity(exchanged.idToken, config.clientId, attempt.nonce);
  } catch {
    throw new HTTPException(502, { message: 'Apple sign-in returned a different identity. Start again.' });
  }
  if (returnedIdentity.issuer !== initialIdentity.issuer || returnedIdentity.subject !== initialIdentity.subject) {
    throw new HTTPException(502, { message: 'Apple sign-in returned a different identity. Start again.' });
  }
  const credential = await seal({ refreshToken: exchanged.refreshToken, updatedAt: now() },
    `apple-credential:${initialIdentity.issuer}:${initialIdentity.subject}`, c.env.TOKEN_ENCRYPTION_KEYS);
  const confirmationId = randomToken();
  const confirmation: AppleLinkConfirmation = {
    userId: principal.userId,
    deviceId: principal.deviceId,
    sessionHash: principal.sessionHash,
    issuer: initialIdentity.issuer,
    subject: initialIdentity.subject,
    credential,
  };
  const expiresAt = now() + linkGrantLifetime;
  await c.env.DB.prepare('INSERT INTO oauth_states(state_hash,purpose,session_hash,payload,expires_at) VALUES(?,?,?,?,?)')
    .bind(await hash(confirmationId), appleLinkConfirmationPurpose, principal.sessionHash,
      await seal(confirmation, appleLinkConfirmationPurpose, c.env.TOKEN_ENCRYPTION_KEYS), expiresAt).run();
  return c.json({ confirmationId, provider: 'apple', expiresAt });
});

nativeApple.post('/link/confirm', async c => {
  const input = z.object({ confirmationId: token43, confirmed: z.literal(true) }).strict()
    .parse(await boundedJson(c.req.raw, 2048));
  const confirmationHash = await hash(input.confirmationId);
  const row = await c.env.DB.prepare('SELECT payload FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>?')
    .bind(confirmationHash, appleLinkConfirmationPurpose, now()).first<{ payload: string }>();
  if (!row) throw new HTTPException(400, { message: 'The Apple link confirmation expired. Start again.' });
  const confirmation = await unseal<AppleLinkConfirmation>(row.payload,
    appleLinkConfirmationPurpose, c.env.TOKEN_ENCRYPTION_KEYS);
  const principal = c.get('nativePrincipal')!;
  if (confirmation.userId !== principal.userId || confirmation.deviceId !== principal.deviceId
    || confirmation.sessionHash !== principal.sessionHash) {
    throw new HTTPException(403, { message: 'This Apple link confirmation belongs to another device.' });
  }
  const time = now();
  const [inserted, consumed] = await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO login_identities(
        provider,issuer,subject,user_id,created_at,provider_credential_encrypted)
      SELECT 'apple',?,?,?,?,? WHERE EXISTS(
        SELECT 1 FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>? AND payload=? AND session_hash=?
      ) AND NOT EXISTS(
        SELECT 1 FROM login_identities WHERE provider='apple'
          AND (user_id=? OR (issuer=? AND subject=?))
      ) ON CONFLICT(provider,issuer,subject) DO NOTHING RETURNING user_id`)
      .bind(confirmation.issuer, confirmation.subject, principal.userId, time, confirmation.credential,
        confirmationHash, appleLinkConfirmationPurpose, time, row.payload, principal.sessionHash,
        principal.userId, confirmation.issuer, confirmation.subject),
    c.env.DB.prepare(`DELETE FROM oauth_states
      WHERE state_hash=? AND purpose=? AND expires_at>? AND payload=? AND session_hash=? RETURNING state_hash`)
      .bind(confirmationHash, appleLinkConfirmationPurpose, time, row.payload, principal.sessionHash),
  ]);
  if (!consumed?.results.length) throw new HTTPException(400, { message: 'The Apple link confirmation expired. Start again.' });
  if (!inserted?.results.length) throw new HTTPException(409, { message: 'An Apple identity is already linked.' });
  try {
    await audit(c.env, 'login_identity_link', 'success', principal, 'apple');
  } catch (error) {
    console.error(JSON.stringify({ event: 'completed_mutation_audit_failed', action: 'login_identity_link',
      category: error instanceof Error ? error.name : 'Unknown' }));
  }
  return c.json({ linked: true, provider: 'apple' });
});

nativeApple.post('/start', async c => {
  const config = appleConfiguration(c.env);
  if (!config || !nativeLoginEnabled(c.env)) {
    throw new HTTPException(503, { message: 'Apple sign-in is unavailable.' });
  }
  const clientKey = c.req.header('cf-connecting-ip');
  if (clientKey && loginRateLimited(`native-apple-login:${clientKey}`)) {
    throw new HTTPException(429, { message: 'Too many sign-in attempts. Try again shortly.' });
  }
  const attemptId = randomToken();
  const attempt: AppleAttempt = { nonce: randomToken(), clientId: config.clientId };
  const expiresAt = now() + appleAttemptLifetime;
  await c.env.DB.prepare('INSERT INTO oauth_states(state_hash,purpose,session_hash,payload,expires_at) VALUES(?,?,?,?,?)')
    .bind(await hash(attemptId), appleAttemptPurpose, null,
      await seal(attempt, appleAttemptPurpose, c.env.TOKEN_ENCRYPTION_KEYS), expiresAt).run();
  return c.json({ attemptId, nonce: attempt.nonce, clientId: config.clientId, expiresAt });
});

nativeApple.post('/complete', async c => {
  const config = appleConfiguration(c.env);
  if (!config || !nativeLoginEnabled(c.env)) {
    throw new HTTPException(503, { message: 'Apple sign-in is unavailable.' });
  }
  const input = z.object({
    attemptId: token43,
    identityToken,
    authorizationCode: appleCode,
  }).strict().parse(await boundedJson(c.req.raw, 48 * 1024));
  const attemptHash = await hash(input.attemptId);
  const row = await c.env.DB.prepare('SELECT payload FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>?')
    .bind(attemptHash, appleAttemptPurpose, now()).first<{ payload: string }>();
  if (!row) throw new HTTPException(400, { message: 'The Apple sign-in attempt expired. Start again.' });
  const attempt = await unseal<AppleAttempt>(row.payload, appleAttemptPurpose, c.env.TOKEN_ENCRYPTION_KEYS);
  if (attempt.clientId !== config.clientId) {
    throw new HTTPException(400, { message: 'The Apple sign-in configuration changed. Start again.' });
  }
  const initialIdentity = await verifyAppleIdentity(input.identityToken, config.clientId, attempt.nonce);
  const userId = await eligibleLinkedUser(c.env, initialIdentity);
  const consumed = await c.env.DB.prepare(`DELETE FROM oauth_states
    WHERE state_hash=? AND purpose=? AND expires_at>? AND payload=? RETURNING state_hash`)
    .bind(attemptHash, appleAttemptPurpose, now(), row.payload).first();
  if (!consumed) throw new HTTPException(400, { message: 'The Apple sign-in attempt expired. Start again.' });

  const exchanged = await validateAppleCode(config, input.authorizationCode);
  let returnedIdentity: AppleIdentity;
  try {
    returnedIdentity = await verifyAppleIdentity(exchanged.idToken, config.clientId, attempt.nonce);
  } catch {
    throw new HTTPException(502, { message: 'Apple sign-in returned a different identity. Start again.' });
  }
  if (returnedIdentity.issuer !== initialIdentity.issuer || returnedIdentity.subject !== initialIdentity.subject) {
    throw new HTTPException(502, { message: 'Apple sign-in returned a different identity. Start again.' });
  }
  const credential = await seal({ refreshToken: exchanged.refreshToken, updatedAt: now() },
    `apple-credential:${initialIdentity.issuer}:${initialIdentity.subject}`, c.env.TOKEN_ENCRYPTION_KEYS);
  const saved = await c.env.DB.prepare(`UPDATE login_identities SET provider_credential_encrypted=?
    WHERE provider='apple' AND issuer=? AND subject=? AND user_id=? RETURNING user_id`)
    .bind(credential, initialIdentity.issuer, initialIdentity.subject, userId).first();
  if (!saved) throw new HTTPException(403, { message: 'This Apple identity is not linked to an account.' });
  return c.json(await issueAuditedSession(c.env, userId));
});
