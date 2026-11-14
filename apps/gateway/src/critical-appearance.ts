export type AppearancePreference = 'system' | 'light' | 'dark';

/** Paint an opaque Paper canvas before external appearance and stylesheet assets arrive. */
export const criticalAppearanceStyle = ':root{color-scheme:light dark;background:#fff}'
  + ':root[data-appearance="light"]{color-scheme:light;background:#fff}'
  + ':root[data-appearance="dark"]{color-scheme:dark;background:#111214}'
  + 'body{margin:0;background:inherit;color-scheme:inherit}'
  + '@media(prefers-color-scheme:dark){:root:not([data-appearance]){background:#111214}}';

/** CSP source for the exact static bytes above and the matching account index style. */
export const criticalAppearanceCspSource = "'sha256-diXFayxDGCv0DZ6u8PkV3IjpeX5V7jx4CQuxFFa6GsM='";

export function explicitAppearance(preference: AppearancePreference): 'light' | 'dark' | undefined {
  return preference === 'system' ? undefined : preference;
}
