import { describe, expect, it } from 'vitest';
import { attentionDestination, continuedWork } from '../apps/frontend/src/features/today/TodayPage.js';
import { propertyDetailsDraftId, propertyDraftInstruction } from '../apps/frontend/src/contracts/property-drafts.js';

describe('Today private draft destinations', () => {
  it('uses canonical property tabs for shared agency work', () => {
    expect(attentionDestination('agency-1', 'property-1', 'details')).toBe('#properties/agency-1/property-1/overview');
    expect(attentionDestination('agency-1', 'property-1', 'assets')).toBe('#properties/agency-1/property-1/documents');
    expect(attentionDestination('agency-1', 'property-1', 'campaign')).toBe('#properties/agency-1/property-1/marketing');
  });

  it('resumes each instruction draft in its own editor while retaining property-wide recovery', () => {
    const drafts = [
      propertyDetailsDraftId('property-1', 'instruction-1'),
      propertyDetailsDraftId('property-1', 'instruction-2'),
      propertyDetailsDraftId('property-1'),
    ].map(id => ({ id, kind: 'property-details', resourceId: 'property-1', updatedAt: 123 }));
    const work = continuedWork({ section: 'work', items: [], updatedAt: '2026-11-12T00:00:00Z', drafts }, 'agency-1');
    expect(work.map(item => item.href)).toEqual([
      '#properties/agency-1/property-1/instructions/instruction-1/overview',
      '#properties/agency-1/property-1/instructions/instruction-2/overview',
      '#properties/agency-1/property-1/overview',
    ]);
  });

  it.each(['property-details:property-1', 'property-details:instruction:', 'property-details:instruction:x/foreign', `property-details:instruction:${'x'.repeat(129)}`])('does not interpret %s as an instruction identity', id => {
    expect(propertyDraftInstruction(id)).toBeUndefined();
  });
});
