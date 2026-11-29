import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installNativeAppearanceBridge, type NativeThemeRuntime, type OfficeAppearancePreference } from '../packages/hosted-office/src/client/native-appearance.js';

describe('native Office appearance bridge', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('drives the shipped ThemeRuntime without writing Host settings', async () => {
    type ThemeRegistration = { factory(require: (id: string) => Record<string, unknown>): { ThemeRuntime: new (context: unknown, host: unknown) => NativeThemeRuntime } };
    let registration: ThemeRegistration | undefined;
    vi.stubGlobal('window', { __ModuleLoader__: { load: (value: ThemeRegistration) => { registration = value; } } });
    const nativeThemeURL = pathToFileURL(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-client-ui-theme/client')).href;
    await import(`${nativeThemeURL}?native-appearance=${Date.now()}`);
    expect(registration).toBeDefined();
    const required = (id: string): Record<string, unknown> => {
      if (id === 'react/jsx-runtime') return { jsx: () => undefined, jsxs: () => undefined };
      if (id === '@deepseek-ai/dsh-client-ui-primitives/client') return { ICON_SYMBOLS: {} };
      if (id === '@deepseek-ai/dsh-client-store') return {};
      if (id === 'react') return {};
      throw new Error(`Unexpected native theme dependency: ${id}`);
    };
    const { ThemeRuntime } = registration!.factory(required);
    const emitted: Array<{ preference: string; active: { colorScheme: string }; revision: number }> = [];
    const host = {
      getSnapshot: () => ({ value: undefined }),
      subscribe: () => () => undefined,
      set: vi.fn(async () => false),
    };
    const context = {
      effect: (effect: () => void | (() => void)) => { effect(); },
      emit: (event: string, snapshot: typeof emitted[number]) => {
        if (event === 'theme/change') emitted.push(snapshot);
      },
      inject: () => undefined,
    };
    const runtime = new ThemeRuntime(context, host);
    let preference: OfficeAppearancePreference = 'dark';
    let resolved: 'light' | 'dark' = 'dark';
    const preferenceListeners = new Set<() => void>();
    const resolvedListeners = new Set<() => void>();
    const dispose = installNativeAppearanceBridge({
      theme: runtime,
      getPreference: () => preference,
      getResolved: () => resolved,
      subscribePreference: listener => {
        preferenceListeners.add(listener);
        return () => { preferenceListeners.delete(listener); };
      },
      subscribeResolved: listener => {
        resolvedListeners.add(listener);
        return () => { resolvedListeners.delete(listener); };
      },
    });

    expect(host.set).not.toHaveBeenCalled();
    expect(runtime.getTheme()).toMatchObject({
      preference: 'dsh-office-dark',
      active: { id: 'dsh-office-dark', colorScheme: 'dark', tokens: {} },
      revision: 3,
    });
    preference = 'light';
    preferenceListeners.forEach(listener => listener());
    expect(runtime.getTheme()).toMatchObject({ preference: 'dsh-office-light', active: { colorScheme: 'light' } });
    preference = 'system';
    resolved = 'dark';
    preferenceListeners.forEach(listener => listener());
    expect(runtime.getTheme()).toMatchObject({ preference: 'dsh-office-dark', active: { colorScheme: 'dark' } });
    resolved = 'light';
    resolvedListeners.forEach(listener => listener());
    expect(runtime.getTheme()).toMatchObject({ preference: 'dsh-office-light', active: { colorScheme: 'light' } });
    expect(host.set).not.toHaveBeenCalled();
    expect(emitted.map(snapshot => snapshot.active.colorScheme)).toEqual(['light', 'light', 'dark', 'light', 'dark', 'light']);

    dispose();
    expect(preferenceListeners).toHaveLength(0);
    expect(resolvedListeners).toHaveLength(0);
  });
});
