import { describe, expect, it } from 'vitest';
// @ts-expect-error The account UI is shipped as a browser-native JavaScript module.
import { crmPropertyCollection, propertyMarketingHref } from '../apps/gateway/public/crm-properties.js';

describe('CRM Properties collection', () => {
  it('uses only canonical CRM records and pagination', () => {
    const crmProperty = { id: 'property-1', title: 'CRM listing' };
    expect(crmPropertyCollection({
      properties: [crmProperty],
      next: 'next-page',
      marketingProperties: [{ id: 'legacy-property' }],
    })).toEqual({ properties: [crmProperty], next: 'next-page' });
  });

  it('normalises a missing CRM result to an empty collection', () => {
    expect(crmPropertyCollection(undefined)).toEqual({ properties: [], next: undefined });
    expect(crmPropertyCollection({ properties: 'invalid' })).toEqual({ properties: [], next: undefined });
  });

  it('links the CRM record to its same-id materials workflow and rejects unsafe ids', () => {
    expect(propertyMarketingHref('org-a', 'property-1'))
      .toBe('/account#properties/org-a/property-1/assets');
    expect(propertyMarketingHref('org-a', '../settings')).toBe('#properties');
    expect(propertyMarketingHref('../other-org', 'property-1')).toBe('#properties');
  });
});
