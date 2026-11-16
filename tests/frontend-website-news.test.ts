import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OfficeClient } from '../apps/frontend/src/adapters/office-client.js';
import {
  loadWebsiteNews,
  publishWebsiteNews,
  saveWebsiteNewsDraft,
  unpublishWebsiteNews,
  uploadWebsiteNewsMedia,
  type WebsiteNewsArticle,
} from '../apps/frontend/src/adapters/website-news-client.js';
import { WebsiteNewsPublicationControls, websiteNewsSlug } from '../apps/frontend/src/features/website/WebsiteNewsPanel.js';

const article: WebsiteNewsArticle = {
  id: '5c78f22b-1d9a-4e7e-a8c2-c32faf1b80e5', siteId: 'coonan-public', slug: 'local-market-update', revision: 3,
  publishedVersionId: null, publishedAt: null,
  latestVersion: { id: '03683ed9-6eab-420e-8385-cdd741bf7515', version: 2, createdAt: 1_700_000_000,
    content: { kind: 'news', title: 'Local market update', summary: 'A concise local property update.', sourcePublishedAt: 1_699_000_000,
      blocks: [{ type: 'heading', level: 2, text: 'Market overview' }, { type: 'paragraph', text: 'Demand remained steady.' }] } },
};

describe('website News client', () => {
  it('suggests stable URL slugs from article titles', () => {
    expect(websiteNewsSlug('Kildare Market: Autumn 2026')).toBe('kildare-market-autumn-2026');
    expect(websiteNewsSlug('  Café & Homes  ')).toBe('cafe-homes');
  });
  it('keeps publication and immediate-removal confirmations independent', () => {
    const markup = renderToStaticMarkup(createElement(WebsiteNewsPublicationControls, {
      article: { ...article, publishedVersionId: article.latestVersion.id }, busy: false, dirty: false,
      publishConfirmed: true, removeConfirmed: false, onPublishConfirmed: vi.fn(), onRemoveConfirmed: vi.fn(),
      onPublish: vi.fn(), onUnpublish: vi.fn(),
    }));
    expect(markup).toContain('want to publish it');
    expect(markup).toContain('immediately remove the published article');
    expect(markup).toMatch(/checked=""[^>]*\/?>.*Publish saved draft/su);
    expect(markup).toMatch(/Remove published article from website<\/button>/u);
    expect(markup).toMatch(/disabled=""[^>]*>Remove published article/u);
  });

  it('loads, saves and explicitly publishes revision-bound News versions', async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ siteId: article.siteId, articles: [article], nextCursor: null })
      .mockResolvedValueOnce({ article, replayed: false })
      .mockResolvedValueOnce({ article: { ...article, revision: 4, publishedVersionId: article.latestVersion.id,
        publishedAt: 1_700_000_001 }, replayed: false })
      .mockResolvedValueOnce({ article: { ...article, revision: 5, publishedVersionId: null, publishedAt: null }, replayed: false });
    const client = { request, cancelPending: vi.fn(), dispose: vi.fn() } as unknown as OfficeClient;
    await expect(loadWebsiteNews(client)).resolves.toEqual({ siteId: article.siteId, articles: [article], nextCursor: null });
    await expect(saveWebsiteNewsDraft(client, article.siteId, article.slug, article.revision, article.latestVersion.content, 'df14d524-03b5-4dc9-a246-12b735f42ea2'))
      .resolves.toEqual(article);
    await expect(publishWebsiteNews(client, article, 'df14d524-03b5-4dc9-a246-12b735f42ea2')).resolves.toMatchObject({ revision: 4, publishedVersionId: article.latestVersion.id });
    await expect(unpublishWebsiteNews(client, { ...article, publishedVersionId: article.latestVersion.id }, 'df14d524-03b5-4dc9-a246-12b735f42ea2'))
      .resolves.toMatchObject({ revision: 5, publishedVersionId: null });
    expect(request).toHaveBeenNthCalledWith(2, `/api/website-pages/news/${article.slug}/draft`, expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ siteId: article.siteId, expectedRevision: article.revision,
        content: article.latestVersion.content }),
    }));
    expect(request).toHaveBeenNthCalledWith(3, `/api/website-pages/${article.id}/publish`, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ expectedRevision: article.revision,
        versionId: article.latestVersion.id, confirmed: true }),
    }));
    expect(request).toHaveBeenNthCalledWith(4, `/api/website-pages/news/${article.id}/unpublish`, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ expectedRevision: article.revision, confirmed: true }),
    }));
  });

  it('rejects malformed, cross-site and unsafe News responses', async () => {
    const request = vi.fn<() => Promise<unknown>>(async () => (
      { siteId: article.siteId, articles: [{ ...article, siteId: 'another-site' }], nextCursor: null }
    ));
    const client = { request, cancelPending: vi.fn(), dispose: vi.fn() } as unknown as OfficeClient;
    await expect(loadWebsiteNews(client)).rejects.toThrow('website News response is invalid');
    request.mockResolvedValueOnce({ siteId: article.siteId, articles: [article, article], nextCursor: null });
    await expect(loadWebsiteNews(client)).rejects.toThrow('website News response is invalid');
    request.mockResolvedValueOnce({ siteId: article.siteId, articles: [{ ...article,
      latestVersion: { ...article.latestVersion, content: { ...article.latestVersion.content, title: '<b>Unsafe</b>' } } }], nextCursor: null });
    await expect(loadWebsiteNews(client)).rejects.toThrow('website News response is invalid');
    request.mockResolvedValueOnce({ siteId: article.siteId, articles: [{ ...article,
      latestVersion: { ...article.latestVersion, content: { ...article.latestVersion.content,
        blocks: [{ type: 'heading', level: 3, text: 'Orphan subheading' }] } } }], nextCursor: null });
    await expect(loadWebsiteNews(client)).rejects.toThrow('website News response is invalid');
    request.mockResolvedValueOnce({ siteId: article.siteId, articles: [article], nextCursor: '***' });
    await expect(loadWebsiteNews(client)).rejects.toThrow('website News response is invalid');
  });

  it('uploads a bounded private hero image and accepts the strict saved reference', async () => {
    const mediaId = '4e863eca-fadb-44aa-9242-84e20bc76878';
    const withImage = { ...article, latestVersion: { ...article.latestVersion, content: {
      ...article.latestVersion.content, heroImage: { mediaId, alt: 'Exterior view of a detached house in Kildare' },
    } } };
    const request = vi.fn()
      .mockResolvedValueOnce({ media: { id: mediaId, kind: 'news_hero', contentType: 'image/png', bytes: 10,
        width: 1, height: 1, state: 'ready', createdAt: 1_700_000_000 }, replayed: false })
      .mockResolvedValueOnce({ siteId: article.siteId, articles: [withImage], nextCursor: null });
    const client = { request, cancelPending: vi.fn(), dispose: vi.fn() } as unknown as OfficeClient;
    const file = new File([new Uint8Array([1, 2, 3])], 'home.png', { type: 'image/png' });
    const operationId = '9a24cadf-45fc-43dd-a7b3-a6bc6cdb27a5';
    await expect(uploadWebsiteNewsMedia(client, article.siteId, file, operationId)).resolves.toMatchObject({ id: mediaId, state: 'ready' });
    await expect(loadWebsiteNews(client)).resolves.toMatchObject({ articles: [{ latestVersion: {
      content: { heroImage: { mediaId, alt: 'Exterior view of a detached house in Kildare' } },
    } }] });
    expect(request).toHaveBeenNthCalledWith(1, '/api/website-pages/news/media', expect.objectContaining({
      method: 'POST', body: file, headers: expect.objectContaining({
        'content-type': 'image/png', 'x-website-site-id': article.siteId,
        'x-idempotency-key': operationId,
      }),
    }));
  });
});

it('previews the saved news title, summary, Dublin date and ordered heading levels', async () => {
  const { WebsiteNewsPreview } = await import('../apps/frontend/src/features/website/EditorialPreview.js');
  const markup = renderToStaticMarkup(createElement(WebsiteNewsPreview, { article }));
  expect(markup).toContain('<h1>Local market update</h1>');
  expect(markup).toContain('A concise local property update.');
  expect(markup).toContain('3 November 2023');
  expect(markup).toContain('<h2>Market overview</h2><p>Demand remained steady.</p>');
});
