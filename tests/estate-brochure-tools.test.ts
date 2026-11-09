import { afterEach, describe, expect, it, vi } from 'vitest';
import { estateBrochureTools } from '../packages/estate-agents/src/index.js';

const exec = { signal: new AbortController().signal } as any;
afterEach(() => vi.unstubAllGlobals());

describe('Estate Agents brochure tools', () => {
  it('loads organisation readiness and the authorised property list first', async () => {
    const request = vi.fn(async (path: string, _options: unknown): Promise<any> => path.endsWith('/status')
      ? { enabled: true, ready: true, activeBrandId: 'brand-active' }
      : { properties: [{ id: 'property_123', address: '1 Main Street' }] });
    const context = estateBrochureTools(request).find(tool => tool.name === 'estate_brochure_context')!;
    await expect(context.execute({}, exec)).resolves.toEqual({
      status: { enabled: true, ready: true, activeBrandId: 'brand-active' },
      properties: { properties: [{ id: 'property_123', address: '1 Main Street' }] },
    });
    expect(request.mock.calls.map(call => call[0])).toEqual(['/estate-agents/status', '/estate-agents/properties']);
  });

  it('returns setup status without querying protected properties when the plugin is disabled', async () => {
    const request = vi.fn(async (path: string, _options: unknown): Promise<any> => {
      if (path !== '/estate-agents/status') throw new Error('Properties must not be queried before enablement');
      return { enabled: false, ready: false, activeBrandId: null, actionUrl: 'https://dsh.khimba.ai/#properties' };
    });
    const context = estateBrochureTools(request).find(tool => tool.name === 'estate_brochure_context')!;
    await expect(context.execute({}, exec)).resolves.toEqual({
      status: { enabled: false, ready: false, activeBrandId: null, actionUrl: 'https://dsh.khimba.ai/#properties' },
      properties: { properties: [] },
    });
    expect(request).toHaveBeenCalledOnce();
  });

  it('preserves the account setup link from a disabled-plugin bridge response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      error: 'Estate Agents is not enabled for this organisation.',
      actionUrl: 'https://office.example/#properties',
    }), { status: 409, headers: { 'content-type': 'application/json' } })));
    const context = estateBrochureTools().find(tool => tool.name === 'estate_brochure_context')!;
    await expect(context.execute({}, exec)).rejects.toThrow(
      'Estate Agents is not enabled for this organisation. Open https://office.example/#properties',
    );
  });

  it('uses the confirmed property revision and preserves one idempotency key across a retry', async () => {
    const request = vi.fn(async (_path: string, _options: unknown): Promise<any> => ({ campaign: { id: 'campaign_123' }, job: { id: 'job_123', status: 'queued' }, approvalRequired: true }));
    const generate = estateBrochureTools(request).find(tool => tool.name === 'estate_brochure_generate')!;
    const args = { property_id: 'property_123', revision: 7, idempotency_key: 'brochure-request-123' };
    await generate.execute(args, exec);
    await generate.execute(args, exec);
    expect(request).toHaveBeenCalledTimes(2);
    for (const [path, options] of request.mock.calls) {
      expect(path).toBe('/estate-agents/properties/property_123/campaigns');
      expect(options).toMatchObject({ method: 'POST', body: { revision: 7, idempotencyKey: 'brochure-request-123' } });
    }
  });

  it('only exposes read, draft generation and status tools', () => {
    const names = estateBrochureTools().map(tool => tool.name);
    expect(names).toEqual([
      'estate_brochure_context',
      'estate_brochure_property',
      'estate_brochure_generate',
      'estate_brochure_status',
      'estate_brochure_campaign',
    ]);
    expect(names).not.toContain('estate_brochure_approve');
    expect(names).not.toContain('estate_brand_activate');
  });

  it('forwards an explicit selection of property assets to the campaign route', async () => {
    const request = vi.fn(async (_path: string, _options: unknown): Promise<any> => ({}));
    const generate = estateBrochureTools(request).find(tool => tool.name === 'estate_brochure_generate')!;
    const assetId = crypto.randomUUID();
    await generate.execute({ property_id: 'property_123', revision: 1, idempotency_key: 'brochure-request-123', asset_ids: [assetId] }, exec);
    expect(request).toHaveBeenCalledWith('/estate-agents/properties/property_123/campaigns', expect.objectContaining({
      body: { revision: 1, idempotencyKey: 'brochure-request-123', assetIds: [assetId] },
    }));
  });

  it('rejects stale or malformed generation inputs before the gateway request', async () => {
    const request = vi.fn(async (_path: string, _options: unknown): Promise<any> => ({}));
    const generate = estateBrochureTools(request).find(tool => tool.name === 'estate_brochure_generate')!;
    await expect(generate.execute({ property_id: 'property_123', revision: 0, idempotency_key: 'brochure-request-123' }, exec))
      .rejects.toThrow('Property revision is invalid');
    await expect(generate.execute({ property_id: '../property', revision: 1, idempotency_key: 'brochure-request-123' }, exec))
      .rejects.toThrow('Property id is invalid');
    expect(request).not.toHaveBeenCalled();
  });
});
