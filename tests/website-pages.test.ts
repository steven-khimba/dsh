import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import type { Env } from '../apps/gateway/src/types.js';
import { accountRequest, environment } from './helpers.js';

const content = {
  title: 'About Coonan Property', description: 'Local property expertise.',
  sections: [{ id: 'our-story', heading: 'Our story', body: ['A long-standing estate agency.', 'Serving local communities.'] }],
};
const identities = {
  about: { slug: 'about', type: 'about' }, buying: { slug: 'buying', type: 'buying' },
} as const;

function mutation(path: string, method: string, body: unknown, key = crypto.randomUUID(), user = 'alice'): Request {
  const request = accountRequest(path, method, body, user);
  request.headers.set('x-idempotency-key', key);
  return request;
}

function attachCrm(env: Env, publicSiteId = 'site-a') {
  const fetch = vi.fn(async (request: Request) => {
    const agencyId = request.headers.get('x-crm-agency-id');
    if (new URL(request.url).pathname === '/crm/v1/operations/website.site.configuration.get') {
      return Response.json({ result: { siteId: agencyId === 'org-b' ? 'site-b' : 'site-a' } });
    }
    if (new URL(request.url).pathname === '/crm/v1/website/catalogue/site') {
      if (request.headers.get('x-crm-site-id') !== 'site-a'
        || request.headers.get('authorization') !== `Bearer ${'a'.repeat(32)}`) return Response.json({ error: 'Forbidden' }, { status: 403 });
      return Response.json({ result: { siteId: publicSiteId, name: 'Coonan Property',
        offices: [{ id: 'maynooth', name: 'Maynooth', address: 'Main Street, Maynooth' }] } });
    }
    return Response.json({ error: 'Unexpected CRM route' }, { status: 404 });
  });
  env.CRM = { fetch } as unknown as Env['CRM'];
  return fetch;
}

describe('staff-managed consumer website pages', () => {
  it('keeps the staff API on the account gateway when workspace routing is shared', async () => {
    const { env, stub } = await environment();
    env.WORKSPACE_ROUTING = 'shared';
    attachCrm(env);

    const response = await app.fetch(accountRequest('/api/website-pages'), env);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ organisationId: 'org-a', siteId: 'site-a', pages: [] });
    expect(stub.fetch).not.toHaveBeenCalled();
  });

  it('appends immutable drafts, requires an exact revision and publishes only after confirmation', async () => {
    const { env, db } = await environment();
    attachCrm(env);
    const key = crypto.randomUUID();
    const input = { siteId: 'site-a', identity: identities.about, expectedRevision: null, content };
    const created = await app.fetch(mutation('/api/website-pages/about/draft', 'PUT', input, key), env);
    expect(created.status).toBe(201);
    const createdBody = await created.json() as { page: { id: string; revision: number; publishedVersionId: null; latestVersion: { id: string; version: number } }; replayed: boolean };
    expect(createdBody).toMatchObject({ replayed: false, page: { revision: 1, publishedVersionId: null, latestVersion: { version: 1 } } });

    const replayed = await app.fetch(mutation('/api/website-pages/about/draft', 'PUT', input, key), env);
    expect(replayed.status).toBe(200);
    expect(await replayed.json()).toMatchObject({ replayed: true, page: { id: createdBody.page.id, revision: 1 } });
    expect((await app.fetch(mutation('/api/website-pages/about/draft', 'PUT', {
      ...input, content: { ...content, title: 'Changed reuse' },
    }, key), env)).status).toBe(409);
    expect((await app.fetch(mutation('/api/website-pages/about/draft', 'PUT', {
      ...input, content: { ...content, title: 'Stale revision' },
    }), env)).status).toBe(409);

    expect((await app.fetch(mutation(`/api/website-pages/${createdBody.page.id}/publish`, 'POST', {
      expectedRevision: 1, versionId: createdBody.page.latestVersion.id, confirmed: false,
    }), env)).status).toBe(400);
    const published = await app.fetch(mutation(`/api/website-pages/${createdBody.page.id}/publish`, 'POST', {
      expectedRevision: 1, versionId: createdBody.page.latestVersion.id, confirmed: true,
    }), env);
    expect(published.status).toBe(200);
    expect(await published.json()).toMatchObject({ replayed: false, page: {
      id: createdBody.page.id, revision: 2, publishedVersionId: createdBody.page.latestVersion.id,
    } });
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM estate_website_page_versions').get()).toEqual({ count: 1 });
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action IN ('website.page.version.created','website.page.published')").get())
      .toEqual({ count: 2 });
  });

  it('isolates staff access and exact configured sites', async () => {
    const { env, db } = await environment();
    attachCrm(env);
    expect((await app.fetch(mutation('/api/website-pages/about/draft', 'PUT', {
      siteId: 'site-b', identity: identities.about, expectedRevision: null, content,
    }), env)).status).toBe(403);
    expect(await (await app.fetch(accountRequest('/api/website-pages', 'GET', undefined, 'bob'), env)).json())
      .toMatchObject({ organisationId: 'org-b', siteId: 'site-b', pages: [] });
    db.raw.prepare("UPDATE memberships SET role='member' WHERE organisation_id='org-a' AND user_id='alice'").run();
    expect((await app.fetch(accountRequest('/api/website-pages'), env)).status).toBe(403);
  });

  it('allows only one concurrent publication for an exact page revision', async () => {
    const { env, db } = await environment();
    attachCrm(env);
    const draft = await app.fetch(mutation('/api/website-pages/about/draft', 'PUT', {
      siteId: 'site-a', identity: identities.about, expectedRevision: null, content,
    }), env);
    const page = (await draft.json() as { page: { id: string; revision: number; latestVersion: { id: string } } }).page;
    const publish = () => app.fetch(mutation(`/api/website-pages/${page.id}/publish`, 'POST', {
      expectedRevision: page.revision, versionId: page.latestVersion.id, confirmed: true,
    }), env);
    const responses = await Promise.all([publish(), publish()]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
    expect(db.raw.prepare('SELECT revision,published_revision,published_version_id FROM estate_website_pages WHERE id=?').get(page.id))
      .toEqual({ revision: 2, published_revision: 2, published_version_id: page.latestVersion.id });
  });

  it('rejects HTML-like, URL-like and Markdown-formatted copy', async () => {
    const { env } = await environment();
    attachCrm(env);
    for (const title of [
      '<strong>Unsafe</strong>', 'Visit https://example.com', 'Visit www.example.com', '`code`', '[link](destination)',
      '# Heading', '> Quote', '- List', '1. List', '**emphasis**', '_emphasis_', '~~strike~~',
    ]) {
      expect((await app.fetch(mutation('/api/website-pages/about/draft', 'PUT', {
        siteId: 'site-a', identity: identities.about, expectedRevision: null, content: { ...content, title },
      }), env)).status).toBe(400);
    }
    const punctuation = await app.fetch(mutation('/api/website-pages/about/draft', 'PUT', {
      siteId: 'site-a', identity: identities.about, expectedRevision: null,
      content: { ...content, title: 'About Coonan Property #1 (local-first)' },
    }), env);
    expect(punctuation.status).toBe(201);
  });

  it('serves only the credential-bound published version without exposing staff metadata', async () => {
    const { env } = await environment();
    const crmFetch = attachCrm(env);
    const draft = await app.fetch(mutation('/api/website-pages/about/draft', 'PUT', {
      siteId: 'site-a', identity: identities.about, expectedRevision: null, content,
    }), env);
    const page = (await draft.json() as { page: { id: string; revision: number; latestVersion: { id: string } } }).page;
    const headers = { 'x-crm-site-id': 'site-a', authorization: `Bearer ${'a'.repeat(32)}` };
    expect((await app.fetch(new Request('https://office.example.com/website/v1/public/pages/about', { headers }), env)).status).toBe(404);
    await app.fetch(mutation(`/api/website-pages/${page.id}/publish`, 'POST', {
      expectedRevision: page.revision, versionId: page.latestVersion.id, confirmed: true,
    }), env);
    const visible = await app.fetch(new Request('https://office.example.com/website/v1/public/pages/about', { headers }), env);
    expect(visible.status).toBe(200);
    expect(visible.headers.get('cache-control')).toBe('no-store');
    expect(await visible.json()).toEqual({ siteId: 'site-a', page: {
      type: 'about', slug: 'about', revision: 2, version: 1, publishedAt: expect.any(Number), content,
    } });
    const changedContent = { ...content, title: 'A newer unpublished draft' };
    expect((await app.fetch(mutation('/api/website-pages/about/draft', 'PUT', {
      siteId: 'site-a', identity: identities.about, expectedRevision: 2, content: changedContent,
    }), env)).status).toBe(201);
    expect(await (await app.fetch(new Request('https://office.example.com/website/v1/public/pages/about', { headers }), env)).json())
      .toEqual({ siteId: 'site-a', page: {
        type: 'about', slug: 'about', revision: 2, version: 1, publishedAt: expect.any(Number), content,
      } });
    expect(JSON.stringify(await (await app.fetch(new Request('https://office.example.com/website/v1/public/pages/about', { headers }), env)).json()))
      .not.toMatch(/created_by|published_by|organisation_id/u);
    expect((await app.fetch(new Request('https://office.example.com/website/v1/public/pages/buying', { headers }), env)).status).toBe(404);
    expect((await app.fetch(new Request('https://office.example.com/website/v1/public/pages/about', {
      headers: { ...headers, authorization: `Bearer ${'b'.repeat(32)}` },
    }), env)).status).toBe(403);
    expect(crmFetch).toHaveBeenCalled();
  });

  it('fails closed when CRM resolves valid credentials to a different site', async () => {
    const { env } = await environment();
    attachCrm(env, 'site-b');
    const response = await app.fetch(new Request('https://office.example.com/website/v1/public/pages/about', { headers: {
      'x-crm-site-id': 'site-a', authorization: `Bearer ${'a'.repeat(32)}`,
    } }), env);
    expect(response.status).toBe(502);
  });
});
