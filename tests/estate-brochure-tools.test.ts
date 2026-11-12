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

  it('reads only the requested continuation page and preserves its next cursor', async () => {
    const request = vi.fn(async (path: string, _options: unknown): Promise<any> => path.endsWith('/status')
      ? { enabled: true } : { properties: [{ id: 'property-next' }], next: 'property-next' });
    const context = estateBrochureTools(request).find(tool => tool.name === 'estate_brochure_context')!;
    await expect(context.execute({ after: 'property:last' }, exec)).resolves.toEqual({
      status: { enabled: true }, properties: { properties: [{ id: 'property-next' }], next: 'property-next' },
    });
    expect(request.mock.calls.map(call => call[0])).toEqual(['/estate-agents/status', '/estate-agents/properties?after=property%3Alast']);
    request.mockClear();
    await expect(context.execute({ after: '../escape' }, exec)).rejects.toThrow('Property cursor is invalid');
    expect(request).not.toHaveBeenCalled();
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

  it('exposes only read-only tools to chat', () => {
    const names = estateBrochureTools().map(tool => tool.name);
    expect(names).toEqual([
      'estate_brochure_context',
      'estate_brochure_property',
      'estate_brochure_status',
      'estate_brochure_campaign',
    ]);
    expect(names).not.toContain('estate_brochure_approve');
    expect(names).not.toContain('estate_brand_activate');
  });

  it('rejects malformed property identifiers before the gateway request', async () => {
    const request = vi.fn(async (_path: string, _options: unknown): Promise<any> => ({}));
    const property = estateBrochureTools(request).find(tool => tool.name === 'estate_brochure_property')!;
    await expect(property.execute({ property_id: '../property' }, exec))
      .rejects.toThrow('Property id is invalid');
    expect(request).not.toHaveBeenCalled();
  });
});
