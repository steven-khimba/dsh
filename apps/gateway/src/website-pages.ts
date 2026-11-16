import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { audit, membership } from './db.js';
import { estateReceipt, replayEstateReceipt, writeEstateReceipt, type Receipt } from './estate-receipts.js';
import { forwardWebsiteSite, websitePublicSitePath } from './crm-website-intake.js';
import { base64url, boundedBody, boundedJson, now, unbase64url } from './security.js';
import type { AppBindings, Env, Principal } from './types.js';
import {
  publicWebsiteMediaResponse, requireReadyWebsiteMedia, uploadWebsiteMedia, websiteNewsHero,
} from './website-media.js';

const identifier = z.string().min(1).max(100).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/u);
const unsafeEditorialText = [
  /[<>`\r\n]/u,
  /(?:https?:\/\/|www\.)/iu,
  /!?\[[^\]\r\n]*\]\([^)]*\)/u,
  /^(?:#{1,6}|>|[-+*]|\d+[.)])\s/u,
] as const;
function containsPairedEditorialToken(value: string): boolean {
  return ['*', '_', '~~'].some(token => {
    const first = value.indexOf(token);
    return first >= 0 && value.indexOf(token, first + token.length) >= 0;
  });
}
const editorialText = (maximum: number) => z.string().trim().min(1).max(maximum)
  .refine(value => unsafeEditorialText.every(pattern => !pattern.test(value)) && !containsPairedEditorialToken(value),
    'Website page copy must be plain text without web links or Markdown formatting.');
const pageIdentity = z.discriminatedUnion('slug', [
  z.object({ slug: z.literal('about'), type: z.literal('about') }),
  z.object({ slug: z.literal('buying'), type: z.literal('buying') }),
  z.object({ slug: z.literal('services'), type: z.literal('services') }),
  z.object({ slug: z.literal('privacy-policy'), type: z.literal('legal') }),
  z.object({ slug: z.literal('terms-and-conditions'), type: z.literal('legal') }),
]);
const publicSlug = z.enum(['about', 'buying', 'services', 'privacy-policy', 'terms-and-conditions']);
const legalPageSlugs = new Set<z.infer<typeof publicSlug>>(['privacy-policy', 'terms-and-conditions']);
const officialLegalLink = z.enum(['dpc-raise-concern', 'psra-register', 'psra-complaints']);
const legalResources = z.object({
  contactEmail: z.string().trim().toLowerCase().max(254).pipe(z.email()).optional(),
  officialLinks: z.array(officialLegalLink).max(officialLegalLink.options.length).superRefine((links, context) => {
    const seen = new Set<z.infer<typeof officialLegalLink>>();
    for (const [index, link] of links.entries()) {
      if (seen.has(link)) context.addIssue({ code: 'custom', path: [index], message: 'Official legal links must be unique.' });
      seen.add(link);
    }
  }).optional(),
}).strict();
const section = z.object({
  id: z.string().min(1).max(60).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
  heading: editorialText(160),
  body: z.array(editorialText(2_000)).min(1).max(20),
}).strict();
const content = z.object({
  title: editorialText(160),
  description: editorialText(320).optional(),
  sections: z.array(section).min(1).max(20),
  legalResources: legalResources.optional(),
}).strict().superRefine((value, context) => {
  const ids = new Set<string>();
  for (const [index, item] of value.sections.entries()) {
    if (ids.has(item.id)) context.addIssue({ code: 'custom', path: ['sections', index, 'id'], message: 'Section IDs must be unique.' });
    ids.add(item.id);
  }
});
const newsSlug = z.string().min(1).max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)
  .refine(value => !new Set([...publicSlug.options, 'news']).has(value), 'This News slug is reserved.');
const newsBlock = z.discriminatedUnion('type', [
  z.object({ type: z.literal('heading'), level: z.union([z.literal(2), z.literal(3)]), text: editorialText(160) }).strict(),
  z.object({ type: z.literal('paragraph'), text: editorialText(2_000) }).strict(),
]);
const newsHeroImage = websiteNewsHero.extend({ alt: editorialText(300) });
const newsContent = z.object({
  kind: z.literal('news'),
  title: editorialText(160),
  summary: editorialText(320),
  sourcePublishedAt: z.number().int().positive().refine(value => value <= now(), 'Publication date cannot be in the future.'),
  blocks: z.array(newsBlock).min(1).max(100),
  heroImage: newsHeroImage.optional(),
}).strict().superRefine((value, context) => {
  let hasLevelTwo = false;
  for (const [index, block] of value.blocks.entries()) {
    if (block.type === 'heading' && block.level === 2) hasLevelTwo = true;
    if (block.type === 'heading' && block.level === 3 && !hasLevelTwo) {
      context.addIssue({ code: 'custom', path: ['blocks', index, 'level'], message: 'A level-three heading must follow a level-two heading.' });
    }
  }
});
const draftInput = z.object({
  siteId: identifier,
  identity: pageIdentity,
  expectedRevision: z.number().int().positive().nullable(),
  content,
}).strict().superRefine((value, context) => {
  if (value.content.legalResources !== undefined && !legalPageSlugs.has(value.identity.slug)) {
    context.addIssue({ code: 'custom', path: ['content', 'legalResources'], message: 'Legal resources are allowed only on legal pages.' });
  }
});
const newsDraftInput = z.object({
  siteId: identifier,
  expectedRevision: z.number().int().positive().nullable(),
  content: newsContent,
}).strict();
const publishInput = z.object({
  expectedRevision: z.number().int().positive(),
  versionId: z.uuid(),
  confirmed: z.literal(true),
}).strict();
const unpublishInput = z.object({ expectedRevision: z.number().int().positive(), confirmed: z.literal(true) }).strict();
const maximumPageBytes = 64 * 1024;

type WebsiteContent = z.infer<typeof content>;
type NewsContent = z.infer<typeof newsContent>;
interface PageRow {
  id: string; organisation_id: string; site_id: string; page_type: z.infer<typeof pageIdentity>['type']; slug: z.infer<typeof publicSlug>;
  revision: number; published_version_id: string | null; published_revision: number | null; published_at: number | null;
  version_id: string; version: number; content_json: string; created_at: number;
}
interface NewsRow {
  id: string; organisation_id: string; site_id: string; page_type: 'standard'; slug: string;
  revision: number; published_version_id: string | null; published_revision: number | null; published_at: number | null;
  version_id: string; version: number; content_json: string; created_at: number;
}

function decodePageIdentity(slug: unknown, type: unknown): z.infer<typeof pageIdentity> {
  const parsed = pageIdentity.safeParse({ slug, type });
  if (!parsed.success) throw new HTTPException(500, { message: 'A website page identity is invalid.' });
  return parsed.data;
}

function decodeContent(value: string, identity: z.infer<typeof pageIdentity>): WebsiteContent {
  let decoded: unknown;
  try { decoded = JSON.parse(value); }
  catch { throw new HTTPException(500, { message: 'A website page version is invalid.' }); }
  const parsed = content.safeParse(decoded);
  if (!parsed.success) throw new HTTPException(500, { message: 'A website page version is invalid.' });
  if (parsed.data.legalResources !== undefined && !legalPageSlugs.has(identity.slug)) {
    throw new HTTPException(500, { message: 'A website page version is invalid.' });
  }
  return parsed.data;
}

function decodeNewsContent(value: string): NewsContent {
  let decoded: unknown;
  try { decoded = JSON.parse(value); }
  catch { throw new HTTPException(500, { message: 'A News article version is invalid.' }); }
  const parsed = newsContent.safeParse(decoded);
  if (!parsed.success) throw new HTTPException(500, { message: 'A News article version is invalid.' });
  return parsed.data;
}

function present(row: PageRow) {
  const identity = decodePageIdentity(row.slug, row.page_type);
  return {
    id: row.id, siteId: row.site_id, type: row.page_type, slug: row.slug, revision: row.revision,
    publishedVersionId: row.published_version_id, publishedAt: row.published_at,
    latestVersion: { id: row.version_id, version: row.version, content: decodeContent(row.content_json, identity), createdAt: row.created_at },
  };
}

function presentNews(row: NewsRow) {
  return {
    id: row.id, siteId: row.site_id, slug: row.slug, revision: row.revision,
    publishedVersionId: row.published_version_id, publishedAt: row.published_at,
    latestVersion: { id: row.version_id, version: row.version, content: decodeNewsContent(row.content_json), createdAt: row.created_at },
  };
}

function receiptInsertForVersion(env: Env, receipt: Receipt, versionId: string): D1PreparedStatement {
  return env.DB.prepare(`INSERT INTO estate_operation_receipts(
    organisation_id,user_id,operation_id,fingerprint,resource_id,created_at
  ) SELECT ?,?,?,?,?,? WHERE EXISTS(
    SELECT 1 FROM estate_website_page_versions WHERE id=? AND organisation_id=?
  )`).bind(receipt.organisationId, receipt.userId, receipt.key, receipt.fingerprint, versionId, now(),
    versionId, receipt.organisationId);
}

const pageSelect = `SELECT page.id,page.organisation_id,page.site_id,page.page_type,page.slug,page.revision,
  page.published_version_id,page.published_at,version.id AS version_id,version.version,version.content_json,version.created_at
  FROM estate_website_pages page JOIN estate_website_page_versions version ON version.id=(
    SELECT candidate.id FROM estate_website_page_versions candidate
    WHERE candidate.page_id=page.id ORDER BY candidate.version DESC LIMIT 1
  )`;
const newsSelect = `SELECT page.id,page.organisation_id,page.site_id,page.page_type,page.slug,page.revision,
  page.published_version_id,page.published_revision,page.published_at,version.id AS version_id,version.version,version.content_json,version.created_at
  FROM estate_website_pages page JOIN estate_website_page_versions version ON version.id=(
    SELECT candidate.id FROM estate_website_page_versions candidate
    WHERE candidate.page_id=page.id ORDER BY candidate.version DESC LIMIT 1
  ) WHERE page.page_type='standard'`;

async function pageByVersion(env: Env, organisationId: string, versionId: string): Promise<ReturnType<typeof present> | null> {
  const row = await env.DB.prepare(`${pageSelect} WHERE page.organisation_id=? AND EXISTS(
    SELECT 1 FROM estate_website_page_versions selected WHERE selected.id=? AND selected.page_id=page.id
  )`).bind(organisationId, versionId).first<PageRow>();
  return row ? present(row) : null;
}

async function newsPageByReceiptVersion(env: Env, organisationId: string, versionId: string): Promise<ReturnType<typeof presentNews> | null> {
  const row = await env.DB.prepare(`${newsSelect} AND page.organisation_id=? AND EXISTS(
    SELECT 1 FROM estate_website_page_versions receipt_version
    WHERE receipt_version.id=? AND receipt_version.page_id=page.id AND receipt_version.organisation_id=page.organisation_id
  )`).bind(organisationId, versionId).first<NewsRow>();
  return row ? presentNews(row) : null;
}

async function newsPageById(env: Env, organisationId: string, pageId: string): Promise<ReturnType<typeof presentNews> | null> {
  const row = await env.DB.prepare(`${newsSelect} AND page.organisation_id=? AND page.id=?`)
    .bind(organisationId, pageId).first<NewsRow>();
  return row ? presentNews(row) : null;
}

function encodeCursor(value: unknown): string {
  return base64url(new TextEncoder().encode(JSON.stringify(value)));
}

function decodeCursor<T>(value: string, schema: z.ZodType<T>): T {
  if (value.length > 512 || !/^[A-Za-z0-9_-]+$/u.test(value)) throw new HTTPException(400, { message: 'The News cursor is invalid.' });
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(unbase64url(value));
    const parsed = schema.parse(JSON.parse(decoded) as unknown);
    if (encodeCursor(parsed) !== value) throw new Error('Non-canonical cursor');
    return parsed;
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    throw new HTTPException(400, { message: 'The News cursor is invalid.' });
  }
}

function queryLimit(url: URL, fallback: number, maximum: number): number {
  const allowed = new Set(['limit', 'cursor']);
  if ([...url.searchParams.keys()].some(key => !allowed.has(key))
    || url.searchParams.getAll('limit').length > 1 || url.searchParams.getAll('cursor').length > 1) {
    throw new HTTPException(400, { message: 'The News query is invalid.' });
  }
  const raw = url.searchParams.get('limit');
  if (raw === null) return fallback;
  if (!/^[1-9][0-9]*$/u.test(raw)) throw new HTTPException(400, { message: 'The News limit is invalid.' });
  const limit = Number(raw);
  if (!Number.isSafeInteger(limit) || limit > maximum) throw new HTTPException(400, { message: 'The News limit is invalid.' });
  return limit;
}

async function configuredSite(env: Env, principal: Principal, signal: AbortSignal): Promise<string> {
  if (!env.CRM || !principal.organisationId) throw new HTTPException(503, { message: 'Website publishing is temporarily unavailable.' });
  let response: Response;
  try {
    response = await env.CRM.fetch(new Request('https://crm.internal/crm/v1/operations/website.site.configuration.get', {
      method: 'POST', headers: {
        'content-type': 'application/json', 'x-crm-agency-id': principal.organisationId, 'x-crm-user-id': principal.userId,
      }, body: JSON.stringify({ input: {} }), signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), redirect: 'manual',
    }));
  } catch { throw new HTTPException(503, { message: 'Website publishing is temporarily unavailable.' }); }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new HTTPException(response.status === 403 ? 403 : 502, { message: 'Website publishing is unavailable for this agency.' });
  }
  let decoded: unknown;
  try { decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(await boundedBody(response, maximumPageBytes))); }
  catch { throw new HTTPException(502, { message: 'The CRM returned an invalid website configuration.' }); }
  const parsed = z.object({ result: z.looseObject({ siteId: identifier }) }).safeParse(decoded);
  if (!parsed.success) throw new HTTPException(502, { message: 'The CRM returned an invalid website configuration.' });
  return parsed.data.result.siteId;
}

async function requirePublishing(env: Env, principal: Principal, siteId: string, signal: AbortSignal): Promise<void> {
  await membership(env, principal, ['owner', 'admin']);
  if (await configuredSite(env, principal, signal) !== siteId) throw new HTTPException(403, { message: 'This website belongs to another agency.' });
}

export const websitePages = new Hono<AppBindings>();

const staffNewsCursor = z.object({ v: z.literal(1), slug: newsSlug }).strict();

websitePages.get('/news', async c => {
  const principal = c.get('principal');
  await membership(c.env, principal, ['owner', 'admin']);
  const siteId = await configuredSite(c.env, principal, c.req.raw.signal);
  const url = new URL(c.req.url);
  const limit = queryLimit(url, 50, 50);
  const cursorValue = url.searchParams.get('cursor');
  const cursor = cursorValue ? decodeCursor(cursorValue, staffNewsCursor) : undefined;
  const rows = await c.env.DB.prepare(`${newsSelect} AND page.organisation_id=? AND page.site_id=?
    AND (? IS NULL OR page.slug>?) ORDER BY page.slug LIMIT ?`)
    .bind(principal.organisationId, siteId, cursor?.slug ?? null, cursor?.slug ?? null, limit + 1).all<NewsRow>();
  const selected = rows.results.slice(0, limit);
  const last = selected.at(-1);
  return c.json({ organisationId: principal.organisationId, siteId, articles: selected.map(presentNews),
    nextCursor: rows.results.length > limit && last ? encodeCursor({ v: 1, slug: last.slug }) : null });
});

websitePages.post('/news/media', async c => {
  const principal = c.get('principal');
  const siteId = identifier.parse(c.req.header('x-website-site-id'));
  await requirePublishing(c.env, principal, siteId, c.req.raw.signal);
  const result = await uploadWebsiteMedia(c.req.raw, c.env, principal, siteId,
    () => requirePublishing(c.env, principal, siteId, c.req.raw.signal));
  if (!result.replayed) await audit(c.env, 'website.news.media.uploaded', 'success', principal, result.media.id);
  return c.json(result, result.replayed ? 200 : 201);
});

websitePages.put('/news/:slug/draft', async c => {
  const principal = c.get('principal');
  const slug = newsSlug.parse(c.req.param('slug'));
  const input = newsDraftInput.parse(await boundedJson(c.req.raw, maximumPageBytes));
  await requirePublishing(c.env, principal, input.siteId, c.req.raw.signal);
  if (input.content.heroImage) {
    await requireReadyWebsiteMedia(c.env, principal.organisationId!, input.content.heroImage.mediaId, false);
  }
  const receipt = await estateReceipt(c.req.raw, principal, `website-news-draft:${slug}`, input);
  if (!receipt) throw new HTTPException(428, { message: 'An idempotency key is required.' });
  const replay = await replayEstateReceipt(c.env, receipt, id => newsPageByReceiptVersion(c.env, principal.organisationId!, id));
  if (replay) return c.json({ article: replay, replayed: true });
  const current = await c.env.DB.prepare(`SELECT id,revision FROM estate_website_pages
    WHERE organisation_id=? AND site_id=? AND page_type='standard' AND slug=?`)
    .bind(principal.organisationId, input.siteId, slug).first<{ id: string; revision: number }>();
  if (current ? current.revision !== input.expectedRevision : input.expectedRevision !== null) {
    throw new HTTPException(409, { message: 'This News article changed. Reload it before saving another version.' });
  }
  const pageId = current?.id ?? crypto.randomUUID();
  const versionId = crypto.randomUUID();
  const createdAt = now();
  const version = current ? current.revision + 1 : 1;
  try {
    const statements = current ? [
      c.env.DB.prepare(`UPDATE estate_website_pages SET revision=revision+1,updated_by=?,updated_at=?
        WHERE id=? AND organisation_id=? AND site_id=? AND page_type='standard' AND revision=? RETURNING id`)
        .bind(principal.userId, createdAt, pageId, principal.organisationId, input.siteId, input.expectedRevision),
      c.env.DB.prepare(`INSERT INTO estate_website_page_versions(id,organisation_id,page_id,version,content_json,created_by,created_at)
        SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM estate_website_pages
          WHERE id=? AND organisation_id=? AND page_type='standard' AND revision=?) RETURNING id`)
        .bind(versionId, principal.organisationId, pageId, version, JSON.stringify(input.content), principal.userId, createdAt,
          pageId, principal.organisationId, version),
      receiptInsertForVersion(c.env, receipt, versionId),
    ] : [
      c.env.DB.prepare(`INSERT INTO estate_website_pages(id,organisation_id,site_id,page_type,slug,revision,created_by,created_at,updated_by,updated_at)
        VALUES(?,?,?,'standard',?,1,?,?,?,?) RETURNING id`).bind(pageId, principal.organisationId, input.siteId,
        slug, principal.userId, createdAt, principal.userId, createdAt),
      c.env.DB.prepare(`INSERT INTO estate_website_page_versions(id,organisation_id,page_id,version,content_json,created_by,created_at)
        VALUES(?,?,?,1,?,?,?) RETURNING id`).bind(versionId, principal.organisationId, pageId, JSON.stringify(input.content),
        principal.userId, createdAt),
      receiptInsertForVersion(c.env, receipt, versionId),
    ];
    const result = await c.env.DB.batch(statements);
    if (!result[0]?.meta.changes || !result[1]?.meta.changes) {
      throw new HTTPException(409, { message: 'This News article changed. Reload it before saving another version.' });
    }
  } catch (error) {
    const repeated = await replayEstateReceipt(c.env, receipt, id => newsPageByReceiptVersion(c.env, principal.organisationId!, id));
    if (repeated) return c.json({ article: repeated, replayed: true });
    if (error instanceof HTTPException) throw error;
    throw new HTTPException(409, { message: 'This News article could not be saved because its identity or revision changed.' });
  }
  const saved = await newsPageByReceiptVersion(c.env, principal.organisationId!, versionId);
  if (!saved) throw new HTTPException(500, { message: 'The saved News article version could not be read.' });
  await audit(c.env, 'website.news.version.created', 'success', principal, pageId);
  return c.json({ article: saved, replayed: false }, 201);
});

websitePages.post('/news/:pageId/unpublish', async c => {
  const principal = c.get('principal');
  const pageId = z.uuid().parse(c.req.param('pageId'));
  const input = unpublishInput.parse(await boundedJson(c.req.raw, 16 * 1024));
  await membership(c.env, principal, ['owner', 'admin']);
  const page = await c.env.DB.prepare(`SELECT site_id FROM estate_website_pages
    WHERE id=? AND organisation_id=? AND page_type='standard'`)
    .bind(pageId, principal.organisationId).first<{ site_id: string }>();
  if (!page) throw new HTTPException(404, { message: 'News article not found.' });
  await requirePublishing(c.env, principal, page.site_id, c.req.raw.signal);
  const receipt = await estateReceipt(c.req.raw, principal, `website-news-unpublish:${pageId}`, input);
  if (!receipt) throw new HTTPException(428, { message: 'An idempotency key is required.' });
  const saved = await writeEstateReceipt<{ id: string }>(c.env, receipt, pageId,
    c.env.DB.prepare(`UPDATE estate_website_pages SET published_version_id=NULL,published_revision=NULL,published_by=NULL,
      published_at=NULL,revision=revision+1,updated_by=?,updated_at=?
      WHERE id=? AND organisation_id=? AND page_type='standard' AND revision=? AND published_version_id IS NOT NULL RETURNING id`)
      .bind(principal.userId, now(), pageId, principal.organisationId, input.expectedRevision),
    id => c.env.DB.prepare(`SELECT id FROM estate_website_pages WHERE id=? AND organisation_id=? AND page_type='standard'`)
      .bind(id, principal.organisationId).first<{ id: string }>());
  if (!saved.row) throw new HTTPException(409, { message: 'This News article changed. Reload it before removing it from the website.' });
  const unpublished = await newsPageById(c.env, principal.organisationId!, pageId);
  if (!unpublished) throw new HTTPException(500, { message: 'The unpublished News article could not be read.' });
  if (!saved.replayed) await audit(c.env, 'website.news.unpublished', 'success', principal, pageId);
  return c.json({ article: unpublished, replayed: saved.replayed });
});

websitePages.get('/', async c => {
  const principal = c.get('principal');
  await membership(c.env, principal, ['owner', 'admin']);
  const siteId = await configuredSite(c.env, principal, c.req.raw.signal);
  const rows = await c.env.DB.prepare(`${pageSelect} WHERE page.organisation_id=? AND page.site_id=?
    AND page.page_type!='standard' ORDER BY page.slug`)
    .bind(principal.organisationId, siteId).all<PageRow>();
  return c.json({ organisationId: principal.organisationId, siteId, pages: rows.results.map(present) });
});

websitePages.put('/:slug/draft', async c => {
  const principal = c.get('principal');
  const pageSlug = publicSlug.parse(c.req.param('slug'));
  const input = draftInput.parse(await boundedJson(c.req.raw, maximumPageBytes));
  if (input.identity.slug !== pageSlug) throw new HTTPException(400, { message: 'The page identity does not match its route.' });
  await requirePublishing(c.env, principal, input.siteId, c.req.raw.signal);
  const receipt = await estateReceipt(c.req.raw, principal, `website-page-draft:${pageSlug}`, input);
  if (!receipt) throw new HTTPException(428, { message: 'An idempotency key is required.' });
  const replay = await replayEstateReceipt(c.env, receipt, id => pageByVersion(c.env, principal.organisationId!, id));
  if (replay) return c.json({ page: replay, replayed: true });
  const current = await c.env.DB.prepare('SELECT id,revision FROM estate_website_pages WHERE organisation_id=? AND slug=?')
    .bind(principal.organisationId, pageSlug).first<{ id: string; revision: number }>();
  if (current ? current.revision !== input.expectedRevision : input.expectedRevision !== null) {
    throw new HTTPException(409, { message: 'This page changed. Reload it before saving another version.' });
  }
  const pageId = current?.id ?? crypto.randomUUID();
  const versionId = crypto.randomUUID();
  const createdAt = now();
  const version = current ? current.revision + 1 : 1;
  try {
    const statements = current ? [
      c.env.DB.prepare(`UPDATE estate_website_pages SET page_type=?,site_id=?,revision=revision+1,updated_by=?,updated_at=?
        WHERE id=? AND organisation_id=? AND revision=? RETURNING id`).bind(input.identity.type, input.siteId, principal.userId,
        createdAt, pageId, principal.organisationId, input.expectedRevision),
      c.env.DB.prepare(`INSERT INTO estate_website_page_versions(id,organisation_id,page_id,version,content_json,created_by,created_at)
        SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM estate_website_pages WHERE id=? AND organisation_id=? AND revision=?) RETURNING id`)
        .bind(versionId, principal.organisationId, pageId, version, JSON.stringify(input.content), principal.userId, createdAt,
          pageId, principal.organisationId, version),
      receiptInsertForVersion(c.env, receipt, versionId),
    ] : [
      c.env.DB.prepare(`INSERT INTO estate_website_pages(id,organisation_id,site_id,page_type,slug,revision,created_by,created_at,updated_by,updated_at)
        VALUES(?,?,?,?,?,1,?,?,?,?) RETURNING id`).bind(pageId, principal.organisationId, input.siteId, input.identity.type,
        pageSlug, principal.userId, createdAt, principal.userId, createdAt),
      c.env.DB.prepare(`INSERT INTO estate_website_page_versions(id,organisation_id,page_id,version,content_json,created_by,created_at)
        VALUES(?,?,?,1,?,?,?) RETURNING id`).bind(versionId, principal.organisationId, pageId, JSON.stringify(input.content),
        principal.userId, createdAt),
      receiptInsertForVersion(c.env, receipt, versionId),
    ];
    const result = await c.env.DB.batch(statements);
    if (!result[0]?.meta.changes || !result[1]?.meta.changes) throw new HTTPException(409, { message: 'This page changed. Reload it before saving another version.' });
  } catch (error) {
    const repeated = await replayEstateReceipt(c.env, receipt, id => pageByVersion(c.env, principal.organisationId!, id));
    if (repeated) return c.json({ page: repeated, replayed: true });
    if (error instanceof HTTPException) throw error;
    throw new HTTPException(409, { message: 'This page could not be saved because its identity or revision changed.' });
  }
  const saved = await pageByVersion(c.env, principal.organisationId!, versionId);
  if (!saved) throw new HTTPException(500, { message: 'The saved page version could not be read.' });
  await audit(c.env, 'website.page.version.created', 'success', principal, pageId);
  return c.json({ page: saved, replayed: false }, 201);
});

websitePages.post('/:pageId/publish', async c => {
  const principal = c.get('principal');
  const pageId = z.uuid().parse(c.req.param('pageId'));
  const input = publishInput.parse(await boundedJson(c.req.raw, 16 * 1024));
  await membership(c.env, principal, ['owner', 'admin']);
  const page = await c.env.DB.prepare('SELECT site_id,page_type,slug FROM estate_website_pages WHERE id=? AND organisation_id=?')
    .bind(pageId, principal.organisationId).first<{ site_id: string; page_type: string; slug: string }>();
  if (!page) throw new HTTPException(404, { message: 'Website page not found.' });
  await requirePublishing(c.env, principal, page.site_id, c.req.raw.signal);
  const isNews = page.page_type === 'standard';
  if (isNews) {
    const candidate = await c.env.DB.prepare(`SELECT version.content_json FROM estate_website_page_versions version
      WHERE version.id=? AND version.page_id=? AND version.organisation_id=?`)
      .bind(input.versionId, pageId, principal.organisationId).first<{ content_json: string }>();
    if (candidate) {
      const candidateContent = decodeNewsContent(candidate.content_json);
      if (candidateContent.heroImage) {
        await requireReadyWebsiteMedia(c.env, principal.organisationId!, candidateContent.heroImage.mediaId, true);
      }
    }
  } else {
    const identity = decodePageIdentity(page.slug, page.page_type);
    const candidate = await c.env.DB.prepare(`SELECT version.content_json FROM estate_website_page_versions version
      WHERE version.id=? AND version.page_id=? AND version.organisation_id=?`)
      .bind(input.versionId, pageId, principal.organisationId).first<{ content_json: string }>();
    if (candidate) decodeContent(candidate.content_json, identity);
  }
  const receipt = await estateReceipt(c.req.raw, principal, `website-page-publish:${pageId}`, input);
  if (!receipt) throw new HTTPException(428, { message: 'An idempotency key is required.' });
  const publishedAt = now();
  const saved = await writeEstateReceipt<{ id: string }>(c.env, receipt, input.versionId,
    c.env.DB.prepare(`UPDATE estate_website_pages SET published_version_id=?,published_revision=revision+1,published_by=?,published_at=?,revision=revision+1,
      updated_by=?,updated_at=? WHERE id=? AND organisation_id=? AND revision=? AND EXISTS(
        SELECT 1 FROM estate_website_page_versions version WHERE version.id=? AND version.page_id=estate_website_pages.id
          AND version.organisation_id=estate_website_pages.organisation_id
      ) RETURNING id`).bind(input.versionId, principal.userId, publishedAt, principal.userId, publishedAt, pageId, principal.organisationId,
      input.expectedRevision, input.versionId),
    async id => c.env.DB.prepare('SELECT id FROM estate_website_page_versions WHERE id=? AND organisation_id=?')
      .bind(id, principal.organisationId).first<{ id: string }>());
  if (!saved.row) throw new HTTPException(409, { message: 'This page or version changed. Reload it before publishing.' });
  const published = isNews
    ? await newsPageByReceiptVersion(c.env, principal.organisationId!, input.versionId)
    : await pageByVersion(c.env, principal.organisationId!, input.versionId);
  if (!published) throw new HTTPException(500, { message: 'The published page could not be read.' });
  if (!saved.replayed) await audit(c.env, isNews ? 'website.news.published' : 'website.page.published', 'success', principal, pageId);
  return c.json(isNews ? { article: published, replayed: saved.replayed } : { page: published, replayed: saved.replayed });
});

export async function publicWebsitePage(request: Request, env: Env, pageSlug: string): Promise<Response> {
  const parsedSlug = publicSlug.safeParse(pageSlug);
  if (!parsedSlug.success || request.method !== 'GET' || new URL(request.url).search) {
    return Response.json({ error: 'Website page not found.' }, { status: 404, headers: { 'cache-control': 'no-store' } });
  }
  const validationUrl = new URL(request.url); validationUrl.pathname = websitePublicSitePath; validationUrl.search = '';
  const validated = await forwardWebsiteSite(new Request(validationUrl, {
    method: 'GET', headers: request.headers, signal: request.signal,
  }), env.SETUP_ONLY === 'true' ? undefined : env.CRM);
  if (!validated.ok) return validated;
  let decoded: unknown;
  try { decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(await boundedBody(validated, maximumPageBytes))); }
  catch { return Response.json({ error: 'Website site configuration returned an invalid response.' }, { status: 502, headers: { 'cache-control': 'no-store' } }); }
  const site = z.looseObject({ siteId: identifier }).safeParse(decoded);
  if (!site.success || site.data.siteId !== request.headers.get('x-crm-site-id')) {
    return Response.json({ error: 'Website site configuration returned an invalid response.' }, { status: 502, headers: { 'cache-control': 'no-store' } });
  }
  const row = await env.DB.prepare(`SELECT page.site_id,page.page_type,page.slug,page.published_revision,page.published_at,
    version.version,version.content_json FROM estate_website_pages page
    JOIN estate_website_page_versions version ON version.id=page.published_version_id
    WHERE page.site_id=? AND page.slug=? AND page.published_version_id IS NOT NULL LIMIT 1`)
    .bind(site.data.siteId, parsedSlug.data).first<Pick<PageRow, 'site_id' | 'page_type' | 'slug' | 'published_revision' | 'published_at' | 'version' | 'content_json'>>();
  if (!row || row.published_at === null || row.published_revision === null) {
    return Response.json({ error: 'Website page not found.' }, { status: 404, headers: { 'cache-control': 'no-store' } });
  }
  return Response.json({ siteId: row.site_id, page: {
    type: row.page_type, slug: row.slug, revision: row.published_revision, version: row.version, publishedAt: row.published_at,
    content: decodeContent(row.content_json, decodePageIdentity(row.slug, row.page_type)),
  } }, { headers: { 'cache-control': 'no-store' } });
}

interface PublishedNewsRow {
  site_id: string;
  slug: string;
  published_revision: number;
  published_at: number;
  version: number;
  content_json: string;
}

const publicNewsCursor = z.object({
  v: z.literal(1),
  sourcePublishedAt: z.number().int().positive(),
  slug: newsSlug,
}).strict();

async function validatedPublicSite(request: Request, env: Env): Promise<string | Response> {
  const validationUrl = new URL(request.url);
  validationUrl.pathname = websitePublicSitePath;
  validationUrl.search = '';
  const validated = await forwardWebsiteSite(new Request(validationUrl, {
    method: 'GET', headers: request.headers, signal: request.signal,
  }), env.SETUP_ONLY === 'true' ? undefined : env.CRM);
  if (!validated.ok) return validated;
  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })
      .decode(await boundedBody(validated, maximumPageBytes))) as unknown;
  } catch {
    return Response.json({ error: 'Website site configuration returned an invalid response.' },
      { status: 502, headers: { 'cache-control': 'no-store' } });
  }
  const site = z.looseObject({ siteId: identifier }).safeParse(decoded);
  if (!site.success || site.data.siteId !== request.headers.get('x-crm-site-id')) {
    return Response.json({ error: 'Website site configuration returned an invalid response.' },
      { status: 502, headers: { 'cache-control': 'no-store' } });
  }
  return site.data.siteId;
}

function publishedNews(row: PublishedNewsRow, detail: boolean) {
  const parsed = decodeNewsContent(row.content_json);
  return {
    slug: row.slug,
    revision: row.published_revision,
    version: row.version,
    publishedAt: row.published_at,
    sourcePublishedAt: parsed.sourcePublishedAt,
    title: parsed.title,
    summary: parsed.summary,
    ...(parsed.heroImage ? { heroImage: parsed.heroImage } : {}),
    ...(detail ? { blocks: parsed.blocks } : {}),
  };
}

export async function publicWebsiteNews(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') {
    return Response.json({ error: 'Website News route not found.' }, { status: 404, headers: { 'cache-control': 'no-store' } });
  }
  const url = new URL(request.url);
  const limit = queryLimit(url, 24, 24);
  const cursorValue = url.searchParams.get('cursor');
  const cursor = cursorValue ? decodeCursor(cursorValue, publicNewsCursor) : undefined;
  const validated = await validatedPublicSite(request, env);
  if (validated instanceof Response) return validated;
  const rows = await env.DB.prepare(`SELECT page.site_id,page.slug,page.published_revision,page.published_at,
    version.version,version.content_json FROM estate_website_pages page
    JOIN estate_website_page_versions version ON version.id=page.published_version_id
    WHERE page.site_id=? AND page.page_type='standard' AND page.published_version_id IS NOT NULL
      AND page.published_revision IS NOT NULL AND page.published_at IS NOT NULL
      AND (? IS NULL OR json_extract(version.content_json,'$.sourcePublishedAt')<?
        OR (json_extract(version.content_json,'$.sourcePublishedAt')=? AND page.slug>?))
    ORDER BY json_extract(version.content_json,'$.sourcePublishedAt') DESC,page.slug ASC LIMIT ?`)
    .bind(validated, cursor?.sourcePublishedAt ?? null, cursor?.sourcePublishedAt ?? null,
      cursor?.sourcePublishedAt ?? null, cursor?.slug ?? null, limit + 1).all<PublishedNewsRow>();
  const decoded = rows.results.map(row => ({ row, article: publishedNews(row, false) }));
  const selected = decoded.slice(0, limit);
  const last = selected.at(-1)?.article;
  return Response.json({ siteId: validated, articles: selected.map(item => item.article),
    nextCursor: decoded.length > limit && last ? encodeCursor({ v: 1, sourcePublishedAt: last.sourcePublishedAt, slug: last.slug }) : null },
  { headers: { 'cache-control': 'no-store' } });
}

export async function publicWebsiteNewsArticle(request: Request, env: Env, articleSlug: string): Promise<Response> {
  const parsedSlug = newsSlug.safeParse(articleSlug);
  if (!parsedSlug.success || request.method !== 'GET' || new URL(request.url).search) {
    return Response.json({ error: 'Website News article not found.' }, { status: 404, headers: { 'cache-control': 'no-store' } });
  }
  const validated = await validatedPublicSite(request, env);
  if (validated instanceof Response) return validated;
  const row = await env.DB.prepare(`SELECT page.site_id,page.slug,page.published_revision,page.published_at,
    version.version,version.content_json FROM estate_website_pages page
    JOIN estate_website_page_versions version ON version.id=page.published_version_id
    WHERE page.site_id=? AND page.page_type='standard' AND page.slug=? AND page.published_version_id IS NOT NULL
      AND page.published_revision IS NOT NULL AND page.published_at IS NOT NULL LIMIT 1`)
    .bind(validated, parsedSlug.data).first<PublishedNewsRow>();
  if (!row) {
    return Response.json({ error: 'Website News article not found.' }, { status: 404, headers: { 'cache-control': 'no-store' } });
  }
  return Response.json({ siteId: validated, article: publishedNews(row, true) }, { headers: { 'cache-control': 'no-store' } });
}

export async function publicWebsiteNewsMedia(
  request: Request,
  env: Env,
  articleSlug: string,
  mediaId: string,
): Promise<Response> {
  const parsedSlug = newsSlug.safeParse(articleSlug);
  const parsedMedia = z.uuid().safeParse(mediaId);
  if (!parsedSlug.success || !parsedMedia.success || !['GET', 'HEAD'].includes(request.method)
    || new URL(request.url).search) {
    return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
  }
  const validated = await validatedPublicSite(request, env);
  if (validated instanceof Response) return validated;
  const row = await env.DB.prepare(`SELECT page.organisation_id,version.content_json
    FROM estate_website_pages page JOIN estate_website_page_versions version ON version.id=page.published_version_id
    WHERE page.site_id=? AND page.page_type='standard' AND page.slug=?
      AND page.published_version_id IS NOT NULL AND page.published_revision IS NOT NULL
      AND page.published_at IS NOT NULL LIMIT 1`)
    .bind(validated, parsedSlug.data).first<{ organisation_id: string; content_json: string }>();
  if (!row || decodeNewsContent(row.content_json).heroImage?.mediaId !== parsedMedia.data) {
    return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
  }
  return publicWebsiteMediaResponse(request, env, row.organisation_id, parsedMedia.data);
}
