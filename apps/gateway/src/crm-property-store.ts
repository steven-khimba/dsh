import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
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
export interface CrmPropertyInput {
  address: string; category?: CrmPropertyCategory | null; marketingType: 'sale' | 'letting'; isAuction?: boolean;
  price?: number | null; priceQualifier?: string | null; bedrooms?: number | null; bathrooms?: number | null;
  facts?: CrmPropertyFacts;
}
export type CrmPropertyChanges = Partial<CrmPropertyInput> & {
  status?: Exclude<CrmPropertyRow['status'], 'archived'>; facts?: CrmPropertyFacts;
};
type MutationKey = { idempotencyKey: string };

const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;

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

async function operation<T>(env: Pick<Env, 'CRM'>, actor: CrmPropertyActor, name: string, input: unknown,
  options: { human?: boolean; idempotencyKey?: string } = {}): Promise<T> {
  if (!env.CRM) throw new HTTPException(503, { message: 'The CRM is not available in this Office environment.' });
  let response: Response;
  try {
    response = await env.CRM.fetch(new Request(`https://crm.internal/crm/v1/operations/${name}`, {
      method: 'POST', headers: actorHeaders(actor, Boolean(options.human)),
      body: JSON.stringify({ input, ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}) }),
    }));
  } catch {
    throw new HTTPException(503, { message: 'The CRM is not available in this Office environment.' });
  }
  let body: unknown;
  try { body = await response.json(); }
  catch { throw new HTTPException(502, { message: 'The CRM returned an unreadable property response.' }); }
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
  return result as T;
}

export function crmPropertyList(env: Pick<Env, 'CRM'>, actor: CrmPropertyActor,
  input: { query?: string; after?: string; limit?: number } = {}) {
  return operation<{ properties: CrmPropertyRow[]; next: string | null }>(env, actor, 'property.marketing.list', input);
}

export function crmPropertyGet(env: Pick<Env, 'CRM'>, actor: CrmPropertyActor, id: string, options: { includeArchiveState?: boolean } = {}) {
  return operation<CrmPropertyRow>(env, actor, 'property.marketing.get', { id, ...options });
}

export function crmPropertyCreate(env: Pick<Env, 'CRM'>, actor: CrmPropertyActor, input: CrmPropertyInput & MutationKey) {
  const { idempotencyKey, ...property } = input;
  return operation<CrmPropertyRow>(env, actor, 'property.marketing.create', property, { human: true, idempotencyKey });
}

export function crmPropertyUpdate(env: Pick<Env, 'CRM'>, actor: CrmPropertyActor,
  input: { id: string; expectedRevision: number; changes: CrmPropertyChanges } & MutationKey) {
  const { idempotencyKey, ...property } = input;
  return operation<CrmPropertyRow>(env, actor, 'property.marketing.update', property, { human: true, idempotencyKey });
}

export function crmPropertyConfirm(env: Pick<Env, 'CRM'>, actor: CrmPropertyActor,
  input: { id: string; expectedRevision: number; facts: CrmPropertyFacts } & MutationKey) {
  const { idempotencyKey, ...property } = input;
  return operation<CrmPropertyRow>(env, actor, 'property.marketing.confirm', property, { human: true, idempotencyKey });
}

export function crmPropertySuggest(env: Pick<Env, 'CRM'>, actor: CrmPropertyActor,
  input: { id: string; expectedRevision: number; suggestions: unknown[]; jobId: string; conflicted?: boolean } & MutationKey) {
  const { idempotencyKey, ...property } = input;
  return operation<CrmPropertyRow>(env, actor, 'property.marketing.suggest', property, { idempotencyKey });
}

export const crmPropertyApplySuggestions = crmPropertySuggest;

export function crmPropertyInvalidate(env: Pick<Env, 'CRM'>, actor: CrmPropertyActor,
  input: { id: string; expectedRevision: number; reason: string; sourceAssetIds?: string[]; invalidateConfirmedFacts?: boolean } & MutationKey) {
  const { idempotencyKey, ...property } = input;
  return operation<CrmPropertyRow>(env, actor, 'property.marketing.invalidate', property, { idempotencyKey });
}

export function crmPropertyImport(env: Pick<Env, 'CRM'>, actor: CrmPropertyActor,
  input: CrmPropertyInput & MutationKey & {
    legacyId: string; sourceDigest: string; legacyRevision: number; legacyStatus: CrmPropertyRow['status'];
    factsStatus: CrmPropertyRow['facts_status']; factSuggestions?: unknown[]; factSuggestionsJobId?: string | null;
    createdAt: number; updatedAt: number;
  }) {
  const { idempotencyKey, ...property } = input;
  return operation<CrmPropertyRow>(env, actor, 'property.marketing.import', property, { human: true, idempotencyKey });
}
