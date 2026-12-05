import { beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { app } from '../apps/gateway/src/index.js';
import { issueNativeSession, type NativeCredentials } from '../apps/gateway/src/native-sessions.js';
import { hash, now, randomToken } from '../apps/gateway/src/security.js';
import { environment } from './helpers.js';

let googleKeys: Awaited<ReturnType<typeof generateKeyPair>>;
let googleJwk: Awaited<ReturnType<typeof exportJWK>>;

beforeAll(async () => {
  googleKeys = await generateKeyPair('RS256');
  googleJwk = await exportJWK(googleKeys.publicKey);
});

async function fixture() {
  const f = await environment();
  f.env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  f.db.raw.prepare(`INSERT INTO login_identities(provider,issuer,subject,user_id,created_at)
    VALUES('google','https://accounts.google.com','google-alice','alice',?)`).run(now());
  for (const userId of ['charlie', 'dana']) {
    f.db.raw.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)')
      .run(userId, `${userId}@example.com`, userId, now());
    f.db.raw.prepare("INSERT INTO memberships(organisation_id,user_id,role,status) VALUES('org-a',?,'member','active')")
      .run(userId);
  }
  const credentials = await issueNativeSession(f.env, 'alice');
  const mobileRequest = (path: string, session: NativeCredentials, method = 'GET', body?: unknown) =>
    app.fetch(new Request(`${f.env.APP_ORIGIN}/api/mobile/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${session.accessToken}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), f.env);

  let googleNonce = '';
  let googleSubject = 'google-alice';
  const fetch = vi.fn(async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === 'https://www.googleapis.com/oauth2/v3/certs') {
      return Response.json({ keys: [{ ...googleJwk, kid: 'google-account-key', alg: 'RS256', use: 'sig' }] });
    }
    if (url === 'https://oauth2.googleapis.com/token') {
      const identity = await new SignJWT({
        email: 'alice@example.com', name: 'Alice', email_verified: true, nonce: googleNonce,
      }).setProtectedHeader({ alg: 'RS256', kid: 'google-account-key' })
        .setIssuer('https://accounts.google.com').setSubject(googleSubject)
        .setAudience(f.env.GOOGLE_LOGIN_CLIENT_ID!).setIssuedAt(now()).setExpirationTime(now() + 300)
        .sign(googleKeys.privateKey);
      return Response.json({ id_token: identity, access_token: 'discard-access-token' });
    }
    throw new Error(`Unexpected endpoint ${url}`);
  });
  vi.stubGlobal('fetch', fetch);

  async function freshGoogle(session = credentials) {
    const state = randomToken();
    const codeVerifier = randomToken();
    const start = await mobileRequest('/account/fresh-auth/google/start', session, 'POST', {
      state, codeChallenge: await hash(codeVerifier),
    });
    const { authorizationURL } = await start.json() as { authorizationURL: string };
    const browser = await app.fetch(new Request(authorizationURL), f.env);
    const provider = new URL(browser.headers.get('location')!);
    googleNonce = provider.searchParams.get('nonce')!;
    const callback = new URL(provider.searchParams.get('redirect_uri')!);
    callback.search = new URLSearchParams({ code: 'fresh-google-code', state: provider.searchParams.get('state')! }).toString();
    const response = await app.fetch(new Request(callback, {
      headers: { cookie: browser.headers.get('set-cookie')!.split(';')[0]! },
    }), f.env);
    const redirect = new URL(response.headers.get('location')!);
    const code = redirect.searchParams.get('code');
    if (!code) return { start, browser, response, redirect, proofResponse: null };
    const proofResponse = await mobileRequest('/account/fresh-auth/google/complete', session, 'POST', {
      code, codeVerifier,
    });
    return { start, browser, response, redirect, proofResponse };
  }
  return {
    ...f, credentials, mobileRequest, freshGoogle,
    googleAs(subject: string) { googleSubject = subject; },
  };
}

describe('native account deletion prerequisites', () => {
  it('reports sole-owner blockers and transfer candidates across every active organisation', async () => {
    const f = await fixture();
    f.db.raw.prepare('INSERT INTO organisations VALUES(?,?,?,?,NULL)').run('org-c', 'Off-pilot Agency', 2, now());
    f.db.raw.prepare("INSERT INTO memberships(organisation_id,user_id,role,status) VALUES('org-c','alice','owner','active')").run();
    const response = await f.mobileRequest('/account/deletion-eligibility', f.credentials);
    expect(response.status).toBe(200);
    const body = await response.json() as {
      eligibleForDeletion: boolean;
      blockers: Array<{ organisationId: string; code: string; transferCandidateCount: number }>;
      organisations: Array<{ organisationId: string; transferCandidates: Array<{ userId: string }> }>;
    };
    expect(body.eligibleForDeletion).toBe(false);
    expect(body.blockers).toEqual(expect.arrayContaining([
      expect.objectContaining({ organisationId: 'org-a', code: 'sole_active_owner', transferCandidateCount: 2 }),
      expect.objectContaining({ organisationId: 'org-c', code: 'sole_active_owner', transferCandidateCount: 0 }),
    ]));
    expect(body.organisations.find(row => row.organisationId === 'org-a')?.transferCandidates.map(row => row.userId))
      .toEqual(['charlie', 'dana']);
  });

  it('reauthenticates with the attached Google subject and atomically transfers ownership', async () => {
    const f = await fixture();
    const fresh = await f.freshGoogle();
    expect(fresh.start.status).toBe(200);
    expect(fresh.response.status).toBe(303);
    expect(fresh.redirect.pathname).toBe('/ios/auth/callback');
    expect(fresh.proofResponse?.status).toBe(200);
    const proof = await fresh.proofResponse!.json() as { freshAuthProof: string; provider: string; expiresAt: number };
    expect(proof).toMatchObject({
      freshAuthProof: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u), provider: 'google', expiresAt: expect.any(Number),
    });

    const transferred = await f.mobileRequest('/account/ownership-transfer', f.credentials, 'POST', {
      organisationId: 'org-a', targetUserId: 'charlie', freshAuthProof: proof.freshAuthProof, confirmed: true,
    });
    expect(transferred.status).toBe(200);
    expect(await transferred.json()).toMatchObject({
      transferred: true,
      previousOwner: { userId: 'alice', role: 'admin' },
      newOwner: { userId: 'charlie', role: 'owner' },
    });
    expect(f.db.raw.prepare("SELECT user_id,role,access_generation FROM memberships WHERE organisation_id='org-a' ORDER BY user_id").all())
      .toEqual([
        { user_id: 'alice', role: 'admin', access_generation: 2 },
        { user_id: 'charlie', role: 'owner', access_generation: 2 },
        { user_id: 'dana', role: 'member', access_generation: 1 },
      ]);
    expect(f.db.raw.prepare("SELECT action,target_id FROM audit_events WHERE action='organisation_ownership_transfer'").get())
      .toEqual({ action: 'organisation_ownership_transfer', target_id: 'charlie' });
    expect((await f.mobileRequest('/account/deletion-eligibility', f.credentials)).status).toBe(200);
  });

  it('rejects another device without consuming the device-bound proof', async () => {
    const f = await fixture();
    const proof = await (await f.freshGoogle()).proofResponse!.json() as { freshAuthProof: string };
    const otherDevice = await issueNativeSession(f.env, 'alice');
    const body = {
      organisationId: 'org-a', targetUserId: 'charlie', freshAuthProof: proof.freshAuthProof, confirmed: true,
    };
    expect((await f.mobileRequest('/account/ownership-transfer', otherDevice, 'POST', body)).status).toBe(403);
    expect((await f.mobileRequest('/account/ownership-transfer', f.credentials, 'POST', body)).status).toBe(200);
  });

  it('consumes one proof once and leaves exactly one active owner when transfers race', async () => {
    const f = await fixture();
    const proof = await (await f.freshGoogle()).proofResponse!.json() as { freshAuthProof: string };
    const transfer = (targetUserId: string) => f.mobileRequest('/account/ownership-transfer', f.credentials, 'POST', {
      organisationId: 'org-a', targetUserId, freshAuthProof: proof.freshAuthProof, confirmed: true,
    });
    const responses = await Promise.all([transfer('charlie'), transfer('dana')]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 403]);
    const owners = f.db.raw.prepare(`SELECT user_id FROM memberships
      WHERE organisation_id='org-a' AND status='active' AND role='owner'`).all();
    expect(owners).toHaveLength(1);
    expect(['charlie', 'dana']).toContain(owners[0]?.user_id);
  });

  it('consumes a proof on an invalid target without changing owner roles', async () => {
    const f = await fixture();
    const proof = await (await f.freshGoogle()).proofResponse!.json() as { freshAuthProof: string };
    const body = {
      organisationId: 'org-a', targetUserId: 'missing-user', freshAuthProof: proof.freshAuthProof, confirmed: true,
    };
    expect((await f.mobileRequest('/account/ownership-transfer', f.credentials, 'POST', body)).status).toBe(409);
    expect((await f.mobileRequest('/account/ownership-transfer', f.credentials, 'POST', {
      ...body, targetUserId: 'charlie',
    })).status).toBe(403);
    expect(f.db.raw.prepare("SELECT user_id FROM memberships WHERE organisation_id='org-a' AND role='owner'").all())
      .toEqual([{ user_id: 'alice' }]);
  });

  it('fails the browser return when Google authenticates a different subject', async () => {
    const f = await fixture();
    f.googleAs('google-other');
    const fresh = await f.freshGoogle();
    expect(fresh.response.status).toBe(303);
    expect(fresh.redirect.searchParams.get('error')).toBe('sign_in_failed');
    expect(fresh.redirect.searchParams.get('code')).toBeNull();
    expect(fresh.proofResponse).toBeNull();
    expect(f.db.raw.prepare("SELECT COUNT(*) AS n FROM oauth_states WHERE purpose='account:native:fresh:proof'").get()?.n).toBe(0);
  });
});
