import { describe, expect, it, vi } from 'vitest';
import worker from '../apps/gateway/src/index.js';
import { forwardWebsiteCatalogue, forwardWebsiteSite, websiteCataloguePaths } from '../apps/gateway/src/crm-website-intake.js';
import { environment } from './helpers.js';

const headers = { authorization: `Bearer ${'a'.repeat(32)}`, 'content-type': 'application/json', 'x-crm-site-id': 'coonan-public' };

describe('CRM website catalogue gateway', () => {
  it('routes the public site through the exported production worker and fails closed without credentials', async () => {
    const { env, stub } = await environment();
    env.ENVIRONMENT = 'production';
    env.APP_ORIGIN = 'https://reagent.khimba.ai';
    env.WORKSPACE_ROUTING = 'shared';
    const fetch = vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe('/crm/v1/website/catalogue/site');
      expect(request.headers.get('authorization')).toBe(headers.authorization);
      expect(request.headers.get('x-crm-site-id')).toBe(headers['x-crm-site-id']);
      return Response.json({ result: {
        siteId: 'coonan-public', name: 'Coonan Property',
        offices: [{ id: 'maynooth', name: 'Maynooth', address: 'Main Street, Maynooth' }],
      } });
    });
    env.CRM = { fetch } as unknown as Fetcher;
    const assets = vi.fn(async () => new Response('unexpected asset'));
    env.ASSETS = { fetch: assets } as unknown as Fetcher;
    const requestHeaders = { authorization: headers.authorization, 'x-crm-site-id': headers['x-crm-site-id'] };

    const response = await worker.fetch(new Request(`${env.APP_ORIGIN}/website/v1/public/site`, {
      headers: requestHeaders,
    }), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ siteId: 'coonan-public', name: 'Coonan Property' });
    expect(stub.fetch).not.toHaveBeenCalled();

    const denied = await worker.fetch(new Request(`${env.APP_ORIGIN}/website/v1/public/site`), env);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: 'Website catalogue credentials are required.' });

    const child = await worker.fetch(new Request(`${env.APP_ORIGIN}/website/v1/public/site/extra`, {
      headers: requestHeaders,
    }), env);
    expect(child.status).toBe(401);
    expect(fetch).toHaveBeenCalledOnce();
    expect(assets).not.toHaveBeenCalled();
    expect(stub.fetch).not.toHaveBeenCalled();
  });

  it('registers the exact public routes and strips private response headers', async () => {
    expect([...websiteCataloguePaths]).toEqual([
      '/crm/v1/website/catalogue/search', '/crm/v1/website/catalogue/legacy',
      '/crm/v1/website/catalogue/detail',
      '/crm/v1/website/catalogue/media', '/crm/v1/website/catalogue/open-viewings',
      '/crm/v1/website/catalogue/open-viewings/index',
    ]);
    const fetch = vi.fn(async (request: Request) => {
      expect(request.headers.get('cookie')).toBeNull();
      expect(request.headers.get('x-crm-website-client-ip')).toBe('192.0.2.40');
      return Response.json({ result: { ok: true } }, { headers: { 'set-cookie': 'private=1', 'cache-control': 'public' } });
    });
    const response = await forwardWebsiteCatalogue(new Request(
      'https://office.example.com/crm/v1/website/catalogue/search', {
        method: 'POST', headers: { ...headers, cookie: 'private=1', 'cf-connecting-ip': '192.0.2.40' }, body: '{}',
      }), { fetch });
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('forwards the credential-bound legacy property resolver through the bounded catalogue gateway', async () => {
    const body = { legacySlug: 'mount-prospect-stud-mount-prospect-rathangan-co-kildare' };
    const fetch = vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe('/crm/v1/website/catalogue/legacy');
      expect(request.method).toBe('POST');
      expect(request.headers.get('authorization')).toBe(headers.authorization);
      expect(request.headers.get('x-crm-site-id')).toBe(headers['x-crm-site-id']);
      expect(request.headers.get('x-crm-website-client-ip')).toBe('192.0.2.41');
      expect(request.headers.get('cookie')).toBeNull();
      expect(await request.json()).toEqual(body);
      return Response.json({ result: { listingId: 'property-1', slug: 'mount-prospect-stud-property-1' } }, {
        headers: { 'cache-control': 'public, max-age=3600', 'set-cookie': 'private=1' },
      });
    });
    const response = await forwardWebsiteCatalogue(new Request(
      'https://office.example.com/crm/v1/website/catalogue/legacy', {
        method: 'POST', headers: { ...headers, cookie: 'private=1', 'cf-connecting-ip': '192.0.2.41' },
        body: JSON.stringify(body),
      }), { fetch });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ result: { listingId: 'property-1', slug: 'mount-prospect-stud-property-1' } });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('keeps legacy resolver misses uniform and rejects requests outside the catalogue boundary', async () => {
    const fetch = vi.fn(async () => Response.json({ error: 'Property not found.' }, { status: 404 }));
    const request = (path: string, requestHeaders: HeadersInit = headers) => new Request(
      `https://office.example.com${path}`, {
        method: 'POST', headers: requestHeaders, body: JSON.stringify({ legacySlug: 'missing-property' }),
      });

    const missing = await forwardWebsiteCatalogue(request('/crm/v1/website/catalogue/legacy'), { fetch });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'Property not found.' });
    expect(missing.headers.get('cache-control')).toBe('no-store');
    expect((await forwardWebsiteCatalogue(request('/crm/v1/website/catalogue/legacy?source=old'), { fetch })).status).toBe(404);
    expect((await forwardWebsiteCatalogue(request('/crm/v1/website/catalogue/legacy', {
      'content-type': 'application/json',
    }), { fetch })).status).toBe(403);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('forwards the strict Stud Farms search contract without weakening the CRM boundary', async () => {
    const body = {
      collection: 'available', studFarms: true, sort: 'newest', limit: 24,
    };
    const fetch = vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe('/crm/v1/website/catalogue/search');
      expect(request.method).toBe('POST');
      expect(request.headers.get('content-type')).toBe('application/json');
      expect(await request.json()).toEqual(body);
      return Response.json({ result: { listings: [{
        listingId: 'property-1', publicRevision: 'batch.1', slug: 'mount-prospect-stud',
        title: 'Mount Prospect Stud', studFarms: true,
      }], next: null } });
    });
    const response = await forwardWebsiteCatalogue(new Request(
      'https://office.example.com/crm/v1/website/catalogue/search', {
        method: 'POST', headers, body: JSON.stringify(body),
      }), { fetch });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ result: { listings: [{
      listingId: 'property-1', publicRevision: 'batch.1', slug: 'mount-prospect-stud',
      title: 'Mount Prospect Stud', studFarms: true,
    }], next: null } });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('forwards the optional recent category route without changing the catalogue contract', async () => {
    const body = {
      collection: 'recent_transactions', recentCategoryRoute: 'recent_stud_farms', sort: 'newest', limit: 24,
    };
    const payload = { result: { listings: [{
      listingId: 'property-1', publicRevision: 'recent.1', slug: 'mount-prospect-stud',
      title: 'Mount Prospect Stud', cardFacts: { categoryRouteKeys: ['recent_stud_farms'] },
    }], next: null } };
    const fetch = vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe('/crm/v1/website/catalogue/search');
      expect(request.method).toBe('POST');
      expect(await request.json()).toEqual(body);
      return Response.json(payload);
    });
    const response = await forwardWebsiteCatalogue(new Request(
      'https://office.example.com/crm/v1/website/catalogue/search', {
        method: 'POST', headers, body: JSON.stringify(body),
      }), { fetch });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(payload);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('keeps pre-recent-category search requests and responses compatible during rollout', async () => {
    const body = { collection: 'recent_transactions', sort: 'newest', limit: 24 };
    const payload = { result: { listings: [{
      listingId: 'property-1', publicRevision: 'recent.1', slug: 'mount-prospect-stud',
      title: 'Mount Prospect Stud',
    }], next: null } };
    const fetch = vi.fn(async (request: Request) => {
      expect(await request.json()).toEqual(body);
      return Response.json(payload);
    });
    const response = await forwardWebsiteCatalogue(new Request(
      'https://office.example.com/crm/v1/website/catalogue/search', {
        method: 'POST', headers, body: JSON.stringify(body),
      }), { fetch });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(payload);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('remains compatible with a pre-Stud-Farms CRM response during rollout', async () => {
    const legacy = { result: { listings: [{
      listingId: 'property-1', publicRevision: 'batch.1', slug: 'mount-prospect-stud',
      title: 'Mount Prospect Stud',
    }], next: null } };
    const fetch = vi.fn(async () => Response.json(legacy));
    const response = await forwardWebsiteCatalogue(new Request(
      'https://office.example.com/crm/v1/website/catalogue/search', {
        method: 'POST', headers, body: JSON.stringify({ collection: 'available', limit: 24 }),
      }), { fetch });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(legacy);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('maps the public GET site route to the credential-bound CRM operation and unwraps it', async () => {
    const fetch = vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe('/crm/v1/website/catalogue/site');
      expect(request.method).toBe('POST');
      expect(await request.json()).toEqual({});
      return Response.json({ result: { siteId: 'coonan-public', name: 'Coonan Property', offices: [
        { id: 'maynooth', name: 'Maynooth', address: 'Main Street, Maynooth', telephone: '01 628 6128' },
      ], team: [{ id: 'public-team-will-coonan', name: 'Will Coonan', officeId: 'maynooth', telephone: '01 610 6053' }] } });
    });
    const response = await forwardWebsiteSite(new Request('https://office.example.com/website/v1/public/site', {
      headers: { authorization: headers.authorization, 'x-crm-site-id': headers['x-crm-site-id'] },
    }), { fetch });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ siteId: 'coonan-public', name: 'Coonan Property', offices: [
      { id: 'maynooth', name: 'Maynooth', address: 'Main Street, Maynooth', telephone: '01 628 6128' },
    ], team: [{ id: 'public-team-will-coonan', name: 'Will Coonan', officeId: 'maynooth', telephone: '01 610 6053' }] });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect((await forwardWebsiteSite(new Request('https://office.example.com/website/v1/public/site'), { fetch })).status).toBe(403);
    const privateField = await forwardWebsiteSite(new Request('https://office.example.com/website/v1/public/site', {
      headers: { authorization: headers.authorization, 'x-crm-site-id': headers['x-crm-site-id'] },
    }), { fetch: vi.fn(async () => Response.json({ result: { siteId: 'coonan-public', name: 'Coonan Property',
      offices: [{ id: 'maynooth', name: 'Maynooth', address: 'Main Street' }], privateNote: 'never public' } })) });
    expect(privateField.status).toBe(502);
    const invalidTelephone = await forwardWebsiteSite(new Request('https://office.example.com/website/v1/public/site', {
      headers: { authorization: headers.authorization, 'x-crm-site-id': headers['x-crm-site-id'] },
    }), { fetch: vi.fn(async () => Response.json({ result: { siteId: 'coonan-public', name: 'Coonan Property',
      offices: [{ id: 'maynooth', name: 'Maynooth', address: 'Main Street', telephone: 'Call reception' }] } })) });
    expect(invalidTelephone.status).toBe(502);
    const privateMembership = await forwardWebsiteSite(new Request('https://office.example.com/website/v1/public/site', {
      headers: { authorization: headers.authorization, 'x-crm-site-id': headers['x-crm-site-id'] },
    }), { fetch: vi.fn(async () => Response.json({ result: { siteId: 'coonan-public', name: 'Coonan Property',
      offices: [{ id: 'maynooth', name: 'Maynooth', address: 'Main Street' }],
      team: [{ id: 'public-team-member', name: 'Private membership', userId: 'private-membership-id' }] } })) });
    expect(privateMembership.status).toBe(502);
  });

  it('forwards public social links and office hours while rejecting malformed settings', async () => {
    const request = () => new Request('https://office.example.com/website/v1/public/site', {
      headers: { authorization: headers.authorization, 'x-crm-site-id': headers['x-crm-site-id'] },
    });
    const site = { siteId: 'coonan-public', name: 'Coonan Property',
      socialLinks: [{ label: 'LinkedIn', url: 'https://example.ie/profile' }],
      offices: [{ id: 'maynooth', name: 'Maynooth', address: 'Main Street',
        openingHours: { week: [{ day: 0, open: '09:00', close: '17:30' }], note: 'By appointment' } }] };
    const forward = (value: unknown) => forwardWebsiteSite(request(), {
      fetch: vi.fn(async () => Response.json({ result: value })),
    });
    const valid = await forward(site);
    expect(valid.status).toBe(200);
    expect(await valid.json()).toEqual(site);
    for (const invalid of [
      { ...site, socialLinks: [{ label: 'Bad', url: 'https://user:password@example.ie' }] },
      { ...site, socialLinks: [{ label: 'Bad', url: 'http://example.ie' }] },
      { ...site, offices: [{ ...site.offices[0], openingHours: { week: [{ day: 0, open: '17:00', close: '09:00' }] } }] },
      { ...site, offices: [{ ...site.offices[0], openingHours: { week: [
        { day: 0, open: '09:00', close: '17:00' }, { day: 0, open: '10:00', close: '18:00' },
      ] } }] },
      { ...site, offices: [{ ...site.offices[0], openingHours: { ...site.offices[0]!.openingHours, privateNote: 'private' } }] },
    ]) expect((await forward(invalid)).status).toBe(502);
  });

  it('rejects oversized and invalid requests before CRM', async () => {
    const fetch = vi.fn(async () => Response.json({}));
    const request = (path: string, body = '{}', requestHeaders: HeadersInit = headers) =>
      new Request(`https://office.example.com${path}`, { method: 'POST', headers: requestHeaders, body });
    expect((await forwardWebsiteCatalogue(request('/crm/v1/website/catalogue/search', '{}', { 'content-type': 'application/json' }), { fetch })).status).toBe(403);
    expect((await forwardWebsiteCatalogue(request('/crm/v1/website/catalogue/search?after=x'), { fetch })).status).toBe(404);
    expect((await forwardWebsiteCatalogue(request('/crm/v1/website/catalogue/search', JSON.stringify({ padding: 'x'.repeat(70_000) })), { fetch })).status).toBe(413);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['image/jpeg', new Uint8Array([0xff, 0xd8, 0xff, 0xdb])],
    ['image/png', new Uint8Array([137, 80, 78, 71])],
    ['image/webp', new TextEncoder().encode('RIFF....WEBP')],
    ['image/avif', new TextEncoder().encode('....ftypavif')],
  ])('accepts bounded %s media', async (contentType, bytes) => {
    const request = new Request('https://office.example.com/crm/v1/website/catalogue/media', {
      method: 'POST', headers, body: '{}',
    });
    const response = await forwardWebsiteCatalogue(request, { fetch: vi.fn(async () => new Response(bytes, { headers: {
      'content-type': contentType, 'content-length': String(bytes.byteLength),
      'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
    } })) });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(contentType);
    expect(response.headers.get('content-length')).toBe(String(bytes.byteLength));
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it('rejects an unexpected successful media type', async () => {
    const request = new Request('https://office.example.com/crm/v1/website/catalogue/media', { method: 'POST', headers, body: '{}' });
    const rejected = await forwardWebsiteCatalogue(request, { fetch: vi.fn(async () => new Response('<html>', { headers: { 'content-type': 'text/html' } })) });
    expect(rejected.status).toBe(502);
  });
});
