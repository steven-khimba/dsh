import type { OfficeClient } from './office-client.js';

const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/u;

type JsonRecord = Record<string, unknown>;

export interface WebsiteEditorAccess {
  readonly siteId: string;
  readonly publicOrigin: string | null;
  readonly editorAreas?: Readonly<{ pages: boolean; news: boolean; settings: boolean }>;
}

const object = (value: unknown): JsonRecord | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as JsonRecord
    : undefined;

function parseState(value: unknown): WebsiteEditorAccess {
  const envelope = object(value);
  const result = object(envelope?.['result']);
  if (!result || typeof result['siteId'] !== 'string' || !identifier.test(result['siteId'])) {
    throw new Error('The CRM returned an invalid website editor state.');
  }
  let publicOrigin: string | null = null;
  if (result['publicOrigin'] !== undefined && result['publicOrigin'] !== null) {
    if (typeof result['publicOrigin'] !== 'string') throw new Error('The website origin was invalid.');
    let url: URL;
    try { url = new URL(result['publicOrigin']); } catch { throw new Error('The website origin was invalid.'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.origin !== result['publicOrigin']) {
      throw new Error('The website origin was invalid.');
    }
    publicOrigin = url.origin;
  }
  const editorAreas = object(result['editorAreas']);
  if (result['editorAreas'] !== undefined && (!publicOrigin
    || typeof editorAreas?.['pages'] !== 'boolean'
    || typeof editorAreas['news'] !== 'boolean'
    || typeof editorAreas['settings'] !== 'boolean')) {
    throw new Error('The website editor configuration was invalid.');
  }
  return {
    siteId: result['siteId'], publicOrigin,
    ...(editorAreas ? { editorAreas: {
      pages: editorAreas['pages'] === true,
      news: editorAreas['news'] === true,
      settings: editorAreas['settings'] === true,
    } } : {}),
  };
}

export async function loadWebsiteEditorAccess(client: OfficeClient): Promise<WebsiteEditorAccess> {
  return parseState(await client.request<unknown>('/api/crm/website-public-configuration'));
}
