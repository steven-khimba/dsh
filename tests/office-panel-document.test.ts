import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseOfficeProfileBootstrap } from '../apps/frontend/src/adapters/profile-bootstrap.js';
import { criticalAppearanceCspSource, criticalAppearanceStyle } from '../apps/gateway/src/critical-appearance.js';
import { officePanelDocument } from '../apps/gateway/src/office-panel-document.js';

const profile = {
  authenticated: true as const,
  user: { id: 'user-a', email: 'alice@example.test', name: 'Alice </html><script>alert(1)</script> 🏠' },
  organisationId: 'agency-a',
  organisations: [{ id: 'agency-a', name: 'A&B "Homes"', role: 'owner' as const }],
  theme: { appearance: 'dark' as const },
};

describe('validated office frame document', () => {
  it('binds the child to the authorised parent, user and organisation without caching identity', async () => {
    const result = await officePanelDocument(new Response('<!doctype html><HTML lang="en"><body>Account</body></HTML>', {
      headers: { 'content-length': '2', 'content-encoding': 'gzip' },
    }), 'https://workspace.example', { userId: 'user-a', organisationId: 'agency-a' });
    expect(await result.text()).toContain('<html data-office-parent-origin="https://workspace.example" data-office-user-id="user-a" data-office-organisation-id="agency-a" data-appearance-preference="system" lang="en">');
    expect(result.headers.get('cache-control')).toBe('private, no-store');
    expect(result.headers.has('content-length')).toBe(false);
    expect(result.headers.has('content-encoding')).toBe(false);
  });
  it('paints the authoritative appearance before external account assets load', async () => {
    for (const appearance of ['light', 'dark', 'system'] as const) {
      const result = await officePanelDocument(
        new Response('<html><head><script src="/appearance.js"></script><link rel="stylesheet" href="/account.css"></head><body></body></html>'),
        'https://workspace.example', { userId: 'user-a', organisationId: 'agency-a' },
        { ...profile, theme: { appearance } },
      );
      const html = await result.text();
      expect(html).toContain(`data-appearance-preference="${appearance}"`);
      expect(html.includes(`data-appearance="${appearance}"`)).toBe(appearance !== 'system');
      const critical = html.indexOf('<style data-office-first-paint>');
      expect(critical).toBeGreaterThan(-1);
      expect(critical).toBeLessThan(html.indexOf('<script src="/appearance.js">'));
      expect(html).toContain(':root[data-appearance="dark"]{color-scheme:dark;background:#111214}');
      expect(html).toContain('@media(prefers-color-scheme:dark){:root:not([data-appearance]){background:#111214}}');
    }
  });
  it('falls back to system first paint when profile theme data is unavailable', async () => {
    const result = await officePanelDocument(new Response('<html><body></body></html>'),
      'https://workspace.example', { userId: 'user-a', organisationId: 'agency-a' }, { authenticated: true });
    const html = await result.text();
    expect(html).toContain('data-appearance-preference="system"');
    expect(html).not.toContain('data-appearance="system"');
    expect(html.indexOf('<style data-office-first-paint>')).toBeGreaterThan(html.indexOf('<html'));
  });
  it('keeps the standalone critical style byte-identical to its narrow CSP hash', async () => {
    const index = await readFile('apps/frontend/index.html', 'utf8');
    expect(index).toContain(`<style data-office-first-paint>${criticalAppearanceStyle}</style>`);
    const hash = createHash('sha256').update(criticalAppearanceStyle).digest('base64');
    expect(criticalAppearanceCspSource).toBe(`'sha256-${hash}'`);
  });
  it('escapes identity attributes and rejects non-origin parent destinations', async () => {
    const result = await officePanelDocument(new Response('<html></html>'), 'https://workspace.example', { userId: 'user"<x>', organisationId: 'org&x' });
    expect(await result.text()).toContain('data-office-user-id="user&quot;&lt;x&gt;" data-office-organisation-id="org&amp;x"');
    await expect(officePanelDocument(new Response('<html></html>'), 'https://workspace.example/path')).rejects.toThrow('Invalid office panel ancestor');
  });
  it('embeds a Unicode-safe, non-executable profile bound to the validated identity', async () => {
    const result = await officePanelDocument(new Response('<html><body>Account</body></html>'),
      'https://workspace.example', { userId: 'user-a', organisationId: 'agency-a' }, profile);
    const html = await result.text();
    expect(html).not.toContain(profile.user.name);
    expect(html).not.toContain('<script>alert(1)</script>');
    const encoded = /data-office-profile="([A-Za-z0-9_-]+)"/u.exec(html)?.[1];
    expect(parseOfficeProfileBootstrap(encoded, 'user-a', 'agency-a')).toEqual(profile);
  });
  it('rejects bootstraps whose user or organisation differs from the document identity', async () => {
    const result = await officePanelDocument(new Response('<html></html>'),
      'https://workspace.example', { userId: 'user-a', organisationId: 'agency-a' }, profile);
    const encoded = /data-office-profile="([A-Za-z0-9_-]+)"/u.exec(await result.text())?.[1];
    expect(parseOfficeProfileBootstrap(encoded, 'user-b', 'agency-a')).toBeNull();
    expect(parseOfficeProfileBootstrap(encoded, 'user-a', 'agency-b')).toBeNull();
    expect(parseOfficeProfileBootstrap('not-json', 'user-a', 'agency-a')).toBeNull();
  });
});
