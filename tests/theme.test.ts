import { describe, expect, it } from 'vitest';
import { defaultTheme } from '../apps/gateway/src/theme.js';
import { app } from '../apps/gateway/src/index.js';
import { accountRequest, environment } from './helpers.js';

describe('office appearance preferences', () => {
  it('recognises exact provider domains without treating custom or lookalike domains as providers', () => {
    expect(defaultTheme(' Steven@GMAIL.COM ')).toBe('google');
    expect(defaultTheme('a@googlemail.com')).toBe('google');
    for (const domain of ['outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'hotmail.co.uk', 'microsoft.com']) expect(defaultTheme(`a@${domain}`)).toBe('microsoft');
    for (const email of ['a@company.ie', 'a@gmail.com.evil.test', 'a@notgmail.com', 'a@outlook.com.evil.test', 'a@@gmail.com', '@gmail.com']) expect(defaultTheme(email)).toBe('dsh');
  });
  it('defaults by signed-in email, preserves a manual override and can reset to automatic', async () => {
    const { env, db } = await environment();
    db.raw.prepare('UPDATE users SET email=? WHERE id=?').run('alice@gmail.com', 'alice');
    expect(await (await app.fetch(accountRequest('/api/me'), env)).json()).toMatchObject({ theme: { preference: 'auto', effective: 'google' } });
    expect(await (await app.fetch(accountRequest('/api/preferences/theme', 'POST', { theme: 'microsoft' }), env)).json()).toEqual({ theme: { preference: 'microsoft', effective: 'microsoft', default: 'google' } });
    expect(await (await app.fetch(accountRequest('/api/me'), env)).json()).toMatchObject({ theme: { preference: 'microsoft', effective: 'microsoft' } });
    expect(await (await app.fetch(accountRequest('/api/me', 'GET', undefined, 'bob'), env)).json()).toMatchObject({ theme: { preference: 'auto', effective: 'dsh' } });
    expect(await (await app.fetch(accountRequest('/api/preferences/theme', 'POST', { theme: 'auto' }), env)).json()).toMatchObject({ theme: { preference: 'auto', effective: 'google' } });
    db.raw.prepare('UPDATE users SET email=? WHERE id=?').run('alice@outlook.com', 'alice');
    expect(await (await app.fetch(accountRequest('/api/me'), env)).json()).toMatchObject({ theme: { preference: 'auto', effective: 'microsoft' } });
  });
  it('requires authentication and same-origin requests, and refuses invalid or cross-user updates', async () => {
    const { env, db } = await environment();
    expect((await app.fetch(new Request(`${env.APP_ORIGIN}/api/preferences/theme`, { method: 'POST' }), env)).status).toBe(401);
    const crossOrigin = accountRequest('/api/preferences/theme', 'POST', { theme: 'google' });
    crossOrigin.headers.set('origin', 'https://evil.test');
    expect((await app.fetch(crossOrigin, env)).status).toBe(403);
    for (const body of [{ theme: 'invalid' }, { theme: 'google', userId: 'bob' }]) expect((await app.fetch(accountRequest('/api/preferences/theme', 'POST', body), env)).status).toBe(400);
    expect(db.raw.prepare('SELECT * FROM user_preferences').all()).toHaveLength(0);
  });
  it('serves theme CSS within the authenticated workspace without forwarding it to the runtime', async () => {
    const { env, stub } = await environment();
    const { url } = await (await app.fetch(accountRequest('/api/workspace/launch', 'POST', {}), env)).json() as { url: string };
    const entered = await app.fetch(new Request(url), env);
    const cookie = entered.headers.get('set-cookie')!.split(';')[0]!;
    const assetURL = `${new URL(url).origin}/office-theme.css`;
    expect((await app.fetch(new Request(assetURL), env)).status).toBe(401);
    expect((await app.fetch(new Request(assetURL, { headers: { cookie } }), env)).status).toBe(200);
    expect(stub.fetch).not.toHaveBeenCalled();
  });
});
