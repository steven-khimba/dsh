import { z } from 'zod';
import { gatewayIdentifier } from './security.js';
import type { Env } from './types.js';

const identifier = gatewayIdentifier(100);
const credential = z.string().min(43).max(128).regex(/^[A-Za-z0-9_-]+$/u);
const area = z.enum(['news', 'pages', 'settings']);
const maximumConfigurationBytes = 16 * 1024;

export type WebsiteEditorArea = z.infer<typeof area>;

function object(value: string | undefined): Record<string, unknown> | null {
  if (!value || value.length > maximumConfigurationBytes) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch { return null; }
}

export function websitePublicOrigin(env: Pick<Env, 'WEBSITE_PUBLIC_ORIGINS'>, siteId: string): string | null {
  if (!identifier.safeParse(siteId).success) return null;
  const value = object(env.WEBSITE_PUBLIC_ORIGINS)?.[siteId];
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && url.origin === value ? url.origin : null;
  } catch { return null; }
}

export function websiteEditorClientCredential(env: Pick<Env, 'WEBSITE_EDITOR_CLIENTS'>, siteId: string): string | null {
  const parsed = credential.safeParse(object(env.WEBSITE_EDITOR_CLIENTS)?.[siteId]);
  return parsed.success ? parsed.data : null;
}

export function websiteEditorAreas(
  env: Pick<Env, 'WEBSITE_PUBLIC_ORIGINS' | 'WEBSITE_EDITOR_AREAS'>,
  siteId: string,
): { news: boolean; pages: boolean; settings: boolean } {
  const parsed = z.array(area).min(1).max(area.options.length).safeParse(object(env.WEBSITE_EDITOR_AREAS)?.[siteId]);
  const values = parsed.success ? parsed.data : [];
  const enabled = websitePublicOrigin(env, siteId) !== null
    && parsed.success && new Set(values).size === values.length;
  return {
    news: enabled && values.includes('news'),
    pages: enabled && values.includes('pages'),
    settings: enabled && values.includes('settings'),
  };
}
