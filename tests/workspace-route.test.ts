import { describe, expect, it } from 'vitest';
import {
  parseWorkspaceScreen,
  workspacePanelDestination,
  workspaceScreenHref,
} from '../packages/hosted-office/src/client/workspace-route.js';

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
    expect(workspacePanelDestination(null, destinations)).toBeNull();
    expect(workspacePanelDestination('third-party-panel', destinations)).toBeUndefined();
  });
});
