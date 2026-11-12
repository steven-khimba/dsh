import type { Env } from './types.js';

export type AppearancePreference = 'system' | 'light' | 'dark';

export async function userTheme(env: Env, userId: string) {
  const row = await env.DB.prepare('SELECT appearance FROM user_preferences WHERE user_id=?')
    .bind(userId).first<{ appearance: AppearancePreference | null }>();
  return {
    appearance: row?.appearance ?? 'system',
  };
}

/** Theme only the native HTML shell; CSS overrides are isolated to this attribute. */
export function themeWorkspace(response: Response, appearance: AppearancePreference,
  stylesheetPath = '/office-theme.css', storageGuardPath?: string): Response {
  response.headers.delete('content-length');
  const assetRoot = stylesheetPath.slice(0, -'office-theme.css'.length);
  return new HTMLRewriter()
    .on('html', { element(element) {
      element.setAttribute('data-office-theme', 'dsh');
      element.setAttribute('data-appearance-preference', appearance);
    } })
    .on('head', { element(element) {
      // This blocking script runs before Harness reads browser-persisted drafts.
      if (storageGuardPath) element.prepend(`<script src="${storageGuardPath}"></script>`, { html: true });
      element.append(`<script src="${assetRoot}appearance.js"></script><link rel="stylesheet" href="${assetRoot}paper-tokens.css"><link rel="stylesheet" href="${stylesheetPath}">`, { html: true });
    } })
    .transform(response);
}
