import { describe, expect, it, vi } from 'vitest';
import { forwardWebsiteCatalogue, websiteCataloguePaths } from '../apps/gateway/src/crm-website-intake.js';

const headers = { authorization: `Bearer ${'a'.repeat(32)}`, 'content-type': 'application/json', 'x-crm-site-id': 'coonan-public' };

describe('CRM website catalogue gateway', () => {
  it('registers the exact public routes and strips private response headers', async () => {
    expect([...websiteCataloguePaths]).toEqual([
      '/crm/v1/website/catalogue/search', '/crm/v1/website/catalogue/detail',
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

  it('rejects oversized and invalid requests before CRM', async () => {
    const fetch = vi.fn(async () => Response.json({}));
    const request = (path: string, body = '{}', requestHeaders: HeadersInit = headers) =>
      new Request(`https://office.example.com${path}`, { method: 'POST', headers: requestHeaders, body });
    expect((await forwardWebsiteCatalogue(request('/crm/v1/website/catalogue/search', '{}', { 'content-type': 'application/json' }), { fetch })).status).toBe(403);
    expect((await forwardWebsiteCatalogue(request('/crm/v1/website/catalogue/search?after=x'), { fetch })).status).toBe(404);
    expect((await forwardWebsiteCatalogue(request('/crm/v1/website/catalogue/search', JSON.stringify({ padding: 'x'.repeat(70_000) })), { fetch })).status).toBe(413);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('accepts only bounded JPEG or PNG media', async () => {
    const request = new Request('https://office.example.com/crm/v1/website/catalogue/media', { method: 'POST', headers, body: '{}' });
    const rejected = await forwardWebsiteCatalogue(request, { fetch: vi.fn(async () => new Response('<html>', { headers: { 'content-type': 'text/html' } })) });
    expect(rejected.status).toBe(502);
  });
});
