import { criticalAppearanceStyle, explicitAppearance, type AppearancePreference } from './critical-appearance.js';

function bootstrapAttribute(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

function profileAppearance(profile: unknown): AppearancePreference {
  if (!profile || typeof profile !== 'object') return 'system';
  const theme = (profile as { theme?: unknown }).theme;
  if (!theme || typeof theme !== 'object') return 'system';
  const appearance = (theme as { appearance?: unknown }).appearance;
  return appearance === 'light' || appearance === 'dark' || appearance === 'system' ? appearance : 'system';
}

function primeFirstPaint(html: string, style: string): string {
  const tag = `<style data-office-first-paint>${style}</style>`;
  if (/<head\b[^>]*>/iu.test(html)) return html.replace(/<head\b[^>]*>/iu, match => `${match}${tag}`);
  return html.replace(/<html\b[^>]*>/iu, match => `${match}${tag}`);
}

/** Supply validated parent, identity and initial profile data without trusting URL parameters or referrers. */
export async function officePanelDocument(
  response: Response,
  origin: string,
  identity?: { readonly userId: string; readonly organisationId: string },
  profile?: unknown,
): Promise<Response> {
  if (!response.ok) return response;
  const parsed = new URL(origin);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin) throw new Error('Invalid office panel ancestor');
  const html = await response.text();
  if (!/<html\b/iu.test(html)) throw new Error('The account document is missing its root element');
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  headers.set('content-type', 'text/html; charset=utf-8');
  headers.set('cache-control', 'private, no-store');
  const attribute = (value: string) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const context = identity ? ` data-office-user-id="${attribute(identity.userId)}" data-office-organisation-id="${attribute(identity.organisationId)}"` : '';
  const bootstrap = profile === undefined ? '' : ` data-office-profile="${bootstrapAttribute(profile)}"`;
  const preference = profileAppearance(profile);
  const resolved = explicitAppearance(preference);
  const appearance = ` data-appearance-preference="${preference}"${resolved ? ` data-appearance="${resolved}"` : ''}`;
  const primed = primeFirstPaint(
    html.replace(/<html\b/iu, `<html data-office-parent-origin="${origin}"${context}${bootstrap}${appearance}`),
    criticalAppearanceStyle,
  );
  return new Response(primed, {
    status: response.status, statusText: response.statusText, headers,
  });
}
