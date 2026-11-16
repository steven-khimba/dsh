import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OfficeClient } from '../apps/frontend/src/adapters/office-client.js';
import {
  loadWebsitePages,
  publishWebsitePage,
  saveWebsitePageDraft,
  websitePageIdentities,
  type WebsitePage,
} from '../apps/frontend/src/adapters/website-pages-client.js';
import { paragraphs, WebsiteLegalResourcesFields, websitePageStatus } from '../apps/frontend/src/features/website/WebsitePagesPanel.js';

const page: WebsitePage = {
  id: '5c78f22b-1d9a-4e7e-a8c2-c32faf1b80e5', siteId: 'coonan-public', type: 'about', slug: 'about', revision: 3,
  publishedVersionId: null, publishedAt: null,
  latestVersion: { id: '03683ed9-6eab-420e-8385-cdd741bf7515', version: 2, createdAt: 1_700_000_000,
    content: { title: 'About Coonan Property', sections: [{ id: 'overview', heading: 'Overview', body: ['Local property expertise.'] }] } },
};
const legalPage: WebsitePage = {
  ...page, type: 'legal', slug: 'privacy-policy',
  latestVersion: { ...page.latestVersion, content: { ...page.latestVersion.content, title: 'Privacy notice', legalResources: {
    contactEmail: 'privacy@coonan.com', officialLinks: ['dpc-raise-concern', 'psra-complaints'],
  } } },
};

describe('website pages client', () => {
  it('parses raw editor copy into paragraphs only when saving', () => {
    expect(paragraphs('First paragraph\n\nSecond paragraph')).toEqual(['First paragraph', 'Second paragraph']);
    expect(paragraphs('  First paragraph  \n\n\n  Second paragraph  ')).toEqual(['First paragraph', 'Second paragraph']);
  });
  it('distinguishes unsaved, draft and published pages', () => {
    expect(websitePageStatus(undefined)).toBe('Not saved');
    expect(websitePageStatus(page)).toBe('Draft only');
    expect(websitePageStatus({ ...page, publishedVersionId: page.latestVersion.id })).toBe('Published');
  });
  it('loads, saves and explicitly publishes revision-bound page versions', async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ siteId: 'coonan-public', pages: [page] })
      .mockResolvedValueOnce({ page, replayed: false })
      .mockResolvedValueOnce({ page: { ...page, revision: 4, publishedVersionId: page.latestVersion.id,
        publishedAt: 1_700_000_001 }, replayed: false });
    const client = { request, cancelPending: vi.fn(), dispose: vi.fn() } as unknown as OfficeClient;
    await expect(loadWebsitePages(client)).resolves.toEqual({ siteId: 'coonan-public', pages: [page] });
    await expect(saveWebsitePageDraft(client, page.siteId, websitePageIdentities[0], page.revision, page.latestVersion.content, 'df14d524-03b5-4dc9-a246-12b735f42ea2'))
      .resolves.toEqual(page);
    await expect(publishWebsitePage(client, page, 'df14d524-03b5-4dc9-a246-12b735f42ea2')).resolves.toMatchObject({ revision: 4, publishedVersionId: page.latestVersion.id });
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

  it('accepts only fixed legal-resource identifiers on legal pages', async () => {
    const request = vi.fn<() => Promise<unknown>>(async () => ({ siteId: legalPage.siteId, pages: [legalPage] }));
    const client = { request, cancelPending: vi.fn(), dispose: vi.fn() } as unknown as OfficeClient;
    await expect(loadWebsitePages(client)).resolves.toEqual({ siteId: legalPage.siteId, pages: [legalPage] });
    request.mockResolvedValueOnce({ siteId: page.siteId, pages: [{ ...page,
      latestVersion: { ...page.latestVersion, content: legalPage.latestVersion.content } }] });
    await expect(loadWebsitePages(client)).rejects.toThrow('website page response is invalid');
    for (const legalResources of [
      { officialLinks: ['dpc-raise-concern', 'dpc-raise-concern'] },
      { officialLinks: ['custom-link'] },
      { contactEmail: 'privacy@coonan.com', url: 'https://example.com' },
    ]) {
      request.mockResolvedValueOnce({ siteId: legalPage.siteId, pages: [{ ...legalPage, latestVersion: {
        ...legalPage.latestVersion, content: { ...legalPage.latestVersion.content, legalResources },
      } }] });
      await expect(loadWebsitePages(client)).rejects.toThrow('website page response is invalid');
    }
  });

  it('renders reviewable fixed choices without accepting a URL or custom label', () => {
    const markup = renderToStaticMarkup(createElement(WebsiteLegalResourcesFields, {
      content: legalPage.latestVersion.content, onChange: vi.fn(),
    }));
    expect(markup).toContain('Privacy contact email');
    expect(markup).toContain('Data Protection Commission: raise a concern');
    expect(markup).toContain('PSRA public register');
    expect(markup).toContain('PSRA complaints process');
    expect(markup).not.toContain('type="url"');
    expect(markup).not.toContain('href=');
  });
});

it('previews the saved page content and legal resources in public reading order', async () => {
  const { WebsitePagePreview } = await import('../apps/frontend/src/features/website/EditorialPreview.js');
  const value: WebsitePage = { ...legalPage, latestVersion: { ...legalPage.latestVersion, content: {
    ...legalPage.latestVersion.content, description: 'Your privacy matters.', sections: [
      { id: 'one', heading: 'Information', body: ['First paragraph.', 'Second paragraph.'] },
      { id: 'two', heading: 'Your rights', body: ['Further details.'] },
    ],
  } } };
  const markup = renderToStaticMarkup(createElement(WebsitePagePreview, { page: value }));
  for (const text of ['Privacy notice', 'Your privacy matters.', 'Information', 'First paragraph.', 'Second paragraph.', 'Your rights', 'Further details.', 'Contact and official resources', 'privacy@coonan.com', 'Raise a concern with the Data Protection Commission']) expect(markup).toContain(text);
  expect(markup.indexOf('First paragraph.')).toBeLessThan(markup.indexOf('Second paragraph.'));
  expect(markup.indexOf('Second paragraph.')).toBeLessThan(markup.indexOf('Your rights'));
  expect(markup).toContain('href="mailto:privacy@coonan.com"');
  expect(markup).toContain('https://www.dataprotection.ie/en/individuals/exercising-your-rights/raising-concern-commission');
});
