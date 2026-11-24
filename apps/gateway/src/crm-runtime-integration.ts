import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { crmToolManifest } from '@khimba/dsh-crm-tools/manifest';
import { forwardedCrmHeaders } from './crm-forwarding.js';
import {
  scopeCrmRuntimeOperation,
  type PropertyWorkAuthorisation,
  type PropertyWorkBinding,
} from './crm-runtime-scope.js';
import { boundedBody, boundedJson } from './security.js';
import type { Env, Principal, WorkspaceRecord } from './types.js';

const identifier = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u);
const operationPath = /^\/crm\/v1\/operations\/([A-Za-z][A-Za-z0-9._]{1,127})$/u;
const maximumCrmBinaryEnvelopeBytes = 28 * 1024 * 1024;
const maximumCrmErrorResponseBytes = 64 * 1024;
const runtimeOperations = new Set<string>(crmToolManifest.map(entry => entry.operation));

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
}

async function crmErrorMessage(response: Response): Promise<string> {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(await boundedBody(response, maximumCrmErrorResponseBytes)); }
  catch { return ''; }
}

function crmRequest(request: Request, current: { agencyId: string; userId: string }, human = false,
  targetPath?: string, workScope?: PropertyWorkAuthorisation): Request {
  const source = new URL(request.url);
  const headers = forwardedCrmHeaders(request);
  headers.set('x-crm-agency-id', identifier.parse(current.agencyId));
  headers.set('x-crm-user-id', identifier.parse(current.userId));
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

async function crmFetch(env: Env, request: Request): Promise<Response> {
  try {
    if (!env.CRM) throw new Error('CRM binding unavailable');
    return await env.CRM.fetch(request);
  } catch {
    return json({ error: 'The CRM is not available in this Office environment.' }, 503);
  }
}

function actor(principal: Principal, requireActiveMembership = false) {
  if (!principal.organisationId) throw new HTTPException(409, { message: 'Choose an organisation first' });
  if (requireActiveMembership && principal.activeCrmMembership !== 1) {
    throw new HTTPException(403, { message: 'Organisation access is not permitted' });
  }
  return { agencyId: principal.organisationId, userId: principal.userId };
}

export interface CrmRuntimeConversation {
  sessionId: string;
  binding: PropertyWorkBinding | null;
  volatile?: boolean;
}

const liveVoiceReadOperations = new Set([
  'property.work.get', 'property.work.list', 'record.get', 'record.list', 'party.search', 'person.search',
  'role.badges', 'instruction.overlaps', 'match.explain', 'email.draft.get', 'email.draft.list',
  'document.search', 'document.extraction.status', 'recovery.restore.status', 'calendar.availability',
  'calendar.status', 'integration.connection.status', 'integration.review.list', 'integration.review.get',
  'proposal.get', 'ledger.status', 'ledger.matter.balance', 'ledger.reconciliation.get',
  'ledger.statement.review_queue', 'ledger.statement.extraction_status', 'brochure.get', 'brochure.list',
]);

const currentPropertyWorkEnvelope = z.object({
  result: z.object({
    property: z.object({
      id: identifier, revision: z.number().int().positive(), title: z.string().min(1).max(300),
      address: z.string().min(1).max(1_500), category: z.enum(['residential', 'commercial', 'agricultural_land', 'development']),
      subtype: z.string().max(300).nullable(), bedrooms: z.number().int().nonnegative().nullable(),
      bathrooms: z.number().int().nonnegative().nullable(), priceDisplay: z.string().max(300).nullable(),
      marketingType: z.enum(['sale', 'letting']).nullable(), status: z.string().max(200).nullable(),
      buildingAreaSquareMetres: z.number().positive().nullable(), landAreaSquareMetres: z.number().positive().nullable(),
    }).loose(),
    selectedInstruction: z.object({
      id: identifier, revision: z.number().int().positive(), serviceType: z.enum(['sale', 'letting']),
      status: z.enum(['draft', 'instructed', 'preparing', 'marketing', 'under_offer', 'agreed', 'completed', 'withdrawn', 'expired']),
      saleMethod: z.string().max(100).nullable(), branchLabel: z.string().nullable(),
      startDate: z.string().max(100).nullable(), endDate: z.string().max(100).nullable(),
      assignedAgentId: identifier, priceDisplay: z.string().max(300).nullable(),
      rentFrequency: z.enum(['week', 'month', 'quarter', 'year']).nullable(),
    }).loose().nullable(),
    counts: z.object({
      tasks: z.number().int().nonnegative(), activities: z.number().int().nonnegative(),
      enquiries: z.number().int().nonnegative(), viewings: z.number().int().nonnegative(),
      offers: z.number().int().nonnegative(), transactions: z.number().int().nonnegative(),
      documents: z.number().int().nonnegative(),
    }).strict(),
  }).loose(),
}).loose();

export type CurrentPropertyWorkModelContext = z.infer<typeof currentPropertyWorkEnvelope>['result'];

export class CurrentPropertyWorkUnavailable extends Error {
  constructor(readonly status: 403 | 409 | 503) {
    super('The current CRM property context is unavailable.');
    this.name = 'CurrentPropertyWorkUnavailable';
  }
}

/** Refresh a persisted binding against canonical CRM authority before each model call. */
export async function currentPropertyWorkModelContext(env: Env, workspace: WorkspaceRecord,
  binding: PropertyWorkBinding, signal?: AbortSignal): Promise<CurrentPropertyWorkModelContext> {
  const actor = { agencyId: workspace.organisation_id, userId: workspace.user_id };
  const source = new Request('https://office.internal/crm/v1/operations/property.work.get', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input: {
      propertyId: binding.propertyId, ...(binding.instructionId ? { instructionId: binding.instructionId } : {}),
    } }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
  });
  const response = await crmFetch(env, crmRequest(source, actor));
  if (!response.ok) {
    await response.body?.cancel();
    throw new CurrentPropertyWorkUnavailable(response.status === 403 ? 403
      : response.status === 404 || response.status === 410 ? 409 : 503);
  }
  try {
    const bytes = await boundedBody(response, 1024 * 1024);
    const decoded = currentPropertyWorkEnvelope.parse(JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes),
    )).result;
    if (decoded.property.id !== binding.propertyId) throw new Error('CRM returned another property');
    if (binding.instructionId !== null && decoded.selectedInstruction?.id !== binding.instructionId) {
      throw new Error('CRM returned another instruction');
    }
    const property = decoded.property;
    const selected = binding.instructionId === null ? null : decoded.selectedInstruction!;
    return {
      property: {
        id: property.id, revision: property.revision, title: property.title, address: property.address,
        category: property.category, subtype: property.subtype, bedrooms: property.bedrooms, bathrooms: property.bathrooms,
        priceDisplay: property.priceDisplay, marketingType: property.marketingType, status: property.status,
        buildingAreaSquareMetres: property.buildingAreaSquareMetres, landAreaSquareMetres: property.landAreaSquareMetres,
      },
      selectedInstruction: selected ? {
        id: selected.id, revision: selected.revision, serviceType: selected.serviceType, status: selected.status,
        saleMethod: selected.saleMethod, branchLabel: selected.branchLabel?.slice(0, 300) ?? null,
        startDate: selected.startDate, endDate: selected.endDate, assignedAgentId: selected.assignedAgentId,
        priceDisplay: selected.priceDisplay, rentFrequency: selected.rentFrequency,
      } : null,
      counts: decoded.counts,
    };
  } catch {
    throw new CurrentPropertyWorkUnavailable(503);
  }
}

/** Authenticated private-workspace surface. The runtime cannot select its agency or user. */
export async function handleCrmRuntimeRequest(request: Request, env: Env, workspace: WorkspaceRecord,
  conversation?: CrmRuntimeConversation): Promise<Response> {
  const url = new URL(request.url);
  const operation = operationPath.exec(url.pathname)?.[1];
  const allowed = request.method === 'GET' && url.pathname === '/crm/v1/openapi.json'
    || request.method === 'POST' && Boolean(operation && runtimeOperations.has(operation));
  if (!allowed || url.search) return new Response('CRM route not found', { status: 404 });
  const actor = { agencyId: workspace.organisation_id, userId: workspace.user_id };
  if (request.method === 'GET') return crmFetch(env, crmRequest(request, actor));
  const claimedSessionId = request.headers.get('x-office-session-id');
  if (!conversation || claimedSessionId !== conversation.sessionId) {
    return json({ error: 'CRM tools require the active private conversation.' }, 403);
  }
  if (conversation.volatile && !liveVoiceReadOperations.has(operation!)) {
    return json({ error: 'Complete this CRM action in its reviewed Reagent workflow.' }, 403);
  }
  let envelope: unknown;
  let bytes: Uint8Array;
  try {
    bytes = await boundedBody(request, 4 * 1024 * 1024);
    envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return json({ error: 'Invalid CRM operation request.' }, 400);
  }
  const input = envelope && typeof envelope === 'object' && !Array.isArray(envelope)
    ? (envelope as { input?: unknown }).input : undefined;
  const scope = scopeCrmRuntimeOperation(operation!, input, conversation.binding);
  if (scope.kind === 'deny') return json({ error: scope.message }, 403);
  const rebuilt = new Request(request.url, {
    method: 'POST', headers: forwardedCrmHeaders(request), body: bytes, redirect: 'manual', signal: request.signal,
  });
  return crmFetch(env, crmRequest(rebuilt, actor, false, undefined, scope.kind === 'authorise' ? scope.input : undefined));
}
const documentContentEnvelope = z.object({
  result: z.object({
    document: z.object({
      id: identifier,
      revision: z.number().int().positive(),
      digest: z.string().min(32).max(128),
      bytes: z.number().int().positive().max(20 * 1024 * 1024),
      filename: z.string().min(1).max(512),
      contentType: z.string().min(1).max(256),
    }).loose(),
    contentBase64: z.string(),
  }).strict(),
}).strict();

const brochureArtifactEnvelope = z.object({
  result: z.object({
    id: identifier, kind: z.string().min(1).max(100), filename: z.string().min(1).max(512),
    contentType: z.string().min(1).max(256), bytes: z.number().int().positive().max(20 * 1024 * 1024),
    digest: z.string().min(32).max(128), contentBase64: z.string(),
  }).strict(),
}).strict();

/** Read a CRM document through the same direct-human authority used by People. */
export async function crmDocumentContent(
  env: Env,
  principal: Principal,
  documentId: string,
  signal?: AbortSignal,
) {
  const current = actor(principal, true);
  const request = new Request('https://office.invalid/document-preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input: { documentId: identifier.parse(documentId) } }),
    ...(signal ? { signal } : {}),
  });
  const response = await crmFetch(env, crmRequest(request, current, true, '/crm/v1/operations/document.content'));
  if (!response.ok) {
    const message = await crmErrorMessage(response);
    throw new HTTPException(response.status as 400, { message: message || 'The CRM document is unavailable.' });
  }
  try { return documentContentEnvelope.parse(await boundedJson(response, maximumCrmBinaryEnvelopeBytes)).result; }
  catch { throw new HTTPException(502, { message: 'The CRM returned an invalid document.' }); }
}

/** Read an authorised, current brochure artifact without accepting a storage location from the caller. */
export async function crmBrochureArtifact(
  env: Env,
  principal: Principal,
  brochureId: string,
  artifactId: string,
  signal?: AbortSignal,
) {
  const current = actor(principal, true);
  const request = new Request('https://office.invalid/document-preview', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input: { brochureId: identifier.parse(brochureId), artifactId: identifier.parse(artifactId) } }),
    ...(signal ? { signal } : {}),
  });
  const response = await crmFetch(env, crmRequest(request, current, false, '/crm/v1/operations/brochure.artifact'));
  if (!response.ok) {
    const message = await crmErrorMessage(response);
    throw new HTTPException(response.status as 400, { message: message || 'The CRM brochure is unavailable.' });
  }
  try { return brochureArtifactEnvelope.parse(await boundedJson(response, maximumCrmBinaryEnvelopeBytes)).result; }
  catch { throw new HTTPException(502, { message: 'The CRM returned an invalid brochure artifact.' }); }
}
