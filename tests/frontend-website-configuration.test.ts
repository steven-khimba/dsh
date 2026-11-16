import { describe, expect, it, vi } from 'vitest';
import type { OfficeClient } from '../apps/frontend/src/adapters/office-client.js';
import {
  loadWebsiteConfiguration,
  saveWebsiteConfiguration,
  type PublicWebsiteConfiguration,
} from '../apps/frontend/src/adapters/website-configuration-client.js';

const configuration: PublicWebsiteConfiguration = {
  name: 'Coonan Property', legalName: 'Coonan Property Limited', description: 'Property services.', accent: '#006633',
  offices: [{ id: 'maynooth', name: 'Maynooth', address: 'Main Street, Maynooth', telephone: '01 628 6128' }],
  team: [{ id: 'public-team-will-coonan', name: 'Will Coonan', title: 'Director', officeId: 'maynooth', telephone: '01 610 6053' }],
};
const response = (digest: string | null = 'a'.repeat(64), value: PublicWebsiteConfiguration | null = configuration) => ({
  result: { siteId: 'coonan-public', configuration: value, configurationSha256: digest },
});

describe('public website configuration client', () => {
  it('loads and saves a revision-bound public configuration with explicit confirmation', async () => {
    const request = vi.fn(async () => response());
    const client = { request, cancelPending: vi.fn(), dispose: vi.fn() } as unknown as OfficeClient;
    const current = await loadWebsiteConfiguration(client);
    expect(current).toEqual({ siteId: 'coonan-public', configuration, configurationSha256: 'a'.repeat(64), publicOrigin: null });
    await expect(saveWebsiteConfiguration(client, current, configuration)).resolves.toEqual(current);
    expect(request).toHaveBeenNthCalledWith(1, '/api/crm/website-public-configuration');
    expect(request).toHaveBeenNthCalledWith(2, '/api/crm/website-public-configuration', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ confirmed: true, input: {
        siteId: 'coonan-public', configuration, expectedConfigurationSha256: 'a'.repeat(64),
      } }),
    }));
  });

  it('accepts an unconfigured source and rejects malformed CRM state', async () => {
    const request = vi.fn(async () => response(null, null));
    const client = { request, cancelPending: vi.fn(), dispose: vi.fn() } as unknown as OfficeClient;
    await expect(loadWebsiteConfiguration(client)).resolves.toEqual({
      siteId: 'coonan-public', configuration: null, configurationSha256: null, publicOrigin: null,
    });
    request.mockResolvedValueOnce(response(null, configuration));
    await expect(loadWebsiteConfiguration(client)).rejects.toThrow('invalid website configuration state');
    request.mockResolvedValueOnce({ result: { siteId: 'coonan-public', configuration: {
      ...configuration, offices: [...configuration.offices, configuration.offices[0]!],
    }, configurationSha256: 'a'.repeat(64) } });
    await expect(loadWebsiteConfiguration(client)).rejects.toThrow('duplicate or invalid public office identifiers');
    request.mockResolvedValueOnce(response('a'.repeat(64), { ...configuration,
      offices: [{ ...configuration.offices[0]!, telephone: 'Call reception' }] }));
    await expect(loadWebsiteConfiguration(client)).rejects.toThrow('invalid public office telephone');
    request.mockResolvedValueOnce(response('a'.repeat(64), { ...configuration,
      team: [configuration.team![0]!, configuration.team![0]!] }));
    await expect(loadWebsiteConfiguration(client)).rejects.toThrow('duplicate or invalid public team identifiers');
    request.mockResolvedValueOnce(response('a'.repeat(64), { ...configuration,
      team: [{ ...configuration.team![0]!, officeId: 'private-membership-id' }] }));
    await expect(loadWebsiteConfiguration(client)).rejects.toThrow('duplicate or invalid public team identifiers');
  });

  it('keeps legacy public configuration without a team compatible', async () => {
    const { team: _team, ...legacy } = configuration;
    const request = vi.fn(async () => response('a'.repeat(64), legacy));
    const client = { request, cancelPending: vi.fn(), dispose: vi.fn() } as unknown as OfficeClient;
    await expect(loadWebsiteConfiguration(client)).resolves.toEqual({
      siteId: 'coonan-public', configuration: legacy, configurationSha256: 'a'.repeat(64), publicOrigin: null,
    });
  });
  it('retains social links, opening hours and only an HTTPS origin', async () => {
    const extended: PublicWebsiteConfiguration = { ...configuration,
      socialLinks: [{ label: 'Instagram', url: 'https://example.com/agency' }],
      offices: [{ ...configuration.offices[0]!, openingHours: { week: [{ day: 0, open: '09:00', close: '17:00' }], note: 'By appointment on holidays' } }],
    };
    const request = vi.fn(async () => ({ result: { ...response('a'.repeat(64), extended).result, publicOrigin: 'https://example.com' } }));
    const client = { request, cancelPending: vi.fn(), dispose: vi.fn() } as unknown as OfficeClient;
    await expect(loadWebsiteConfiguration(client)).resolves.toEqual({ siteId: 'coonan-public', configuration: extended,
      configurationSha256: 'a'.repeat(64), publicOrigin: 'https://example.com' });
    request.mockResolvedValueOnce({ result: { ...response('a'.repeat(64), extended).result, publicOrigin: 'https://user@example.com' } });
    await expect(loadWebsiteConfiguration(client)).rejects.toThrow('origin was invalid');
  });

});
