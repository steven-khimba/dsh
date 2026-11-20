import { describe, expect, it } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { hash, now, randomToken } from '../apps/gateway/src/security.js';
import type { Env } from '../apps/gateway/src/types.js';
import { accountRequest, environment } from './helpers.js';

const editorPrefix = '/website/v1/staff/editor';
const credential = 'e'.repeat(43);
const websiteOrigin = 'https://website.example.com';
const publicHeaders = { 'x-crm-site-id': 'site-a', authorization: `Bearer ${'c'.repeat(43)}` };
const legacy = {
  title: 'Original About copy',
  sections: [{ id: 'overview', heading: 'Our business', body: ['Copy to transfer.'] }],
};
const fixed = {
  layout: 'fixed-v1',
  title: 'About our agency',
  copy: {
    'story-heading': 'Our story',
    'story-paragraph-1': 'Based in Kildare.',
    'story-paragraph-2': 'Working across the region.',
  },
};

function configureCrm(env: Env) {
  env.CRM = { fetch: async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === '/crm/v1/operations/agency.access.get') {
      return Response.json({ result: { releaseScope: 'catalogue_demo', peopleEnabled: false } });
    }
    if (path === '/crm/v1/operations/website.site.configuration.get') {
      return Response.json({ result: {
        siteId: request.headers.get('x-crm-agency-id') === 'org-a' ? 'site-a' : 'site-b',
        configuration: { name: 'Fixture Agency', offices: [{ id: 'main', name: 'Main office', address: 'Main Street' }] },
        configurationSha256: 'a'.repeat(64),
      } });
    }
    if (path === '/crm/v1/website/catalogue/site' && request.headers.get('authorization') === publicHeaders.authorization) {
      return Response.json({ result: { siteId: 'site-a', name: 'Fixture Agency',
        offices: [{ id: 'main', name: 'Main office', address: 'Main Street' }] } });
    }
    return new Response(null, { status: 403 });
  } } as unknown as Env['CRM'];
}

function enableEditor(env: Env, ...areas: Array<'pages' | 'news' | 'settings'>) {
  env.WEBSITE_PUBLIC_ORIGINS = JSON.stringify({ 'site-a': websiteOrigin });
  env.WEBSITE_EDITOR_AREAS = JSON.stringify({ 'site-a': areas });
  env.WEBSITE_EDITOR_CLIENTS = JSON.stringify({ 'site-a': credential });
}

async function staff(env: Env, area: 'pages' | 'news' | 'settings') {
  const verifier = randomToken();
  const query = new URLSearchParams({ siteId: 'site-a', area, state: randomToken(), codeChallenge: await hash(verifier) });
  const authorise = await app.fetch(accountRequest(`/auth/website-editor/authorize?${query}`), env);
  expect(authorise.status).toBe(303);
  const callback = new URL(authorise.headers.get('location')!);
  expect(callback.origin).toBe(websiteOrigin);
  const code = callback.searchParams.get('code');
  expect(code).toBeTruthy();

  const exchange = await app.fetch(new Request(`${env.APP_ORIGIN}/website/v1/staff/exchange`, {
    method: 'POST',
    headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
    body: JSON.stringify({ siteId: 'site-a', code, codeVerifier: verifier }),
  }), env);
  expect(exchange.status).toBe(200);
  const { grant } = await exchange.json() as { grant: string };
  return (path: string, { method = 'GET', body, key = crypto.randomUUID() }: {
    method?: string; body?: unknown; key?: string;
  } = {}) => app.fetch(new Request(`${env.APP_ORIGIN}${editorPrefix}${path}`, {
    method, headers: { authorization: `Bearer ${grant}`, 'x-website-editor-client': credential,
      'x-website-site-id': 'site-a', 'x-idempotency-key': key, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env);
}

function legacyRequest(path: string, method: string, body: unknown) {
  const request = accountRequest(`/api/website-pages${path}`, method, body);
  request.headers.set('x-idempotency-key', crypto.randomUUID());
  return request;
}

interface Draft {
  id: string; revision: number; latestVersion: { id: string; content: unknown };
}

describe('website staff editorial cutover', () => {
  it('moves revision-bound public settings through the exact-site staff grant on the shared host', async () => {
    const { env } = await environment();
    configureCrm(env);
    env.WORKSPACE_ROUTING = 'shared';
    enableEditor(env, 'settings');
    const edit = await staff(env, 'settings');
    const loaded = await edit('/settings');
    expect(loaded.status).toBe(200);
    expect(await loaded.json()).toMatchObject({ result: {
      siteId: 'site-a', configuration: { name: 'Fixture Agency' }, configurationSha256: 'a'.repeat(64),
      publicOrigin: websiteOrigin, editorAreas: { pages: false, news: false, settings: true },
    } });

    const calls: Array<{ path: string; human: string | null; body: unknown }> = [];
    env.CRM = { fetch: async (request: Request) => {
      const path = new URL(request.url).pathname;
      if (path === '/crm/v1/operations/agency.access.get') {
        return Response.json({ result: { releaseScope: 'catalogue_demo', peopleEnabled: false } });
      }
      if (path === '/crm/v1/operations/website.site.configuration.get') {
        return Response.json({ result: { siteId: 'site-a' } });
      }
      const body = await request.json();
      calls.push({ path, human: request.headers.get('x-crm-human-confirmation'), body });
      const input = (body as { input: Record<string, unknown> }).input;
      return Response.json({ result: { ...input, configurationSha256: 'b'.repeat(64) } });
    } } as unknown as Env['CRM'];
    const configuration = { name: 'Fixture Agency', description: 'Updated on the website.',
      offices: [{ id: 'main', name: 'Main office', address: 'Main Street' }] };
    const input = { siteId: 'site-a', configuration, expectedConfigurationSha256: 'a'.repeat(64) };
    const saved = await edit('/settings', { method: 'PUT', body: { confirmed: true, input } });
    expect(saved.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ path: '/crm/v1/operations/website.site.configuration.set', human: '1', body: { input } });
    expect((calls[0]!.body as { idempotencyKey: string }).idempotencyKey)
      .toMatch(/^website-site-configuration:[a-f0-9]{64}$/u);
    expect((await edit('/settings', { method: 'PUT', body: {
      confirmed: true, input: { ...input, siteId: 'site-b' },
    } })).status).toBe(403);
    expect((await edit('/settings', { method: 'PUT', body: { confirmed: false, input } })).status).toBe(400);
    expect(calls).toHaveLength(1);

    let configurationReads = 0;
    env.CRM = { fetch: async (request: Request) => {
      const path = new URL(request.url).pathname;
      if (path === '/crm/v1/operations/agency.access.get') {
        return Response.json({ result: { releaseScope: 'catalogue_demo', peopleEnabled: false } });
      }
      configurationReads += 1;
      return Response.json({ result: { siteId: configurationReads === 1 ? 'site-a' : 'site-b' } });
    } } as unknown as Env['CRM'];
    expect((await edit('/settings')).status).toBe(403);
  });

  it('preserves legacy copy and publishes an exact, current fixed template version', async () => {
    const { env } = await environment();
    configureCrm(env);
    const oldInput = { siteId: 'site-a', identity: { type: 'about', slug: 'about' }, expectedRevision: null, content: legacy };
    const old = await app.fetch(legacyRequest('/about/draft', 'PUT', oldInput), env);
    expect(old.status).toBe(201);
    const first = (await old.json() as { page: Draft }).page;
    const publishInput = { expectedRevision: 1, versionId: first.latestVersion.id, confirmed: true };
    expect((await app.fetch(legacyRequest(`/${first.id}/publish`, 'POST', publishInput), env)).status).toBe(200);
    const publicPage = () => app.fetch(new Request(`${env.APP_ORIGIN}/website/v1/public/pages/about`, { headers: publicHeaders }), env);

    enableEditor(env, 'pages');
    const edit = await staff(env, 'pages');
    expect(await (await edit('/pages/about')).json()).toMatchObject({ legacyContent: legacy });
    const path = '/pages/about/draft';
    const body = { siteId: 'site-a', expectedRevision: 2, content: fixed };
    expect((await edit(path, { method: 'PUT', body: { ...body, content: legacy } })).status).toBe(400);
    expect((await edit(path, { method: 'PUT', body: { ...body, content: { ...fixed, copy: { ...fixed.copy, link: 'Unmapped copy' } } } })).status).toBe(400);
    expect((await edit('/pages/buying/draft', { method: 'PUT', body: { ...body, expectedRevision: null } })).status).toBe(400);
    expect((await app.fetch(legacyRequest('/about/draft', 'PUT', { ...oldInput, expectedRevision: 2 }), env)).status).toBe(409);
    const saved = await edit(path, { method: 'PUT', body });
    expect(saved.status).toBe(201);
    const page = (await saved.json() as { page: Draft }).page;
    expect(page).toMatchObject({ id: first.id, revision: 3, latestVersion: { content: fixed } });
    expect(await (await edit('/pages/about')).json()).toMatchObject({ legacyContent: legacy });
    expect(await (await publicPage()).json()).toMatchObject({ page: { content: legacy } });

    const publish = `/pages/${page.id}/publish`;
    expect((await edit(publish, { method: 'POST', body: { ...publishInput, expectedRevision: page.revision } })).status).toBe(409);
    const preview = await edit(`/pages/about/versions/${page.latestVersion.id}`);
    expect(await preview.json()).toMatchObject({ page, isLatest: true });
    expect((await edit(`/pages/buying/versions/${page.latestVersion.id}`)).status).toBe(404);
    expect((await edit(publish, { method: 'POST', body: {
      expectedRevision: page.revision, versionId: page.latestVersion.id, confirmed: true,
    } })).status).toBe(200);
    expect(await (await publicPage()).json()).toMatchObject({ page: { content: fixed } });
    env.WEBSITE_EDITOR_PAUSED = 'true';
    expect((await edit('/pages/about')).status).toBe(401);
    expect((await app.fetch(legacyRequest('/about/draft', 'PUT', { ...oldInput, expectedRevision: 4 }), env)).status).toBe(409);
    expect(await (await publicPage()).json()).toMatchObject({ page: { content: fixed } });
  });

  it('keeps News history private and retries the exact saved version', async () => {
    const { env } = await environment();
    configureCrm(env);
    enableEditor(env, 'news');
    const edit = await staff(env, 'news');
    const path = '/news/new/draft';
    const key = crypto.randomUUID();
    const content = { kind: 'news', title: 'Original update', summary: 'A local update', sourcePublishedAt: now() - 100,
      blocks: [{ type: 'paragraph', text: 'The saved draft.' }] };
    const body = { siteId: 'site-a', expectedRevision: null, content };
    const response = await edit(path, { method: 'PUT', body, key });
    expect(response.status).toBe(201);
    const original = (await response.json() as { article: Draft }).article;
    const publicArticle = () => app.fetch(new Request(`${env.APP_ORIGIN}/website/v1/public/news/new`, { headers: publicHeaders }), env);
    expect((await publicArticle()).status).toBe(404);
    const draftList = await edit('/news');
    const { articles } = await draftList.json() as { articles: Draft[] };
    expect(articles[0]?.latestVersion.content).toEqual({ title: 'Original update', summary: 'A local update' });
    const saved = await edit(path, { method: 'PUT', body: {
      ...body, expectedRevision: original.revision, content: { ...content, title: 'Latest update' },
    } });
    expect(saved.status).toBe(201);
    const current = (await saved.json() as { article: Draft }).article;
    expect(await (await edit(path, { method: 'PUT', body, key })).json())
      .toMatchObject({ replayed: true, article: { latestVersion: original.latestVersion } });
    expect(await (await edit(`/news/new/versions/${original.latestVersion.id}`)).json())
      .toMatchObject({ isLatest: false, article: { latestVersion: original.latestVersion } });
    const publish = `/news/${current.id}/publish`;
    expect((await edit(publish, { method: 'POST', body: {
      expectedRevision: current.revision, versionId: original.latestVersion.id, confirmed: true,
    } })).status).toBe(409);
    expect((await edit(publish, { method: 'POST', body: {
      expectedRevision: current.revision, versionId: current.latestVersion.id, confirmed: true,
    } })).status).toBe(200);
    expect(await (await publicArticle()).json()).toMatchObject({ article: { title: 'Latest update' } });
    expect((await edit(`/news/${current.id}/unpublish`, { method: 'POST', body: {
      expectedRevision: current.revision + 1, confirmed: true,
    } })).status).toBe(200);
    expect((await publicArticle()).status).toBe(404);
    expect((await edit('/news/new')).status).toBe(200);
  });
});
