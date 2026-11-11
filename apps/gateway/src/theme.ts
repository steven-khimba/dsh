import type { Env } from './types.js';

export type OfficeTheme = 'google' | 'microsoft' | 'dsh';
export type ThemePreference = OfficeTheme | 'auto';
export type AppearancePreference = 'system' | 'light' | 'dark';

// Exact domains only: a company's custom email domain does not identify its provider.
const googleDomains = new Set(['gmail.com', 'googlemail.com']);
const microsoftDomains = new Set([
  'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'microsoft.com',
  'outlook.ie', 'outlook.co.uk', 'hotmail.co.uk', 'hotmail.fr', 'hotmail.de',
  'hotmail.it', 'hotmail.es', 'live.co.uk', 'live.ie', 'live.fr', 'live.de',
]);

export function defaultTheme(email: string): OfficeTheme {
  const parts = email.trim().toLowerCase().split('@');
  if (parts.length !== 2 || !parts[0]) return 'dsh';
  if (googleDomains.has(parts[1]!)) return 'google';
  if (microsoftDomains.has(parts[1]!)) return 'microsoft';
  return 'dsh';
}

export async function userTheme(env: Env, userId: string) {
  const row = await env.DB.prepare(`SELECT u.email,p.theme,p.appearance FROM users u
    LEFT JOIN user_preferences p ON p.user_id=u.id WHERE u.id=?`)
    .bind(userId).first<{ email: string; theme: ThemePreference | null; appearance: AppearancePreference | null }>();
  const automatic = defaultTheme(row?.email ?? '');
  const preference = row?.theme ?? 'auto';
  return {
    preference,
    effective: preference === 'auto' ? automatic : preference,
    default: automatic,
    appearance: row?.appearance ?? 'system',
  };
}

/** Theme only the native HTML shell; CSS overrides are isolated to this attribute. */
export function themeWorkspace(response: Response, theme: OfficeTheme, appearance: AppearancePreference,
  stylesheetPath = '/office-theme.css', storageGuardPath?: string): Response {
  response.headers.delete('content-length');
  const assetRoot = stylesheetPath.slice(0, -'office-theme.css'.length);
  return new HTMLRewriter()
    .on('html', { element(element) {
      element.setAttribute('data-office-theme', theme);
      element.setAttribute('data-appearance-preference', appearance);
    } })
    .on('head', { element(element) {
      // This blocking script runs before Harness reads browser-persisted drafts.
      if (storageGuardPath) element.prepend(`<script src="${storageGuardPath}"></script>`, { html: true });
      element.append(`<script src="${assetRoot}appearance.js"></script><link rel="stylesheet" href="${assetRoot}paper-tokens.css"><link rel="stylesheet" href="${stylesheetPath}">`, { html: true });
    } })
    .transform(response);
}
