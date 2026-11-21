import { afterEach, describe, expect, it, vi } from 'vitest';
import { themeWorkspace } from '../apps/gateway/src/theme.js';
import { app } from '../apps/gateway/src/index.js';
import { accountRequest, environment } from './helpers.js';

describe('office appearance preferences', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('stores the Paper appearance', async () => {
    const { env, db } = await environment();
    expect(await (await app.fetch(accountRequest('/api/preferences/theme', 'POST', { appearance: 'dark' }), env)).json())
      .toMatchObject({ theme: { appearance: 'dark' } });
    expect(db.raw.prepare('SELECT appearance FROM user_preferences WHERE user_id=?').get('alice'))
      .toEqual({ appearance: 'dark' });
    expect(await (await app.fetch(accountRequest('/api/preferences/theme', 'POST', { appearance: 'system' }), env)).json())
      .toMatchObject({ theme: { appearance: 'system' } });
  });
  it('requires authentication and same-origin requests, and refuses invalid or cross-user updates', async () => {
    const { env, db } = await environment();
    expect((await app.fetch(new Request(`${env.APP_ORIGIN}/api/preferences/theme`, { method: 'POST' }), env)).status).toBe(401);
    const crossOrigin = accountRequest('/api/preferences/theme', 'POST', { appearance: 'dark' });
    crossOrigin.headers.set('origin', 'https://evil.test');
    expect((await app.fetch(crossOrigin, env)).status).toBe(403);
    for (const body of [{}, { theme: 'google' }, { appearance: 'sepia' }, { appearance: 'dark', userId: 'bob' }]) {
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
    const base: Record<string, string> = {};
    const viewport: Record<string, string> = { content: 'width=device-width, initial-scale=1' };
    class Rewriter {
      handlers = new Map<string, { element(element: { setAttribute(name: string, value: string): void; removeAttribute(name: string): void; append?(html: string): void; prepend?(html: string): void }): void }>();
      on(selector: string, handler: { element(element: { setAttribute(name: string, value: string): void; removeAttribute(name: string): void; append?(html: string): void; prepend?(html: string): void }): void }) {
        this.handlers.set(selector, handler);
        return this;
      }
      transform(response: Response) {
        this.handlers.get('base')?.element({ setAttribute: (name, value) => { base[name] = value; }, removeAttribute: name => { delete base[name]; } });
        this.handlers.get('meta[name="viewport"]')?.element({ setAttribute: (name, value) => { viewport[name] = value; }, removeAttribute: name => { delete viewport[name]; } });
        this.handlers.get('html')?.element({ setAttribute: (name, value) => { attributes[name] = value; }, removeAttribute: name => { delete attributes[name]; } });
        this.handlers.get('head')?.element({
          setAttribute: () => undefined,
          removeAttribute: () => undefined,
          append: html => head.push(html),
          prepend: html => head.unshift(html),
        });
        return response;
      }
    }
    vi.stubGlobal('HTMLRewriter', Rewriter);
    const response = themeWorkspace(new Response('<!doctype html>', { headers: { 'content-length': '15' } }),
      'dark', '/workspace/office-theme.css', '/office-storage-guard.js');
    expect(response.headers.has('content-length')).toBe(false);
    expect(base).toEqual({ href: '/workspace/' });
    expect(viewport.content).toBe('width=device-width, initial-scale=1, viewport-fit=cover');
    expect(attributes).toEqual({ 'data-office-theme': 'dsh', 'data-appearance-preference': 'dark', 'data-appearance': 'dark' });
    expect(head.join('')).toContain('<style data-office-first-paint>');
    expect(head.join('').indexOf('<style data-office-first-paint>')).toBeLessThan(head.join('').indexOf('<script src="/workspace/appearance.js">'));
    expect(head.join('')).toContain('<script src="/office-storage-guard.js"></script>');
    expect(head.join('')).toContain('<script src="/workspace/appearance.js"></script>');
    expect(head.join('')).toContain('<link rel="stylesheet" href="/workspace/paper-tokens.css">');
    expect(head.join('')).toContain('<link rel="stylesheet" href="/workspace/office-theme.css">');
  });
  it('uses media preference for the native system first paint without a stale explicit appearance', () => {
    const attributes: Record<string, string> = { 'data-appearance': 'dark' };
    const head: string[] = [];
    class Rewriter {
      handlers = new Map<string, { element(element: any): void }>();
      on(selector: string, handler: { element(element: any): void }) { this.handlers.set(selector, handler); return this; }
      transform(response: Response) {
        this.handlers.get('html')?.element({
          setAttribute: (name: string, value: string) => { attributes[name] = value; },
          removeAttribute: (name: string) => { delete attributes[name]; },
        });
        this.handlers.get('head')?.element({ prepend: (html: string) => head.unshift(html), append: (html: string) => head.push(html) });
        return response;
      }
    }
    vi.stubGlobal('HTMLRewriter', Rewriter);
    themeWorkspace(new Response('<html><head></head></html>'), 'system');
    expect(attributes).toEqual({ 'data-office-theme': 'dsh', 'data-appearance-preference': 'system' });
    expect(head.join('')).toContain('@media(prefers-color-scheme:dark){:root:not([data-appearance]){background:#111214}}');
  });
});
