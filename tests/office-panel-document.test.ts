import { describe, expect, it } from 'vitest';
import { parseOfficeProfileBootstrap } from '../apps/frontend/src/adapters/profile-bootstrap.js';
import { officePanelDocument } from '../apps/gateway/src/office-panel-document.js';

const profile = {
  authenticated: true as const,
  user: { id: 'user-a', email: 'alice@example.test', name: 'Alice </html><script>alert(1)</script> 🏠' },
  organisationId: 'agency-a',
  organisations: [{ id: 'agency-a', name: 'A&B "Homes"', role: 'owner' as const }],
};

describe('validated office frame document', () => {
  it('binds the child to the authorised parent, user and organisation without caching identity', async () => {
    const result = await officePanelDocument(new Response('<!doctype html><HTML lang="en"><body>Account</body></HTML>', {
      headers: { 'content-length': '2', 'content-encoding': 'gzip' },
    }), 'https://workspace.example', { userId: 'user-a', organisationId: 'agency-a' });
    expect(await result.text()).toContain('<html data-office-parent-origin="https://workspace.example" data-office-user-id="user-a" data-office-organisation-id="agency-a" lang="en">');
    expect(result.headers.get('cache-control')).toBe('private, no-store');
    expect(result.headers.has('content-length')).toBe(false);
    expect(result.headers.has('content-encoding')).toBe(false);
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
