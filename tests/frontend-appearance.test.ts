import { afterEach, describe, expect, it, vi } from 'vitest';
import { installAppearance } from '../apps/frontend/src/adapters/appearance.js';

interface AppearanceFixture {
  readonly values: Map<string, string>;
  readonly root: { dataset: Record<string, string> };
  readonly media: EventTarget & { matches: boolean };
  readonly host: EventTarget & { officeAppearance?: unknown };
  readonly themeColour: { setAttribute: ReturnType<typeof vi.fn> };
  readonly events: Array<{ readonly preference: string; readonly resolved: string }>;
}

function fixture({ server, stored, dark = false, blocked = false }: { readonly server?: string; readonly stored?: string; readonly dark?: boolean; readonly blocked?: boolean } = {}): AppearanceFixture {
  const values = new Map<string, string>(); if (stored) values.set('dsh.office.appearance.v1', stored);
  const root = { dataset: server ? { appearancePreference: server } : {} as Record<string, string> };
  const media = Object.assign(new EventTarget(), { matches: dark });
  const host = new EventTarget() as EventTarget & { officeAppearance?: unknown };
  const themeColour = { setAttribute: vi.fn() };
  const events: Array<{ preference: string; resolved: string }> = [];
  class TestCustomEvent extends Event {
    constructor(type: string, readonly init: { readonly detail: { readonly preference: string; readonly resolved: string } }) { super(type); }
    get detail() { return this.init.detail; }
  }
  vi.stubGlobal('window', host);
  vi.stubGlobal('document', { documentElement: root, querySelector: () => themeColour });
  vi.stubGlobal('matchMedia', () => media);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => { if (blocked) throw new Error('Storage unavailable'); return values.get(key) ?? null; },
    setItem: (key: string, value: string) => { if (blocked) throw new Error('Storage unavailable'); values.set(key, value); },
  });
  vi.stubGlobal('CustomEvent', TestCustomEvent);
  vi.stubGlobal('dispatchEvent', (event: TestCustomEvent) => { events.push(event.detail); return true; });
  return { values, root, media, host, themeColour, events };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('frontend appearance bootstrap', () => {
  it('uses the authenticated server preference ahead of a stale browser cache', () => {
    const state = fixture({ server: 'dark', stored: 'light' });
    const appearance = installAppearance();
    expect(appearance).toMatchObject({ preference: 'dark', resolved: 'dark' });
    expect(state.root.dataset).toMatchObject({ appearancePreference: 'dark', appearance: 'dark' });
  });

  it('follows operating-system changes only while preference is system', () => {
    const state = fixture({ stored: 'system' }); const appearance = installAppearance();
    state.media.matches = true; state.media.dispatchEvent(new Event('change'));
    expect(appearance.resolved).toBe('dark');
    appearance.setPreference('light'); state.media.matches = false; state.media.dispatchEvent(new Event('change'));
    state.media.matches = true; state.media.dispatchEvent(new Event('change'));
    expect(appearance.resolved).toBe('light');
    expect(state.events.at(-1)).toEqual({ preference: 'light', resolved: 'light' });
  });

  it('rejects unknown appearance values without changing the active mode', () => {
    fixture(); const appearance = installAppearance();
    expect(() => appearance.setPreference('sepia' as 'system')).toThrow('system, light or dark');
    expect(appearance.preference).toBe('system');
  });

  it('works with blocked browser storage and updates browser chrome', () => {
    const state = fixture({ blocked: true, dark: true }); const appearance = installAppearance();
    expect(appearance.resolved).toBe('dark');
    expect(state.themeColour.setAttribute).toHaveBeenLastCalledWith('content', '#111214');
    appearance.setPreference('light');
    expect(state.themeColour.setAttribute).toHaveBeenLastCalledWith('content', '#ffffff');
  });

  it('accepts valid cross-tab changes without persisting them again', () => {
    const state = fixture({ stored: 'light' }); const appearance = installAppearance();
    state.host.dispatchEvent(Object.assign(new Event('storage'), { key: 'dsh.office.appearance.v1', newValue: 'dark' }));
    expect(appearance.resolved).toBe('dark');
    expect(state.values.get('dsh.office.appearance.v1')).toBe('light');
    state.host.dispatchEvent(Object.assign(new Event('storage'), { key: 'dsh.office.appearance.v1', newValue: 'invalid' }));
    expect(appearance.preference).toBe('dark');
  });
});
