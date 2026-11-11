import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync('apps/gateway/public/appearance.js', 'utf8');

function appearanceContext({ server, stored, dark = false, blockedStorage = false }: { server?: string; stored?: string; dark?: boolean; blockedStorage?: boolean } = {}) {
  const values = new Map<string, string>();
  if (stored) values.set('dsh.office.appearance.v1', stored);
  const listeners: Array<() => void> = [];
  const events: Array<{ type: string; detail: unknown }> = [];
  const media = {
    matches: dark,
    addEventListener: vi.fn((_type: string, listener: () => void) => listeners.push(listener)),
  };
  const root = { dataset: server ? { appearancePreference: server } : {}, style: {} };
  const storageListeners: Array<(event: { key: string; newValue: string }) => void> = [];
  const themeColor = { setAttribute: vi.fn() };
  const window: Record<string, unknown> = {
    addEventListener: (_type: string, listener: (event: { key: string; newValue: string }) => void) => storageListeners.push(listener),
  };
  class TestEvent {
    constructor(public type: string, public options: { detail: unknown }) {}
    get detail() { return this.options.detail; }
  }
  runInNewContext(source, {
    window,
    document: { documentElement: root, querySelector: () => themeColor },
    localStorage: {
      getItem: (key: string) => { if (blockedStorage) throw new Error('Storage unavailable'); return values.get(key) ?? null; },
      setItem: (key: string, value: string) => { if (blockedStorage) throw new Error('Storage unavailable'); values.set(key, value); },
    },
    matchMedia: () => media,
    CustomEvent: TestEvent,
    dispatchEvent: (event: TestEvent) => { events.push({ type: event.type, detail: event.detail }); },
  });
  return { api: window.officeAppearance as { preference: string; resolved: string; setPreference(value: string): string }, root, media, listeners, events, values, storageListeners, themeColor };
}

describe('Paper appearance bootstrap', () => {
  it('uses the server preference ahead of a stale browser cache', () => {
    const state = appearanceContext({ server: 'dark', stored: 'light' });
    expect(state.api.preference).toBe('dark');
    expect(state.api.resolved).toBe('dark');
    expect(state.root.dataset).toMatchObject({ appearancePreference: 'dark', appearance: 'dark' });
    expect(state.values.get('dsh.office.appearance.v1')).toBe('dark');
  });

  it('follows operating-system changes only while the preference is system', () => {
    const state = appearanceContext({ stored: 'system' });
    expect(state.api.resolved).toBe('light');
    state.media.matches = true;
    state.listeners[0]!();
    expect(state.api.resolved).toBe('dark');
    state.api.setPreference('light');
    state.media.matches = false;
    state.listeners[0]!();
    expect(state.api.resolved).toBe('light');
    state.media.matches = true;
    state.listeners[0]!();
    expect(state.api.resolved).toBe('light');
    expect(state.events.at(-1)?.detail).toEqual({ preference: 'light', resolved: 'light' });
  });

  it('refuses unknown appearance values without changing the active mode', () => {
    const state = appearanceContext();
    expect(() => state.api.setPreference('sepia')).toThrow('system, light or dark');
    expect(state.api.preference).toBe('system');
  });

  it('works when browser storage is blocked and updates browser chrome', () => {
    const state = appearanceContext({ blockedStorage: true, dark: true });
    expect(state.api.resolved).toBe('dark');
    expect(state.themeColor.setAttribute).toHaveBeenLastCalledWith('content', '#111214');
    state.api.setPreference('light');
    expect(state.api.resolved).toBe('light');
    expect(state.themeColor.setAttribute).toHaveBeenLastCalledWith('content', '#ffffff');
  });

  it('synchronises valid appearance changes from another tab without persisting them again', () => {
    const state = appearanceContext({ stored: 'light' });
    state.storageListeners[0]!({ key: 'dsh.office.appearance.v1', newValue: 'dark' });
    expect(state.api.resolved).toBe('dark');
    expect(state.values.get('dsh.office.appearance.v1')).toBe('light');
    state.storageListeners[0]!({ key: 'dsh.office.appearance.v1', newValue: 'invalid' });
    expect(state.api.preference).toBe('dark');
  });
});
