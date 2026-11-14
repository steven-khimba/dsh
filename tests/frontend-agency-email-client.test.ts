import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSharedMailboxClient, loadAgencyEmailAddresses } from '../apps/frontend/src/adapters/agency-email-client.js';

afterEach(() => { vi.unstubAllGlobals(); });

describe('agency email client', () => {
  it('loads the organisation-scoped address directory', async () => {
    const fetch = vi.fn(async () => Response.json({
      organisationId: 'org-a', addresses: [{ id: 'naas', label: 'Naas', address: 'naas@example.ie' }],
    }));
    vi.stubGlobal('fetch', fetch);

    await expect(loadAgencyEmailAddresses('org-a')).resolves.toEqual([
      { id: 'naas', label: 'Naas', address: 'naas@example.ie' },
    ]);
    expect(fetch).toHaveBeenCalledWith('/api/agency-email-addresses', expect.objectContaining({
      credentials: 'same-origin', headers: expect.objectContaining({ 'x-office-organisation': 'org-a' }),
    }));
  });

  it('fails closed on a directory response for another organisation', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ organisationId: 'org-b', addresses: [] })));
    await expect(loadAgencyEmailAddresses('org-a')).rejects.toThrow('different organisation');
  });

  it('uses opaque cursors and stable mailbox ids for Microsoft shared mail', async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/messages/')) return Response.json({ message: { id: 'm-1', subject: 'Hello', from: 'A', to: 'B', date: '2026-11-14T10:00:00Z', snippet: 'Preview', unread: false, text: 'Full message' } });
      return Response.json({ messages: [{ id: 'm-1', subject: 'Hello', from: 'A', date: '2026-11-14T10:00:00Z', snippet: 'Preview', unread: true }], nextCursor: 'sealed+/=' });
    });
    vi.stubGlobal('fetch', fetch);
    const client = createSharedMailboxClient('org-a');

    await expect(client.list('naas', 'sealed+/=')).resolves.toMatchObject({ nextCursor: 'sealed+/=' });
    await expect(client.read('naas', 'm-1')).resolves.toMatchObject({ id: 'm-1', text: 'Full message' });
    expect(fetch.mock.calls[0]?.[0]).toBe('/api/email/microsoft/shared/naas/inbox?cursor=sealed%2B%2F%3D');
    expect(fetch.mock.calls[1]?.[0]).toBe('/api/email/microsoft/shared/naas/messages/m-1');
  });

  it('surfaces the provider error instead of falling back to demo mail', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ message: 'Connect Microsoft 365 in Settings.' }, { status: 403 })));
    await expect(createSharedMailboxClient('org-a').list('info')).rejects.toThrow('Connect Microsoft 365 in Settings.');
  });
});
