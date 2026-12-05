import { beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, exportPKCS8, generateKeyPair, jwtVerify, SignJWT, type JWTPayload } from 'jose';
import { app } from '../apps/gateway/src/index.js';
import { issueNativeSession } from '../apps/gateway/src/native-sessions.js';
import { hash, now, randomToken, unseal } from '../apps/gateway/src/security.js';
import { environment } from './helpers.js';

const appleIssuer = 'https://appleid.apple.com';
const clientId = 'ie.reagent.office';
const teamId = 'A1B2C3D4E5';
const keyId = 'F6G7H8J9K0';
let appleKeys: Awaited<ReturnType<typeof generateKeyPair>>;
let clientKeys: Awaited<ReturnType<typeof generateKeyPair>>;
let appleJwk: Awaited<ReturnType<typeof exportJWK>>;
let googleKeys: Awaited<ReturnType<typeof generateKeyPair>>;
let googleJwk: Awaited<ReturnType<typeof exportJWK>>;
let clientPrivateKey: string;

beforeAll(async () => {
  appleKeys = await generateKeyPair('RS256');
  clientKeys = await generateKeyPair('ES256', { extractable: true });
  appleJwk = await exportJWK(appleKeys.publicKey);
  googleKeys = await generateKeyPair('RS256');
  googleJwk = await exportJWK(googleKeys.publicKey);
  clientPrivateKey = await exportPKCS8(clientKeys.privateKey);
});

async function appleIdentity(nonce: string, subject = 'apple-alice', claims: JWTPayload = {}, badSignature = false) {
  const signingKey = badSignature ? (await generateKeyPair('RS256')).privateKey : appleKeys.privateKey;
  return new SignJWT({ nonce, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'apple-test-key' })
    .setIssuer(appleIssuer)
    .setSubject(subject)
    .setAudience(clientId)
    .setIssuedAt(now())
    .setExpirationTime(now() + 300)
    .sign(signingKey);
}

async function fixture(linkedApple = true) {
  const f = await environment();
  f.env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  f.env.APPLE_LOGIN_CLIENT_ID = clientId;
  f.env.APPLE_LOGIN_TEAM_ID = teamId;
  f.env.APPLE_LOGIN_KEY_ID = keyId;
  f.env.APPLE_LOGIN_PRIVATE_KEY = clientPrivateKey;
  f.db.raw.prepare(`INSERT INTO login_identities(provider,issuer,subject,user_id,created_at)
    VALUES('google','https://accounts.google.com','google-alice','alice',?)`).run(now());
  if (linkedApple) {
    f.db.raw.prepare(`INSERT INTO login_identities(
        provider,issuer,subject,user_id,created_at,provider_credential_encrypted)
      VALUES('apple',?,?,?, ?,NULL)`).run(appleIssuer, 'apple-alice', 'alice', now());
  }

  let exchangedSubject = 'apple-alice';
  let exchangedNonce = '';
  const tokenForms: URLSearchParams[] = [];
  let googleNonce = '';
  let googleSubject = 'google-alice';
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${appleIssuer}/auth/keys`) {
      return Response.json({ keys: [{ ...appleJwk, kid: 'apple-test-key', alg: 'RS256', use: 'sig' }] });
    }
    if (url === 'https://www.googleapis.com/oauth2/v3/certs') {
      return Response.json({ keys: [{ ...googleJwk, kid: 'google-test-key', alg: 'RS256', use: 'sig' }] });
    }
    if (url === 'https://oauth2.googleapis.com/token') {
      const identity = await new SignJWT({
        email: 'alice@example.com', name: 'Alice', email_verified: true, nonce: googleNonce,
      }).setProtectedHeader({ alg: 'RS256', kid: 'google-test-key' })
        .setIssuer('https://accounts.google.com').setSubject(googleSubject)
        .setAudience(f.env.GOOGLE_LOGIN_CLIENT_ID!).setIssuedAt(now()).setExpirationTime(now() + 300)
        .sign(googleKeys.privateKey);
      return Response.json({ id_token: identity, access_token: 'discard-google-access-token' });
    }
    if (url !== `${appleIssuer}/auth/token`) throw new Error(`Unexpected Apple endpoint: ${url}`);
    const form = new URLSearchParams(String(init?.body));
    tokenForms.push(form);
    return Response.json({
      access_token: 'discard-apple-access-token',
      expires_in: 3600,
      id_token: await appleIdentity(exchangedNonce, exchangedSubject),
      refresh_token: 'apple-refresh-token-secret',
      token_type: 'Bearer',
    });
  });
  vi.stubGlobal('fetch', fetch);

  async function start() {
    const response = await app.fetch(new Request(`${f.env.APP_ORIGIN}/auth/native/apple/start`, { method: 'POST' }), f.env);
    return { response, body: await response.json() as { attemptId: string; nonce: string; clientId: string; expiresAt: number } };
  }
  async function complete(attempt: { attemptId: string; nonce: string }, overrides: {
    subject?: string; nonce?: string; email?: string; authorizationCode?: string; badSignature?: boolean;
  } = {}) {
    exchangedNonce = attempt.nonce;
    const identityToken = await appleIdentity(overrides.nonce ?? attempt.nonce, overrides.subject ?? 'apple-alice',
      overrides.email ? { email: overrides.email, email_verified: true } : {}, overrides.badSignature);
    return app.fetch(new Request(`${f.env.APP_ORIGIN}/auth/native/apple/complete`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        attemptId: attempt.attemptId,
        identityToken,
        authorizationCode: overrides.authorizationCode ?? 'apple-single-use-code',
      }),
    }), f.env);
  }
  const nativeRequest = (path: string, accessToken: string, body: unknown) => app.fetch(new Request(`${f.env.APP_ORIGIN}${path}`, {
    method: 'POST', headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }), f.env);
  async function freshGoogleLink(accessToken: string) {
    const state = randomToken();
    const codeVerifier = randomToken();
    const started = await nativeRequest('/auth/native/apple/link/google/start', accessToken,
      { state, codeChallenge: await hash(codeVerifier) });
    const { authorizationURL } = await started.json() as { authorizationURL: string };
    const browser = await app.fetch(new Request(authorizationURL), f.env);
    const provider = new URL(browser.headers.get('location')!);
    googleNonce = provider.searchParams.get('nonce')!;
    const callback = new URL(provider.searchParams.get('redirect_uri')!);
    callback.search = new URLSearchParams({ code: 'google-link-code', state: provider.searchParams.get('state')! }).toString();
    const response = await app.fetch(new Request(callback, {
      headers: { cookie: browser.headers.get('set-cookie')!.split(';')[0]! },
    }), f.env);
    return { response, state, codeVerifier };
  }
  async function prepareAppleLink(accessToken: string, linkCode: string, codeVerifier: string, subject = 'apple-alice') {
    const appleStart = await nativeRequest('/auth/native/apple/link/start', accessToken, { code: linkCode, codeVerifier });
    const attempt = await appleStart.json() as { attemptId: string; nonce: string; clientId: string; expiresAt: number };
    exchangedNonce = attempt.nonce;
    exchangedSubject = subject;
    const response = await nativeRequest('/auth/native/apple/link/prepare', accessToken, {
      attemptId: attempt.attemptId,
      identityToken: await appleIdentity(attempt.nonce, subject),
      authorizationCode: 'apple-link-code',
    });
    return { appleStart, attempt, response };
  }
  return {
    ...f, fetch, tokenForms, start, complete, nativeRequest, freshGoogleLink, prepareAppleLink,
    exchangeAs(subject: string, nonce: string) { exchangedSubject = subject; exchangedNonce = nonce; },
    googleAs(subject: string) { googleSubject = subject; },
  };
}

describe('native Sign in with Apple', () => {
  it('issues a device session only after validating both Apple identity tokens and retaining the refresh credential', async () => {
    const f = await fixture();
    const { response: startResponse, body: attempt } = await f.start();
    expect(startResponse.status).toBe(200);
    expect(attempt).toMatchObject({
      attemptId: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
      nonce: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
      clientId,
      expiresAt: expect.any(Number),
    });

    const response = await f.complete(attempt, { email: 'someone-else@example.com' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      deviceId: expect.any(String),
      accessToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
      refreshToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
    });
    expect(f.tokenForms).toHaveLength(1);
    const form = f.tokenForms[0]!;
    expect(form.get('client_id')).toBe(clientId);
    expect(form.get('code')).toBe('apple-single-use-code');
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.has('redirect_uri')).toBe(false);
    const clientSecret = form.get('client_secret')!;
    const verifiedSecret = await jwtVerify(clientSecret, clientKeys.publicKey, {
      issuer: teamId, subject: clientId, audience: appleIssuer, algorithms: ['ES256'],
    });
    expect(verifiedSecret.protectedHeader.kid).toBe(keyId);

    const savedIdentity = f.db.raw.prepare(`SELECT user_id,provider_credential_encrypted FROM login_identities
      WHERE provider='apple' AND issuer=? AND subject=?`).get(appleIssuer, 'apple-alice');
    if (!savedIdentity || typeof savedIdentity.provider_credential_encrypted !== 'string') {
      throw new Error('Expected a retained encrypted Apple credential');
    }
    expect(savedIdentity.user_id).toBe('alice');
    expect(savedIdentity.provider_credential_encrypted).not.toContain('apple-refresh-token-secret');
    expect(await unseal(savedIdentity.provider_credential_encrypted,
      `apple-credential:${appleIssuer}:apple-alice`, f.env.TOKEN_ENCRYPTION_KEYS))
      .toMatchObject({ refreshToken: 'apple-refresh-token-secret' });
    expect(f.db.raw.prepare("SELECT user_id,token_kind FROM sessions WHERE token_kind='ios'").get())
      .toEqual({ user_id: 'alice', token_kind: 'ios' });
    expect((await f.complete(attempt)).status).toBe(400);
    expect(f.tokenForms).toHaveLength(1);
  });

  it('leaves an attempt usable after a token with the wrong nonce', async () => {
    const f = await fixture();
    const { body: attempt } = await f.start();
    expect((await f.complete(attempt, { nonce: 'wrong-nonce' })).status).toBe(403);
    expect(f.tokenForms).toHaveLength(0);
    expect((await f.complete(attempt)).status).toBe(200);
    expect(f.tokenForms).toHaveLength(1);
  });

  it('rejects an unlinked Apple subject before sending its code to Apple', async () => {
    const f = await fixture();
    const { body: attempt } = await f.start();
    expect((await f.complete(attempt, { subject: 'unlinked-apple-user' })).status).toBe(403);
    expect(f.tokenForms).toHaveLength(0);
    expect(f.db.raw.prepare("SELECT COUNT(*) AS n FROM sessions WHERE token_kind='ios'").get()?.n).toBe(0);
  });

  it('rejects an identity token signed by an untrusted key', async () => {
    const f = await fixture();
    const { body: attempt } = await f.start();
    expect((await f.complete(attempt, { badSignature: true })).status).toBe(403);
    expect(f.tokenForms).toHaveLength(0);
    expect(f.db.raw.prepare("SELECT COUNT(*) AS n FROM sessions WHERE token_kind='ios'").get()?.n).toBe(0);
  });

  it('rejects an Apple token exchange that resolves to another subject', async () => {
    const f = await fixture();
    const { body: attempt } = await f.start();
    f.exchangeAs('another-apple-user', attempt.nonce);
    expect((await f.complete(attempt)).status).toBe(502);
    expect(f.db.raw.prepare(`SELECT provider_credential_encrypted FROM login_identities
      WHERE provider='apple'`).get()?.provider_credential_encrypted).toBeNull();
    expect(f.db.raw.prepare("SELECT COUNT(*) AS n FROM sessions WHERE token_kind='ios'").get()?.n).toBe(0);
  });

  it('consumes an Apple attempt once when completion requests race', async () => {
    const f = await fixture();
    const { body: attempt } = await f.start();
    const responses = await Promise.all([f.complete(attempt), f.complete(attempt)]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 400]);
    expect(f.tokenForms).toHaveLength(1);
    expect(f.db.raw.prepare("SELECT COUNT(*) AS n FROM sessions WHERE token_kind='ios'").get()?.n).toBe(1);
  });

  it('keeps Apple sign-in unavailable until both provider configuration and a pilot organisation are present', async () => {
    const f = await fixture();
    f.env.NATIVE_IOS_ORGANISATIONS = '';
    expect((await f.start()).response.status).toBe(503);
    f.env.NATIVE_IOS_ORGANISATIONS = 'org-a';
    f.env.APPLE_LOGIN_PRIVATE_KEY = undefined;
    expect((await f.start()).response.status).toBe(503);
    expect(f.db.raw.prepare("SELECT COUNT(*) AS n FROM oauth_states WHERE purpose='login:native:apple'").get()?.n).toBe(0);
  });
});

describe('linking Apple to an existing Google account', () => {
  it('requires fresh Google reauthentication and explicit confirmation before attaching Apple', async () => {
    const f = await fixture(false);
    const credentials = await issueNativeSession(f.env, 'alice');
    const google = await f.freshGoogleLink(credentials.accessToken);
    expect(google.response.status).toBe(303);
    const googleCallback = new URL(google.response.headers.get('location')!);
    expect(googleCallback.pathname).toBe('/ios/auth/callback');
    expect(googleCallback.searchParams.get('state')).toBe(google.state);
    const linkCode = googleCallback.searchParams.get('code')!;

    const prepared = await f.prepareAppleLink(credentials.accessToken, linkCode, google.codeVerifier);
    expect(prepared.appleStart.status).toBe(200);
    expect(prepared.response.status).toBe(200);
    const confirmation = await prepared.response.json() as { confirmationId: string; provider: string; expiresAt: number };
    expect(confirmation).toEqual({
      confirmationId: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
      provider: 'apple',
      expiresAt: expect.any(Number),
    });
    expect(f.db.raw.prepare("SELECT COUNT(*) AS n FROM login_identities WHERE provider='apple'").get()?.n).toBe(0);

    expect((await f.nativeRequest('/auth/native/apple/link/confirm', credentials.accessToken,
      { confirmationId: confirmation.confirmationId, confirmed: false })).status).toBe(400);
    const confirmed = await f.nativeRequest('/auth/native/apple/link/confirm', credentials.accessToken,
      { confirmationId: confirmation.confirmationId, confirmed: true });
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toEqual({ linked: true, provider: 'apple' });
    const identity = f.db.raw.prepare(`SELECT user_id,provider_credential_encrypted FROM login_identities
      WHERE provider='apple' AND issuer=? AND subject=?`).get(appleIssuer, 'apple-alice');
    expect(identity?.user_id).toBe('alice');
    expect(identity?.provider_credential_encrypted).not.toContain('apple-refresh-token-secret');
    expect(f.db.raw.prepare("SELECT action,target_id,outcome FROM audit_events WHERE action='login_identity_link'").get())
      .toEqual({ action: 'login_identity_link', target_id: 'apple', outcome: 'success' });
  });

  it('rejects Google reauthentication with a subject that is not attached to the target user', async () => {
    const f = await fixture(false);
    f.googleAs('google-someone-else');
    const credentials = await issueNativeSession(f.env, 'alice');
    const google = await f.freshGoogleLink(credentials.accessToken);
    expect(google.response.status).toBe(303);
    const callback = new URL(google.response.headers.get('location')!);
    expect(callback.searchParams.get('error')).toBe('sign_in_failed');
    expect(callback.searchParams.get('code')).toBeNull();
    expect(f.db.raw.prepare("SELECT COUNT(*) AS n FROM oauth_states WHERE purpose='link:native:apple:grant'").get()?.n).toBe(0);
  });

  it('binds the fresh-Google grant to the native device that requested it', async () => {
    const f = await fixture(false);
    const first = await issueNativeSession(f.env, 'alice');
    const second = await issueNativeSession(f.env, 'alice');
    const google = await f.freshGoogleLink(first.accessToken);
    const code = new URL(google.response.headers.get('location')!).searchParams.get('code')!;
    expect((await f.nativeRequest('/auth/native/apple/link/start', second.accessToken,
      { code, codeVerifier: google.codeVerifier })).status).toBe(403);
    expect((await f.nativeRequest('/auth/native/apple/link/start', first.accessToken,
      { code, codeVerifier: google.codeVerifier })).status).toBe(200);
  });

  it('does not consume the fresh-Google grant when application PKCE verification fails', async () => {
    const f = await fixture(false);
    const credentials = await issueNativeSession(f.env, 'alice');
    const google = await f.freshGoogleLink(credentials.accessToken);
    const code = new URL(google.response.headers.get('location')!).searchParams.get('code')!;
    expect((await f.nativeRequest('/auth/native/apple/link/start', credentials.accessToken,
      { code, codeVerifier: randomToken() })).status).toBe(403);
    expect((await f.nativeRequest('/auth/native/apple/link/start', credentials.accessToken,
      { code, codeVerifier: google.codeVerifier })).status).toBe(200);
  });

  it('fails closed when the verified Apple subject belongs to another user', async () => {
    const f = await fixture(false);
    f.db.raw.prepare(`INSERT INTO login_identities(provider,issuer,subject,user_id,created_at)
      VALUES('apple',?,?,?,?)`).run(appleIssuer, 'apple-conflict', 'bob', now());
    const credentials = await issueNativeSession(f.env, 'alice');
    const google = await f.freshGoogleLink(credentials.accessToken);
    const callback = new URL(google.response.headers.get('location')!);
    const prepared = await f.prepareAppleLink(credentials.accessToken,
      callback.searchParams.get('code')!, google.codeVerifier, 'apple-conflict');
    expect(prepared.response.status).toBe(409);
    expect(f.tokenForms).toHaveLength(0);
    expect(f.db.raw.prepare(`SELECT user_id FROM login_identities
      WHERE provider='apple' AND issuer=? AND subject='apple-conflict'`).get(appleIssuer)?.user_id).toBe('bob');
  });

  it('atomically permits only one confirmation when link requests race', async () => {
    const f = await fixture(false);
    const credentials = await issueNativeSession(f.env, 'alice');
    const google = await f.freshGoogleLink(credentials.accessToken);
    const callback = new URL(google.response.headers.get('location')!);
    const prepared = await f.prepareAppleLink(credentials.accessToken,
      callback.searchParams.get('code')!, google.codeVerifier);
    const confirmation = await prepared.response.json() as { confirmationId: string };
    const confirm = () => f.nativeRequest('/auth/native/apple/link/confirm', credentials.accessToken,
      { confirmationId: confirmation.confirmationId, confirmed: true });
    const responses = await Promise.all([confirm(), confirm()]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 400]);
    expect(f.db.raw.prepare("SELECT COUNT(*) AS n FROM login_identities WHERE provider='apple'").get()?.n).toBe(1);
  });
});

async function invitationFixture(email = 'new-person@example.com', subject = 'apple-new-person') {
  const f = await fixture(false);
  const invitationToken = randomToken();
  const invitationId = `invite_${crypto.randomUUID()}`;
  f.db.raw.prepare(`INSERT INTO invitations(
      id,organisation_id,email,role,token_hash,created_by,expires_at)
    VALUES(?,?,?,?,?,?,?)`)
    .run(invitationId, 'org-a', email, 'member', await hash(invitationToken), 'alice', now() + 3600);
  const sent: Array<{ to: string; from: string; subject: string; text: string; html: string }> = [];
  f.env.INVITATION_EMAIL_FROM = 'invites@example.com';
  f.env.INVITATION_EMAIL = {
    send: vi.fn(async message => {
      sent.push(message);
      return { messageId: `message-${sent.length}` };
    }),
  };
  const post = (path: string, body: unknown) => app.fetch(new Request(`${f.env.APP_ORIGIN}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }), f.env);
  async function start() {
    const response = await post('/auth/native/apple/invitation/start', { invitationToken });
    return { response, body: await response.json() as { accepted: boolean; challengeId: string } };
  }
  const lastCode = () => /\b(\d{8})\b/u.exec(sent.at(-1)?.text ?? '')?.[1] ?? '';
  async function verifiedEmail(challengeId: string, code = lastCode()) {
    const response = await post('/auth/native/apple/invitation/verify', { invitationToken, challengeId, code });
    return { response, body: await response.json() as { verified: boolean; emailProof: string; expiresAt: number } };
  }
  async function appleStart(emailProof: string) {
    const response = await post('/auth/native/apple/invitation/apple/start', { invitationToken, emailProof });
    return { response, body: await response.json() as { attemptId: string; nonce: string; clientId: string; expiresAt: number } };
  }
  async function complete(attempt: { attemptId: string; nonce: string }) {
    f.exchangeAs(subject, attempt.nonce);
    return post('/auth/native/apple/invitation/apple/complete', {
      invitationToken,
      attemptId: attempt.attemptId,
      identityToken: await appleIdentity(attempt.nonce, subject, {
        // Apple-provided email is deliberately ignored in favour of the proved invitation address.
        email: 'untrusted-apple-address@example.net', email_verified: true,
      }),
      authorizationCode: 'apple-invitation-code',
    });
  }
  return { ...f, invitationToken, invitationId, sent, post, start, lastCode, verifiedEmail, appleStart, complete, subject };
}

describe('native Apple invitation enrolment', () => {
  it('proves the invitation address before atomically creating an Apple account and workspace', async () => {
    const f = await invitationFixture();
    const started = await f.start();
    expect(started.response.status).toBe(202);
    expect(started.body).toEqual({
      accepted: true,
      challengeId: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
    });
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toMatchObject({ to: 'new-person@example.com', from: 'invites@example.com' });
    expect(f.lastCode()).toMatch(/^\d{8}$/u);

    const proved = await f.verifiedEmail(started.body.challengeId);
    expect(proved.response.status).toBe(200);
    expect(proved.body).toMatchObject({
      verified: true,
      emailProof: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
      expiresAt: expect.any(Number),
    });
    const apple = await f.appleStart(proved.body.emailProof);
    expect(apple.response.status).toBe(200);
    expect(apple.body).toMatchObject({ clientId, expiresAt: proved.body.expiresAt });

    const completed = await f.complete(apple.body);
    expect(completed.status).toBe(200);
    expect(await completed.json()).toMatchObject({
      accessToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
      refreshToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
      deviceId: expect.any(String),
    });
    const created = f.db.raw.prepare(`SELECT u.id,u.email,m.organisation_id,m.role,w.id AS workspace_id
      FROM users u JOIN memberships m ON m.user_id=u.id JOIN workspaces w ON w.user_id=u.id
      WHERE u.email=?`).get('new-person@example.com');
    expect(created).toMatchObject({ email: 'new-person@example.com', organisation_id: 'org-a', role: 'member' });
    expect(created?.workspace_id).toEqual(expect.any(String));
    const identity = f.db.raw.prepare(`SELECT user_id,provider_credential_encrypted FROM login_identities
      WHERE provider='apple' AND issuer=? AND subject=?`).get(appleIssuer, f.subject);
    expect(identity?.user_id).toBe(created?.id);
    expect(identity?.provider_credential_encrypted).not.toContain('apple-refresh-token-secret');
    expect(f.db.raw.prepare('SELECT redeemed_at FROM invitations WHERE id=?').get(f.invitationId)?.redeemed_at)
      .toEqual(expect.any(Number));
    expect(f.db.raw.prepare("SELECT COUNT(*) AS n FROM oauth_states WHERE purpose LIKE 'invite:apple:%'").get()?.n).toBe(0);
  });

  it('enforces the resend delay, rotates the code, and allows no more than five failed proofs', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-24T12:00:00Z'));
    try {
      const f = await invitationFixture();
      const started = await f.start();
      const firstCode = f.lastCode();
      expect((await f.post('/auth/native/apple/invitation/resend', {
        invitationToken: f.invitationToken, challengeId: started.body.challengeId,
      })).status).toBe(202);
      expect(f.sent).toHaveLength(1);

      vi.advanceTimersByTime(61_000);
      expect((await f.post('/auth/native/apple/invitation/resend', {
        invitationToken: f.invitationToken, challengeId: started.body.challengeId,
      })).status).toBe(202);
      expect(f.sent).toHaveLength(2);
      const secondCode = f.lastCode();
      expect(secondCode).not.toBe(firstCode);
      expect((await f.verifiedEmail(started.body.challengeId, firstCode)).response.status).toBe(400);
      for (let attempt = 1; attempt < 5; attempt += 1) {
        expect((await f.verifiedEmail(started.body.challengeId, '99999999')).response.status).toBe(400);
      }
      expect((await f.verifiedEmail(started.body.challengeId, secondCode)).response.status).toBe(400);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses indistinguishable stable acceptance for an invalid invitation without sending mail', async () => {
    const f = await invitationFixture();
    const invalidToken = randomToken();
    const first = await f.post('/auth/native/apple/invitation/start', { invitationToken: invalidToken });
    const second = await f.post('/auth/native/apple/invitation/start', { invitationToken: invalidToken });
    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    expect(await first.json()).toEqual(await second.json());
    expect(f.sent).toHaveLength(0);
  });

  it('requires an explicit linking flow when the proved invitation email already owns an account', async () => {
    const f = await invitationFixture('alice@example.com');
    const started = await f.start();
    const response = await f.verifiedEmail(started.body.challengeId);
    expect(response.response.status).toBe(409);
    expect(f.db.raw.prepare("SELECT COUNT(*) AS n FROM login_identities WHERE provider='apple'").get()?.n).toBe(0);
    expect(f.db.raw.prepare('SELECT redeemed_at FROM invitations WHERE id=?').get(f.invitationId)?.redeemed_at).toBeNull();
  });

  it('fails closed before Apple code exchange if the subject belongs to another account', async () => {
    const f = await invitationFixture();
    f.db.raw.prepare(`INSERT INTO login_identities(provider,issuer,subject,user_id,created_at)
      VALUES('apple',?,?,?,?)`).run(appleIssuer, f.subject, 'bob', now());
    const started = await f.start();
    const proved = await f.verifiedEmail(started.body.challengeId);
    const apple = await f.appleStart(proved.body.emailProof);
    const response = await f.complete(apple.body);
    expect(response.status).toBe(409);
    expect(f.tokenForms).toHaveLength(0);
    expect(f.db.raw.prepare('SELECT redeemed_at FROM invitations WHERE id=?').get(f.invitationId)?.redeemed_at).toBeNull();
  });

  it('revalidates pilot eligibility before consuming the Apple authorisation code', async () => {
    const f = await invitationFixture();
    const started = await f.start();
    const proved = await f.verifiedEmail(started.body.challengeId);
    const apple = await f.appleStart(proved.body.emailProof);
    f.env.NATIVE_IOS_ORGANISATIONS = 'org-b';
    const response = await f.complete(apple.body);
    expect(response.status).toBe(409);
    expect(f.tokenForms).toHaveLength(0);
    expect(f.db.raw.prepare('SELECT redeemed_at FROM invitations WHERE id=?').get(f.invitationId)?.redeemed_at).toBeNull();
  });

  it('consumes the Apple attempt and invitation once when completion requests race', async () => {
    const f = await invitationFixture();
    const started = await f.start();
    const proved = await f.verifiedEmail(started.body.challengeId);
    const apple = await f.appleStart(proved.body.emailProof);
    const responses = await Promise.all([f.complete(apple.body), f.complete(apple.body)]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 400]);
    expect(f.tokenForms).toHaveLength(1);
    expect(f.db.raw.prepare('SELECT COUNT(*) AS n FROM users WHERE email=?').get('new-person@example.com')?.n).toBe(1);
    expect(f.db.raw.prepare("SELECT COUNT(*) AS n FROM login_identities WHERE provider='apple' AND subject=?")
      .get(f.subject)?.n).toBe(1);
  });

  it('removes the email proof when the configured sender rejects delivery', async () => {
    const f = await invitationFixture();
    f.env.INVITATION_EMAIL = { send: vi.fn(async () => Promise.reject(new Error('provider unavailable'))) };
    const response = await f.start();
    expect(response.response.status).toBe(503);
    expect(f.db.raw.prepare("SELECT COUNT(*) AS n FROM oauth_states WHERE purpose='invite:apple:email'").get()?.n).toBe(0);
    expect(f.db.raw.prepare('SELECT redeemed_at FROM invitations WHERE id=?').get(f.invitationId)?.redeemed_at).toBeNull();
  });
});

describe('Apple-fresh proof for sensitive native account operations', () => {
  it('binds reauthentication to the current device and permits one explicit ownership transfer', async () => {
    const f = await fixture();
    f.db.raw.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)')
      .run('charlie', 'charlie@example.com', 'Charlie', now());
    f.db.raw.prepare("INSERT INTO memberships(organisation_id,user_id,role,status) VALUES('org-a','charlie','member','active')").run();
    const credentials = await issueNativeSession(f.env, 'alice');
    const post = (path: string, body: unknown) => app.fetch(new Request(`${f.env.APP_ORIGIN}/api/mobile/v1${path}`, {
      method: 'POST', headers: {
        authorization: `Bearer ${credentials.accessToken}`, 'content-type': 'application/json',
      }, body: JSON.stringify(body),
    }), f.env);

    const started = await post('/account/fresh-auth/apple/start', {});
    expect(started.status).toBe(200);
    const attempt = await started.json() as { attemptId: string; nonce: string; clientId: string };
    f.exchangeAs('apple-alice', attempt.nonce);
    const completed = await post('/account/fresh-auth/apple/complete', {
      attemptId: attempt.attemptId,
      identityToken: await appleIdentity(attempt.nonce),
      authorizationCode: 'fresh-apple-code',
    });
    expect(completed.status).toBe(200);
    const proof = await completed.json() as { freshAuthProof: string; provider: string };
    expect(proof).toMatchObject({
      freshAuthProof: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u), provider: 'apple',
    });

    const transferred = await post('/account/ownership-transfer', {
      organisationId: 'org-a', targetUserId: 'charlie', freshAuthProof: proof.freshAuthProof, confirmed: true,
    });
    expect(transferred.status).toBe(200);
    expect(f.db.raw.prepare("SELECT user_id,role FROM memberships WHERE organisation_id='org-a' AND role='owner'").all())
      .toEqual([{ user_id: 'charlie', role: 'owner' }]);
    expect((await post('/account/ownership-transfer', {
      organisationId: 'org-a', targetUserId: 'charlie', freshAuthProof: proof.freshAuthProof, confirmed: true,
    })).status).toBe(403);
  });
});
