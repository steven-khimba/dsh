import { forwardedCrmHeaders } from './crm-forwarding.js';
import { boundedBody } from './security.js';

const maxWebsiteRequestBytes = 64 * 1024;
const maxWebsiteMediaBytes = 20 * 1024 * 1024;
const websiteUpstreamTimeoutMs = 30_000;

async function boundedRequestBody(request: Request): Promise<Uint8Array | Response> {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > maxWebsiteRequestBytes) return error('Website request is too large.', 413);
  try { return await boundedBody(request, maxWebsiteRequestBytes); }
  catch { return error('Website request is too large.', 413); }
}

function upstreamSignal(request: Request): AbortSignal {
  return AbortSignal.any([request.signal, AbortSignal.timeout(websiteUpstreamTimeoutMs)]);
}

export const websiteIntakePath = '/crm/v1/intake/website';
export const websiteCataloguePaths = new Set([
  '/crm/v1/website/catalogue/search',
  '/crm/v1/website/catalogue/detail',
  '/crm/v1/website/catalogue/media',
  '/crm/v1/website/catalogue/open-viewings',
  '/crm/v1/website/catalogue/open-viewings/index',
]);
const websiteCatalogueMediaPath = '/crm/v1/website/catalogue/media';

type CrmBinding = { fetch(request: Request): Promise<Response> };

function error(message: string, status: number): Response {
  return Response.json({ error: message }, { status, headers: { 'cache-control': 'no-store' } });
}

function websiteCredentials(request: Request): { siteId: string; authorization: string } | null {
  const siteId = request.headers.get('x-crm-site-id') ?? '';
  const authorization = request.headers.get('authorization') ?? '';
  return /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/u.test(siteId)
    && /^Bearer [A-Za-z0-9_-]{32,256}$/u.test(authorization)
    ? { siteId, authorization } : null;
}

function websiteClientIp(request: Request): string | undefined {
  // CRM uses this edge-derived address only for its pre-authentication limiter.
  // Never trust the public request's internal forwarding header.
  const connecting = request.headers.get('cf-connecting-ip')?.toLowerCase();
  return connecting && /^[0-9a-f:.]{3,45}$/u.test(connecting) ? connecting : undefined;
}

function websiteHeaders(request: Request, credentials: { siteId: string; authorization: string }): Headers {
  const headers = forwardedCrmHeaders(request, {
    'x-crm-site-id': credentials.siteId, authorization: credentials.authorization,
  });
  const clientIp = websiteClientIp(request);
  if (clientIp) headers.set('x-crm-website-client-ip', clientIp);
  return headers;
}

async function uncached(response: Response, media = false): Promise<Response> {
  const contentType = response.headers.get('content-type');
  const mediaType = contentType?.split(';', 1)[0]?.trim().toLowerCase();
  if (media && response.ok && mediaType !== 'image/jpeg' && mediaType !== 'image/png') {
    await response.body?.cancel().catch(() => undefined);
    return error('Website media returned an invalid response.', 502);
  }
  const headers = new Headers();
  const retryAfter = response.headers.get('retry-after');
  if (contentType) headers.set('content-type', contentType);
  if (media && response.ok) {
    // Buffer media so the declared length is verified against actual bytes
    // instead of trusting an upstream header after header stripping.
    try {
      const bytes = await boundedBody(response, maxWebsiteMediaBytes);
      headers.set('content-length', String(bytes.byteLength));
      if (retryAfter) headers.set('retry-after', retryAfter);
      const cacheControl = response.headers.get('cache-control');
      headers.set('cache-control', cacheControl?.toLowerCase().includes('no-store') ? cacheControl : 'no-store');
      if (response.headers.get('x-content-type-options')?.toLowerCase() === 'nosniff') {
        headers.set('x-content-type-options', 'nosniff');
      }
      return new Response(bytes.buffer as ArrayBuffer, { status: response.status, statusText: response.statusText, headers });
    } catch { return error('Website media returned an invalid response.', 502); }
  }
  if (retryAfter) headers.set('retry-after', retryAfter);
  const cacheControl = response.headers.get('cache-control');
  headers.set('cache-control', cacheControl?.toLowerCase().includes('no-store') ? cacheControl : 'no-store');
  if (response.headers.get('x-content-type-options')?.toLowerCase() === 'nosniff') {
    headers.set('x-content-type-options', 'nosniff');
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** The website server presents its own credentials. CRM resolves the agency. */
export async function forwardWebsiteIntake(request: Request, crm?: CrmBinding): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== websiteIntakePath || url.search || request.method !== 'POST') {
    return error('Website intake route not found.', 404);
  }
  const credentials = websiteCredentials(request);
  if (!credentials) {
    return error('Website intake credentials are required.', 403);
  }
  if (!crm) return error('Website intake is temporarily unavailable.', 503);

  const body = await boundedRequestBody(request);
  if (body instanceof Response) return body;
  const headers = websiteHeaders(request, credentials);
  headers.set('content-type', 'application/json');
  try {
    const response = await crm.fetch(new Request(`https://crm.internal${websiteIntakePath}`, {
      method: 'POST', headers, body: body.buffer as ArrayBuffer, signal: upstreamSignal(request), redirect: 'manual',
    }));
    return await uncached(response);
  } catch {
    return error('Website intake is temporarily unavailable.', 503);
  }
}

/** Forward a bounded public-catalogue operation from an agency website backend. */
export async function forwardWebsiteCatalogue(request: Request, crm?: CrmBinding): Promise<Response> {
  const url = new URL(request.url);
  if (!websiteCataloguePaths.has(url.pathname) || url.search || request.method !== 'POST') {
    return error('Website catalogue route not found.', 404);
  }
  const credentials = websiteCredentials(request);
  if (!credentials) return error('Website catalogue credentials are required.', 403);
  if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    return error('Website catalogue requests must use JSON.', 415);
  }
  if (!crm) return error('Website catalogue is temporarily unavailable.', 503);

  const body = await boundedRequestBody(request);
  if (body instanceof Response) return body;
  const headers = websiteHeaders(request, credentials);
  try {
    const response = await crm.fetch(new Request(`https://crm.internal${url.pathname}`, {
      method: 'POST', headers, body: body.buffer as ArrayBuffer, signal: upstreamSignal(request), redirect: 'manual',
    }));
    return await uncached(response, url.pathname === websiteCatalogueMediaPath);
  } catch {
    return error('Website catalogue is temporarily unavailable.', 503);
  }
}
