import type { Env } from './types.js';

export type OfficeTheme = 'google' | 'microsoft' | 'dsh';
export type ThemePreference = OfficeTheme | 'auto';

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
  const row = await env.DB.prepare(`SELECT u.email,p.theme FROM users u
    LEFT JOIN user_preferences p ON p.user_id=u.id WHERE u.id=?`)
    .bind(userId).first<{ email: string; theme: ThemePreference | null }>();
  const automatic = defaultTheme(row?.email ?? '');
  const preference = row?.theme ?? 'auto';
  return { preference, effective: preference === 'auto' ? automatic : preference, default: automatic };
}

/** Theme only the native HTML shell; CSS overrides are isolated to this attribute. */
export function themeWorkspace(response: Response, theme: OfficeTheme, stylesheetPath = '/office-theme.css', storageGuardPath?: string): Response {
  response.headers.delete('content-length');
  return new HTMLRewriter()
    .on('html', { element(element) { element.setAttribute('data-office-theme', theme); } })
    .on('head', { element(element) {
      // This blocking script runs before Harness reads browser-persisted drafts.
      if (storageGuardPath) element.prepend(`<script src="${storageGuardPath}"></script>`, { html: true });
      element.append(`<link rel="stylesheet" href="${stylesheetPath}">`, { html: true });
    } })
    .transform(response);
}
