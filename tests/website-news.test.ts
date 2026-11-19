import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { now } from '../apps/gateway/src/security.js';
import type { Env } from '../apps/gateway/src/types.js';
import { accountRequest, environment } from './helpers.js';

function attachCrm(env: Env, publicSiteId = 'site-a') {
  env.CRM = { fetch: vi.fn(async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === '/crm/v1/operations/website.site.configuration.get') {
      return Response.json({ result: { siteId: request.headers.get('x-crm-agency-id') === 'org-b' ? 'site-b' : 'site-a' } });
    }
    if (path === '/crm/v1/website/catalogue/site') {
      if (request.headers.get('x-crm-site-id') !== 'site-a'
        || request.headers.get('authorization') !== `Bearer ${'a'.repeat(32)}`) return Response.json({ error: 'Forbidden' }, { status: 403 });
      return Response.json({ result: { siteId: publicSiteId, name: 'Coonan Property',
        offices: [{ id: 'maynooth', name: 'Maynooth', address: 'Main Street, Maynooth' }] } });
    }
    return Response.json({ error: 'Unexpected CRM route' }, { status: 404 });
  }) } as unknown as Env['CRM'];
}

function content(title = 'Local market update', sourcePublishedAt = now() - 86_400) {
  return { kind: 'news', title, summary: 'A concise update from our local property team.', sourcePublishedAt,
    blocks: [
      { type: 'heading', level: 2, text: 'Market overview' },
      { type: 'paragraph', text: 'Demand remained steady across the local market.' },
      { type: 'heading', level: 3, text: 'What buyers should know' },
    ] };
}

function mutation(path: string, method: string, body: unknown, user = 'alice', key = crypto.randomUUID()): Request {
  const request = accountRequest(path, method, body, user);
  request.headers.set('x-idempotency-key', key);
  return request;
}

async function draft(env: Env, slug: string, sourcePublishedAt = now() - 86_400) {
  const response = await app.fetch(mutation(`/api/website-pages/news/${slug}/draft`, 'PUT', {
    siteId: 'site-a', expectedRevision: null, content: content(`Update ${slug}`, sourcePublishedAt),
  }), env);
  expect(response.status).toBe(201);
  return (await response.json() as { article: { id: string; revision: number; latestVersion: { id: string } } }).article;
}

async function publish(env: Env, article: { id: string; revision: number; latestVersion: { id: string } }) {
  return app.fetch(mutation(`/api/website-pages/${article.id}/publish`, 'POST', {
    expectedRevision: article.revision, versionId: article.latestVersion.id, confirmed: true,
  }), env);
}

const publicHeaders = { 'x-crm-site-id': 'site-a', authorization: `Bearer ${'a'.repeat(32)}` };

describe('DSH-managed consumer News', () => {
  it('replays an old receipt without appending a version or replacing current page state', async () => {
    const { env, db } = await environment();
    attachCrm(env);
    const key = crypto.randomUUID();
    const path = '/api/website-pages/news/receipt-version/draft';
    const firstInput = { siteId: 'site-a', expectedRevision: null, content: content('First receipt version') };
    const first = await app.fetch(mutation(path, 'PUT', firstInput, 'alice', key), env);
    const firstBody = await first.json() as { article: { latestVersion: { id: string; version: number; content: { title: string } } } };
    expect(firstBody.article.latestVersion).toMatchObject({ version: 1, content: { title: 'First receipt version' } });
    expect((await app.fetch(mutation(path, 'PUT', {
      siteId: 'site-a', expectedRevision: 1, content: content('Second receipt version'),
    }), env)).status).toBe(201);
    const replay = await app.fetch(mutation(path, 'PUT', firstInput, 'alice', key), env);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ replayed: true, article: { revision: 2, latestVersion: {
      version: 2, content: { title: 'Second receipt version' },
    } } });
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM estate_website_page_versions').get()).toEqual({ count: 2 });
  });

  it('does not append a draft when publication advances the article before its batch', async () => {
    const { env, db } = await environment();
    attachCrm(env);
    const article = await draft(env, 'racing-draft');
    const originalBatch = env.DB.batch.bind(env.DB);
    let advanced = false;
    env.DB.batch = (statements => {
      if (!advanced) {
        advanced = true;
        db.raw.prepare('UPDATE estate_website_pages SET revision=revision+1 WHERE id=?').run(article.id);
      }
      return originalBatch(statements);
    }) as typeof env.DB.batch;

    const response = await app.fetch(mutation('/api/website-pages/news/racing-draft/draft', 'PUT', {
      siteId: 'site-a', expectedRevision: article.revision, content: content('Racing News draft'),
    }), env);

    expect(response.status).toBe(409);
    expect(db.raw.prepare('SELECT revision FROM estate_website_pages WHERE id=?').get(article.id)).toEqual({ revision: 2 });
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM estate_website_page_versions WHERE page_id=?').get(article.id))
      .toEqual({ count: 1 });
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM estate_operation_receipts').get()).toEqual({ count: 1 });
  });

  it('keeps drafts private and returns summary-only index items from the exact published version', async () => {
    const { env } = await environment();
    attachCrm(env);
    const article = await draft(env, 'local-market-update');
    expect((await app.fetch(new Request('https://office.example.com/website/v1/public/news', { headers: publicHeaders }), env)).status).toBe(200);
    expect(await (await app.fetch(new Request('https://office.example.com/website/v1/public/news', { headers: publicHeaders }), env)).json())
      .toEqual({ siteId: 'site-a', articles: [], nextCursor: null });

    const published = await publish(env, article);
    expect(published.status).toBe(200);
    expect(await published.json()).toMatchObject({ article: { id: article.id, publishedVersionId: article.latestVersion.id } });
    const index = await app.fetch(new Request('https://office.example.com/website/v1/public/news', { headers: publicHeaders }), env);
    expect(index.headers.get('cache-control')).toBe('no-store');
    const indexBody = await index.json() as { articles: Array<Record<string, unknown>> };
    expect(indexBody.articles).toEqual([expect.objectContaining({ slug: 'local-market-update', title: 'Update local-market-update',
      summary: 'A concise update from our local property team.', sourcePublishedAt: expect.any(Number),
      publishedAt: expect.any(Number), revision: 2, version: 1 })]);
    expect(indexBody.articles[0]).not.toHaveProperty('blocks');
    expect(indexBody.articles[0]).not.toHaveProperty('id');

    const detail = await app.fetch(new Request('https://office.example.com/website/v1/public/news/local-market-update', { headers: publicHeaders }), env);
    expect(await detail.json()).toMatchObject({ siteId: 'site-a', article: { slug: 'local-market-update', blocks: content().blocks } });

    const newer = content('Unpublished replacement');
    expect((await app.fetch(mutation('/api/website-pages/news/local-market-update/draft', 'PUT', {
      siteId: 'site-a', expectedRevision: 2, content: newer,
    }), env)).status).toBe(201);
    expect(await (await app.fetch(new Request('https://office.example.com/website/v1/public/news/local-market-update', { headers: publicHeaders }), env)).json())
      .toMatchObject({ article: { title: 'Update local-market-update', version: 1, revision: 2 } });
  });

  it('removes a published article with confirmed CAS while retaining immutable drafts', async () => {
    const { env, db } = await environment();
    attachCrm(env);
    const article = await draft(env, 'withdrawn-update');
    const publishKey = crypto.randomUUID();
    const publishBody = { expectedRevision: article.revision, versionId: article.latestVersion.id, confirmed: true };
    const publishPath = `/api/website-pages/${article.id}/publish`;
    const published = await app.fetch(mutation(publishPath, 'POST', publishBody, 'alice', publishKey), env);
    const publishedArticle = (await published.json() as { article: { id: string; revision: number } }).article;
    expect((await app.fetch(mutation(publishPath, 'POST', publishBody, 'alice', publishKey), env)).status).toBe(200);
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='website.news.published'").get()).toEqual({ count: 1 });
    const unpublishPath = `/api/website-pages/news/${publishedArticle.id}/unpublish`;
    const key = crypto.randomUUID();
    expect((await app.fetch(mutation(unpublishPath, 'POST', {
      expectedRevision: publishedArticle.revision, confirmed: true,
    }, 'bob'), env)).status).toBe(404);
    expect((await app.fetch(mutation(unpublishPath, 'POST', {
      expectedRevision: publishedArticle.revision, confirmed: false,
    }), env)).status).toBe(400);
    const removed = await app.fetch(mutation(unpublishPath, 'POST', {
      expectedRevision: publishedArticle.revision, confirmed: true,
    }, 'alice', key), env);
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ replayed: false, article: { revision: 3, publishedVersionId: null, publishedAt: null } });
    expect((await app.fetch(new Request('https://office.example.com/website/v1/public/news/withdrawn-update', { headers: publicHeaders }), env)).status).toBe(404);
    expect(await (await app.fetch(new Request('https://office.example.com/website/v1/public/news', { headers: publicHeaders }), env)).json())
      .toEqual({ siteId: 'site-a', articles: [], nextCursor: null });
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM estate_website_page_versions').get()).toEqual({ count: 1 });
    expect((await app.fetch(mutation(unpublishPath, 'POST', {
      expectedRevision: publishedArticle.revision, confirmed: true,
    }), env)).status).toBe(409);
    expect((await app.fetch(mutation(unpublishPath, 'POST', {
      expectedRevision: publishedArticle.revision, confirmed: true,
    }, 'alice', key), env)).status).toBe(200);
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='website.news.unpublished'").get()).toEqual({ count: 1 });
  });

  it('uses bounded canonical keyset pagination and rejects malformed public queries', async () => {
    const { env } = await environment();
    attachCrm(env);
    const older = await draft(env, 'older-update', now() - 172_800);
    const newer = await draft(env, 'newer-update', now() - 86_400);
    expect((await publish(env, older)).status).toBe(200);
    expect((await publish(env, newer)).status).toBe(200);
    const first = await app.fetch(new Request('https://office.example.com/website/v1/public/news?limit=1', { headers: publicHeaders }), env);
    const firstBody = await first.json() as { articles: Array<{ slug: string }>; nextCursor: string };
    expect(firstBody.articles.map(article => article.slug)).toEqual(['newer-update']);
    expect(firstBody.nextCursor).toMatch(/^[A-Za-z0-9_-]{1,512}$/u);
    const second = await app.fetch(new Request(`https://office.example.com/website/v1/public/news?limit=1&cursor=${firstBody.nextCursor}`, { headers: publicHeaders }), env);
    expect(await second.json()).toMatchObject({ articles: [{ slug: 'older-update' }], nextCursor: null });
    for (const query of ['limit=0', 'limit=25', 'limit=1&limit=2', 'unexpected=true', 'cursor=***']) {
      expect((await app.fetch(new Request(`https://office.example.com/website/v1/public/news?${query}`, { headers: publicHeaders }), env)).status).toBe(400);
    }
  });

  it('orders equal publication dates by slug without skipping a page', async () => {
    const { env } = await environment();
    attachCrm(env);
    const date = now() - 86_400;
    const alpha = await draft(env, 'alpha-update', date), zulu = await draft(env, 'zulu-update', date);
    expect((await publish(env, alpha)).status).toBe(200);
    expect((await publish(env, zulu)).status).toBe(200);
    const first = await app.fetch(new Request('https://office.example.com/website/v1/public/news?limit=1', { headers: publicHeaders }), env);
    const firstBody = await first.json() as { articles: Array<{ slug: string }>; nextCursor: string };
    expect(firstBody.articles).toEqual([expect.objectContaining({ slug: 'alpha-update' })]);
    const second = await app.fetch(new Request(`https://office.example.com/website/v1/public/news?limit=1&cursor=${firstBody.nextCursor}`, { headers: publicHeaders }), env);
    expect(await second.json()).toMatchObject({ articles: [{ slug: 'zulu-update' }], nextCursor: null });
  });

  it('enforces tenant, role, site, revision and reviewed-publication boundaries', async () => {
    const { env, db } = await environment();
    attachCrm(env);
    expect((await app.fetch(mutation('/api/website-pages/news/foreign/draft', 'PUT', {
      siteId: 'site-b', expectedRevision: null, content: content(),
    }), env)).status).toBe(403);
    const article = await draft(env, 'concurrent-update');
    const publications = await Promise.all([publish(env, article), publish(env, article)]);
    expect(publications.map(response => response.status).sort()).toEqual([200, 409]);
    expect((await app.fetch(mutation(`/api/website-pages/${article.id}/publish`, 'POST', {
      expectedRevision: 2, versionId: article.latestVersion.id, confirmed: false,
    }), env)).status).toBe(400);
    expect(await (await app.fetch(accountRequest('/api/website-pages/news', 'GET', undefined, 'bob'), env)).json())
      .toMatchObject({ organisationId: 'org-b', siteId: 'site-b', articles: [] });
    db.raw.prepare("UPDATE memberships SET role='member' WHERE organisation_id='org-a' AND user_id='alice'").run();
    expect((await app.fetch(accountRequest('/api/website-pages/news'), env)).status).toBe(403);
  });

  it('rejects reserved identities, unsafe copy, inaccessible heading order and future source dates', async () => {
    const { env } = await environment();
    attachCrm(env);
    for (const [slug, invalidContent] of [
      ['about', content()],
      ['unsafe-copy', content('<iframe>Injected</iframe>')],
      ['external-link', content('Visit https://spam.example')],
      ['future-date', content('Future', now() + 86_400)],
      ['bad-heading-order', { ...content(), blocks: [{ type: 'heading', level: 3, text: 'Orphan subheading' }] }],
      ['legal-resources', { ...content(), legalResources: { officialLinks: ['dpc-raise-concern'] } }],
    ] as const) {
      expect((await app.fetch(mutation(`/api/website-pages/news/${slug}/draft`, 'PUT', {
        siteId: 'site-a', expectedRevision: null, content: invalidContent,
      }), env)).status).toBe(400);
    }
  });

  it('fails closed when credentials resolve to another site and never exposes fixed pages as News', async () => {
    const { env } = await environment();
    attachCrm(env, 'site-b');
    expect((await app.fetch(new Request('https://office.example.com/website/v1/public/news', { headers: publicHeaders }), env)).status).toBe(502);
  });

  it('isolates identical slugs across sites and rejects the wrong bearer', async () => {
    const { env } = await environment();
    attachCrm(env);
    const siteA = await draft(env, 'shared-slug');
    expect((await publish(env, siteA)).status).toBe(200);
    const siteBResponse = await app.fetch(mutation('/api/website-pages/news/shared-slug/draft', 'PUT', {
      siteId: 'site-b', expectedRevision: null, content: content('Site B private article'),
    }, 'bob'), env);
    const siteB = (await siteBResponse.json() as { article: { id: string; revision: number; latestVersion: { id: string } } }).article;
    expect((await app.fetch(mutation(`/api/website-pages/${siteB.id}/publish`, 'POST', {
      expectedRevision: siteB.revision, versionId: siteB.latestVersion.id, confirmed: true,
    }, 'bob'), env)).status).toBe(200);
    expect(await (await app.fetch(new Request('https://office.example.com/website/v1/public/news/shared-slug', { headers: publicHeaders }), env)).json())
      .toMatchObject({ siteId: 'site-a', article: { title: 'Update shared-slug' } });
    expect((await app.fetch(new Request('https://office.example.com/website/v1/public/news/shared-slug', { headers: {
      ...publicHeaders, authorization: `Bearer ${'b'.repeat(32)}`,
    } }), env)).status).toBe(403);
  });

  it('keeps staff and public News routes on the account gateway with shared workspace routing', async () => {
    const { env, stub } = await environment();
    env.WORKSPACE_ROUTING = 'shared';
    attachCrm(env);
    expect((await app.fetch(accountRequest('/api/website-pages/news'), env)).status).toBe(200);
    expect((await app.fetch(new Request('https://office.example.com/website/v1/public/news', { headers: publicHeaders }), env)).status).toBe(200);
    expect(stub.fetch).not.toHaveBeenCalled();
  });
});
