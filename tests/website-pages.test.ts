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
  privacy: { slug: 'privacy-policy', type: 'legal' },
} as const;

function mutation(path: string, method: string, body: unknown, key = crypto.randomUUID(), user = 'alice'): Request {
  const request = accountRequest(path, method, body, user);
  request.headers.set('x-idempotency-key', key);
  return request;
}

function attachCrm(env: Env, publicSiteId = 'site-a', configuredSiteId = 'site-a', requestedPublicSiteId = 'site-a') {
  const fetch = vi.fn(async (request: Request) => {
    const agencyId = request.headers.get('x-crm-agency-id');
    if (new URL(request.url).pathname === '/crm/v1/operations/website.site.configuration.get') {
      return Response.json({ result: { siteId: agencyId === 'org-b' ? 'site-b' : configuredSiteId } });
    }
    if (new URL(request.url).pathname === '/crm/v1/website/catalogue/site') {
      if (request.headers.get('x-crm-site-id') !== requestedPublicSiteId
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

  it('keeps published page identity site-scoped when the configured site changes', async () => {
    const { env, db } = await environment();
    attachCrm(env);
    const draft = await app.fetch(mutation('/api/website-pages/about/draft', 'PUT', {
      siteId: 'site-a', identity: identities.about, expectedRevision: null, content,
    }), env);
    expect(draft.status).toBe(201);
    const page = (await draft.json() as {
      page: { id: string; revision: number; latestVersion: { id: string } };
    }).page;
    expect((await app.fetch(mutation(`/api/website-pages/${page.id}/publish`, 'POST', {
      expectedRevision: page.revision, versionId: page.latestVersion.id, confirmed: true,
    }), env)).status).toBe(200);
    const original = db.raw.prepare(`SELECT site_id,revision,published_version_id
      FROM estate_website_pages WHERE id=?`).get(page.id);

    attachCrm(env, 'site-a', 'site-c');
    const staff = await app.fetch(accountRequest('/api/website-pages'), env);
    expect(staff.status).toBe(200);
    expect(await staff.json()).toMatchObject({ siteId: 'site-c', pages: [] });
    const replacement = await app.fetch(mutation('/api/website-pages/about/draft', 'PUT', {
      siteId: 'site-c', identity: identities.about, expectedRevision: null,
      content: { ...content, title: 'A different website' },
    }), env);
    expect(replacement.status).toBe(201);
    const replacementPage = (await replacement.json() as {
      page: { id: string; siteId: string; revision: number; publishedVersionId: null; latestVersion: { id: string } };
    }).page;
    expect(replacementPage).toMatchObject({ siteId: 'site-c', revision: 1, publishedVersionId: null });
    expect(db.raw.prepare(`SELECT site_id,revision,published_version_id
      FROM estate_website_pages WHERE id=?`).get(page.id)).toEqual(original);
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM estate_website_pages WHERE site_id='site-c'").get())
      .toEqual({ count: 1 });

    const oldVisible = await app.fetch(new Request('https://office.example.com/website/v1/public/pages/about', { headers: {
      'x-crm-site-id': 'site-a', authorization: `Bearer ${'a'.repeat(32)}`,
    } }), env);
    expect(oldVisible.status).toBe(200);
    expect(await oldVisible.json()).toMatchObject({ siteId: 'site-a', page: { content } });

    attachCrm(env, 'site-c', 'site-c', 'site-c');
    const siteCRequest = () => app.fetch(new Request('https://office.example.com/website/v1/public/pages/about', { headers: {
      'x-crm-site-id': 'site-c', authorization: `Bearer ${'a'.repeat(32)}`,
    } }), env);
    expect((await siteCRequest()).status).toBe(404);
    expect((await app.fetch(mutation(`/api/website-pages/${replacementPage.id}/publish`, 'POST', {
      expectedRevision: replacementPage.revision, versionId: replacementPage.latestVersion.id, confirmed: true,
    }), env)).status).toBe(200);
    const replacementVisible = await siteCRequest();
    expect(replacementVisible.status).toBe(200);
    expect(await replacementVisible.json()).toMatchObject({
      siteId: 'site-c', page: { content: { title: 'A different website' } },
    });

    attachCrm(env, 'site-a', 'site-c');
    expect(await (await app.fetch(new Request('https://office.example.com/website/v1/public/pages/about', { headers: {
      'x-crm-site-id': 'site-a', authorization: `Bearer ${'a'.repeat(32)}`,
    } }), env)).json()).toMatchObject({ siteId: 'site-a', page: { content } });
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

  it('does not append a draft when publication advances the parent before its batch', async () => {
    const { env, db } = await environment();
    attachCrm(env);
    const initial = await app.fetch(mutation('/api/website-pages/about/draft', 'PUT', {
      siteId: 'site-a', identity: identities.about, expectedRevision: null, content,
    }), env);
    const page = (await initial.json() as { page: { id: string; revision: number } }).page;
    const originalBatch = env.DB.batch.bind(env.DB);
    let advanced = false;
    env.DB.batch = (statements => {
      if (!advanced) {
        advanced = true;
        db.raw.prepare('UPDATE estate_website_pages SET revision=revision+1 WHERE id=?').run(page.id);
      }
      return originalBatch(statements);
    }) as typeof env.DB.batch;

    const response = await app.fetch(mutation('/api/website-pages/about/draft', 'PUT', {
      siteId: 'site-a', identity: identities.about, expectedRevision: page.revision,
      content: { ...content, title: 'Racing draft' },
    }), env);

    expect(response.status).toBe(409);
    expect(db.raw.prepare('SELECT revision FROM estate_website_pages WHERE id=?').get(page.id)).toEqual({ revision: 2 });
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM estate_website_page_versions WHERE page_id=?').get(page.id))
      .toEqual({ count: 1 });
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM estate_operation_receipts').get()).toEqual({ count: 1 });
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

  it('stores and publicly projects only bounded legal resources on legal fixed pages', async () => {
    const { env } = await environment();
    attachCrm(env);
    const legalContent = { ...content, title: 'Privacy notice', legalResources: {
      contactEmail: 'privacy@coonan.com',
      officialLinks: ['dpc-raise-concern', 'psra-register', 'psra-complaints'],
    } };
    const draft = await app.fetch(mutation('/api/website-pages/privacy-policy/draft', 'PUT', {
      siteId: 'site-a', identity: identities.privacy, expectedRevision: null, content: legalContent,
    }), env);
    expect(draft.status).toBe(201);
    const page = (await draft.json() as { page: { id: string; revision: number; latestVersion: { id: string; content: unknown } } }).page;
    expect(page.latestVersion.content).toEqual(legalContent);
    expect((await app.fetch(mutation(`/api/website-pages/${page.id}/publish`, 'POST', {
      expectedRevision: page.revision, versionId: page.latestVersion.id, confirmed: true,
    }), env)).status).toBe(200);
    const headers = { 'x-crm-site-id': 'site-a', authorization: `Bearer ${'a'.repeat(32)}` };
    expect(await (await app.fetch(new Request('https://office.example.com/website/v1/public/pages/privacy-policy', { headers }), env)).json())
      .toMatchObject({ siteId: 'site-a', page: { type: 'legal', slug: 'privacy-policy', content: legalContent } });
  });

  it('rejects legal resources on non-legal pages and rejects unbounded resource fields and identifiers', async () => {
    const { env } = await environment();
    attachCrm(env);
    const resources = { contactEmail: 'privacy@coonan.com', officialLinks: ['dpc-raise-concern'] };
    expect((await app.fetch(mutation('/api/website-pages/about/draft', 'PUT', {
      siteId: 'site-a', identity: identities.about, expectedRevision: null,
      content: { ...content, legalResources: resources },
    }), env)).status).toBe(400);
    for (const legalResources of [
      { officialLinks: ['dpc-raise-concern', 'dpc-raise-concern'] },
      { officialLinks: ['dpc-raise-concern', 'psra-register', 'psra-complaints', 'psra-register'] },
      { officialLinks: ['https://example.com'] },
      { contactEmail: 'not-an-email' },
      { contactEmail: 'privacy@coonan.com', url: 'https://example.com' },
      { officialLinks: ['dpc-raise-concern'], labels: ['Custom label'] },
    ]) {
      expect((await app.fetch(mutation('/api/website-pages/privacy-policy/draft', 'PUT', {
        siteId: 'site-a', identity: identities.privacy, expectedRevision: null,
        content: { ...content, title: 'Privacy notice', legalResources },
      }), env)).status).toBe(400);
    }
  });

  it('fails closed on malformed stored legal resources before publication changes page state', async () => {
    const { env, db } = await environment();
    attachCrm(env);
    const draft = await app.fetch(mutation('/api/website-pages/about/draft', 'PUT', {
      siteId: 'site-a', identity: identities.about, expectedRevision: null, content,
    }), env);
    const page = (await draft.json() as { page: { id: string; revision: number; latestVersion: { id: string } } }).page;
    const malformedContent = { ...content, legalResources: {
      contactEmail: 'privacy@coonan.com', officialLinks: ['dpc-raise-concern'],
    } };
    db.raw.prepare('UPDATE estate_website_page_versions SET content_json=? WHERE id=?')
      .run(JSON.stringify(malformedContent), page.latestVersion.id);

    const staff = await app.fetch(accountRequest('/api/website-pages'), env);
    expect(staff.status).toBe(500);
    expect(await staff.text()).not.toContain('privacy@coonan.com');
    const publish = await app.fetch(mutation(`/api/website-pages/${page.id}/publish`, 'POST', {
      expectedRevision: page.revision, versionId: page.latestVersion.id, confirmed: true,
    }), env);
    expect(publish.status).toBe(500);
    expect(db.raw.prepare('SELECT revision,published_version_id FROM estate_website_pages WHERE id=?').get(page.id))
      .toEqual({ revision: 1, published_version_id: null });

    db.raw.prepare(`UPDATE estate_website_pages SET published_version_id=?,published_revision=2,
      published_by='alice',published_at=1 WHERE id=?`).run(page.latestVersion.id, page.id);
    const publicResponse = await app.fetch(new Request('https://office.example.com/website/v1/public/pages/about', { headers: {
      'x-crm-site-id': 'site-a', authorization: `Bearer ${'a'.repeat(32)}`,
    } }), env);
    expect(publicResponse.status).toBe(500);
    expect(await publicResponse.text()).not.toContain('privacy@coonan.com');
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
