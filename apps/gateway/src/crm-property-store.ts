import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import { boundedJson, gatewayIdentifierPattern } from './security.js';
import type { Env } from './types.js';

export type CrmPropertyActor = { organisationId: string; userId: string };
export type CrmPropertyCategory = 'residential' | 'new_homes' | 'commercial' | 'farm' | 'stud_farm' | 'development_land';
export type CrmPropertyFacts = Record<string, unknown>;
export interface CrmPropertyRow {
  id: string; organisation_id: string; category: CrmPropertyCategory | null; marketing_type: 'sale' | 'letting';
  is_auction: number; address: string; price: number | null; price_qualifier: string | null;
  bedrooms: number | null; bathrooms: number | null; status: 'draft' | 'facts_confirmed' | 'campaign_ready' | 'approved' | 'archived';
  facts_json: string; fact_suggestions_json: string; fact_suggestions_job_id: string | null;
  facts_status: 'unconfirmed' | 'confirmed' | 'conflicted'; revision: number; created_at: number; updated_at: number;
  archive_blocked_reason?: string | null;
}
export type CrmPropertyWorkflowRow = Pick<CrmPropertyRow,
  'id' | 'organisation_id' | 'address' | 'status' | 'fact_suggestions_job_id' | 'facts_status' | 'revision' | 'updated_at'>;
export interface CrmPropertyInput {
  address: string; category?: CrmPropertyCategory | null; marketingType: 'sale' | 'letting'; isAuction?: boolean;
  price?: number | null; priceQualifier?: string | null; bedrooms?: number | null; bathrooms?: number | null;
  facts?: CrmPropertyFacts;
}
export type CrmPropertyChanges = Partial<CrmPropertyInput> & {
  status?: Exclude<CrmPropertyRow['status'], 'archived'>; facts?: CrmPropertyFacts;
};
type MutationKey = { idempotencyKey: string };

const identifier = gatewayIdentifierPattern(128);
const propertyIdentifier = z.string().trim().min(1).max(128).regex(identifier);
const propertyProjection = z.object({
  id: propertyIdentifier,
  organisation_id: propertyIdentifier,
  category: z.enum(['residential', 'new_homes', 'commercial', 'farm', 'stud_farm', 'development_land']).nullable(),
  marketing_type: z.enum(['sale', 'letting']),
  is_auction: z.number().int().min(0).max(1),
  address: z.string(),
  price: z.number().int().nonnegative().nullable(),
  price_qualifier: z.string().nullable(),
  bedrooms: z.number().int().nonnegative().nullable(),
  bathrooms: z.number().int().nonnegative().nullable(),
  status: z.enum(['draft', 'facts_confirmed', 'campaign_ready', 'approved', 'archived']),
  facts_json: z.string(),
  fact_suggestions_json: z.string(),
  fact_suggestions_job_id: propertyIdentifier.nullable(),
  archive_blocked_reason: z.string().nullable().optional(),
  facts_status: z.enum(['unconfirmed', 'confirmed', 'conflicted']),
  revision: z.number().int().positive(),
  created_at: z.number().int().nonnegative(),
  updated_at: z.number().int().nonnegative(),
});
const propertyWorkflowProjection = z.object({
  id: propertyIdentifier,
  organisation_id: propertyIdentifier,
  address: z.string(),
  status: z.enum(['draft', 'facts_confirmed', 'campaign_ready', 'approved', 'archived']),
  fact_suggestions_job_id: propertyIdentifier.nullable(),
  facts_status: z.enum(['unconfirmed', 'confirmed', 'conflicted']),
  revision: z.number().int().positive(),
  updated_at: z.number().int().nonnegative(),
});
export const crmPropertyPageMaximum = 32;
const propertyPage = z.object({ properties: z.array(propertyProjection).max(crmPropertyPageMaximum), next: propertyIdentifier.nullable() });
const propertyWorkflowPage = z.object({
  properties: z.array(propertyWorkflowProjection).max(crmPropertyPageMaximum), next: propertyIdentifier.nullable(),
});
const maximumPropertyErrorResponseBytes = 64 * 1024;
const maximumPropertyResponseBytes = 2 * 1024 * 1024;
// CRM permits 64 KiB of facts JSON and 128 KiB of suggestions JSON per row.
// Embedding those stored JSON strings in the operation envelope can nearly
// double their encoded size, so 32 contract-valid rows need about 12 MiB at
// their worst useful shape. Keep headroom without admitting an 80 MiB page.
const maximumPropertyListResponseBytes = 16 * 1024 * 1024;

function actorHeaders(actor: CrmPropertyActor, human: boolean): Headers {
  if (!identifier.test(actor.organisationId) || !identifier.test(actor.userId)) {
    throw new HTTPException(400, { message: 'The CRM property identity is invalid.' });
  }
  const headers = new Headers({
    'content-type': 'application/json', 'x-crm-agency-id': actor.organisationId, 'x-crm-user-id': actor.userId,
  });
  if (human) headers.set('x-crm-human-confirmation', '1');
  return headers;
}

async function operation(env: Pick<Env, 'CRM'>, actor: CrmPropertyActor, name: string, input: unknown,
  options: { human?: boolean; idempotencyKey?: string } = {}): Promise<unknown> {
  if (!env.CRM) throw new HTTPException(503, { message: 'The CRM is not available in this Office environment.' });
  let response: Response;
  try {
    response = await env.CRM.fetch(new Request(`https://crm.internal/crm/v1/operations/${name}`, {
      method: 'POST', headers: actorHeaders(actor, Boolean(options.human)),
      body: JSON.stringify({ input, ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}) }),
      signal: AbortSignal.timeout(10_000),
    }));
  } catch {
    throw new HTTPException(503, { message: 'The CRM is not available in this Office environment.' });
  }
  let body: unknown;
  try {
    const maximum = !response.ok ? maximumPropertyErrorResponseBytes
      : name === 'property.marketing.list' ? maximumPropertyListResponseBytes : maximumPropertyResponseBytes;
    body = await boundedJson(response, maximum);
  }
  catch {
    // Preserve the real upstream status for non-JSON error bodies (proxy or
    // binding error pages); only a malformed success body is a 502.
    if (!response.ok) {
      const status = response.status >= 400 && response.status <= 599 ? response.status : 502;
      throw new HTTPException(status as ContentfulStatusCode, { message: 'The CRM property operation could not be completed.' });
    }
    throw new HTTPException(502, { message: 'The CRM returned an unreadable property response.' });
  }
  if (!response.ok) {
    const error = body && typeof body === 'object' && !Array.isArray(body) ? (body as { error?: unknown }).error : undefined;
    const message = typeof error === 'string' ? error
      : error && typeof error === 'object' && !Array.isArray(error) && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message : 'The CRM property operation could not be completed.';
    const status = response.status >= 400 && response.status <= 599 ? response.status : 502;
    throw new HTTPException(status as ContentfulStatusCode, { message: message.slice(0, 500) });
  }
  const result = body && typeof body === 'object' && !Array.isArray(body) ? (body as { result?: unknown }).result : undefined;
  if (result === undefined) throw new HTTPException(502, { message: 'The CRM returned an incomplete property response.' });
  return result;
}

function invalidPropertyResponse(): never {
  throw new HTTPException(502, { message: 'The CRM returned an invalid property response.' });
}

function exactProperty(result: unknown, actor: CrmPropertyActor, expectedId?: string): CrmPropertyRow {
  const parsed = propertyProjection.safeParse(result);
  if (!parsed.success || parsed.data.organisation_id !== actor.organisationId
    || expectedId !== undefined && parsed.data.id !== expectedId) invalidPropertyResponse();
  return parsed.data;
}

export async function crmPropertyList(env: Pick<Env, 'CRM'>, actor: CrmPropertyActor,
  input: { query?: string; after?: string; limit?: number; type?: 'sale' | 'letting' | 'auction';
    category?: CrmPropertyCategory; status?: CrmPropertyRow['status'] } = {}) {
  const parsed = propertyPage.safeParse(await operation(env, actor, 'property.marketing.list', {
    ...input, limit: Math.min(input.limit ?? crmPropertyPageMaximum, crmPropertyPageMaximum),
  }));
  if (!parsed.success || parsed.data.properties.some(property => property.organisation_id !== actor.organisationId)) {
    invalidPropertyResponse();
  }
  return parsed.data;
}

export async function crmPropertyWorkflowList(env: Pick<Env, 'CRM'>, actor: CrmPropertyActor,
  input: { query?: string; after?: string; limit?: number; type?: 'sale' | 'letting' | 'auction';
    category?: CrmPropertyCategory; status?: CrmPropertyRow['status'] } = {}) {
  const parsed = propertyWorkflowPage.safeParse(await operation(env, actor, 'property.marketing.workflow.list', {
    ...input, limit: Math.min(input.limit ?? crmPropertyPageMaximum, crmPropertyPageMaximum),
  }));
  if (!parsed.success || parsed.data.properties.some(property => property.organisation_id !== actor.organisationId)) {
    invalidPropertyResponse();
  }
  return parsed.data;
}

export async function crmPropertyGet(env: Pick<Env, 'CRM'>, actor: CrmPropertyActor, id: string, options: { includeArchiveState?: boolean } = {}) {
  return exactProperty(await operation(env, actor, 'property.marketing.get', { id, ...options }), actor, id);
}

export async function crmPropertyCreate(env: Pick<Env, 'CRM'>, actor: CrmPropertyActor, input: CrmPropertyInput & MutationKey) {
  const { idempotencyKey, ...property } = input;
  return exactProperty(await operation(env, actor, 'property.marketing.create', property, { human: true, idempotencyKey }), actor);
}

export async function crmPropertyUpdate(env: Pick<Env, 'CRM'>, actor: CrmPropertyActor,
  input: { id: string; expectedRevision: number; changes: CrmPropertyChanges } & MutationKey) {
  const { idempotencyKey, ...property } = input;
  return exactProperty(await operation(env, actor, 'property.marketing.update', property, { human: true, idempotencyKey }), actor, input.id);
}

export async function crmPropertyConfirm(env: Pick<Env, 'CRM'>, actor: CrmPropertyActor,
  input: { id: string; expectedRevision: number; facts: CrmPropertyFacts } & MutationKey) {
  const { idempotencyKey, ...property } = input;
  return exactProperty(await operation(env, actor, 'property.marketing.confirm', property, { human: true, idempotencyKey }), actor, input.id);
}

export async function crmPropertySuggest(env: Pick<Env, 'CRM'>, actor: CrmPropertyActor,
  input: { id: string; expectedRevision: number; suggestions: unknown[]; jobId: string; conflicted?: boolean } & MutationKey) {
  const { idempotencyKey, ...property } = input;
  return exactProperty(await operation(env, actor, 'property.marketing.suggest', property, { idempotencyKey }), actor, input.id);
}

export async function crmPropertyInvalidate(env: Pick<Env, 'CRM'>, actor: CrmPropertyActor,
  input: { id: string; expectedRevision: number; reason: string; sourceAssetIds?: string[]; invalidateConfirmedFacts?: boolean } & MutationKey) {
  const { idempotencyKey, ...property } = input;
  return exactProperty(await operation(env, actor, 'property.marketing.invalidate', property, { idempotencyKey }), actor, input.id);
}
