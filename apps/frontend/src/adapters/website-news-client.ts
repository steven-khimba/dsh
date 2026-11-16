import type { OfficeClient } from './office-client.js';

export type WebsiteNewsBlock =
  | { readonly type: 'heading'; readonly level: 2 | 3; readonly text: string }
  | { readonly type: 'paragraph'; readonly text: string };
export interface WebsiteNewsContent {
  readonly kind: 'news';
  readonly title: string;
  readonly summary: string;
  readonly sourcePublishedAt: number;
  readonly blocks: readonly WebsiteNewsBlock[];
}
export interface WebsiteNewsArticle {
  readonly id: string;
  readonly siteId: string;
  readonly slug: string;
  readonly revision: number;
  readonly publishedVersionId: string | null;
  readonly publishedAt: number | null;
  readonly latestVersion: {
    readonly id: string;
    readonly version: number;
    readonly content: WebsiteNewsContent;
    readonly createdAt: number;
  };
}
export interface WebsiteNewsState {
  readonly siteId: string;
  readonly articles: readonly WebsiteNewsArticle[];
  readonly nextCursor: string | null;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function text(value: unknown, maximum: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum ? value : undefined;
}
function editorialText(value: unknown, maximum: number): string | undefined {
  const valueText = text(value, maximum);
  if (!valueText || valueText !== valueText.trim()) return;
  const unsafe = [/[<>`\r\n]/u, /(?:https?:\/\/|www\.)/iu, /!?\[[^\]\r\n]*\]\([^)]*\)/u,
    /^(?:#{1,6}|>|[-+*]|\d+[.)])\s/u];
  const pairedToken = ['*', '_', '~~'].some(token => {
    const first = valueText.indexOf(token);
    return first >= 0 && valueText.indexOf(token, first + token.length) >= 0;
  });
  return unsafe.every(pattern => !pattern.test(valueText)) && !pairedToken ? valueText : undefined;
}
function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
function slug(value: unknown): string | undefined {
  const candidate = text(value, 80);
  return candidate && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(candidate) ? candidate : undefined;
}
function parseContent(value: unknown): WebsiteNewsContent {
  const source = record(value);
  const title = editorialText(source?.['title'], 160), summary = editorialText(source?.['summary'], 320);
  const sourcePublishedAt = positiveInteger(source?.['sourcePublishedAt']);
  const blocksSource = Array.isArray(source?.['blocks']) ? source['blocks'] : [];
  let hasLevelTwo = false;
  const blocks = blocksSource.map((candidate): WebsiteNewsBlock | undefined => {
    const block = record(candidate), blockText = editorialText(block?.['text'], block?.['type'] === 'heading' ? 160 : 2_000);
    if (!blockText) return undefined;
    if (block?.['type'] === 'paragraph' && Object.keys(block).length === 2) return { type: 'paragraph', text: blockText };
    if (block?.['type'] !== 'heading' || Object.keys(block).length !== 3 || block['level'] !== 2 && block['level'] !== 3) return undefined;
    if (block['level'] === 2) hasLevelTwo = true;
    if (!hasLevelTwo) return undefined;
    return { type: 'heading', level: block['level'], text: blockText };
  });
  if (source?.['kind'] !== 'news' || Object.keys(source).length !== 5 || !title || !summary || !sourcePublishedAt
    || sourcePublishedAt > Math.floor(Date.now() / 1_000) || blocks.length < 1 || blocks.length > 100 || blocks.some(block => !block)) {
    throw new Error('The website News response is invalid.');
  }
  return { kind: 'news', title, summary, sourcePublishedAt, blocks: blocks as WebsiteNewsBlock[] };
}
function parseArticle(value: unknown): WebsiteNewsArticle {
  const source = record(value), latest = record(source?.['latestVersion']);
  const id = text(source?.['id'], 100), siteId = text(source?.['siteId'], 100), articleSlug = slug(source?.['slug']);
  const revision = positiveInteger(source?.['revision']), versionId = text(latest?.['id'], 100);
  const version = positiveInteger(latest?.['version']), createdAt = positiveInteger(latest?.['createdAt']);
  const publishedVersionId = source?.['publishedVersionId'], publishedAt = source?.['publishedAt'];
  if (!id || !siteId || !articleSlug || !revision || !versionId || !version || !createdAt
    || publishedVersionId !== null && !text(publishedVersionId, 100)
    || publishedAt !== null && !positiveInteger(publishedAt)) throw new Error('The website News response is invalid.');
  return { id, siteId, slug: articleSlug, revision,
    publishedVersionId: publishedVersionId as string | null, publishedAt: publishedAt as number | null,
    latestVersion: { id: versionId, version, content: parseContent(latest?.['content']), createdAt } };
}
function parseCursor(value: unknown): string | null {
  if (value === null) return null;
  return typeof value === 'string' && value.length <= 512 && /^[A-Za-z0-9_-]+$/u.test(value) ? value : (() => {
    throw new Error('The website News response is invalid.');
  })();
}
function articleEnvelope(value: unknown): WebsiteNewsArticle {
  return parseArticle(record(value)?.['article']);
}

export async function loadWebsiteNews(client: OfficeClient, cursor?: string): Promise<WebsiteNewsState> {
  const path = cursor ? `/api/website-pages/news?limit=50&cursor=${encodeURIComponent(cursor)}` : '/api/website-pages/news?limit=50';
  const response = record(await client.request<unknown>(path));
  const siteId = text(response?.['siteId'], 100);
  const articles = Array.isArray(response?.['articles']) ? response['articles'].map(parseArticle) : undefined;
  const nextCursor = parseCursor(response?.['nextCursor']);
  if (!siteId || !articles || articles.some(article => article.siteId !== siteId)
    || new Set(articles.map(article => article.slug)).size !== articles.length) throw new Error('The website News response is invalid.');
  return { siteId, articles, nextCursor };
}

export async function saveWebsiteNewsDraft(
  client: OfficeClient,
  siteId: string,
  articleSlug: string,
  expectedRevision: number | null,
  content: WebsiteNewsContent,
  idempotencyKey: string,
): Promise<WebsiteNewsArticle> {
  return articleEnvelope(await client.request<unknown>(`/api/website-pages/news/${articleSlug}/draft`, {
    method: 'PUT', headers: { 'content-type': 'application/json', 'x-idempotency-key': idempotencyKey },
    body: JSON.stringify({ siteId, expectedRevision, content }),
  }));
}

export async function publishWebsiteNews(client: OfficeClient, article: WebsiteNewsArticle, idempotencyKey: string): Promise<WebsiteNewsArticle> {
  return articleEnvelope(await client.request<unknown>(`/api/website-pages/${article.id}/publish`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-idempotency-key': idempotencyKey },
    body: JSON.stringify({ expectedRevision: article.revision, versionId: article.latestVersion.id, confirmed: true }),
  }));
}

export async function unpublishWebsiteNews(client: OfficeClient, article: WebsiteNewsArticle, idempotencyKey: string): Promise<WebsiteNewsArticle> {
  return articleEnvelope(await client.request<unknown>(`/api/website-pages/news/${article.id}/unpublish`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-idempotency-key': idempotencyKey },
    body: JSON.stringify({ expectedRevision: article.revision, confirmed: true }),
  }));
}
