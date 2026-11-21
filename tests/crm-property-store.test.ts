import { describe, expect, it, vi } from 'vitest';
import { crmPropertyGet, crmPropertyList, crmPropertyPageMaximum } from '../apps/gateway/src/crm-property-store.js';

const actor = { organisationId: 'org-a', userId: 'alice' };

describe('CRM property response limits', () => {
  it('rejects oversized item and collection responses before buffering them', async () => {
    const fetch = vi.fn(async (request: Request) => {
      const operation = new URL(request.url).pathname.split('/').at(-1);
      const maximum = operation === 'property.marketing.list' ? 16 * 1024 * 1024 : 2 * 1024 * 1024;
      return new Response('{"result":{}}', {
        headers: { 'content-type': 'application/json', 'content-length': String(maximum + 1) },
      });
    });
    const env = { CRM: { fetch } } as never;
    await expect(crmPropertyGet(env, actor, 'property-1')).rejects.toMatchObject({ status: 502 });
    await expect(crmPropertyList(env, actor)).rejects.toMatchObject({ status: 502 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('preserves an upstream error status when its error body exceeds the cap', async () => {
    const env = { CRM: { fetch: vi.fn(async () => new Response('error', {
      status: 409, headers: { 'content-length': String(2 * 1024 * 1024 + 1) },
    })) } } as never;
    await expect(crmPropertyGet(env, actor, 'property-1')).rejects.toMatchObject({ status: 409 });
  });

  it('bounds each CRM page while accepting contract-valid large facts and suggestions', async () => {
    const factsJson = JSON.stringify({ text: '\\'.repeat(32_760) });
    const suggestionsJson = JSON.stringify([{ text: '\\'.repeat(65_500) }]);
    expect(new TextEncoder().encode(factsJson).length).toBeLessThanOrEqual(64 * 1024);
    expect(new TextEncoder().encode(suggestionsJson).length).toBeLessThanOrEqual(128 * 1024);
    const properties = Array.from({ length: crmPropertyPageMaximum }, (_, index) => ({
      id: `property-${index}`, organisation_id: actor.organisationId, category: 'residential',
      marketing_type: 'sale', is_auction: 0, address: `${index} Main Street`, price: null,
      price_qualifier: null, bedrooms: null, bathrooms: null, status: 'draft', facts_json: factsJson,
      fact_suggestions_json: suggestionsJson, fact_suggestions_job_id: null, facts_status: 'unconfirmed',
      revision: 1, created_at: index, updated_at: index,
    }));
    const responseBody = JSON.stringify({ result: { properties, next: 'property-next' } });
    expect(new TextEncoder().encode(responseBody).length).toBeGreaterThan(8 * 1024 * 1024);
    const fetch = vi.fn(async (request: Request) => {
      expect(await request.json()).toEqual({ input: { limit: crmPropertyPageMaximum } });
      return new Response(responseBody, { headers: { 'content-type': 'application/json' } });
    });
    const result = await crmPropertyList({ CRM: { fetch } } as never, actor, { limit: 200 });
    expect(result.properties).toHaveLength(crmPropertyPageMaximum);
    expect(result.next).toBe('property-next');
  });
});
