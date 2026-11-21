import { describe, expect, it } from 'vitest';
import {
  LEGACY_ACCOUNT_PANELS,
  parsePropertyBridgeRequest,
  propertyAccountDestination,
  resolveExactAccountNavigation,
  resolveAccountNavigation,
} from '../packages/hosted-office/src/client/account-navigation.js';

const allAccess = { properties: true, people: true };

describe('native account navigation consolidation', () => {
  it('recognises register routes and fences detail links to the selected organisation', () => {
    const access = { ...allAccess, organisationId: 'org-a' };
    const detail = '#properties/valuations/org-a/case-1';
    const prefill = '#properties/prospects/new/aab9af0d-a615-4cf8-a19c-a6014ce6cc41';
    expect(resolveExactAccountNavigation('properties', detail, access)?.destination).toBe(detail);
    expect(resolveExactAccountNavigation('properties', detail, { ...access, organisationId: 'org-b' })).toBeNull();
    expect(resolveExactAccountNavigation('properties', prefill, access)?.destination).toBe(prefill);
    expect(resolveExactAccountNavigation('properties', '#properties/prospects/new/invalid-token', access)).toBeNull();
  });
  it('opens To-Do in its own account panel and rejects extra paths', () => {
    expect(resolveExactAccountNavigation('todo', '#todo', allAccess)).toEqual({ panel: 'office-todo', section: 'todo', destination: '#todo' });
    expect(resolveExactAccountNavigation('todo', '#todo/other', allAccess)).toBeNull();
  });
  it('accepts only replay-resistant property link requests without a session identity', () => {
    const requestId = 'aab9af0d-a615-4cf8-a19c-a6014ce6cc41';
    expect(parsePropertyBridgeRequest({ propertyId: 'property-1', instructionId: 'instruction-1', requestId }, []))
      .toEqual({ propertyId: 'property-1', instructionId: 'instruction-1', requestId });
    expect(parsePropertyBridgeRequest({ propertyId: 'property-1', requestId }, [requestId])).toBeNull();
    expect(parsePropertyBridgeRequest({ propertyId: 'property-1' }, [])).toBeNull();
    expect(parsePropertyBridgeRequest({ propertyId: 'property-1', requestId, sessionId: 'untrusted-session' }, [])).toBeNull();
    expect(parsePropertyBridgeRequest({ propertyId: '../property', requestId }, [])).toBeNull();
  });

  it('builds canonical property-wide and instruction companion destinations', () => {
    expect(propertyAccountDestination('org-1', 'property-1')).toBe('#properties/org-1/property-1/overview');
    expect(propertyAccountDestination('org-1', 'property-1', 'instruction-1'))
      .toBe('#properties/org-1/property-1/instructions/instruction-1/overview');
    expect(() => propertyAccountDestination('org-1', '../property')).toThrow('Invalid property account destination');
    expect(propertyAccountDestination('org:1', 'property:1', 'instruction:1'))
      .toBe('#properties/org%3A1/property%3A1/instructions/instruction%3A1/overview');
  });

  it('opens Email in its own panel without requiring CRM access', () => {
    expect(resolveAccountNavigation('email', '#email', { properties: false, people: false })).toEqual({
      panel: 'dsh-email.workbench', section: 'email', destination: '#email',
    });
    expect(resolveAccountNavigation('email', '#email/naas', { properties: false, people: false })).toEqual({
      panel: 'dsh-email.shared.naas', section: 'email', destination: '#email/naas',
    });
    expect(resolveExactAccountNavigation('email', '#email/../naas', { properties: false, people: false })).toBeNull();
    expect(resolveExactAccountNavigation('email', '#email/not_valid', { properties: false, people: false })).toBeNull();
  });

  it('keeps old panel selections as hidden redirects', () => {
    expect(LEGACY_ACCOUNT_PANELS.map(panel => panel.id)).toEqual([
      'office-files', 'office-email', 'office-chats', 'estate-catalogue', 'office-connections',
    ]);
    expect(resolveAccountNavigation('catalogue', '#catalogue', allAccess)).toEqual({
      panel: 'estate-properties', section: 'properties', destination: '#properties',
    });
    expect(resolveAccountNavigation('connections', '#connections', allAccess)).toEqual({
      panel: 'office-settings', section: 'settings', destination: '#settings',
    });
    expect(resolveAccountNavigation('files', '#files', allAccess)).toEqual({
      panel: 'office-today', section: 'today', destination: '#work/files',
    });
    expect(resolveAccountNavigation('chats', '#chats', allAccess)).toEqual({
      panel: 'office-today', section: 'today', destination: '#today',
    });
    expect(resolveAccountNavigation('toString', '#toString', allAccess)).toBeNull();
  });

  it('keeps the canonical Work route on the general account panel', () => {
    expect(resolveAccountNavigation('work', '#work', { properties: false, people: false })).toEqual({
      panel: 'office-today', section: 'today', destination: '#work',
    });
    expect(resolveAccountNavigation('work', '#work/files', { properties: false, people: false })).toEqual({
      panel: 'office-today', section: 'today', destination: '#work/files',
    });
    expect(resolveAccountNavigation('work', '#work', { ...allAccess, work: false })).toBeNull();
    expect(resolveAccountNavigation('work', '#work/files', { ...allAccess, work: false })).toEqual({
      panel: 'office-today', section: 'today', destination: '#work/files',
    });
    expect(resolveAccountNavigation('files', '#files', { ...allAccess, work: false })).toEqual({
      panel: 'office-today', section: 'today', destination: '#work/files',
    });
  });

  it('opens the private calendar in its owned panel', () => {
    expect(resolveAccountNavigation('calendar', '#calendar', allAccess)).toEqual({
      panel: 'office-calendar', section: 'calendar', destination: '#calendar',
    });
    for (const view of ['month', 'week', 'day']) {
      expect(resolveAccountNavigation('calendar', `#calendar/${view}/2026-11-13`, allAccess)).toEqual({
        panel: 'office-calendar', section: 'calendar', destination: `#calendar/${view}/2026-11-13`,
      });
    }
    expect(resolveAccountNavigation('calendar', '#calendar/week/2026-02-30', allAccess)?.destination).toBe('#calendar');
    expect(resolveAccountNavigation('calendar', '#calendar/agenda/2026-11-13', allAccess)?.destination).toBe('#calendar');
  });

  it('maps scheduled tasks and agency brand to their single owned panels', () => {
    expect(resolveAccountNavigation('scheduled', '#scheduled', allAccess)).toEqual({
      panel: 'schedules', section: 'scheduled', destination: '#scheduled',
    });
    expect(resolveAccountNavigation('scheduled', '#settings', allAccess)).toBeNull();
    expect(resolveAccountNavigation('agency-brand', '#agency-brand', { ...allAccess, agencyBrand: true })).toEqual({
      panel: 'office-agency-brand', section: 'agency-brand', destination: '#agency-brand',
    });
    expect(resolveAccountNavigation('agency-brand', '#agency-brand', { ...allAccess, agencyBrand: false })).toBeNull();
    expect(resolveAccountNavigation('agency-brand', '#settings', { ...allAccess, agencyBrand: true })).toBeNull();
  });

  it('keeps Settings independent after Agency brand navigation', () => {
    const brand = resolveAccountNavigation('agency-brand', '#agency-brand', { ...allAccess, agencyBrand: true });
    const settings = resolveAccountNavigation('settings', '#settings', allAccess);
    expect(settings).toEqual({ panel: 'office-settings', section: 'settings', destination: '#settings' });
    expect(brand?.panel).not.toBe(settings?.panel);
    expect(brand?.section).not.toBe(settings?.section);
  });

  it('keeps property creation and capability-gated records reachable', () => {
    expect(resolveAccountNavigation('properties', '#properties/new', allAccess)?.destination).toBe('#properties/new');
    for (const section of ['overview', 'work', 'documents', 'marketing', 'activity']) {
      expect(resolveAccountNavigation('properties', `#properties/org/property/${section}`, allAccess)?.destination)
        .toBe(`#properties/org/property/${section}`);
    }
    expect(resolveAccountNavigation('properties', '#properties/org/property/instructions/instruction-1/work', allAccess)?.destination)
      .toBe('#properties/org/property/instructions/instruction-1/work');
    expect(resolveAccountNavigation('properties', '#properties/org:one/property:one/instructions/instruction:one/work', allAccess)?.destination)
      .toBe('#properties/org%3Aone/property%3Aone/instructions/instruction%3Aone/work');
    expect(resolveAccountNavigation('people', '#people/org:one/person:one', allAccess)?.destination)
      .toBe('#people/org%3Aone/person%3Aone');
    for (const destination of [
      '#properties/org/property%2Fone/overview',
      '#properties/org/property%5Cone/overview',
      '#properties/org/%2E%2E/overview',
      '#properties/org/property%252Fone/overview',
    ]) expect(resolveAccountNavigation('properties', destination, allAccess)?.destination).toBe('#properties');
    expect(resolveAccountNavigation('people', '#people/org/person%2Fone', allAccess)?.destination).toBe('#people');
    expect(resolveAccountNavigation('people', '#people/staff', allAccess)?.destination).toBe('#people/staff');
    expect(resolveAccountNavigation('properties', '#properties/org/property/unknown', allAccess)?.destination)
      .toBe('#properties');
    expect(resolveAccountNavigation('properties', '#properties/org/property/instructions/instruction-1/unknown', allAccess)?.destination)
      .toBe('#properties');
    expect(resolveAccountNavigation('properties', '#properties/org/property', { ...allAccess, properties: false })).toBeNull();
    expect(resolveAccountNavigation('people', '#people/org/person', { ...allAccess, people: false })).toBeNull();
    expect(resolveAccountNavigation('properties', '#properties', { ...allAccess, properties: false, propertiesRoot: true })).toEqual({
      panel: 'estate-properties', section: 'properties', destination: '#properties',
    });
    expect(resolveAccountNavigation('properties', '#properties/new', { ...allAccess, properties: false, propertiesRoot: true })).toBeNull();
    expect(resolveAccountNavigation('properties', '#properties/org/property/overview', { ...allAccess, properties: false, propertiesRoot: true })).toBeNull();
    for (const section of ['details', 'assets', 'campaign', 'history']) {
      expect(resolveAccountNavigation('properties', `#properties/org/property/${section}`, allAccess)?.destination)
        .toBe(`#properties/org/property/${({ details: 'overview', assets: 'documents', campaign: 'marketing', history: 'activity' } as const)[section as 'details' | 'assets' | 'campaign' | 'history']}`);
    }
  });

  it('canonicalises recognised saved links and fences their decoded organisation', () => {
    const encodedAccess = { ...allAccess, organisationId: 'org:one' };
    expect(resolveExactAccountNavigation(
      'properties',
      '#properties/org:one/property:one/instructions/instruction:one/details',
      encodedAccess,
    )?.destination).toBe('#properties/org%3Aone/property%3Aone/instructions/instruction%3Aone/overview');
    expect(resolveExactAccountNavigation(
      'catalogue',
      '#catalogue/org:one/property:one/campaign',
      encodedAccess,
    )?.destination).toBe('#properties/org%3Aone/property%3Aone/marketing');
    expect(resolveExactAccountNavigation(
      'people', '#people/org%3Aone/person%3Aone', encodedAccess,
    )?.destination).toBe('#people/org%3Aone/person%3Aone');
    expect(resolveExactAccountNavigation(
      'properties', '#properties/org%3Aother/property%3Aone/overview', encodedAccess,
    )).toBeNull();
    expect(resolveExactAccountNavigation(
      'people', '#people/org:other/person:one', encodedAccess,
    )).toBeNull();
    expect(resolveExactAccountNavigation(
      'properties', '#properties/org%3Aone/property%3Aone/overview', allAccess,
    )).toBeNull();
    expect(resolveExactAccountNavigation(
      'properties', '#properties/org:one/property%252Fother/overview', encodedAccess,
    )).toBeNull();
    expect(resolveExactAccountNavigation(
      'properties', '#properties/new', encodedAccess,
    )?.destination).toBe('#properties/new');
  });
});
