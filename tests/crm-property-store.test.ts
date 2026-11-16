import { describe, expect, it, vi } from 'vitest';
import { HTTPException } from 'hono/http-exception';
import {
  crmPropertyConfirm, crmPropertyCreate, crmPropertyGet, crmPropertyInvalidate,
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
    const fixture = env({ properties: [{ ...row, futureCrmField: true }], next: null, futurePageField: true });
    const input = { query: 'Main', limit: 200, after: 'property-0', type: 'auction', category: 'farm', status: 'facts_confirmed' } as const;
    await expect(crmPropertyList(fixture.env, actor, input)).resolves.toEqual({ properties: [row], next: null });
    const { request, body } = await sent(fixture.fetch);
    expect(new URL(request.url).pathname).toBe('/crm/v1/operations/property.marketing.list');
    expect(request.headers.get('x-crm-agency-id')).toBe('agency-1');
    expect(request.headers.get('x-crm-user-id')).toBe('user-1');
    expect(request.headers.get('x-crm-human-confirmation')).toBeNull();
    expect(body).toEqual({ input });
  });

  it('uses human confirmation and idempotency for canonical user mutations', async () => {
    const fixture = env();
    await crmPropertyCreate(fixture.env, actor, {
      address: '1 Main Street', category: 'new_homes', marketingType: 'sale', price: 475_000,
      facts: { bedrooms: 3 }, idempotencyKey: 'create-property-1',
    });
    let request = fixture.fetch.mock.calls[0]![0] as Request;
    expect(new URL(request.url).pathname).toBe('/crm/v1/operations/property.marketing.create');
    expect(request.headers.get('x-crm-human-confirmation')).toBe('1');
    expect(await request.json()).toEqual({
      input: { address: '1 Main Street', category: 'new_homes', marketingType: 'sale', price: 475_000, facts: { bedrooms: 3 } },
      idempotencyKey: 'create-property-1',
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

  it('rejects malformed, cross-agency and wrong-property success responses', async () => {
    await expect(crmPropertyGet(env({ ...row, address: undefined }).env, actor, row.id))
      .rejects.toMatchObject({ status: 502 });
    await expect(crmPropertyGet(env({ ...row, organisation_id: 'agency-2' }).env, actor, row.id))
      .rejects.toMatchObject({ status: 502 });
    await expect(crmPropertyGet(env({ ...row, id: 'property-2' }).env, actor, row.id))
      .rejects.toMatchObject({ status: 502 });
    await expect(crmPropertyList(env({ properties: [{ ...row, organisation_id: 'agency-2' }], next: null }).env, actor))
      .rejects.toMatchObject({ status: 502 });
    await expect(crmPropertyList(env({ properties: [row], next: '../invalid' }).env, actor))
      .rejects.toMatchObject({ status: 502 });
    await expect(crmPropertyUpdate(env({ ...row, id: 'property-2' }).env, actor, {
      id: row.id, expectedRevision: 1, changes: { price: 490_000 }, idempotencyKey: 'update-property-1',
    })).rejects.toMatchObject({ status: 502 });
  });
});

describe('CRM property error mapping and current authorisation', () => {
  it('preserves the upstream status for non-JSON error bodies', async () => {
    const plain = { CRM: { fetch: vi.fn(async () => new Response('proxy error', { status: 404 })) } } as never;
    await expect(crmPropertyGet(plain, actor, 'property-gone')).rejects.toMatchObject({ status: 404 });
    const ok = { CRM: { fetch: vi.fn(async () => new Response('not json', { status: 200 })) } } as never;
    await expect(crmPropertyGet(ok, actor, 'property-1')).rejects.toMatchObject({ status: 502 });
  });

  it('rechecks access for a second read while an earlier read is still pending', async () => {
    let releaseFirst!: (response: Response) => void;
    const firstResponse = new Promise<Response>(resolve => { releaseFirst = resolve; });
    const fetch = vi.fn().mockReturnValueOnce(firstResponse)
      .mockResolvedValueOnce(Response.json({ error: 'Access revoked' }, { status: 403 }));
    const fixture = { CRM: { fetch } } as never;
    const first = crmPropertyGet(fixture, actor, 'property-1');
    await expect(crmPropertyGet(fixture, actor, 'property-1')).rejects.toMatchObject({ status: 403 });
    releaseFirst(Response.json({ result: row }));
    await expect(first).resolves.toEqual(row);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
