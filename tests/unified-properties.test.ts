import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error The account UI is shipped as a browser-native JavaScript module.
import { estatePropertyHref, loadEstatePropertyPage, unifiedPropertyCollection } from '../apps/gateway/public/crm-properties.js';

describe('unified Properties collection', () => {
  it('keeps CRM and marketing records distinct even when their store-local ids match', () => {
    const crmProperty = { id: 'property-1', title: 'CRM listing' };
    const marketingProperty = { id: 'property-1', address: 'Marketing workspace' };
    expect(unifiedPropertyCollection({
      crm: { properties: [crmProperty], next: 'next-page' },
      estate: { properties: [marketingProperty] },
    })).toEqual({
      entries: [
        { source: 'marketing', property: marketingProperty },
        { source: 'crm', property: crmProperty },
      ],
      next: 'next-page',
      unavailable: [],
    });
  });

  it('keeps the available store visible when the other property store fails', () => {
    const crmProperty = { id: 'crm-1' };
    expect(unifiedPropertyCollection({
      crm: { properties: [crmProperty] },
      estateError: new Error('Marketing unavailable'),
    })).toEqual({
      entries: [{ source: 'crm', property: crmProperty }],
      next: undefined,
      unavailable: ['marketing records'],
    });
  });

  it('searches marketing records on the first CRM page and does not repeat them on later pages', async () => {
    const getEstateProperties = vi.fn(async (query: string, organisationId: string) => ({
      properties: [{ id: `${organisationId}:${query}` }],
    }));
    await expect(loadEstatePropertyPage(getEstateProperties, 'Sallins', 'org-a', undefined))
      .resolves.toEqual({ properties: [{ id: 'org-a:Sallins' }] });
    await expect(loadEstatePropertyPage(getEstateProperties, 'Sallins', 'org-a', 'crm-cursor'))
      .resolves.toEqual({ properties: [] });
    expect(getEstateProperties).toHaveBeenCalledTimes(1);
    expect(getEstateProperties).toHaveBeenCalledWith('Sallins', 'org-a');
  });

  it('links marketing records to their preparation stage and rejects unsafe ids', () => {
    expect(estatePropertyHref('org-a', { id: 'estate-1', workflow: { stage: 'assets' } }))
      .toBe('/account#properties/org-a/estate-1/assets');
    expect(estatePropertyHref('org-a', { id: 'estate-2', status: 'approved' }))
      .toBe('/account#properties/org-a/estate-2/campaign');
    expect(estatePropertyHref('org-a', { id: '../settings', workflow: { stage: 'details' } }))
      .toBe('#properties');
  });
});
