import { Hono } from 'hono';
import { setCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { audit } from './db.js';
import { loginRateLimited } from './login-rate-limit.js';
import {
  appleConfiguration, type AppleIdentity, validateAppleCode, verifyAppleIdentity,
} from './native-apple.js';
import { nativeLoginEnabled } from './native-sessions.js';
import { loginConfig, loginConfigured, type LoginIdentity } from './oidc.js';
import { boundedJson, hash, now, randomToken, seal, unseal } from './security.js';
import type { AppBindings, Env, NativePrincipal, Role } from './types.js';

const googleStartPurpose = 'account:native:fresh:google:start';
export const accountFreshGooglePurpose = 'account:native:fresh:google:provider';
const googleExchangePurpose = 'account:native:fresh:google:exchange';
const appleAttemptPurpose = 'account:native:fresh:apple';
const freshProofPurpose = 'account:native:fresh:proof';
const providerAttemptLifetime = 10 * 60;
const freshProofLifetime = 5 * 60;
const token43 = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const pkceVerifier = z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/u);
const identityToken = z.string().min(1).max(32 * 1024);
const authorizationCode = z.string().min(1).max(4096);

interface DeviceBinding {
  userId: string;
  deviceId: string;
  sessionHash: string;
}

interface GoogleStart extends DeviceBinding {
  nativeState: string;
  appChallenge: string;
}

export interface AccountFreshGoogleState extends GoogleStart {
  verifier: string;
  nonce: string;
  browserHash: string;
}

interface GoogleExchange extends DeviceBinding { appChallenge: string; }
interface AppleAttempt extends DeviceBinding { nonce: string; clientId: string; }
interface FreshProof extends DeviceBinding { provider: 'google' | 'apple'; authenticatedAt: number; }

interface OrganisationEligibility {
  organisationId: string;
  organisationName: string;
  role: Role;
  activeOwnerCount: number;
}

interface TransferCandidate {
  organisationId: string;
  userId: string;
  name: string;
  email: string;
  role: Role;
}

export const accountFreshGoogleCookie = (env: Env) =>
  `${env.ENVIRONMENT === 'local' ? '' : '__Host-'}office_account_fresh_google`;

async function deviceBindingActive(env: Env, binding: DeviceBinding): Promise<boolean> {
  const time = now();
  return Boolean(await env.DB.prepare(`SELECT token_hash FROM sessions
    WHERE token_kind='ios' AND token_hash=? AND user_id=? AND device_id=?
      AND access_expires_at>? AND expires_at>? AND absolute_expires_at>?`)
    .bind(binding.sessionHash, binding.userId, binding.deviceId, time, time, time).first());
}

function exactDevice(principal: NativePrincipal, binding: DeviceBinding): boolean {
  return binding.userId === principal.userId && binding.deviceId === principal.deviceId
    && binding.sessionHash === principal.sessionHash;
}

async function linkedIdentity(env: Env, userId: string, provider: 'google' | 'apple'): Promise<boolean> {
  return Boolean(await env.DB.prepare('SELECT subject FROM login_identities WHERE provider=? AND user_id=? LIMIT 1')
    .bind(provider, userId).first());
}

async function mintFreshProof(env: Env, binding: DeviceBinding, provider: FreshProof['provider']) {
  const proof = randomToken();
  const expiresAt = now() + freshProofLifetime;
  const payload: FreshProof = { ...binding, provider, authenticatedAt: now() };
  await env.DB.prepare('INSERT INTO oauth_states(state_hash,purpose,session_hash,payload,expires_at) VALUES(?,?,?,?,?)')
    .bind(await hash(proof), freshProofPurpose, binding.sessionHash,
      await seal(payload, freshProofPurpose, env.TOKEN_ENCRYPTION_KEYS), expiresAt).run();
  return { freshAuthProof: proof, provider, expiresAt };
}

export async function completeAccountFreshGoogle(
  env: Env,
  state: AccountFreshGoogleState,
  identity: LoginIdentity,
): Promise<{ code: string; state: string }> {
  if (!await deviceBindingActive(env, state)) throw new HTTPException(401, { message: 'Sign in to continue.' });
  const attached = await env.DB.prepare(`SELECT user_id FROM login_identities
    WHERE provider='google' AND issuer=? AND subject=? AND user_id=?`)
    .bind(identity.issuer, identity.subject, state.userId).first();
  if (!attached) throw new HTTPException(403, { message: 'Reauthenticate with the Google account attached to this user.' });
  const code = randomToken();
  const exchange: GoogleExchange = {
    userId: state.userId,
    deviceId: state.deviceId,
    sessionHash: state.sessionHash,
    appChallenge: state.appChallenge,
  };
  await env.DB.prepare('INSERT INTO oauth_states(state_hash,purpose,session_hash,payload,expires_at) VALUES(?,?,?,?,?)')
    .bind(await hash(code), googleExchangePurpose, state.sessionHash,
      await seal(exchange, googleExchangePurpose, env.TOKEN_ENCRYPTION_KEYS), now() + freshProofLifetime).run();
  return { code, state: state.nativeState };
}

async function eligibility(env: Env, userId: string) {
  const [organisations, candidates] = await Promise.all([
    env.DB.prepare(`SELECT o.id AS organisationId,o.name AS organisationName,actor.role,
        SUM(CASE WHEN owners.status='active' AND owners.role='owner' THEN 1 ELSE 0 END) AS activeOwnerCount
      FROM memberships actor JOIN organisations o ON o.id=actor.organisation_id
      JOIN memberships owners ON owners.organisation_id=o.id
      WHERE actor.user_id=? AND actor.status='active' AND o.deleted_at IS NULL
      GROUP BY o.id,o.name,actor.role ORDER BY lower(o.name),o.id`)
      .bind(userId).all<OrganisationEligibility>(),
    env.DB.prepare(`SELECT o.id AS organisationId,target.user_id AS userId,u.name,u.email,target.role
      FROM memberships actor JOIN organisations o ON o.id=actor.organisation_id
      JOIN memberships target ON target.organisation_id=o.id
      JOIN users u ON u.id=target.user_id
      WHERE actor.user_id=? AND actor.status='active' AND actor.role='owner'
        AND target.status='active' AND target.user_id<>? AND o.deleted_at IS NULL
      ORDER BY lower(u.name),lower(u.email),target.user_id`)
      .bind(userId, userId).all<TransferCandidate>(),
  ]);
  const byOrganisation = new Map<string, TransferCandidate[]>();
  for (const candidate of candidates.results) {
    const values = byOrganisation.get(candidate.organisationId) ?? [];
    values.push(candidate);
    byOrganisation.set(candidate.organisationId, values);
  }
  const memberships = organisations.results.map(row => ({
    ...row,
    activeOwnerCount: Number(row.activeOwnerCount),
    transferCandidates: row.role === 'owner' ? byOrganisation.get(row.organisationId) ?? [] : [],
  }));
  const blockers = memberships.filter(row => row.role === 'owner' && row.activeOwnerCount === 1)
    .map(row => ({ code: 'sole_active_owner' as const, organisationId: row.organisationId,
      organisationName: row.organisationName, transferCandidateCount: row.transferCandidates.length }));
  return { eligibleForDeletion: blockers.length === 0, blockers, organisations: memberships };
}

async function auditTransfer(env: Env, principal: NativePrincipal, organisationId: string, targetUserId: string) {
  try {
    await audit(env, 'organisation_ownership_transfer', 'success', { ...principal, organisationId }, targetUserId);
  } catch (error) {
    console.error(JSON.stringify({ event: 'completed_mutation_audit_failed', action: 'organisation_ownership_transfer',
      category: error instanceof Error ? error.name : 'Unknown' }));
  }
}

export const nativeAccountAuth = new Hono<AppBindings>();

nativeAccountAuth.get('/fresh/google', async c => {
  if (!loginConfigured(c.env) || !nativeLoginEnabled(c.env)) {
    throw new HTTPException(503, { message: 'Google reauthentication is unavailable.' });
  }
  const startToken = token43.parse(c.req.query('start'));
  const stateHash = await hash(startToken);
  const row = await c.env.DB.prepare('SELECT payload FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>?')
    .bind(stateHash, googleStartPurpose, now()).first<{ payload: string }>();
  if (!row) throw new HTTPException(400, { message: 'The reauthentication request expired. Start again.' });
  const start = await unseal<GoogleStart>(row.payload, googleStartPurpose, c.env.TOKEN_ENCRYPTION_KEYS);
  if (!await deviceBindingActive(c.env, start)) throw new HTTPException(401, { message: 'Sign in to continue.' });
  const consumed = await c.env.DB.prepare(`DELETE FROM oauth_states
    WHERE state_hash=? AND purpose=? AND expires_at>? AND payload=? RETURNING state_hash`)
    .bind(stateHash, googleStartPurpose, now(), row.payload).first();
  if (!consumed) throw new HTTPException(400, { message: 'The reauthentication request expired. Start again.' });

  const config = loginConfig(c.env);
  const providerState = randomToken();
  const browser = randomToken();
  const provider: AccountFreshGoogleState = {
    ...start,
    verifier: randomToken(),
    nonce: randomToken(),
    browserHash: await hash(browser),
  };
  await c.env.DB.prepare('INSERT INTO oauth_states(state_hash,purpose,session_hash,payload,expires_at) VALUES(?,?,?,?,?)')
    .bind(await hash(providerState), accountFreshGooglePurpose, start.sessionHash,
      await seal(provider, accountFreshGooglePurpose, c.env.TOKEN_ENCRYPTION_KEYS), now() + providerAttemptLifetime).run();
  setCookie(c, accountFreshGoogleCookie(c.env), browser, {
    httpOnly: true, secure: c.env.ENVIRONMENT !== 'local', sameSite: 'Lax', path: '/', maxAge: providerAttemptLifetime,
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

export const nativeAccount = new Hono<AppBindings>();

nativeAccount.get('/account/deletion-eligibility', async c =>
  c.json(await eligibility(c.env, c.get('nativePrincipal')!.userId)));

nativeAccount.post('/account/fresh-auth/google/start', async c => {
  if (!loginConfigured(c.env) || !nativeLoginEnabled(c.env)) {
    throw new HTTPException(503, { message: 'Google reauthentication is unavailable.' });
  }
  const input = z.strictObject({ state: token43, codeChallenge: token43 })
    .parse(await boundedJson(c.req.raw, 2048));
  const principal = c.get('nativePrincipal')!;
  if (!await linkedIdentity(c.env, principal.userId, 'google')) {
    throw new HTTPException(409, { message: 'No Google identity is linked to this account.' });
  }
  if (loginRateLimited(`native-account-fresh:${principal.deviceId}`)) {
    throw new HTTPException(429, { message: 'Too many reauthentication attempts. Try again shortly.' });
  }
  const startToken = randomToken();
  const start: GoogleStart = {
    userId: principal.userId,
    deviceId: principal.deviceId,
    sessionHash: principal.sessionHash,
    nativeState: input.state,
    appChallenge: input.codeChallenge,
  };
  await c.env.DB.prepare('INSERT INTO oauth_states(state_hash,purpose,session_hash,payload,expires_at) VALUES(?,?,?,?,?)')
    .bind(await hash(startToken), googleStartPurpose, principal.sessionHash,
      await seal(start, googleStartPurpose, c.env.TOKEN_ENCRYPTION_KEYS), now() + freshProofLifetime).run();
  const authorizationURL = new URL('/auth/native/account/fresh/google', c.env.APP_ORIGIN);
  authorizationURL.searchParams.set('start', startToken);
  return c.json({ authorizationURL: authorizationURL.toString() });
});

nativeAccount.post('/account/fresh-auth/google/complete', async c => {
  const input = z.strictObject({ code: token43, codeVerifier: pkceVerifier })
    .parse(await boundedJson(c.req.raw, 2048));
  const codeHash = await hash(input.code);
  const row = await c.env.DB.prepare('SELECT payload FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>?')
    .bind(codeHash, googleExchangePurpose, now()).first<{ payload: string }>();
  if (!row) throw new HTTPException(400, { message: 'Google reauthentication expired. Start again.' });
  const exchange = await unseal<GoogleExchange>(row.payload, googleExchangePurpose, c.env.TOKEN_ENCRYPTION_KEYS);
  const principal = c.get('nativePrincipal')!;
  if (!exactDevice(principal, exchange)) {
    throw new HTTPException(403, { message: 'This reauthentication belongs to another device.' });
  }
  if (exchange.appChallenge !== await hash(input.codeVerifier)) {
    throw new HTTPException(403, { message: 'Google reauthentication could not be verified.' });
  }
  const consumed = await c.env.DB.prepare(`DELETE FROM oauth_states
    WHERE state_hash=? AND purpose=? AND expires_at>? AND payload=? AND session_hash=? RETURNING state_hash`)
    .bind(codeHash, googleExchangePurpose, now(), row.payload, principal.sessionHash).first();
  if (!consumed) throw new HTTPException(400, { message: 'Google reauthentication expired. Start again.' });
  return c.json(await mintFreshProof(c.env, exchange, 'google'));
});

nativeAccount.post('/account/fresh-auth/apple/start', async c => {
  const config = appleConfiguration(c.env);
  if (!config || !nativeLoginEnabled(c.env)) throw new HTTPException(503, { message: 'Apple reauthentication is unavailable.' });
  const principal = c.get('nativePrincipal')!;
  if (!await linkedIdentity(c.env, principal.userId, 'apple')) {
    throw new HTTPException(409, { message: 'No Apple identity is linked to this account.' });
  }
  if (loginRateLimited(`native-account-fresh:${principal.deviceId}`)) {
    throw new HTTPException(429, { message: 'Too many reauthentication attempts. Try again shortly.' });
  }
  const attemptId = randomToken();
  const attempt: AppleAttempt = {
    userId: principal.userId,
    deviceId: principal.deviceId,
    sessionHash: principal.sessionHash,
    nonce: randomToken(),
    clientId: config.clientId,
  };
  const expiresAt = now() + providerAttemptLifetime;
  await c.env.DB.prepare('INSERT INTO oauth_states(state_hash,purpose,session_hash,payload,expires_at) VALUES(?,?,?,?,?)')
    .bind(await hash(attemptId), appleAttemptPurpose, principal.sessionHash,
      await seal(attempt, appleAttemptPurpose, c.env.TOKEN_ENCRYPTION_KEYS), expiresAt).run();
  return c.json({ attemptId, nonce: attempt.nonce, clientId: config.clientId, expiresAt });
});

nativeAccount.post('/account/fresh-auth/apple/complete', async c => {
  const config = appleConfiguration(c.env);
  if (!config || !nativeLoginEnabled(c.env)) throw new HTTPException(503, { message: 'Apple reauthentication is unavailable.' });
  const input = z.strictObject({ attemptId: token43, identityToken, authorizationCode })
    .parse(await boundedJson(c.req.raw, 48 * 1024));
  const attemptHash = await hash(input.attemptId);
  const row = await c.env.DB.prepare('SELECT payload FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>?')
    .bind(attemptHash, appleAttemptPurpose, now()).first<{ payload: string }>();
  if (!row) throw new HTTPException(400, { message: 'Apple reauthentication expired. Start again.' });
  const attempt = await unseal<AppleAttempt>(row.payload, appleAttemptPurpose, c.env.TOKEN_ENCRYPTION_KEYS);
  const principal = c.get('nativePrincipal')!;
  if (!exactDevice(principal, attempt) || attempt.clientId !== config.clientId) {
    throw new HTTPException(403, { message: 'This reauthentication belongs to another device.' });
  }
  const initial = await verifyAppleIdentity(input.identityToken, config.clientId, attempt.nonce);
  const attached = await c.env.DB.prepare(`SELECT user_id FROM login_identities
    WHERE provider='apple' AND issuer=? AND subject=? AND user_id=?`)
    .bind(initial.issuer, initial.subject, principal.userId).first();
  if (!attached) throw new HTTPException(403, { message: 'Reauthenticate with the Apple identity attached to this user.' });
  const consumed = await c.env.DB.prepare(`DELETE FROM oauth_states
    WHERE state_hash=? AND purpose=? AND expires_at>? AND payload=? AND session_hash=? RETURNING state_hash`)
    .bind(attemptHash, appleAttemptPurpose, now(), row.payload, principal.sessionHash).first();
  if (!consumed) throw new HTTPException(400, { message: 'Apple reauthentication expired. Start again.' });
  const exchanged = await validateAppleCode(config, input.authorizationCode);
  let returned: AppleIdentity;
  try {
    returned = await verifyAppleIdentity(exchanged.idToken, config.clientId, attempt.nonce);
  } catch {
    throw new HTTPException(502, { message: 'Apple sign-in returned a different identity. Start again.' });
  }
  if (returned.issuer !== initial.issuer || returned.subject !== initial.subject) {
    throw new HTTPException(502, { message: 'Apple sign-in returned a different identity. Start again.' });
  }
  const credential = await seal({ refreshToken: exchanged.refreshToken, updatedAt: now() },
    `apple-credential:${initial.issuer}:${initial.subject}`, c.env.TOKEN_ENCRYPTION_KEYS);
  const saved = await c.env.DB.prepare(`UPDATE login_identities SET provider_credential_encrypted=?
    WHERE provider='apple' AND issuer=? AND subject=? AND user_id=? RETURNING user_id`)
    .bind(credential, initial.issuer, initial.subject, principal.userId).first();
  if (!saved) throw new HTTPException(403, { message: 'This Apple identity is not linked to this account.' });
  return c.json(await mintFreshProof(c.env, attempt, 'apple'));
});

nativeAccount.post('/account/ownership-transfer', async c => {
  const input = z.strictObject({
    organisationId: z.string().min(1).max(100),
    targetUserId: z.string().min(1).max(128),
    freshAuthProof: token43,
    confirmed: z.literal(true),
  }).refine(value => value.targetUserId.length > 0).parse(await boundedJson(c.req.raw, 4096));
  const principal = c.get('nativePrincipal')!;
  if (input.targetUserId === principal.userId) {
    throw new HTTPException(400, { message: 'Choose another active member as the new owner.' });
  }
  const proofHash = await hash(input.freshAuthProof);
  const row = await c.env.DB.prepare('SELECT payload FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>?')
    .bind(proofHash, freshProofPurpose, now()).first<{ payload: string }>();
  if (!row) throw new HTTPException(403, { message: 'Reauthenticate before transferring ownership.' });
  const proof = await unseal<FreshProof>(row.payload, freshProofPurpose, c.env.TOKEN_ENCRYPTION_KEYS);
  if (!exactDevice(principal, proof) || !await deviceBindingActive(c.env, proof)) {
    throw new HTTPException(403, { message: 'This reauthentication belongs to another device.' });
  }
  const time = now();
  const [transferred, consumed] = await c.env.DB.batch([
    c.env.DB.prepare(`WITH eligible AS MATERIALIZED (
        SELECT 1 WHERE EXISTS(
          SELECT 1 FROM organisations WHERE id=? AND deleted_at IS NULL
        ) AND EXISTS(
          SELECT 1 FROM memberships actor WHERE actor.organisation_id=? AND actor.user_id=?
            AND actor.status='active' AND actor.role='owner'
        ) AND EXISTS(
          SELECT 1 FROM memberships target WHERE target.organisation_id=? AND target.user_id=?
            AND target.status='active'
        ) AND EXISTS(
          SELECT 1 FROM oauth_states WHERE state_hash=? AND purpose=? AND session_hash=? AND payload=? AND expires_at>?
        )
      ) UPDATE memberships SET role=CASE WHEN user_id=? THEN 'owner' ELSE 'admin' END,
        access_generation=access_generation+1
      WHERE organisation_id=? AND status='active' AND user_id IN (?,?)
        AND EXISTS(SELECT 1 FROM eligible) RETURNING user_id,role`)
      .bind(input.organisationId, input.organisationId, principal.userId,
        input.organisationId, input.targetUserId,
        proofHash, freshProofPurpose, principal.sessionHash, row.payload, time,
        input.targetUserId, input.organisationId, principal.userId, input.targetUserId),
    c.env.DB.prepare(`DELETE FROM oauth_states
      WHERE state_hash=? AND purpose=? AND session_hash=? AND payload=? AND expires_at>? RETURNING state_hash`)
      .bind(proofHash, freshProofPurpose, principal.sessionHash, row.payload, time),
  ]);
  if (!consumed?.results.length) throw new HTTPException(403, { message: 'Reauthenticate before transferring ownership.' });
  if (transferred?.results.length !== 2) {
    throw new HTTPException(409, { message: 'Ownership could not be transferred to that active member.' });
  }
  await auditTransfer(c.env, principal, input.organisationId, input.targetUserId);
  return c.json({ transferred: true, organisationId: input.organisationId,
    previousOwner: { userId: principal.userId, role: 'admin' },
    newOwner: { userId: input.targetUserId, role: 'owner' } });
});
