import { describe, expect, it } from 'vitest';
import { attentionDestination, continuedWork, displayTime, displayRecentTime } from '../apps/frontend/src/features/today/TodayPage.js';
import { propertyDetailsDraftId, propertyDraftInstruction } from '../apps/frontend/src/contracts/property-drafts.js';

describe('Today private draft destinations', () => {
  it('uses canonical property tabs for shared agency work', () => {
    expect(attentionDestination('agency-1', 'property-1', 'details')).toBe('#properties/agency-1/property-1/overview');
    expect(attentionDestination('agency-1', 'property-1', 'assets')).toBe('#properties/agency-1/property-1/marketing/sources');
    expect(attentionDestination('agency-1', 'property-1', 'campaign')).toBe('#properties/agency-1/property-1/marketing/campaign');
    expect(attentionDestination('agency:1', 'property:1', 'details')).toBe('#properties/agency%3A1/property%3A1/overview');
  });

  it('encodes CRM identifiers when resuming private instruction work', () => {
    const drafts = [{
      id: propertyDetailsDraftId('property:1', 'instruction:1'),
      kind: 'property-details', resourceId: 'property:1', updatedAt: 123,
    }];
    const work = continuedWork({ section: 'work', items: [], updatedAt: '2026-11-12T00:00:00Z', drafts }, 'agency:1');
    expect(work[0]?.href).toBe('#properties/agency%3A1/property%3A1/instructions/instruction%3A1/overview');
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

 describe('Today dates', () => {
  it('uses a consistent date and time and handles missing or invalid dates', () => {
    expect(displayTime(undefined)).toBe('');
    expect(displayTime('not-a-date')).toBe('');
    expect(displayTime('2026-11-14T12:30:00Z', 'UTC')).toContain('12:30');
    expect(displayTime('2026-11-14T12:30:00Z', 'invalid-zone')).toBe('');
  });
});

describe('friendly recent-work dates', () => {
  it('uses local calendar days across a month boundary', () => {
    const now = new Date(2026, 10, 1, 12);
    expect(displayRecentTime(new Date(2026, 10, 1, 9).getTime(), now)).toContain('Today');
    expect(displayRecentTime(new Date(2026, 9, 31, 9).getTime(), now)).toContain('Yesterday');
    expect(displayRecentTime(Number.NaN, now)).toBe('');
  });
});
