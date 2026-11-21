import { describe, expect, it, vi } from 'vitest';
import type { OfficeClient } from '../apps/frontend/src/adapters/office-client.js';
import { loadWebsiteEditorAccess } from '../apps/frontend/src/adapters/website-editor-client.js';

describe('website editor access client', () => {
  it('loads the site handoff without retaining the CRM-owned public configuration', async () => {
    const request = vi.fn<() => Promise<unknown>>(async () => ({ result: {
      siteId: 'coonan-public',
      configuration: { name: 'Coonan Property', newFieldFromCrm: { remainsOpaque: true } },
      configurationSha256: 'a'.repeat(64),
      publicOrigin: 'https://coonan.example.com',
      editorAreas: { pages: true, news: true, settings: true },
    } }));
    const client = { request, cancelPending: vi.fn(), dispose: vi.fn() } as unknown as OfficeClient;
    await expect(loadWebsiteEditorAccess(client)).resolves.toEqual({
      siteId: 'coonan-public', publicOrigin: 'https://coonan.example.com',
      editorAreas: { pages: true, news: true, settings: true },
    });
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith('/api/crm/website-public-configuration');
  });

  it('accepts a site without an editor and rejects malformed handoff details', async () => {
    const request = vi.fn<() => Promise<unknown>>(async () => ({ result: {
      siteId: 'coonan-public', configuration: null, configurationSha256: null,
    } }));
    const client = { request, cancelPending: vi.fn(), dispose: vi.fn() } as unknown as OfficeClient;
    await expect(loadWebsiteEditorAccess(client)).resolves.toEqual({ siteId: 'coonan-public', publicOrigin: null });
    request.mockResolvedValueOnce({ result: { siteId: 'coonan-public', publicOrigin: 'https://user@example.com' } });
    await expect(loadWebsiteEditorAccess(client)).rejects.toThrow('origin was invalid');
    request.mockResolvedValueOnce({ result: {
      siteId: 'coonan-public', publicOrigin: 'https://coonan.example.com',
      editorAreas: { pages: true, news: true },
    } });
    await expect(loadWebsiteEditorAccess(client)).rejects.toThrow('editor configuration was invalid');
  });
});
