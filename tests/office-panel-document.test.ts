import { describe, expect, it } from 'vitest';
import { officePanelDocument } from '../apps/gateway/src/office-panel-document.js';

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
});
