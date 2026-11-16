import { describe, expect, it, vi } from 'vitest';
import {
  forwardWebsiteCatalogue, forwardWebsiteIntake, websiteCataloguePaths,
} from '../apps/gateway/src/crm-website-intake.js';

const credentialHeaders = {
  authorization: `Bearer ${'a'.repeat(32)}`,
  'content-type': 'application/json',
  'x-crm-site-id': 'coonan-public',
};

describe('CRM website catalogue gateway', () => {
  it('registers both exact public open-viewing routes', () => {
    expect(websiteCataloguePaths.has('/crm/v1/website/catalogue/open-viewings')).toBe(true);
    expect(websiteCataloguePaths.has('/crm/v1/website/catalogue/open-viewings/index')).toBe(true);
  });

  it('forwards only authenticated website intake and the Cloudflare-derived client address', async () => {
    const fetch = vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe('/crm/v1/intake/website');
      expect(request.headers.get('x-crm-site-id')).toBe('coonan-public');
      expect(request.headers.get('x-crm-website-client-ip')).toBe('192.0.2.41');
      expect(request.headers.get('cookie')).toBeNull();
      expect(await request.json()).toEqual({ submissionId: 'submission-1' });
      return Response.json({ accepted: true }, { status: 202, headers: {
        'set-cookie': 'crm=private', 'x-crm-request-id': 'internal-request',
      } });
    });
    const response = await forwardWebsiteIntake(new Request('https://office.example.com/crm/v1/intake/website', {
      method: 'POST', headers: {
        ...credentialHeaders, cookie: 'website=private',
        'cf-connecting-ip': '192.0.2.41', 'x-crm-website-client-ip': '198.51.100.99',
      }, body: JSON.stringify({ submissionId: 'submission-1' }),
    }), { fetch });
    expect(response.status).toBe(202);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('x-crm-request-id')).toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([...websiteCataloguePaths].filter(path => !path.endsWith('/media')))('forwards only the narrow server credential set to %s', async path => {
    const input = path.endsWith('/open-viewings/index')
      ? { after: 'cursor-1', limit: 24 }
      : { listingId: 'listing-1' };
    const fetch = vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe(path);
      expect(request.method).toBe('POST');
      expect(request.headers.get('x-crm-site-id')).toBe('coonan-public');
      expect(request.headers.get('authorization')).toBe(credentialHeaders.authorization);
      expect(request.headers.get('cookie')).toBeNull();
      expect(request.headers.get('x-crm-agency-id')).toBeNull();
      expect(request.headers.get('x-crm-website-client-ip')).toBe('192.0.2.40');
      expect(await request.json()).toEqual(input);
      return Response.json({ result: { ok: true } }, { headers: { 'cache-control': 'public, max-age=3600', 'set-cookie': 'private=1' } });
    });
    const request = new Request(`https://office.example.com${path}`, {
      method: 'POST', headers: {
        ...credentialHeaders, cookie: 'staff=private', 'x-crm-agency-id': 'forged',
        'cf-connecting-ip': '192.0.2.40', 'x-crm-website-client-ip': '198.51.100.98',
      },
      body: JSON.stringify(input),
    });
    const response = await forwardWebsiteCatalogue(request, { fetch });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(await response.json()).toEqual({ result: { ok: true } });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('drops a forged internal client address when no Cloudflare address is present', async () => {
    const fetch = vi.fn(async (request: Request) => {
      expect(request.headers.get('x-crm-website-client-ip')).toBeNull();
      return Response.json({ result: { ok: true } });
    });
    const response = await forwardWebsiteCatalogue(new Request(
      'https://office.example.com/crm/v1/website/catalogue/search',
      {
        method: 'POST',
        headers: { ...credentialHeaders, 'x-crm-website-client-ip': '198.51.100.97' },
        body: '{}',
      },
    ), { fetch });
    expect(response.status).toBe(200);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    ['image/jpeg', new Uint8Array([0xff, 0xd8, 0xff, 0xdb])],
    ['image/png', new Uint8Array([137, 80, 78, 71])],
  ])('streams approved %s media while preserving safe representation headers', async (contentType, bytes) => {
    const fetch = vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe('/crm/v1/website/catalogue/media');
      expect(request.headers.get('x-crm-website-client-ip')).toBe('2001:db8::10');
      expect(await request.json()).toEqual({ listingId: 'listing-1', mediaId: 'photo-0-12345678' });
      return new Response(bytes, { headers: {
        'content-type': contentType, 'content-length': String(bytes.byteLength),
        'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
        'set-cookie': 'internal=1', 'x-crm-source-url': 'https://private.invalid/photo.jpg',
      } });
    });
    const response = await forwardWebsiteCatalogue(new Request(
      'https://office.example.com/crm/v1/website/catalogue/media',
      { method: 'POST', headers: { ...credentialHeaders, 'cf-connecting-ip': '2001:db8::10' }, body: JSON.stringify({ listingId: 'listing-1', mediaId: 'photo-0-12345678' }) },
    ), { fetch });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(contentType);
    expect(response.headers.get('content-length')).toBe(String(bytes.byteLength));
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('x-crm-source-url')).toBeNull();
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it('rejects a successful media response with an unexpected content type', async () => {
    const crm = { fetch: vi.fn(async () => new Response('<html>upstream error</html>', {
      headers: { 'content-type': 'text/html', 'cache-control': 'public, max-age=3600' },
    })) };
    const response = await forwardWebsiteCatalogue(new Request(
      'https://office.example.com/crm/v1/website/catalogue/media',
      { method: 'POST', headers: credentialHeaders, body: JSON.stringify({ listingId: 'listing-1', mediaId: 'photo-0-12345678' }) },
    ), crm);
    expect(response.status).toBe(502);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'Website media returned an invalid response.' });
  });

  it('fails closed for missing credentials, non-JSON input, queries, unknown routes and binding failure', async () => {
    const binding = { fetch: vi.fn(async () => Response.json({ result: {} })) };
    const make = (path: string, headers: HeadersInit = credentialHeaders) => new Request(`https://office.example.com${path}`, {
      method: 'POST', headers, body: '{}',
    });
    expect((await forwardWebsiteCatalogue(make('/crm/v1/website/catalogue/search', { 'content-type': 'application/json' }), binding)).status).toBe(403);
    expect((await forwardWebsiteCatalogue(make('/crm/v1/website/catalogue/search', { ...credentialHeaders, 'content-type': 'text/plain' }), binding)).status).toBe(415);
    expect((await forwardWebsiteCatalogue(make('/crm/v1/website/catalogue/search?after=x'), binding)).status).toBe(404);
    expect((await forwardWebsiteCatalogue(make('/crm/v1/website/catalogue/other'), binding)).status).toBe(404);
    expect((await forwardWebsiteCatalogue(make('/crm/v1/website/catalogue/open-viewings/'), binding)).status).toBe(404);
    expect((await forwardWebsiteCatalogue(make('/crm/v1/website/catalogue/open-viewings/index/extra'), binding)).status).toBe(404);
    expect((await forwardWebsiteCatalogue(new Request('https://office.example.com/crm/v1/website/catalogue/open-viewings', {
      method: 'GET', headers: credentialHeaders,
    }), binding)).status).toBe(404);
    expect((await forwardWebsiteCatalogue(make('/crm/v1/website/catalogue/search'))).status).toBe(503);
    expect(binding.fetch).not.toHaveBeenCalled();
  });

  it('preserves CRM status and retry timing without exposing other response headers', async () => {
    const crm = { fetch: vi.fn(async () => Response.json({ error: 'Rate limited' }, {
      status: 429, headers: { 'retry-after': '30', 'x-internal-detail': 'quota-row-1' },
    })) };
    const response = await forwardWebsiteCatalogue(new Request(
      'https://office.example.com/crm/v1/website/catalogue/search',
      { method: 'POST', headers: credentialHeaders, body: '{}' },
    ), crm);
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('30');
    expect(response.headers.get('x-internal-detail')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
});

describe('CRM website request bounds', () => {
  it('rejects an oversized catalogue body before calling CRM', async () => {
    const fetch = vi.fn(async () => Response.json({ result: { ok: true } }));
    const response = await forwardWebsiteCatalogue(new Request(
      'https://office.example.com/crm/v1/website/catalogue/search',
      { method: 'POST', headers: credentialHeaders, body: JSON.stringify({ padding: 'x'.repeat(70_000) }) },
    ), { fetch });
    expect(response.status).toBe(413);
    expect(fetch).not.toHaveBeenCalled();
  });
});
