import type { OfficeClient } from './office-client.js';

export const websitePageIdentities = [
  { slug: 'about', type: 'about', label: 'About' },
  { slug: 'buying', type: 'buying', label: 'Buying' },
  { slug: 'services', type: 'services', label: 'Services' },
  { slug: 'privacy-policy', type: 'legal', label: 'Privacy notice' },
  { slug: 'terms-and-conditions', type: 'legal', label: 'Terms and conditions' },
] as const;

export type WebsitePageIdentity = typeof websitePageIdentities[number];
export type WebsitePageSlug = WebsitePageIdentity['slug'];
export const websiteOfficialLegalLinks = [
  { id: 'dpc-raise-concern', label: 'Data Protection Commission: raise a concern' },
  { id: 'psra-register', label: 'PSRA public register' },
  { id: 'psra-complaints', label: 'PSRA complaints process' },
] as const;
export type WebsiteOfficialLegalLink = typeof websiteOfficialLegalLinks[number]['id'];
export interface WebsiteLegalResources {
  readonly contactEmail?: string;
  readonly officialLinks?: readonly WebsiteOfficialLegalLink[];
}
export interface WebsitePageSection { readonly id: string; readonly heading: string; readonly body: readonly string[] }
export interface WebsitePageContent {
  readonly title: string;
  readonly description?: string;
  readonly sections: readonly WebsitePageSection[];
  readonly legalResources?: WebsiteLegalResources;
}
export interface WebsitePage {
  readonly id: string;
  readonly siteId: string;
  readonly type: WebsitePageIdentity['type'];
  readonly slug: WebsitePageSlug;
  readonly revision: number;
  readonly publishedVersionId: string | null;
  readonly publishedAt: number | null;
  readonly latestVersion: { readonly id: string; readonly version: number; readonly content: WebsitePageContent; readonly createdAt: number };
}
export interface WebsitePagesState { readonly siteId: string; readonly pages: readonly WebsitePage[] }

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function text(value: unknown, maximum: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum ? value : undefined;
}
function editorialText(value: unknown, maximum: number): string | undefined {
  const valueText = text(value, maximum);
  if (!valueText || valueText !== valueText.trim()) return;
  const unsafe = [
    /[<>`\r\n]/u,
    /(?:https?:\/\/|www\.)/iu,
    /!?\[[^\]\r\n]*\]\([^)]*\)/u,
    /^(?:#{1,6}|>|[-+*]|\d+[.)])\s/u,
  ];
  const pairedToken = ['*', '_', '~~'].some(token => {
    const first = valueText.indexOf(token);
    return first >= 0 && valueText.indexOf(token, first + token.length) >= 0;
  });
  return unsafe.every(pattern => !pattern.test(valueText)) && !pairedToken ? valueText : undefined;
}
function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}
function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every(key => allowed.has(key));
}
function identity(slug: unknown, type: unknown): WebsitePageIdentity | undefined {
  return websitePageIdentities.find(candidate => candidate.slug === slug && candidate.type === type);
}
function parseLegalResources(value: unknown): WebsiteLegalResources {
  const source = record(value);
  if (!source || !hasOnlyKeys(source, new Set(['contactEmail', 'officialLinks']))) {
    throw new Error('The website page response is invalid.');
  }
  const contactEmail = source['contactEmail'];
  if (contactEmail !== undefined && (typeof contactEmail !== 'string' || contactEmail.length > 254
    || contactEmail !== contactEmail.trim() || contactEmail !== contactEmail.toLowerCase()
    || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(contactEmail))) {
    throw new Error('The website page response is invalid.');
  }
  const officialLinksSource = source['officialLinks'];
  const officialLinkIds = new Set<unknown>(websiteOfficialLegalLinks.map(link => link.id));
  if (officialLinksSource !== undefined && (!Array.isArray(officialLinksSource)
    || officialLinksSource.length > websiteOfficialLegalLinks.length
    || officialLinksSource.some(link => !officialLinkIds.has(link))
    || new Set(officialLinksSource).size !== officialLinksSource.length)) {
    throw new Error('The website page response is invalid.');
  }
  return {
    ...(contactEmail === undefined ? {} : { contactEmail }),
    ...(officialLinksSource === undefined ? {} : { officialLinks: officialLinksSource as WebsiteOfficialLegalLink[] }),
  };
}
function parseContent(value: unknown, pageIdentity: WebsitePageIdentity): WebsitePageContent {
  const source = record(value);
  const title = editorialText(source?.['title'], 160);
  const description = source?.['description'] === undefined ? undefined : editorialText(source['description'], 320);
  const sections = Array.isArray(source?.['sections']) ? source['sections'].map((candidate): WebsitePageSection | undefined => {
    const item = record(candidate);
    const id = text(item?.['id'], 60), heading = editorialText(item?.['heading'], 160);
    const body = Array.isArray(item?.['body']) ? item['body'].map(paragraph => editorialText(paragraph, 2_000)) : [];
    return id && heading && body.length >= 1 && body.length <= 20 && body.every(Boolean)
      ? { id, heading, body: body as string[] } : undefined;
  }) : [];
  if (!title || description === undefined && source?.['description'] !== undefined || sections.length < 1 || sections.length > 20
    || sections.some(item => !item) || new Set(sections.map(item => item?.id)).size !== sections.length) {
    throw new Error('The website page response is invalid.');
  }
  const legalResourcesSource = source?.['legalResources'];
  if (legalResourcesSource !== undefined && pageIdentity.type !== 'legal') throw new Error('The website page response is invalid.');
  return { title, ...(description ? { description } : {}), sections: sections as WebsitePageSection[],
    ...(legalResourcesSource === undefined ? {} : { legalResources: parseLegalResources(legalResourcesSource) }) };
}
function parsePage(value: unknown): WebsitePage {
  const source = record(value), latest = record(source?.['latestVersion']);
  const foundIdentity = identity(source?.['slug'], source?.['type']);
  const id = text(source?.['id'], 100), siteId = text(source?.['siteId'], 100);
  const revision = positiveInteger(source?.['revision']), versionId = text(latest?.['id'], 100);
  const version = positiveInteger(latest?.['version']), createdAt = positiveInteger(latest?.['createdAt']);
  const publishedVersionId = source?.['publishedVersionId'];
  const publishedAt = source?.['publishedAt'];
  if (!id || !siteId || !foundIdentity || !revision || !versionId || !version || !createdAt
    || publishedVersionId !== null && !text(publishedVersionId, 100)
    || publishedAt !== null && !positiveInteger(publishedAt)) throw new Error('The website page response is invalid.');
  return { id, siteId, type: foundIdentity.type, slug: foundIdentity.slug, revision,
    publishedVersionId: publishedVersionId as string | null, publishedAt: publishedAt as number | null,
    latestVersion: { id: versionId, version, content: parseContent(latest?.['content'], foundIdentity), createdAt } };
}
function pageEnvelope(value: unknown): WebsitePage {
  const page = record(value)?.['page'];
  return parsePage(page);
}

export async function loadWebsitePages(client: OfficeClient): Promise<WebsitePagesState> {
  const response = record(await client.request<unknown>('/api/website-pages'));
  const siteId = text(response?.['siteId'], 100);
  const pages = Array.isArray(response?.['pages']) ? response['pages'].map(parsePage) : undefined;
  if (!siteId || !pages || pages.some(page => page.siteId !== siteId)
    || new Set(pages.map(page => page.slug)).size !== pages.length) throw new Error('The website pages response is invalid.');
  return { siteId, pages };
}

export async function saveWebsitePageDraft(
  client: OfficeClient,
  siteId: string,
  selected: WebsitePageIdentity,
  expectedRevision: number | null,
  content: WebsitePageContent,
  idempotencyKey: string,
): Promise<WebsitePage> {
  return pageEnvelope(await client.request<unknown>(`/api/website-pages/${selected.slug}/draft`, {
    method: 'PUT', headers: { 'content-type': 'application/json', 'x-idempotency-key': idempotencyKey },
    body: JSON.stringify({ siteId, identity: { slug: selected.slug, type: selected.type }, expectedRevision, content }),
  }));
}

export async function publishWebsitePage(client: OfficeClient, page: WebsitePage, idempotencyKey: string): Promise<WebsitePage> {
  return pageEnvelope(await client.request<unknown>(`/api/website-pages/${page.id}/publish`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-idempotency-key': idempotencyKey },
    body: JSON.stringify({ expectedRevision: page.revision, versionId: page.latestVersion.id, confirmed: true }),
  }));
}
