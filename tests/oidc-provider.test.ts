import { beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair, jwtVerify } from 'jose';
import { app } from '../apps/gateway/src/index.js';
import { accountRequest, environment } from './helpers.js';
import { base64url, randomToken } from '../apps/gateway/src/security.js';

const redirectUri = 'https://sign.example.com/api/auth/callback/sso';
let privateJwk: Record<string, unknown>;
let publicKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  publicKey = pair.publicKey;
  privateJwk = { ...(await exportJWK(pair.privateKey)), kid: 'test-oidc' };
});

async function fixture() {
  const f = await environment();
  f.env.OIDC_CLIENT_ID = 'signudoc';
  f.env.OIDC_CLIENT_SECRET = 'signudoc-secret';
  f.env.OIDC_REDIRECT_URIS = redirectUri;
  f.env.OIDC_SIGNING_KEY = JSON.stringify(privateJwk);
  const verifier = randomToken();
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  return { ...f, verifier, challenge };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function authorize(f: Fixture, overrides: Record<string, string> = {}, signedIn = true) {
  const url = new URL('https://office.example.com/oidc/authorize');
  const params: Record<string, string> = {
    client_id: 'signudoc', redirect_uri: redirectUri, response_type: 'code', scope: 'openid email profile',
    state: 'state-1', nonce: 'nonce-1', code_challenge: f.challenge, code_challenge_method: 'S256', ...overrides,
  };
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return app.fetch(new Request(url, { headers: signedIn ? { cookie: '__Host-office_session=alice' } : {} }), f.env);
}

function exchange(f: Fixture, code: string, overrides: Record<string, string> = {}, secret = 'signudoc-secret') {
  const body = new URLSearchParams({
    grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: f.verifier, ...overrides,
  });
  return app.fetch(new Request('https://office.example.com/oidc/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${btoa(`signudoc:${secret}`)}` },
    body: body.toString(),
  }), f.env);
}

async function issuedCode(f: Fixture): Promise<string> {
  const response = await authorize(f);
  expect(response.status).toBe(303);
  return new URL(response.headers.get('location')!).searchParams.get('code')!;
}

describe('OIDC provider', () => {
  it('publishes discovery and only the public signing key', async () => {
    const f = await fixture();
    const discovery = await (await app.fetch(new Request('https://office.example.com/oidc/.well-known/openid-configuration'), f.env)).json() as Record<string, unknown>;
    expect(discovery.issuer).toBe('https://office.example.com/oidc');
    expect(discovery.authorization_endpoint).toBe('https://office.example.com/oidc/authorize');
    expect(discovery.code_challenge_methods_supported).toEqual(['S256']);
    const jwks = await (await app.fetch(new Request('https://office.example.com/oidc/jwks.json'), f.env)).json() as { keys: Record<string, unknown>[] };
    expect(jwks.keys[0]).toMatchObject({ kty: 'RSA', kid: 'test-oidc', alg: 'RS256', use: 'sig' });
    expect(jwks.keys[0]!.d).toBeUndefined();
  });

  it('issues a code and an ID token bound to the signed-in user', async () => {
    const f = await fixture();
    const authorizeResponse = await authorize(f);
    expect(authorizeResponse.status).toBe(303);
    const location = new URL(authorizeResponse.headers.get('location')!);
    expect(location.origin + location.pathname).toBe(redirectUri);
    expect(location.searchParams.get('state')).toBe('state-1');
    const tokenResponse = await exchange(f, location.searchParams.get('code')!);
    expect(tokenResponse.status).toBe(200);
    const token = await tokenResponse.json() as { id_token: string; access_token: string; token_type: string };
    expect(token.token_type).toBe('Bearer');
    const { payload } = await jwtVerify(token.id_token, publicKey, {
      issuer: 'https://office.example.com/oidc', audience: 'signudoc',
    });
    expect(payload).toMatchObject({ sub: 'alice', email: 'alice@example.com', email_verified: true, name: 'alice', nonce: 'nonce-1' });
    const userinfo = await app.fetch(new Request('https://office.example.com/oidc/userinfo', {
      headers: { authorization: `Bearer ${token.access_token}` },
    }), f.env);
    expect(await userinfo.json()).toMatchObject({ sub: 'alice', email: 'alice@example.com', email_verified: true });
  });

  it('accepts each code once', async () => {
    const f = await fixture();
    const code = await issuedCode(f);
    expect((await exchange(f, code)).status).toBe(200);
    const replay = await exchange(f, code);
    expect(replay.status).toBe(400);
    expect(await replay.json()).toEqual({ error: 'invalid_grant' });
  });

  it('refuses a wrong client secret, redirect address and PKCE verifier', async () => {
    const f = await fixture();
    expect((await exchange(f, await issuedCode(f), {}, 'wrong-secret')).status).toBe(401);
    const unregistered = await authorize(f, { redirect_uri: 'https://attacker.example.com/callback' });
    expect(unregistered.status).toBe(400);
    const code = await issuedCode(f);
    const badVerifier = await exchange(f, code, { code_verifier: randomToken() });
    expect(badVerifier.status).toBe(400);
    expect(await badVerifier.json()).toEqual({ error: 'invalid_grant' });
  });

  it('sends a signer without a session to Reagent and remembers the request', async () => {
    const f = await fixture();
    const response = await authorize(f, {}, false);
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('https://office.example.com');
    const cookie = response.headers.get('set-cookie')!;
    expect(cookie).toContain('__Host-office_oidc_return=');
    expect(cookie).toContain('Max-Age=600');
  });

  it('requires PKCE with S256', async () => {
    const f = await fixture();
    const response = await authorize(f, { code_challenge: '', code_challenge_method: '' });
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location')!);
    expect(location.searchParams.get('error')).toBe('invalid_request');
    expect(location.searchParams.get('state')).toBe('state-1');
  });

  it('is unavailable until configured', async () => {
    const f = await environment();
    const response = await app.fetch(accountRequest('/oidc/.well-known/openid-configuration'), f.env);
    expect(response.status).toBe(503);
  });

  it('revokes access tokens when the browser session ends or membership lapses', async () => {
    const f = await fixture();
    const code = await issuedCode(f);
    const tokenResponse = await exchange(f, code);
    expect(tokenResponse.status).toBe(200);
    const token = await tokenResponse.json() as { access_token: string };
    const userinfo = () => app.fetch(new Request('https://office.example.com/oidc/userinfo', {
      headers: { authorization: `Bearer ${token.access_token}` },
    }), f.env);
    expect((await userinfo()).status).toBe(200);
    // Logout deletes the browser session; the access token must die with it.
    f.db.raw.prepare('DELETE FROM sessions').run();
    expect((await userinfo()).status).toBe(401);
  });

  it('refuses token exchange once the authorizing session is gone', async () => {
    const f = await fixture();
    const code = await issuedCode(f);
    f.db.raw.prepare('DELETE FROM sessions').run();
    const tokenResponse = await exchange(f, code);
    expect(tokenResponse.status).toBe(400);
    expect(await tokenResponse.json()).toEqual({ error: 'invalid_grant' });
  });

  it('accepts client secrets containing colons and rejects malformed Basic credentials', async () => {
    const f = await fixture();
    f.env.OIDC_CLIENT_SECRET = 'secret:with:colons';
    const code = await issuedCode(f);
    expect((await exchange(f, code, {}, 'secret:with:colons')).status).toBe(200);
    const malformed = await app.fetch(new Request('https://office.example.com/oidc/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: 'Basic !!!not-base64!!!' },
      body: 'grant_type=authorization_code',
    }), f.env);
    expect(malformed.status).toBe(401);
    expect(await malformed.json()).toEqual({ error: 'invalid_client' });
  });

  it('rejects unsupported scopes at authorize', async () => {
    const f = await fixture();
    const response = await authorize(f, { scope: 'openid admin' });
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location')!);
    expect(location.searchParams.get('error')).toBe('invalid_scope');
  });

  it('requires openid and returns only claims covered by the granted scopes', async () => {
    const f = await fixture();
    const missingOpenid = await authorize(f, { scope: 'email profile' });
    expect(new URL(missingOpenid.headers.get('location')!).searchParams.get('error')).toBe('invalid_scope');

    const authorizeResponse = await authorize(f, { scope: 'openid' });
    const code = new URL(authorizeResponse.headers.get('location')!).searchParams.get('code')!;
    const tokenResponse = await exchange(f, code);
    expect(tokenResponse.status).toBe(200);
    const token = await tokenResponse.json() as { id_token: string; access_token: string; scope: string };
    expect(token.scope).toBe('openid');
    const { payload } = await jwtVerify(token.id_token, publicKey, {
      issuer: 'https://office.example.com/oidc', audience: 'signudoc',
    });
    expect(payload.email).toBeUndefined();
    expect(payload.name).toBeUndefined();
    const userinfo = await app.fetch(new Request('https://office.example.com/oidc/userinfo', {
      headers: { authorization: `Bearer ${token.access_token}` },
    }), f.env);
    expect(await userinfo.json()).toEqual({ sub: 'alice' });
  });

  it('serves discovery in shared workspace routing', async () => {
    const f = await fixture();
    f.env.WORKSPACE_ROUTING = 'shared';
    const response = await app.fetch(new Request('https://office.example.com/oidc/.well-known/openid-configuration'), f.env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ issuer: 'https://office.example.com/oidc' });
    const jwks = await app.fetch(new Request('https://office.example.com/oidc/jwks.json'), f.env);
    expect(jwks.status).toBe(200);
  });
});
