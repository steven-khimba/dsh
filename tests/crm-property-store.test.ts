import { describe, expect, it, vi } from 'vitest';
import { HTTPException } from 'hono/http-exception';
import {
  crmPropertyConfirm, crmPropertyCreate, crmPropertyGet, crmPropertyImport, crmPropertyInvalidate,
  crmPropertyList, crmPropertySuggest, crmPropertyUpdate,
} from '../apps/gateway/src/crm-property-store.js';

const actor = { organisationId: 'agency-1', userId: 'user-1' };
const row = {
  id: 'property-1', organisation_id: 'agency-1', category: 'residential', marketing_type: 'sale', is_auction: 0,
  address: '1 Main Street, IE', price: 475_000, price_qualifier: 'Guide price', bedrooms: 3, bathrooms: 2,
  status: 'draft', facts_json: '{}', fact_suggestions_json: '[]', fact_suggestions_job_id: null,
  facts_status: 'unconfirmed', revision: 1, created_at: 1_700_000_000, updated_at: 1_700_000_000,
};

function env(result: unknown = row) {
  const fetch = vi.fn(async (_request: Request) => Response.json({ result }));
  return { env: { CRM: { fetch } } as never, fetch };
}

async function sent(fetch: ReturnType<typeof vi.fn>) {
  const request = fetch.mock.calls[0]![0] as Request;
  return { request, body: await request.json() as Record<string, unknown> };
}

describe('CRM property authority adapter', () => {
  it('binds every read to an explicit agency and user identity', async () => {
    const fixture = env({ properties: [row], next: null });
    await expect(crmPropertyList(fixture.env, actor, { query: 'Main', limit: 20 })).resolves.toEqual({ properties: [row], next: null });
    const { request, body } = await sent(fixture.fetch);
    expect(new URL(request.url).pathname).toBe('/crm/v1/operations/property.marketing.list');
    expect(request.headers.get('x-crm-agency-id')).toBe('agency-1');
    expect(request.headers.get('x-crm-user-id')).toBe('user-1');
    expect(request.headers.get('x-crm-human-confirmation')).toBeNull();
    expect(body).toEqual({ input: { query: 'Main', limit: 20 } });
  });

  it('uses human confirmation and idempotency for canonical user mutations', async () => {
    const fixture = env();
    await crmPropertyCreate(fixture.env, actor, {
      address: '1 Main Street', marketingType: 'sale', price: 475_000, idempotencyKey: 'create-property-1',
    });
    let request = fixture.fetch.mock.calls[0]![0] as Request;
    expect(request.headers.get('x-crm-human-confirmation')).toBe('1');
    expect(await request.json()).toEqual({
      input: { address: '1 Main Street', marketingType: 'sale', price: 475_000 }, idempotencyKey: 'create-property-1',
    });

    fixture.fetch.mockClear();
    await crmPropertyUpdate(fixture.env, actor, {
      id: 'property-1', expectedRevision: 1, changes: { price: 490_000 }, idempotencyKey: 'update-property-1',
    });
    request = fixture.fetch.mock.calls[0]![0] as Request;
    expect(new URL(request.url).pathname).toContain('property.marketing.update');
    expect(request.headers.get('x-crm-human-confirmation')).toBe('1');

    fixture.fetch.mockClear();
    await crmPropertyConfirm(fixture.env, actor, {
      id: 'property-1', expectedRevision: 2, facts: { ber: 'A3' }, idempotencyKey: 'confirm-property-1',
    });
    request = fixture.fetch.mock.calls[0]![0] as Request;
    expect(new URL(request.url).pathname).toContain('property.marketing.confirm');
    expect(request.headers.get('x-crm-human-confirmation')).toBe('1');
  });

  it('keeps background suggestions private to the service binding without forging a human action', async () => {
    const fixture = env();
    await crmPropertySuggest(fixture.env, actor, {
      id: 'property-1', expectedRevision: 1, suggestions: [{ field: 'ber' }], jobId: 'job-1', conflicted: false,
      idempotencyKey: 'suggest-property-1',
    });
    let request = fixture.fetch.mock.calls[0]![0] as Request;
    expect(request.headers.get('x-crm-human-confirmation')).toBeNull();
    expect(new URL(request.url).pathname).toContain('property.marketing.suggest');

    fixture.fetch.mockClear();
    await crmPropertyInvalidate(fixture.env, actor, {
      id: 'property-1', expectedRevision: 1, reason: 'Source corrected', sourceAssetIds: ['asset-1'],
      invalidateConfirmedFacts: false, idempotencyKey: 'invalidate-property-1',
    });
    request = fixture.fetch.mock.calls[0]![0] as Request;
    expect(request.headers.get('x-crm-human-confirmation')).toBeNull();
    expect(await request.json()).toEqual({ input: {
      id: 'property-1', expectedRevision: 1, reason: 'Source corrected', sourceAssetIds: ['asset-1'], invalidateConfirmedFacts: false,
    }, idempotencyKey: 'invalidate-property-1' });
  });

  it('uses the exact legacy ID for an administrator import and passes no caller-selected organisation in input', async () => {
    const fixture = env();
    await crmPropertyImport(fixture.env, actor, {
      address: 'Legacy House', marketingType: 'sale', legacyId: 'legacy-property-1', sourceDigest: 'a'.repeat(64),
      legacyRevision: 4, legacyStatus: 'approved', factsStatus: 'confirmed', createdAt: 1, updatedAt: 2,
      idempotencyKey: 'import-property-1',
    });
    const { request, body } = await sent(fixture.fetch);
    expect(request.headers.get('x-crm-human-confirmation')).toBe('1');
    expect(new URL(request.url).pathname).toContain('property.marketing.import');
    expect(body).not.toHaveProperty('input.organisationId');
    expect(body).toHaveProperty('input.legacyId', 'legacy-property-1');
  });

  it('maps CRM conflicts safely and fails closed when the binding is absent or unavailable', async () => {
    const conflict = { CRM: { fetch: vi.fn(async () => Response.json({
      error: { code: 'conflict', message: 'The property changed after it was read.', details: { secret: 'not relayed' } },
    }, { status: 409 })) } } as never;
    await expect(crmPropertyGet(conflict, actor, 'property-1')).rejects.toMatchObject({
      status: 409, message: 'The property changed after it was read.',
    });
    await expect(crmPropertyGet({} as never, actor, 'property-1')).rejects.toMatchObject({ status: 503 });
    await expect(crmPropertyGet({ CRM: { fetch: vi.fn(() => { throw new Error('network detail'); }) } } as never, actor, 'property-1'))
      .rejects.toMatchObject({ status: 503 });
    await expect(crmPropertyGet(conflict, { organisationId: '../other', userId: 'user-1' }, 'property-1'))
      .rejects.toBeInstanceOf(HTTPException);
  });
});
