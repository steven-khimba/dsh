import { describe, expect, it } from 'vitest';
import {
  LEGACY_ACCOUNT_PANELS,
  parsePropertyBridgeRequest,
  propertyAccountDestination,
  resolveAccountNavigation,
} from '../packages/hosted-office/src/client/account-navigation.js';

const allAccess = { catalogue: true, people: true };

describe('native account navigation consolidation', () => {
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
  });

  it('opens Email in its own panel without requiring CRM access', () => {
    expect(resolveAccountNavigation('email', '#email', { catalogue: false, people: false })).toEqual({
      panel: 'dsh-email.workbench', section: 'email', destination: '#email',
    });
  });

  it('keeps persisted Chats, Catalogue and Connections panel selections on canonical content', () => {
    expect(LEGACY_ACCOUNT_PANELS).toEqual([
      { id: 'office-email', section: 'email', label: 'Email', redirect: 'dsh-email.workbench' },
      { id: 'office-chats', section: 'today', label: 'Today' },
      { id: 'estate-catalogue', section: 'properties', label: 'Properties' },
      { id: 'office-connections', section: 'settings', label: 'Settings' },
    ]);
  });

  it('maps catalogue links onto the single Properties panel', () => {
    expect(resolveAccountNavigation('catalogue', '#catalogue', allAccess)).toEqual({
      panel: 'estate-properties', section: 'properties', destination: '#properties',
    });
    expect(resolveAccountNavigation('catalogue', '#catalogue/org-1/property-1', allAccess)).toEqual({
      panel: 'estate-properties', section: 'properties', destination: '#properties/org-1/property-1',
    });
  });

  it('maps Connections onto Settings and removes Files as a destination', () => {
    expect(resolveAccountNavigation('connections', '#connections', allAccess)).toEqual({
      panel: 'office-settings', section: 'settings', destination: '#settings',
    });
    expect(resolveAccountNavigation('files', '#files', allAccess)).toBeNull();
  });

  it('maps old Chats navigation onto Today while native session history remains authoritative', () => {
    expect(resolveAccountNavigation('chats', '#chats', allAccess)).toEqual({
      panel: 'office-today', section: 'today', destination: '#today',
    });
    expect(resolveAccountNavigation('toString', '#toString', allAccess)).toBeNull();
  });

  it('keeps property creation and capability-gated records reachable', () => {
    expect(resolveAccountNavigation('properties', '#properties/new', allAccess)?.destination).toBe('#properties/new');
    expect(resolveAccountNavigation('properties', '#properties/org/property/assets', allAccess)?.destination)
      .toBe('#properties/org/property/assets');
    for (const section of ['overview', 'work', 'documents', 'marketing', 'activity']) {
      expect(resolveAccountNavigation('properties', `#properties/org/property/${section}`, allAccess)?.destination)
        .toBe(`#properties/org/property/${section}`);
    }
    expect(resolveAccountNavigation('properties', '#properties/org/property/instructions/instruction-1/work', allAccess)?.destination)
      .toBe('#properties/org/property/instructions/instruction-1/work');
    expect(resolveAccountNavigation('properties', '#properties/org/property/unknown', allAccess)?.destination)
      .toBe('#properties');
    expect(resolveAccountNavigation('properties', '#properties/org/property/instructions/instruction-1/unknown', allAccess)?.destination)
      .toBe('#properties');
    expect(resolveAccountNavigation('catalogue', '#catalogue/org/property', { ...allAccess, catalogue: false })).toBeNull();
    expect(resolveAccountNavigation('people', '#people/org/person', { ...allAccess, people: false })).toBeNull();
  });
});
