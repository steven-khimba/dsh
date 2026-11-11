import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { hash, now } from '../apps/gateway/src/security.js';
import { accountRequest, environment } from './helpers.js';

async function createLink(routing?: 'shared' | 'subdomain') {
  const fixture = await environment();
  fixture.env.WORKSPACE_ROUTING = routing;
  fixture.db.raw.prepare("UPDATE sessions SET expires_at=? WHERE user_id='alice'").run(now() + 8 * 3600);
  const response = await app.fetch(accountRequest('/auth/mobile-link', 'POST', {}), fixture.env);
  expect(response.status).toBe(200);
  const body = await response.json<{ url: string; expiresAt: number }>();
  return { ...fixture, response, body, token: new URL(body.url).hash.slice(1) };
}

const mobileRequest = (path: string, token: string, cookie?: string, origin = 'https://office.example.com') => new Request(`https://office.example.com${path}`, {
  method: 'POST', headers: { origin, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify({ token }),
});

describe('mobile session pairing', () => {
  it('creates a short-lived one-use link from an authenticated organisation session', async () => {
    const { env, db, response, body, token } = await createLink();
    expect(body.url).toBe(`${env.APP_ORIGIN}/auth/mobile#${token}`);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.expiresAt).toBeGreaterThan(now());
    expect(body.expiresAt).toBeLessThanOrEqual(now() + 300);
    expect(response.headers.get('x-office-organisation')).toBe('org-a');
    const row = db.raw.prepare("SELECT state_hash,purpose,session_hash,payload FROM oauth_states WHERE purpose='mobile-login'").get();
    expect(row).toMatchObject({ state_hash: await hash(token), purpose: 'mobile-login', session_hash: await hash('alice') });
    expect(JSON.stringify(row)).not.toContain(token);
  });

  it('keeps only the latest link for a source session', async () => {
    const { env, db, token } = await createLink();
    const replacement = await app.fetch(accountRequest('/auth/mobile-link', 'POST', {}), env);
    const next = await replacement.json<{ url: string }>();
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM oauth_states WHERE purpose='mobile-login'").get()).toEqual({ n: 1 });
    expect(db.raw.prepare('SELECT state_hash FROM oauth_states').get()).toEqual({ state_hash: await hash(new URL(next.url).hash.slice(1)) });
    expect((await app.fetch(mobileRequest('/auth/mobile-info', token), env)).status).toBe(400);
  });

  it('requires authentication, same origin and the matching organisation to create a link', async () => {
    const { env } = await environment();
    const signedOut = new Request(`${env.APP_ORIGIN}/auth/mobile-link`, { method: 'POST', headers: { origin: env.APP_ORIGIN, 'x-office-organisation': 'org-a' } });
    expect((await app.fetch(signedOut, env)).status).toBe(401);
    expect((await app.fetch(accountRequest('/auth/mobile-link', 'POST', {}, 'alice', 'org-b'), env)).status).toBe(409);
    const crossOrigin = accountRequest('/auth/mobile-link', 'POST', {}); crossOrigin.headers.set('origin', 'https://attacker.example');
    expect((await app.fetch(crossOrigin, env)).status).toBe(403);
  });

  it('previews the intended account without consuming the link', async () => {
    const { env, db, token, body } = await createLink();
    const response = await app.fetch(mobileRequest('/auth/mobile-info', token), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ email: 'alice@example.com', name: 'alice', organisationName: 'Organisation A', expiresAt: body.expiresAt });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM oauth_states WHERE purpose='mobile-login'").get()).toEqual({ n: 1 });
  });

  it('rejects missing same-origin proof and a different signed-in recipient without consuming', async () => {
    const { env, db, token } = await createLink();
    expect((await app.fetch(mobileRequest('/auth/mobile-info', token, undefined, ''), env)).status).toBe(403);
    expect((await app.fetch(mobileRequest('/auth/mobile-info', token, '__Host-office_session=bob'), env)).status).toBe(409);
    expect((await app.fetch(mobileRequest('/auth/mobile-redeem', token, '__Host-office_session=bob'), env)).status).toBe(409);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM oauth_states WHERE purpose='mobile-login'").get()).toEqual({ n: 1 });
  });

  it('redeems once into the normal secure session without retaining the bearer token', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const { env, db, token } = await createLink('shared');
    const response = await app.fetch(mobileRequest('/auth/mobile-redeem', token), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, url: `${env.APP_ORIGIN}/account` });
    const cookie = response.headers.get('set-cookie')!;
    expect(cookie).toContain('__Host-office_session='); expect(cookie).toContain('HttpOnly'); expect(cookie).toContain('Secure');
    expect(cookie).toContain('SameSite=Lax'); expect(cookie).toContain('Max-Age=28800');
    const session = cookie.match(/__Host-office_session=([^;]+)/)![1]!;
    expect(db.raw.prepare('SELECT user_id,organisation_id FROM sessions WHERE token_hash=?').get(await hash(session))).toEqual({ user_id: 'alice', organisation_id: 'org-a' });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM oauth_states WHERE purpose='mobile-login'").get()).toEqual({ n: 0 });
    expect(db.raw.prepare("SELECT state_hash,session_hash FROM oauth_states WHERE purpose='mobile-session'").get())
      .toEqual({ state_hash: await hash(session), session_hash: await hash(session) });
    expect(JSON.stringify(db.raw.prepare('SELECT * FROM sessions').all())).not.toContain(token);
    expect((await app.fetch(mobileRequest('/auth/mobile-redeem', token), env)).status).toBe(400);
  });

  it('allows only one concurrent redeem winner', async () => {
    const { env, db, token } = await createLink();
    const responses = await Promise.all([app.fetch(mobileRequest('/auth/mobile-redeem', token), env), app.fetch(mobileRequest('/auth/mobile-redeem', token), env)]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 400]);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id='alice'").get()).toEqual({ n: 2 });
  });

  it('does not let a paired session create another mobile link', async () => {
    const { env, token } = await createLink();
    const redeemed = await app.fetch(mobileRequest('/auth/mobile-redeem', token), env);
    const session = redeemed.headers.get('set-cookie')!.match(/__Host-office_session=([^;]+)/)![1]!;
    const response = await app.fetch(accountRequest('/auth/mobile-link', 'POST', {}, session, 'org-a'), env);
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'Sign in with Google before creating another mobile sign-in link.' });
  });

  it('never extends a source session, including an unmarked session issued before this fix', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const { env, db } = await environment();
    const sourceExpiry = now() + 600;
    db.raw.prepare("UPDATE sessions SET expires_at=? WHERE user_id='alice'").run(sourceExpiry);
    const link = await app.fetch(accountRequest('/auth/mobile-link', 'POST', {}), env);
    const token = new URL((await link.json<{ url: string }>()).url).hash.slice(1);
    const redeemed = await app.fetch(mobileRequest('/auth/mobile-redeem', token), env);
    const cookie = redeemed.headers.get('set-cookie')!;
    const session = cookie.match(/__Host-office_session=([^;]+)/)![1]!;
    expect(cookie).toContain('Max-Age=600');
    expect(db.raw.prepare('SELECT expires_at FROM sessions WHERE token_hash=?').get(await hash(session))).toEqual({ expires_at: sourceExpiry });
  });

  it('rechecks membership atomically without consuming a denied grant', async () => {
    const { env, db, token } = await createLink();
    const batch = env.DB.batch.bind(env.DB);
    env.DB.batch = (statements => {
      db.raw.prepare("UPDATE memberships SET status='inactive' WHERE user_id='alice' AND organisation_id='org-a'").run();
      return batch(statements);
    }) as D1Database['batch'];
    expect((await app.fetch(mobileRequest('/auth/mobile-redeem', token), env)).status).toBe(403);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM oauth_states WHERE purpose='mobile-login'").get()).toEqual({ n: 1 });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id='alice'").get()).toEqual({ n: 1 });
    expect(db.raw.prepare("SELECT outcome FROM audit_events WHERE action='mobile_login.redeemed'").get()).toEqual({ outcome: 'denied' });
  });

  it.each(['sessions', 'audit_events'])('rolls back redemption when inserting into %s fails', async table => {
    const { env, db, token } = await createLink();
    db.raw.exec(`CREATE TRIGGER injected_mobile_failure BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'injected failure'); END`);
    expect((await app.fetch(mobileRequest('/auth/mobile-redeem', token), env)).status).toBe(500);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM oauth_states WHERE purpose='mobile-login'").get()).toEqual({ n: 1 });
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id='alice'").get()).toEqual({ n: 1 });
    db.raw.exec('DROP TRIGGER injected_mobile_failure');
    expect((await app.fetch(mobileRequest('/auth/mobile-redeem', token), env)).status).toBe(200);
  });

  it.each(['expired grant', 'expired source session', 'revoked membership', 'deleted organisation', 'switched source organisation'])(
    'rejects an %s', async failure => {
      const { env, db, token } = await createLink();
      if (failure === 'expired grant') db.raw.prepare("UPDATE oauth_states SET expires_at=? WHERE purpose='mobile-login'").run(now() - 1);
      if (failure === 'expired source session') db.raw.prepare("UPDATE sessions SET expires_at=? WHERE user_id='alice'").run(now() - 1);
      if (failure === 'revoked membership') db.raw.prepare("UPDATE memberships SET status='inactive' WHERE user_id='alice' AND organisation_id='org-a'").run();
      if (failure === 'deleted organisation') db.raw.prepare("UPDATE organisations SET deleted_at=? WHERE id='org-a'").run(now());
      if (failure === 'switched source organisation') {
        db.raw.prepare("INSERT INTO memberships VALUES('org-b','alice','member','active')").run();
        db.raw.prepare("UPDATE sessions SET organisation_id='org-b' WHERE user_id='alice'").run();
      }
      expect((await app.fetch(mobileRequest('/auth/mobile-redeem', token), env)).status).toBe(400);
      expect(db.raw.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id='alice'").get()).toEqual({ n: 1 });
    },
  );

  it('isolates mobile grants from other OAuth state and rejects malformed tokens', async () => {
    const { env, db, token } = await createLink();
    db.raw.prepare("UPDATE oauth_states SET purpose='connect:google'").run();
    expect((await app.fetch(mobileRequest('/auth/mobile-info', token), env)).status).toBe(400);
    expect((await app.fetch(mobileRequest('/auth/mobile-info', 'short'), env)).status).toBe(400);
  });

  it('keeps pairing closed in setup-only mode', async () => {
    const { env } = await environment(); env.SETUP_ONLY = 'true';
    expect((await app.fetch(accountRequest('/auth/mobile-link', 'POST', {}), env)).status).toBe(503);
    expect((await app.fetch(new Request(`${env.APP_ORIGIN}/auth/mobile`), env)).status).toBe(503);
  });

  it('serves the canonical mobile landing and script from account assets in shared routing', async () => {
    const { env, stub } = await environment(); env.WORKSPACE_ROUTING = 'shared';
    env.ASSETS = { fetch: async request => Response.json({ url: request instanceof Request ? request.url : String(request) }) } as Fetcher;
    expect(await (await app.fetch(new Request(`${env.APP_ORIGIN}/auth/mobile`), env)).json()).toEqual({ url: `${env.APP_ORIGIN}/mobile-login` });
    expect(await (await app.fetch(new Request(`${env.APP_ORIGIN}/mobile-login.js`), env)).json()).toEqual({ url: `${env.APP_ORIGIN}/mobile-login.js` });
    expect(stub.fetch).not.toHaveBeenCalled();
  });
});

describe('mobile pairing page', () => {
  it('retains the capability and retries a transient preview failure', async () => {
    const token = 'a'.repeat(43);
    const elements = new Map<string, { hidden: boolean; disabled: boolean; textContent: string; listeners: Map<string, () => Promise<void> | void>; setAttribute: () => void; addEventListener: (name: string, listener: () => Promise<void> | void) => void }>();
    const element = (selector: string) => {
      if (!elements.has(selector)) elements.set(selector, {
        hidden: selector !== '#mobile-login-status', disabled: false, textContent: '', listeners: new Map(), setAttribute() {},
        addEventListener(name, listener) { this.listeners.set(name, listener); },
      });
      return elements.get(selector)!;
    };
    const fetch = vi.fn()
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(Response.json({ email: 'alice@example.com', organisationName: 'Organisation A', expiresAt: now() + 300 }));
    const context = createContext({
      location: { hash: `#${token}`, pathname: '/auth/mobile', origin: 'https://office.example.com', replace: vi.fn() },
      history: { replaceState: vi.fn() },
      document: { querySelector: element },
      fetch, clearTimeout: vi.fn(), setTimeout: vi.fn(() => 1), URL, Date, Error, TypeError,
    });
    runInContext(readFileSync('apps/gateway/public/mobile-login.js', 'utf8'), context);
    await new Promise<void>(resolve => { setImmediate(resolve); });
    expect(runInContext('token', context)).toBe(token);
    expect(element('#mobile-login-retry').hidden).toBe(false);
    await element('#mobile-login-retry').listeners.get('click')!();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(element('#mobile-login-details').hidden).toBe(false);
    expect(element('#mobile-login-retry').hidden).toBe(true);
  });
});
