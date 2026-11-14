import { describe, expect, it } from 'vitest';
import { availablePropertySections } from '../apps/frontend/src/features/properties/PropertyDetail.js';

describe('property sections by CRM capability', () => {
  it('offers the full working area only to full CRM profiles', () => {
    expect(availablePropertySections({ crmScope: 'full' })).toEqual([
      'overview', 'work', 'documents', 'marketing', 'activity',
    ]);
  });

  it('keeps catalogue profiles on supported surfaces', () => {
    expect(availablePropertySections({ crmScope: 'catalogue_demo' })).toEqual(['overview']);
    expect(availablePropertySections({ crmScope: 'catalogue_demo', estateAgents: { enabled: true } })).toEqual([
      'overview', 'marketing',
    ]);
  });
});
