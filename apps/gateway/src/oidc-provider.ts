/**
 * The OIDC provider Reagent exposes to first-party apps such as SignuDoc.
 * One confidential client, authorization-code flow with PKCE, RS256 ID
 * tokens. Short-lived codes and access tokens live in the existing
 * oauth_states table; no new table is introduced.
 */
import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { importJWK, SignJWT, type JWK } from 'jose';
import { z } from 'zod';
import type { AppBindings, Env } from './types.js';
import { readPrincipal, sessionCookie, setOidcReturn } from './auth.js';
import { base64url, hash, now, randomToken, seal, unseal } from './security.js';

const codePurpose = 'oidc:code';
const accessPurpose = 'oidc:access';
const codeLifetime = 300;
const accessLifetime = 3600;
const pkceChallenge = /^[A-Za-z0-9_-]{43}$/u;
const pkceVerifier = /^[A-Za-z0-9._~-]{43,128}$/u;

export interface OidcSettings {
  clientId: string; clientSecret: string; redirectUris: string[]; issuer: string; signingKey: JWK;
}

const authorizeQuery = z.object({
  client_id: z.string().min(1).max(200),
  redirect_uri: z.url().max(2000),
  response_type: z.string().max(50),
  scope: z.string().max(500).optional(),
  state: z.string().max(1000).optional(),
  nonce: z.string().max(1000).optional(),
  code_challenge: z.string().max(200).optional(),
  code_challenge_method: z.string().max(20).optional(),
});

interface CodePayload {
  userId: string; nonce?: string; clientId: string; redirectUri: string;
  codeChallenge: string; authTime: number;
}

/** Configured only when every part of the single client is present and the signing key is an RSA private JWK. */
export function oidcSettings(env: Env): OidcSettings | undefined {
  const clientId = env.OIDC_CLIENT_ID?.trim();
  const clientSecret = env.OIDC_CLIENT_SECRET?.trim();
  const redirectUris = (env.OIDC_REDIRECT_URIS ?? '').split(',').map(value => value.trim()).filter(Boolean);
  const rawKey = env.OIDC_SIGNING_KEY?.trim();
  if (!clientId || !clientSecret || !redirectUris.length || !rawKey) return undefined;
  let key: JWK;
  try { key = JSON.parse(rawKey) as JWK; } catch { return undefined; }
  if (key.kty !== 'RSA' || !key.d || !key.n || !key.e) return undefined;
  return {
    clientId, clientSecret, redirectUris, issuer: `${env.APP_ORIGIN}/oidc`,
    signingKey: { ...key, kid: key.kid ?? 'reagent-oidc', alg: 'RS256', use: 'sig' },
  };
}

function required(env: Env): OidcSettings {
  const settings = oidcSettings(env);
  if (!settings) throw new HTTPException(503, { message: 'OIDC is not configured.' });
  return settings;
}

async function sameSecret(given: string, expected: string): Promise<boolean> {
  return (await hash(given)) === (await hash(expected));
}

async function signIdToken(settings: OidcSettings, claims: CodePayload & { email: string; name: string }): Promise<string> {
  const key = await importJWK(settings.signingKey, 'RS256');
  return new SignJWT({
    email: claims.email, email_verified: true, name: claims.name,
    ...(claims.nonce === undefined ? {} : { nonce: claims.nonce }), auth_time: claims.authTime,
  })
    .setProtectedHeader({ alg: 'RS256', kid: String(settings.signingKey.kid), typ: 'JWT' })
    .setIssuer(settings.issuer).setAudience(settings.clientId).setSubject(claims.userId)
    .setIssuedAt().setExpirationTime('5m').sign(key);
}

/** Client credentials from HTTP Basic (RFC 6749 section 2.3.1) or the request body. */
function clientCredentials(c: { req: { header(name: string): string | undefined } }) {
  const header = c.req.header('authorization');
  if (!header?.startsWith('Basic ')) return {};
  const [id, secret] = atob(header.slice(6)).split(':');
  return { clientId: decodeURIComponent(id ?? ''), clientSecret: decodeURIComponent(secret ?? '') };
}

export const oidcProvider = new Hono<AppBindings>();

oidcProvider.get('/.well-known/openid-configuration', c => {
  const settings = required(c.env);
  c.header('Cache-Control', 'public, max-age=300');
  return c.json({
    issuer: settings.issuer,
    authorization_endpoint: `${settings.issuer}/authorize`,
    token_endpoint: `${settings.issuer}/token`,
    userinfo_endpoint: `${settings.issuer}/userinfo`,
    jwks_uri: `${settings.issuer}/jwks.json`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
    scopes_supported: ['openid', 'email', 'profile'],
    claims_supported: ['sub', 'email', 'email_verified', 'name', 'nonce', 'auth_time'],
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
    code_challenge_methods_supported: ['S256'],
  });
});

oidcProvider.get('/jwks.json', c => {
  const { kty, n, e, kid } = required(c.env).signingKey;
  c.header('Cache-Control', 'public, max-age=300');
  return c.json({ keys: [{ kty, n, e, kid, alg: 'RS256', use: 'sig' }] });
});

oidcProvider.get('/authorize', async c => {
  const settings = required(c.env);
  const input = authorizeQuery.safeParse(c.req.query());
  if (!input.success) throw new HTTPException(400, { message: 'The authorization request is incomplete.' });
  const { client_id: clientId, redirect_uri: redirectUri, response_type: responseType,
    scope, state, nonce, code_challenge: challenge, code_challenge_method: method } = input.data;
  if (clientId !== settings.clientId) throw new HTTPException(400, { message: 'Unknown client.' });
  if (!settings.redirectUris.includes(redirectUri)) throw new HTTPException(400, { message: 'The redirect address is not registered.' });
  const redirect = (params: Record<string, string | undefined>) => {
    const url = new URL(redirectUri);
    for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, value);
    return url.toString();
  };
  if (responseType !== 'code') return c.redirect(redirect({ error: 'unsupported_response_type', state }), 303);
  if (!challenge || !pkceChallenge.test(challenge) || method !== 'S256') {
    return c.redirect(redirect({ error: 'invalid_request', error_description: 'PKCE with S256 is required.', state }), 303);
  }
  const principal = await readPrincipal(c.env, getCookie(c, sessionCookie(c.env)));
  if (!principal) {
    const continuation = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: responseType,
      ...(scope === undefined ? {} : { scope }), ...(state === undefined ? {} : { state }),
      ...(nonce === undefined ? {} : { nonce }), code_challenge: challenge, code_challenge_method: 'S256',
    });
    await setOidcReturn(c, continuation.toString());
    return c.redirect(c.env.APP_ORIGIN, 303);
  }
  const code = randomToken();
  const payload: CodePayload = {
    userId: principal.userId, nonce, clientId, redirectUri, codeChallenge: challenge, authTime: now(),
  };
  await c.env.DB.prepare('INSERT INTO oauth_states(state_hash,purpose,session_hash,payload,expires_at) VALUES(?,?,?,?,?)')
    .bind(await hash(code), codePurpose, principal.sessionHash,
      await seal(payload, codePurpose, c.env.TOKEN_ENCRYPTION_KEYS), now() + codeLifetime).run();
  return c.redirect(redirect({ code, state }), 303);
});

oidcProvider.post('/token', async c => {
  const settings = required(c.env);
  const body = new URLSearchParams(await c.req.text());
  const credentials = clientCredentials(c);
  const clientId = credentials.clientId ?? body.get('client_id') ?? '';
  const clientSecret = credentials.clientSecret ?? body.get('client_secret') ?? '';
  if (clientId !== settings.clientId || !(await sameSecret(clientSecret, settings.clientSecret))) {
    c.header('WWW-Authenticate', 'Basic realm="oidc"');
    return c.json({ error: 'invalid_client' }, 401);
  }
  if (body.get('grant_type') !== 'authorization_code') return c.json({ error: 'unsupported_grant_type' }, 400);
  const code = body.get('code') ?? '';
  if (!pkceChallenge.test(code)) return c.json({ error: 'invalid_grant' }, 400);
  // One statement claims the code: a replay finds no row.
  const row = await c.env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>? RETURNING payload')
    .bind(await hash(code), codePurpose, now()).first<{ payload: string }>();
  if (!row) return c.json({ error: 'invalid_grant' }, 400);
  const stored = await unseal<CodePayload>(row.payload, codePurpose, c.env.TOKEN_ENCRYPTION_KEYS);
  const verifier = body.get('code_verifier') ?? '';
  if (stored.clientId !== clientId || stored.redirectUri !== body.get('redirect_uri')
    || !pkceVerifier.test(verifier)
    || base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))) !== stored.codeChallenge) {
    return c.json({ error: 'invalid_grant' }, 400);
  }
  const user = await c.env.DB.prepare('SELECT id,email,name FROM users WHERE id=?')
    .bind(stored.userId).first<{ id: string; email: string; name: string }>();
  if (!user) return c.json({ error: 'invalid_grant' }, 400);
  const idToken = await signIdToken(settings, { ...stored, userId: user.id, email: user.email, name: user.name });
  const accessToken = randomToken();
  await c.env.DB.prepare('INSERT INTO oauth_states(state_hash,purpose,session_hash,payload,expires_at) VALUES(?,?,?,?,?)')
    .bind(await hash(accessToken), accessPurpose, null,
      await seal({ userId: user.id }, accessPurpose, c.env.TOKEN_ENCRYPTION_KEYS), now() + accessLifetime).run();
  c.header('Cache-Control', 'no-store');
  return c.json({ access_token: accessToken, token_type: 'Bearer', expires_in: accessLifetime,
    id_token: idToken, scope: 'openid email profile' });
});

oidcProvider.get('/userinfo', async c => {
  const header = c.req.header('authorization') ?? '';
  if (!header.startsWith('Bearer ')) return c.json({ error: 'invalid_token' }, 401);
  const row = await c.env.DB.prepare('SELECT payload FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>?')
    .bind(await hash(header.slice(7)), accessPurpose, now()).first<{ payload: string }>();
  if (!row) return c.json({ error: 'invalid_token' }, 401);
  const { userId } = await unseal<{ userId: string }>(row.payload, accessPurpose, c.env.TOKEN_ENCRYPTION_KEYS);
  const user = await c.env.DB.prepare('SELECT id,email,name FROM users WHERE id=?')
    .bind(userId).first<{ id: string; email: string; name: string }>();
  if (!user) return c.json({ error: 'invalid_token' }, 401);
  c.header('Cache-Control', 'no-store');
  return c.json({ sub: user.id, email: user.email, email_verified: true, name: user.name });
});
