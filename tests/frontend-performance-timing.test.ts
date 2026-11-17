import { describe, expect, it, vi } from 'vitest';
import { officeRouteLabel, recordOfficePerformance } from '../apps/frontend/src/adapters/performance-timing.js';

describe('frontend performance timing', () => {
  it('removes record identities and query values from diagnostic route labels', () => {
    expect(officeRouteLabel('/api/crm/properties/012a23b0-2bd3-4e88-a978-9543d18602cb?query=private&limit=20'))
      .toBe('/api/crm/properties?limit&query');
    expect(officeRouteLabel('/api/conversations/a-user-controlled-name?secret=value')).toBe('/api/documents');
    expect(officeRouteLabel('/api/unrecognised/a-user-controlled-name')).toBe('/api/other');
  });

  it('records a bounded non-negative performance measure without requiring a browser', () => {
    const measure = vi.spyOn(performance, 'measure').mockImplementation(() => ({} as PerformanceMeasure));
    const sample = recordOfficePerformance('request', performance.now() - 5, {
      route: '/api/today?section', method: 'GET', outcome: 'success', status: 200,
    });
    expect(sample).toMatchObject({ name: 'request', route: '/api/today?section', method: 'GET', outcome: 'success', status: 200 });
    expect(sample.durationMs).toBeGreaterThanOrEqual(0);
    expect(measure).toHaveBeenCalledWith('dsh:request:/api/today?section', expect.objectContaining({ detail: sample }));
  });
});
