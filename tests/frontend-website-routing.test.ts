import { describe, expect, it, vi } from 'vitest';
import type { OfficeClient } from '../apps/frontend/src/adapters/office-client.js';
import { loadWebsiteRouting, saveWebsiteRouting } from '../apps/frontend/src/adapters/website-routing-client.js';

const routing = { siteId: 'agency-site', revision: 3, assignees: { enquiry: 'user-1', valuation_request: null, viewing_request: 'user-2' } };

describe('Website routing client', () => {
  it('preserves the revision, site and idempotency key across a confirmed save', async () => {
    const request = vi.fn(async () => ({ result: routing }));
    const client = { request, cancelPending: vi.fn(), dispose: vi.fn() } as unknown as OfficeClient;
    const loaded = await loadWebsiteRouting(client);
    await expect(saveWebsiteRouting(client, loaded, loaded.assignees, 'website-routing:stable-key')).resolves.toEqual(routing);
    expect(request).toHaveBeenLastCalledWith('/api/crm/website-routing', expect.objectContaining({ method: 'PUT', body: JSON.stringify({
      confirmed: true, input: { siteId: routing.siteId, expectedRevision: routing.revision, assignees: routing.assignees }, idempotencyKey: 'website-routing:stable-key',
    }) }));
  });

  it('rejects malformed or missing assignees from the service', async () => {
    const request = vi.fn(async () => ({ result: { ...routing, assignees: { ...routing.assignees, enquiry: 'not an identifier' } } }));
    const client = { request, cancelPending: vi.fn(), dispose: vi.fn() } as unknown as OfficeClient;
    await expect(loadWebsiteRouting(client)).rejects.toThrow('Invalid website routing assignee');
  });
});
