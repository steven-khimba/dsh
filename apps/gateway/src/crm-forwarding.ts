/** Build the deliberately narrow header set accepted by internal CRM forwarding. */
export function forwardedCrmHeaders(request: Request, initial?: HeadersInit): Headers {
  const headers = new Headers(initial);
  for (const name of ['content-type', 'accept']) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

import { HTTPException } from 'hono/http-exception';
import type { PropertyWorkAuthorisation } from './property-work-scope.js';
import { boundedBody, jsonNoStore, gatewayIdentifier } from './security.js';
import type { Env, Principal } from './types.js';

/** Shared CRM request plumbing for the staff account routes and the runtime bridge. */
export const crmIdentifier = gatewayIdentifier(128);
export const maximumCrmErrorResponseBytes = 64 * 1024;

export async function crmErrorMessage(response: Response): Promise<string> {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(await boundedBody(response, maximumCrmErrorResponseBytes)); }
  catch { return ''; }
}

export function crmRequest(request: Request, actor: { agencyId: string; userId: string }, human = false, targetPath?: string,
  workScope?: PropertyWorkAuthorisation): Request {
  const source = new URL(request.url);
  const headers = forwardedCrmHeaders(request);
  headers.set('x-crm-agency-id', crmIdentifier.parse(actor.agencyId));
  headers.set('x-crm-user-id', crmIdentifier.parse(actor.userId));
  if (human) headers.set('x-crm-human-confirmation', '1');
  if (workScope) {
    const encoded = JSON.stringify(workScope);
    if (encoded.length > 8_192) throw new HTTPException(400, { message: 'The property work scope is too large.' });
    headers.set('x-crm-property-work-scope', encoded);
  }
  return new Request(`https://crm.internal${targetPath ?? source.pathname}`, {
    method: request.method, headers, body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body,
    redirect: 'manual', signal: request.signal, duplex: request.body ? 'half' : undefined,
  } as RequestInit);
}

export async function crmFetch(env: Env, request: Request): Promise<Response> {
  try {
    if (!env.CRM) throw new Error('CRM binding unavailable');
    return await env.CRM.fetch(request);
  }
  catch { return jsonNoStore({ error: { code: 'unavailable', message: 'The CRM is not available in this Office environment.' } }, 503); }
}

export function crmActor(principal: Principal, requireActiveMembership = false) {
  if (!principal.organisationId) throw new HTTPException(409, { message: 'Choose an organisation first' });
  if (requireActiveMembership && principal.activeCrmMembership !== 1) {
    throw new HTTPException(403, { message: 'Organisation access is not permitted' });
  }
  return { agencyId: principal.organisationId, userId: principal.userId };
}
