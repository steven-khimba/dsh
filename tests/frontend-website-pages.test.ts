import { describe, expect, it, vi } from 'vitest';
import type { OfficeClient } from '../apps/frontend/src/adapters/office-client.js';
import {
  loadWebsitePages,
  publishWebsitePage,
  saveWebsitePageDraft,
  websitePageIdentities,
  type WebsitePage,
} from '../apps/frontend/src/adapters/website-pages-client.js';

const page: WebsitePage = {
  id: '5c78f22b-1d9a-4e7e-a8c2-c32faf1b80e5', siteId: 'coonan-public', type: 'about', slug: 'about', revision: 3,
  publishedVersionId: null, publishedAt: null,
  latestVersion: { id: '03683ed9-6eab-420e-8385-cdd741bf7515', version: 2, createdAt: 1_700_000_000,
    content: { title: 'About Coonan Property', sections: [{ id: 'overview', heading: 'Overview', body: ['Local property expertise.'] }] } },
};

describe('website pages client', () => {
  it('loads, saves and explicitly publishes revision-bound page versions', async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ siteId: 'coonan-public', pages: [page] })
      .mockResolvedValueOnce({ page, replayed: false })
      .mockResolvedValueOnce({ page: { ...page, revision: 4, publishedVersionId: page.latestVersion.id,
        publishedAt: 1_700_000_001 }, replayed: false });
    const client = { request, cancelPending: vi.fn(), dispose: vi.fn() } as unknown as OfficeClient;
    await expect(loadWebsitePages(client)).resolves.toEqual({ siteId: 'coonan-public', pages: [page] });
    await expect(saveWebsitePageDraft(client, page.siteId, websitePageIdentities[0], page.revision, page.latestVersion.content))
      .resolves.toEqual(page);
    await expect(publishWebsitePage(client, page)).resolves.toMatchObject({ revision: 4, publishedVersionId: page.latestVersion.id });
    expect(request).toHaveBeenNthCalledWith(2, '/api/website-pages/about/draft', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ siteId: page.siteId, identity: { slug: 'about', type: 'about' },
        expectedRevision: page.revision, content: page.latestVersion.content }),
    }));
    expect(request).toHaveBeenNthCalledWith(3, `/api/website-pages/${page.id}/publish`, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ expectedRevision: page.revision,
        versionId: page.latestVersion.id, confirmed: true }),
    }));
    const draftHeaders = new Headers((request.mock.calls[1]?.[1] as RequestInit).headers);
    const publishHeaders = new Headers((request.mock.calls[2]?.[1] as RequestInit).headers);
    expect(draftHeaders.get('x-idempotency-key')).toMatch(/^[0-9a-f-]{36}$/u);
    expect(publishHeaders.get('x-idempotency-key')).toMatch(/^[0-9a-f-]{36}$/u);
  });

  it('rejects malformed, duplicated or mismatched page state', async () => {
    const request = vi.fn(async () => ({ siteId: 'coonan-public', pages: [{ ...page, siteId: 'another-site' }] }));
    const client = { request, cancelPending: vi.fn(), dispose: vi.fn() } as unknown as OfficeClient;
    await expect(loadWebsitePages(client)).rejects.toThrow('website pages response is invalid');
    request.mockResolvedValueOnce({ siteId: 'coonan-public', pages: [page, page] });
    await expect(loadWebsitePages(client)).rejects.toThrow('website pages response is invalid');
    request.mockResolvedValueOnce({ siteId: 'coonan-public', pages: [{ ...page,
      latestVersion: { ...page.latestVersion, content: { ...page.latestVersion.content,
        sections: [...page.latestVersion.content.sections, page.latestVersion.content.sections[0]!] } } }] });
    await expect(loadWebsitePages(client)).rejects.toThrow('website page response is invalid');
    request.mockResolvedValueOnce({ siteId: 'coonan-public', pages: [{ ...page,
      latestVersion: { ...page.latestVersion, content: { ...page.latestVersion.content, title: '<b>Unsafe</b>' } } }] });
    await expect(loadWebsitePages(client)).rejects.toThrow('website page response is invalid');
    request.mockResolvedValueOnce({ siteId: 'coonan-public', pages: [{ ...page,
      latestVersion: { ...page.latestVersion, content: { ...page.latestVersion.content, title: 'Visit https://example.com' } } }] });
    await expect(loadWebsitePages(client)).rejects.toThrow('website page response is invalid');
    request.mockResolvedValueOnce({ siteId: 'coonan-public', pages: [{ ...page,
      latestVersion: { ...page.latestVersion, content: { ...page.latestVersion.content, title: '**Formatted**' } } }] });
    await expect(loadWebsitePages(client)).rejects.toThrow('website page response is invalid');
  });
});
