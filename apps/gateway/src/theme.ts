import type { Handler } from 'hono';
import { z } from 'zod';
import { boundedJson, now } from './security.js';
import type { AppBindings, Env } from './types.js';
import { criticalAppearanceStyle, explicitAppearance, type AppearancePreference } from './critical-appearance.js';

export type { AppearancePreference } from './critical-appearance.js';

export async function userTheme(env: Env, userId: string) {
  const row = await env.DB.prepare('SELECT appearance FROM user_preferences WHERE user_id=?')
    .bind(userId).first<{ appearance: AppearancePreference | null }>();
  return {
    appearance: row?.appearance ?? 'system',
  };
}

export const setUserTheme: Handler<AppBindings> = async c => {
  const { appearance } = z.strictObject({ appearance: z.enum(['system', 'light', 'dark']) })
    .parse(await boundedJson(c.req.raw, 64 * 1024));
  const { userId } = c.get('principal');
  await c.env.DB.prepare(`INSERT INTO user_preferences(user_id,appearance,updated_at) VALUES(?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET appearance=excluded.appearance,updated_at=excluded.updated_at`)
    .bind(userId, appearance, now()).run();
  return c.json({ theme: await userTheme(c.env, userId) });
};

/** Theme only the native HTML shell; CSS overrides are isolated to this attribute. */
export function themeWorkspace(response: Response, appearance: AppearancePreference,
  stylesheetPath = '/office-theme.css', storageGuardPath?: string): Response {
  response.headers.delete('content-length');
  const assetRoot = stylesheetPath.slice(0, -'office-theme.css'.length);
  return new HTMLRewriter()
    // Native RPC and WebSocket URLs are relative to the document base. Static
    // asset URLs are absolute, while local development retains /workspace/.
    .on('base', { element(element) { element.setAttribute('href', assetRoot); } })
    .on('meta[name="viewport"]', { element(element) {
      element.setAttribute('content', 'width=device-width, initial-scale=1, viewport-fit=cover');
    } })
    .on('html', { element(element) {
      element.setAttribute('data-office-theme', 'dsh');
      element.setAttribute('data-appearance-preference', appearance);
      const resolved = explicitAppearance(appearance);
      if (resolved) element.setAttribute('data-appearance', resolved);
      else element.removeAttribute('data-appearance');
    } })
    .on('head', { element(element) {
      // This blocking script runs before Harness reads browser-persisted drafts.
      element.prepend(`<style data-office-first-paint>${criticalAppearanceStyle}</style>${storageGuardPath ? `<script src="${storageGuardPath}"></script>` : ''}`, { html: true });
      element.append(`<script src="${assetRoot}appearance.js"></script><link rel="stylesheet" href="${assetRoot}paper-tokens.css"><link rel="stylesheet" href="${stylesheetPath}">`, { html: true });
    } })
    .transform(response);
}
