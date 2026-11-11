import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultTheme, themeWorkspace } from '../apps/gateway/src/theme.js';
import { app } from '../apps/gateway/src/index.js';
import { accountRequest, environment } from './helpers.js';

describe('office appearance preferences', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('recognises exact provider domains without treating custom or lookalike domains as providers', () => {
    expect(defaultTheme(' Steven@GMAIL.COM ')).toBe('google');
    expect(defaultTheme('a@googlemail.com')).toBe('google');
    for (const domain of ['outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'hotmail.co.uk', 'microsoft.com']) expect(defaultTheme(`a@${domain}`)).toBe('microsoft');
    for (const email of ['a@company.ie', 'a@gmail.com.evil.test', 'a@notgmail.com', 'a@outlook.com.evil.test', 'a@@gmail.com', '@gmail.com']) expect(defaultTheme(email)).toBe('dsh');
  });
  it('defaults by signed-in email, preserves a manual override and can reset to automatic', async () => {
    const { env, db } = await environment();
    db.raw.prepare('UPDATE users SET email=? WHERE id=?').run('alice@gmail.com', 'alice');
    expect(await (await app.fetch(accountRequest('/api/me'), env)).json()).toMatchObject({ theme: { preference: 'auto', effective: 'google', appearance: 'system' } });
    expect(await (await app.fetch(accountRequest('/api/preferences/theme', 'POST', { theme: 'microsoft' }), env)).json()).toEqual({ theme: { preference: 'microsoft', effective: 'microsoft', default: 'google', appearance: 'system' } });
    expect(await (await app.fetch(accountRequest('/api/me'), env)).json()).toMatchObject({ theme: { preference: 'microsoft', effective: 'microsoft' } });
    expect(await (await app.fetch(accountRequest('/api/me', 'GET', undefined, 'bob'), env)).json()).toMatchObject({ theme: { preference: 'auto', effective: 'dsh' } });
    expect(await (await app.fetch(accountRequest('/api/preferences/theme', 'POST', { theme: 'auto' }), env)).json()).toMatchObject({ theme: { preference: 'auto', effective: 'google' } });
    db.raw.prepare('UPDATE users SET email=? WHERE id=?').run('alice@outlook.com', 'alice');
    expect(await (await app.fetch(accountRequest('/api/me'), env)).json()).toMatchObject({ theme: { preference: 'auto', effective: 'microsoft' } });
  });
  it('stores Paper appearance independently from the provider theme', async () => {
    const { env, db } = await environment();
    expect(await (await app.fetch(accountRequest('/api/preferences/theme', 'POST', { appearance: 'dark' }), env)).json())
      .toMatchObject({ theme: { preference: 'auto', effective: 'dsh', appearance: 'dark' } });
    expect(db.raw.prepare('SELECT theme,appearance FROM user_preferences WHERE user_id=?').get('alice'))
      .toEqual({ theme: 'auto', appearance: 'dark' });
    expect(await (await app.fetch(accountRequest('/api/preferences/theme', 'POST', { theme: 'google' }), env)).json())
      .toMatchObject({ theme: { preference: 'google', appearance: 'dark' } });
    expect(await (await app.fetch(accountRequest('/api/preferences/theme', 'POST', { appearance: 'system' }), env)).json())
      .toMatchObject({ theme: { preference: 'google', appearance: 'system' } });
  });
  it('requires authentication and same-origin requests, and refuses invalid or cross-user updates', async () => {
    const { env, db } = await environment();
    expect((await app.fetch(new Request(`${env.APP_ORIGIN}/api/preferences/theme`, { method: 'POST' }), env)).status).toBe(401);
    const crossOrigin = accountRequest('/api/preferences/theme', 'POST', { theme: 'google' });
    crossOrigin.headers.set('origin', 'https://evil.test');
    expect((await app.fetch(crossOrigin, env)).status).toBe(403);
    for (const body of [{}, { theme: 'invalid' }, { appearance: 'sepia' }, { theme: 'google', userId: 'bob' }]) {
      expect((await app.fetch(accountRequest('/api/preferences/theme', 'POST', body), env)).status).toBe(400);
    }
    expect(db.raw.prepare('SELECT * FROM user_preferences').all()).toHaveLength(0);
  });
  it('serves theme CSS within the authenticated workspace without forwarding it to the runtime', async () => {
    const { env, stub } = await environment();
    const { url } = await (await app.fetch(accountRequest('/api/workspace/launch', 'POST', {}), env)).json() as { url: string };
    const entered = await app.fetch(new Request(url), env);
    const cookie = entered.headers.get('set-cookie')!.split(';')[0]!;
    for (const asset of ['office-theme.css', 'appearance.js', 'paper-tokens.css']) {
      const assetURL = `${new URL(url).origin}/${asset}`;
      expect((await app.fetch(new Request(assetURL), env)).status).toBe(401);
      expect((await app.fetch(new Request(assetURL, { headers: { cookie } }), env)).status).toBe(200);
    }
    expect(stub.fetch).not.toHaveBeenCalled();
  });
  it('primes the native shell with the authoritative appearance before loading Paper CSS', async () => {
    const attributes: Record<string, string> = {};
    const head: string[] = [];
    class Rewriter {
      handlers = new Map<string, { element(element: { setAttribute(name: string, value: string): void; append?(html: string): void; prepend?(html: string): void }): void }>();
      on(selector: string, handler: { element(element: { setAttribute(name: string, value: string): void; append?(html: string): void; prepend?(html: string): void }): void }) {
        this.handlers.set(selector, handler);
        return this;
      }
      transform(response: Response) {
        this.handlers.get('html')?.element({ setAttribute: (name, value) => { attributes[name] = value; } });
        this.handlers.get('head')?.element({
          setAttribute: () => undefined,
          append: html => head.push(html),
          prepend: html => head.unshift(html),
        });
        return response;
      }
    }
    vi.stubGlobal('HTMLRewriter', Rewriter);
    const response = themeWorkspace(new Response('<!doctype html>', { headers: { 'content-length': '15' } }),
      'dsh', 'dark', '/workspace/office-theme.css', '/office-storage-guard.js');
    expect(response.headers.has('content-length')).toBe(false);
    expect(attributes).toEqual({ 'data-office-theme': 'dsh', 'data-appearance-preference': 'dark' });
    expect(head.join('')).toContain('<script src="/office-storage-guard.js"></script>');
    expect(head.join('')).toContain('<script src="/workspace/appearance.js"></script>');
    expect(head.join('')).toContain('<link rel="stylesheet" href="/workspace/paper-tokens.css">');
    expect(head.join('')).toContain('<link rel="stylesheet" href="/workspace/office-theme.css">');
  });
});
