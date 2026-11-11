export type OfficeAppearancePreference = 'system' | 'light' | 'dark';
export type ResolvedAppearance = 'light' | 'dark';

interface ThemeDefinition {
  id: string;
  colorScheme: ResolvedAppearance;
  tokens: Record<string, string>;
}

export interface NativeThemeRuntime {
  getTheme(): { preference: string };
  register(definition: ThemeDefinition): () => void;
  setTheme(id: string): void;
}

interface NativeAppearanceBridgeOptions {
  theme: NativeThemeRuntime;
  getPreference(): OfficeAppearancePreference | undefined;
  getResolved(): ResolvedAppearance;
  subscribePreference(listener: () => void): () => void;
  subscribeResolved(listener: () => void): () => void;
}

const OFFICE_THEME_IDS = {
  light: 'dsh-office-light',
  dark: 'dsh-office-dark',
} as const;

/**
 * Project the Office-owned appearance into Harness without writing its Host
 * settings document. Registered theme ids are transient by ThemeRuntime
 * contract; built-in light/dark/system ids are the durable write path.
 */
export function installNativeAppearanceBridge(options: NativeAppearanceBridgeOptions): () => void {
  const removeLight = options.theme.register({ id: OFFICE_THEME_IDS.light, colorScheme: 'light', tokens: {} });
  const removeDark = options.theme.register({ id: OFFICE_THEME_IDS.dark, colorScheme: 'dark', tokens: {} });
  const sync = () => {
    const preference = options.getPreference();
    if (preference === undefined) return;
    const resolved = preference === 'system' ? options.getResolved() : preference;
    const themeId = OFFICE_THEME_IDS[resolved];
    if (options.theme.getTheme().preference !== themeId) options.theme.setTheme(themeId);
  };
  const unsubscribePreference = options.subscribePreference(sync);
  const unsubscribeResolved = options.subscribeResolved(sync);
  sync();
  return () => {
    unsubscribeResolved();
    unsubscribePreference();
    removeDark();
    removeLight();
  };
}
