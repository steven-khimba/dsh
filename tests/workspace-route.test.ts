import { describe, expect, it } from 'vitest';
import {
  parseWorkspaceScreen,
  workspacePanelDestination,
  workspaceScreenHref,
} from '../packages/hosted-office/src/client/workspace-route.js';
import { resolveExactAccountNavigation } from '../packages/hosted-office/src/client/account-navigation.js';

describe('workspace screen URL', () => {
  it('round-trips canonical screens without taking over the native fragment', () => {
    const href = workspaceScreenHref(
      'https://workspace.test/?theme=dark#native-session',
      '#properties/org-a/property-1/instructions/instruction-1/marketing',
    );
    const url = new URL(href, 'https://workspace.test');
    expect(url.searchParams.get('theme')).toBe('dark');
    expect(url.searchParams.get('screen')).toBe('properties/org-a/property-1/instructions/instruction-1/marketing');
    expect(url.hash).toBe('#native-session');
    expect(parseWorkspaceScreen(url.href)).toEqual({
      present: true,
      route: {
        section: 'properties',
        destination: '#properties/org-a/property-1/instructions/instruction-1/marketing',
      },
    });
  });

  it('restores percent-encoded CRM identifiers without treating separators as identifiers', () => {
    const destination = '#properties/org%3Aone/property%3Aone/instructions/instruction%3Aone/work';
    const href = workspaceScreenHref('https://workspace.test/?theme=dark#native-session', destination);
    const url = new URL(href, 'https://workspace.test');
    expect(url.searchParams.get('screen')).toBe(destination.slice(1));
    expect(parseWorkspaceScreen(url.href)).toEqual({
      present: true,
      route: { section: 'properties', destination },
    });
    for (const unsafe of [
      '#properties/org/property%2Fone/overview',
      '#properties/org/property%5Cone/overview',
      '#properties/org/%2E%2E/overview',
      '#properties/org/property%252Fone/overview',
    ]) expect(() => workspaceScreenHref('https://workspace.test/', unsafe)).toThrow('Invalid workspace screen destination');
  });

  it('canonicalises compatible history entries and rejects entries for another active organisation', () => {
    const legacyHref = 'https://workspace.test/?theme=dark&screen=properties%2Forg%3Aone%2Fproperty%3Aone%2Fdetails#native-session';
    const parsed = parseWorkspaceScreen(legacyHref);
    expect(parsed.route).toEqual({
      section: 'properties',
      destination: '#properties/org:one/property:one/details',
    });
    const target = resolveExactAccountNavigation(
      parsed.route?.section,
      parsed.route?.destination,
      { properties: true, people: true, organisationId: 'org:one' },
    );
    expect(target?.destination).toBe('#properties/org%3Aone/property%3Aone/overview');
    const canonicalHref = workspaceScreenHref(legacyHref, target?.destination ?? null);
    expect(new URL(canonicalHref, 'https://workspace.test').searchParams.get('screen'))
      .toBe('properties/org%3Aone/property%3Aone/overview');

    expect(resolveExactAccountNavigation(
      parsed.route?.section,
      parsed.route?.destination,
      { properties: true, people: true, organisationId: 'org:other' },
    )).toBeNull();
  });

  it('removes only its own screen state when returning to native Conversation', () => {
    const href = workspaceScreenHref(
      'https://workspace.test/?theme=dark&screen=calendar%2Fweek%2F2026-11-13#native-session',
      null,
    );
    expect(href).toBe('/?theme=dark#native-session');
  });

  it('rejects malformed or oversized screen values without throwing', () => {
    expect(parseWorkspaceScreen('https://workspace.test/?screen=%23calendar')).toEqual({ present: true, route: null });
    expect(parseWorkspaceScreen('https://workspace.test/?screen=calendar%3Fx')).toEqual({ present: true, route: null });
    expect(parseWorkspaceScreen(`https://workspace.test/?screen=calendar${'x'.repeat(1024)}`)).toEqual({ present: true, route: null });
    expect(parseWorkspaceScreen('https://workspace.test/')).toEqual({ present: false, route: null });
  });

  it('maps owned panels to canonical destinations and leaves unknown panels alone', () => {
    const destinations = new Map([
      ['properties', '#properties/org-a/property-1/activity'],
      ['calendar', '#calendar/day/2026-11-13'],
    ]);
    expect(workspacePanelDestination('estate-properties', destinations)).toBe('#properties/org-a/property-1/activity');
    expect(workspacePanelDestination('office-calendar', destinations)).toBe('#calendar/day/2026-11-13');
    expect(workspacePanelDestination('office-today', destinations)).toBe('#today');
    expect(workspacePanelDestination('estate-people', destinations)).toBe('#people');
    expect(workspacePanelDestination('office-settings', destinations)).toBe('#settings');
    expect(workspacePanelDestination('office-agency-brand', destinations)).toBe('#agency-brand');
    expect(workspacePanelDestination('schedules', destinations)).toBe('#scheduled');
    expect(workspacePanelDestination('dsh-email.workbench', destinations)).toBe('#email');
    expect(workspacePanelDestination('dsh-email.shared.naas', destinations)).toBe('#email/naas');
    expect(workspacePanelDestination('dsh-email.shared.not_valid', destinations)).toBeUndefined();
    expect(workspacePanelDestination(null, destinations)).toBeNull();
    expect(workspacePanelDestination('third-party-panel', destinations)).toBeUndefined();
  });
});

describe('Website workspace destinations', () => {
  it('preserves authorised website deep links and rejects access without permission', () => {
    const access = { properties: true, people: false, website: true };
    for (const section of ['pages', 'news', 'settings']) {
      expect(resolveExactAccountNavigation('website', `#website/${section}`, access)).toEqual({
        panel: 'office-website', section: 'website', destination: `#website/${section}`,
      });
      expect(resolveExactAccountNavigation('website', `#website/${section}`, { ...access, website: false })).toBeNull();
    }
    expect(resolveExactAccountNavigation('website', '#website/invalid', access)).toBeNull();
  });
});
