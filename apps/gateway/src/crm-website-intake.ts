export const websiteIntakePath = '/crm/v1/intake/website';

type CrmBinding = { fetch(request: Request): Promise<Response> };

function error(message: string, status: number): Response {
  return Response.json({ error: message }, { status, headers: { 'cache-control': 'no-store' } });
}

/** The website server presents its own credentials. CRM resolves the agency. */
export async function forwardWebsiteIntake(request: Request, crm?: CrmBinding): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== websiteIntakePath || url.search || request.method !== 'POST') {
    return error('Website intake route not found.', 404);
  }
  const siteId = request.headers.get('x-crm-site-id') ?? '';
  const authorization = request.headers.get('authorization') ?? '';
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/u.test(siteId) || !/^Bearer [A-Za-z0-9_-]{32,256}$/u.test(authorization)) {
    return error('Website intake credentials are required.', 403);
  }
  if (!crm) return error('Website intake is temporarily unavailable.', 503);

  const headers = new Headers({ 'x-crm-site-id': siteId, authorization });
  for (const name of ['content-type', 'accept']) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  try {
    return await crm.fetch(new Request(`https://crm.internal${websiteIntakePath}`, {
      method: 'POST', headers, body: request.body, signal: request.signal, redirect: 'manual',
      duplex: request.body ? 'half' : undefined,
    } as RequestInit));
  } catch {
    return error('Website intake is temporarily unavailable.', 503);
  }
}
