import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { audit, membership } from './db.js';
import { estateReceipt, replayEstateReceipt, writeEstateReceipt, type Receipt } from './estate-receipts.js';
import { forwardWebsiteSite, websitePublicSitePath } from './crm-website-intake.js';
import { boundedBody, boundedJson, now } from './security.js';
import type { AppBindings, Env, Principal } from './types.js';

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
const section = z.object({
  id: z.string().min(1).max(60).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
  heading: editorialText(160),
  body: z.array(editorialText(2_000)).min(1).max(20),
}).strict();
const content = z.object({
  title: editorialText(160),
  description: editorialText(320).optional(),
  sections: z.array(section).min(1).max(20),
}).strict().superRefine((value, context) => {
  const ids = new Set<string>();
  for (const [index, item] of value.sections.entries()) {
    if (ids.has(item.id)) context.addIssue({ code: 'custom', path: ['sections', index, 'id'], message: 'Section IDs must be unique.' });
    ids.add(item.id);
  }
});
const draftInput = z.object({
  siteId: identifier,
  identity: pageIdentity,
  expectedRevision: z.number().int().positive().nullable(),
  content,
}).strict();
const publishInput = z.object({
  expectedRevision: z.number().int().positive(),
  versionId: z.uuid(),
  confirmed: z.literal(true),
}).strict();
const maximumPageBytes = 64 * 1024;

type WebsiteContent = z.infer<typeof content>;
interface PageRow {
  id: string; organisation_id: string; site_id: string; page_type: z.infer<typeof pageIdentity>['type']; slug: z.infer<typeof publicSlug>;
  revision: number; published_version_id: string | null; published_revision: number | null; published_at: number | null;
  version_id: string; version: number; content_json: string; created_at: number;
}

function decodeContent(value: string): WebsiteContent {
  let decoded: unknown;
  try { decoded = JSON.parse(value); }
  catch { throw new HTTPException(500, { message: 'A website page version is invalid.' }); }
  const parsed = content.safeParse(decoded);
  if (!parsed.success) throw new HTTPException(500, { message: 'A website page version is invalid.' });
  return parsed.data;
}

function present(row: PageRow) {
  return {
    id: row.id, siteId: row.site_id, type: row.page_type, slug: row.slug, revision: row.revision,
    publishedVersionId: row.published_version_id, publishedAt: row.published_at,
    latestVersion: { id: row.version_id, version: row.version, content: decodeContent(row.content_json), createdAt: row.created_at },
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

async function pageByVersion(env: Env, organisationId: string, versionId: string): Promise<ReturnType<typeof present> | null> {
  const row = await env.DB.prepare(`${pageSelect} WHERE page.organisation_id=? AND EXISTS(
    SELECT 1 FROM estate_website_page_versions selected WHERE selected.id=? AND selected.page_id=page.id
  )`).bind(organisationId, versionId).first<PageRow>();
  return row ? present(row) : null;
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

websitePages.get('/', async c => {
  const principal = c.get('principal');
  await membership(c.env, principal, ['owner', 'admin']);
  const siteId = await configuredSite(c.env, principal, c.req.raw.signal);
  const rows = await c.env.DB.prepare(`${pageSelect} WHERE page.organisation_id=? AND page.site_id=? ORDER BY page.slug`)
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
  const page = await c.env.DB.prepare('SELECT site_id FROM estate_website_pages WHERE id=? AND organisation_id=?')
    .bind(pageId, principal.organisationId).first<{ site_id: string }>();
  if (!page) throw new HTTPException(404, { message: 'Website page not found.' });
  await requirePublishing(c.env, principal, page.site_id, c.req.raw.signal);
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
  const published = await pageByVersion(c.env, principal.organisationId!, input.versionId);
  if (!published) throw new HTTPException(500, { message: 'The published page could not be read.' });
  await audit(c.env, 'website.page.published', 'success', principal, pageId);
  return c.json({ page: published, replayed: saved.replayed });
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
    content: decodeContent(row.content_json),
  } }, { headers: { 'cache-control': 'no-store' } });
}
