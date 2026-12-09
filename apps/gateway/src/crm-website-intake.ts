import type { Hono } from 'hono';
import { forwardedCrmHeaders } from './crm-forwarding.js';
import { boundedBody, gatewayIdentifierPattern, decodeJsonBytes } from './security.js';
import { websiteConfigurationPublicSchema } from './website-configuration-schema.js';
import type { AppBindings } from './types.js';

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
export const buyerEvidenceWebsitePath = '/crm/v1/website/buyer-evidence';
export const buyerEvidenceFilePath = '/crm/v1/website/buyer-evidence/file';
export const consumerPortalWebsitePaths = new Set([
  '/crm/v1/website/landlord-statements', '/crm/v1/website/tenant-account', '/crm/v1/website/consumer-access',
]);

export function registerWebsitePortalRoutes(app: Hono<AppBindings>): void {
  for (const path of [buyerEvidenceWebsitePath, buyerEvidenceFilePath]) {
    app.all(path, c => forwardBuyerEvidenceWebsite(c.req.raw, c.env.SETUP_ONLY === 'true' ? undefined : c.env.CRM));
  }
  for (const path of consumerPortalWebsitePaths) {
    app.all(path, c => forwardConsumerPortalWebsite(c.req.raw, c.env.SETUP_ONLY === 'true' ? undefined : c.env.CRM));
  }
}
export const websitePublicSitePath = '/website/v1/public/site';
const websiteCatalogueSitePath = '/crm/v1/website/catalogue/site';
export const websiteCataloguePaths = new Set([
  '/crm/v1/website/catalogue/search',
  '/crm/v1/website/catalogue/legacy',
  '/crm/v1/website/catalogue/detail',
  '/crm/v1/website/catalogue/media',
  '/crm/v1/website/catalogue/open-viewings',
  '/crm/v1/website/catalogue/open-viewings/index',
]);
const websiteCatalogueMediaPath = '/crm/v1/website/catalogue/media';
const publicWebsiteSite = websiteConfigurationPublicSchema;

type CrmBinding = { fetch(request: Request): Promise<Response> };

function error(message: string, status: number): Response {
  return Response.json({ error: message }, { status, headers: { 'cache-control': 'no-store' } });
}

function websiteCredentials(request: Request): { siteId: string; authorization: string } | null {
  const siteId = request.headers.get('x-crm-site-id') ?? '';
  const authorization = request.headers.get('authorization') ?? '';
  return gatewayIdentifierPattern(100).test(siteId)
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
  if (media && response.ok && !['image/avif', 'image/jpeg', 'image/png', 'image/webp'].includes(mediaType ?? '')) {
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

export async function forwardBuyerEvidenceWebsite(request: Request, crm?: CrmBinding): Promise<Response> {
  const url = new URL(request.url);
  const file = url.pathname === buyerEvidenceFilePath;
  if ((!file && url.pathname !== buyerEvidenceWebsitePath) || url.search || request.method !== 'POST') {
    return error('Buyer evidence route not found.', 404);
  }
  const credentials = websiteCredentials(request);
  if (!credentials) return error('Website credentials are required.', 403);
  const contentType = file ? 'application/pdf' : 'application/json';
  if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== contentType) {
    return error(file ? 'Buyer uploads must be PDFs.' : 'Buyer evidence requests must use JSON.', 415);
  }
  if (!crm) return error('Buyer evidence is temporarily unavailable.', 503);
  const headers = websiteHeaders(request, credentials);
  headers.set('content-type', contentType);
  let body: BodyInit;
  if (file) {
    const assertion = request.headers.get('x-crm-buyer-assertion') ?? '';
    const signature = request.headers.get('x-crm-buyer-signature') ?? '';
    const maximum = 10 * 1024 * 1024;
    if (!assertion || assertion.length > 2048 || !/^[a-f0-9]{64}$/u.test(signature)) return error('Invalid buyer assertion.', 403);
    if (!request.body || Number(request.headers.get('content-length')) > maximum) return error('Buyer upload is too large.', 413);
    headers.set('x-crm-buyer-assertion', assertion);
    headers.set('x-crm-buyer-signature', signature);
    let bytes = 0;
    body = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > maximum) controller.error(new RangeError('Buyer upload exceeded its limit.'));
        else controller.enqueue(chunk);
      },
    }));
  } else {
    const bounded = await boundedRequestBody(request);
    if (bounded instanceof Response) return bounded;
    body = bounded.buffer as ArrayBuffer;
  }
  try {
    const response = await crm.fetch(new Request(`https://crm.internal${url.pathname}`, {
      method: 'POST', headers, body, signal: upstreamSignal(request), redirect: 'manual',
      ...(file ? { duplex: 'half' as const } : {}),
    }));
    return await uncached(response);
  } catch {
    return error('Buyer evidence is temporarily unavailable.', 503);
  }
}

export async function forwardConsumerPortalWebsite(request: Request, crm?: CrmBinding): Promise<Response> {
  const url = new URL(request.url);
  if (!consumerPortalWebsitePaths.has(url.pathname) || url.search || request.method !== 'POST') {
    return error('Website account route not found.', 404);
  }
  const credentials = websiteCredentials(request);
  if (!credentials) return error('Website credentials are required.', 403);
  if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    return error('Website account requests must use JSON.', 415);
  }
  if (!crm) return error('Website account access is temporarily unavailable.', 503);
  let body: Uint8Array;
  try { body = await boundedBody(request, 8_192); }
  catch { return error('Website account request is too large.', 413); }
  const headers = websiteHeaders(request, credentials);
  headers.set('content-type', 'application/json');
  try {
    return await uncached(await crm.fetch(new Request(`https://crm.internal${url.pathname}`, {
      method: 'POST', headers, body: body.buffer as ArrayBuffer, signal: upstreamSignal(request), redirect: 'manual',
    })));
  } catch { return error('Website account access is temporarily unavailable.', 503); }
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

export async function forwardWebsiteSite(request: Request, crm?: CrmBinding): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== websitePublicSitePath || url.search || request.method !== 'GET') {
    return error('Website site route not found.', 404);
  }
  const credentials = websiteCredentials(request);
  if (!credentials) return error('Website catalogue credentials are required.', 403);
  if (!crm) return error('Website catalogue is temporarily unavailable.', 503);
  const headers = websiteHeaders(request, credentials);
  headers.set('content-type', 'application/json');
  try {
    const response = await crm.fetch(new Request(`https://crm.internal${websiteCatalogueSitePath}`, {
      method: 'POST', headers, body: '{}', signal: upstreamSignal(request), redirect: 'manual',
    }));
    if (!response.ok) return await uncached(response);
    const bytes = await boundedBody(response, maxWebsiteRequestBytes);
    let decoded: unknown;
    try { decoded = decodeJsonBytes(bytes) as unknown; }
    catch { return error('Website site configuration returned an invalid response.', 502); }
    const envelope = typeof decoded === 'object' && decoded !== null ? decoded as Record<string, unknown> : {};
    const parsed = publicWebsiteSite.safeParse(envelope['result']);
    if (!parsed.success) return error('Website site configuration returned an invalid response.', 502);
    return new Response(JSON.stringify(parsed.data), {
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
  } catch {
    return error('Website catalogue is temporarily unavailable.', 503);
  }
}
