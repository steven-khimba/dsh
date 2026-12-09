import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { crmPropertyGet } from './crm-property-store.js';
import { privateWorkspace } from './db.js';
import { boundedBody, now, decodeJsonBytes } from './security.js';
import type { AppBindings, Env, Principal } from './types.js';

type DraftIdentity = Pick<Principal, 'userId' | 'organisationId'>;
const ttlSeconds = 30 * 86400;
const idSchema = z.string().regex(/^[a-zA-Z0-9_.:-]{1,200}$/u);
const kindSchema = z.enum([
  'property-create', 'property-details', 'property-facts', 'property-assistant',
  'marketing', 'brand', 'transcript', 'schedule', 'chat',
]);
const propertyDraftKinds = new Set<z.infer<typeof kindSchema>>([
  'property-details', 'property-facts', 'property-assistant', 'marketing', 'transcript',
]);
const baseRevisionSchema = z.union([z.string().max(200), z.number().int().nonnegative(), z.null()]);
const privateRevisionSchema = z.uuid().nullable();
const draftDataSchema = z.record(z.string().max(200), z.unknown()).superRefine((data, context) => {
  const pending = Object.values(data).map(value => ({ value, depth: 1 }));
  let nodes = 0;
  while (pending.length) {
    const current = pending.pop()!;
    nodes += 1;
    if (nodes > 10_000 || current.depth > 100) {
      context.addIssue({ code: 'custom', message: 'Draft data is too deeply nested or complex' });
      return;
    }
    if (current.value === null || ['string', 'boolean'].includes(typeof current.value)
      || typeof current.value === 'number' && Number.isFinite(current.value)) continue;
    if (Array.isArray(current.value)) {
      for (const value of current.value) pending.push({ value, depth: current.depth + 1 });
      continue;
    }
    if (typeof current.value === 'object') {
      for (const value of Object.values(current.value as Record<string, unknown>)) {
        pending.push({ value, depth: current.depth + 1 });
      }
      continue;
    }
    context.addIssue({ code: 'custom', message: 'Draft data must contain JSON values' });
    return;
  }
});
const draftInput = z.object({
  kind: kindSchema,
  resourceId: idSchema.nullish(),
  baseRevision: baseRevisionSchema,
  revision: privateRevisionSchema,
  writeId: z.uuid(),
  data: draftDataSchema,
}).strict();
export type PrivateDraftInput = z.infer<typeof draftInput>;

type DraftRow = {
  id: string;
  kind: z.infer<typeof kindSchema>;
  resource_id: string | null;
  base_revision: string;
  revision: string;
  data_json: string;
  updated_at: number;
};

const privateHeaders = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: privateHeaders });

export function deletedChatDraftResponse(): Response {
  return json({ code: 'conversation_deleted', error: 'This conversation was deleted.' }, 410);
}

// D1 statements enforce current membership and local brand access. Property drafts
// are additionally authorised against the canonical CRM record before they are
// returned or written; CRM failures fail closed rather than consulting a local copy.
const accessible = `EXISTS (
  SELECT 1 FROM memberships m JOIN organisations o ON o.id=m.organisation_id
  WHERE m.organisation_id=d.organisation_id AND m.user_id=d.user_id AND m.status='active' AND o.deleted_at IS NULL
  AND (
    d.kind IN ('chat','schedule') OR (
      EXISTS (SELECT 1 FROM estate_settings e WHERE e.organisation_id=d.organisation_id AND e.enabled=1)
      AND (
        (d.kind='property-create' AND d.resource_id IS NULL) OR
        (d.kind='brand' AND m.role IN ('owner','admin') AND EXISTS (
          SELECT 1 FROM estate_brand_versions b WHERE b.id=d.resource_id AND b.organisation_id=d.organisation_id
        )) OR
        (d.kind IN ('property-details','property-facts','property-assistant','marketing','transcript') AND d.resource_id IS NOT NULL)
      )
    )
  )
)`;

const metadata = (row: Omit<DraftRow, 'data_json'>) => ({
  id: row.id, kind: row.kind, resourceId: row.resource_id,
  baseRevision: baseRevisionSchema.parse(JSON.parse(row.base_revision)), revision: row.revision, updatedAt: row.updated_at,
});
const draftView = (row: DraftRow) => ({ ...metadata(row), data: draftInput.shape.data.parse(JSON.parse(row.data_json)) });

async function deletedDraftResources(env: Env, identity: DraftIdentity, rows: readonly Pick<DraftRow, 'kind' | 'resource_id'>[]): Promise<Set<string>> {
  const ids = [...new Set(rows.flatMap(row => row.kind === 'chat' && row.resource_id ? [row.resource_id] : []))];
  if (!ids.length) return new Set();
  const workspace = await env.DB.prepare('SELECT id FROM workspaces WHERE organisation_id=? AND user_id=? AND deleted_at IS NULL')
    .bind(identity.organisationId, identity.userId).first<{ id: string }>();
  return new Set(workspace ? await env.WORKSPACES.getByName(workspace.id).deletedChatDraftResources(ids) : []);
}

export async function listPrivateDrafts(env: Env, identity: DraftIdentity, limit = 100) {
  // Fetch a candidate pool at least as large as the requested visible limit:
  // property-availability filtering below can drop rows, so the pool must be
  // larger than `limit` for small limits, and must grow with larger ones.
  const candidateLimit = Math.min(500, Math.max(limit, 100));
  const result = await env.DB.prepare(`SELECT id,kind,resource_id,base_revision,revision,updated_at FROM office_drafts d
    WHERE organisation_id=? AND user_id=? AND updated_at>? AND ${accessible}
      AND (d.kind<>'chat' OR COALESCE(length(trim(json_extract(d.data_json,'$.text'))),0)>0)
    ORDER BY updated_at DESC,id LIMIT ?`)
    .bind(identity.organisationId, identity.userId, now() - ttlSeconds, candidateLimit).all<Omit<DraftRow, 'data_json'>>();
  const deleted = await deletedDraftResources(env, identity, result.results);
  let propertyDraftsUnavailable = false;
  const visible: Omit<DraftRow, 'data_json'>[] = [];
  const checks = new Map<string, Promise<boolean>>();
  for (let offset = 0; offset < result.results.length && visible.length < limit; offset += 8) {
    const batch = await Promise.all(result.results.slice(offset, offset + 8).map(async row => {
      if (row.kind === 'chat' && row.resource_id && deleted.has(row.resource_id)) return undefined;
      if (!propertyDraftKinds.has(row.kind) || !row.resource_id) return row;
      if (propertyDraftsUnavailable) return undefined;
      let check = checks.get(row.resource_id);
      if (!check) { check = propertyAvailable(env, identity, row.resource_id); checks.set(row.resource_id, check); }
      try { return await check ? row : undefined; }
      catch (error) {
        if (!(error instanceof HTTPException)) throw error;
        propertyDraftsUnavailable = true;
        return undefined;
      }
    }));
    visible.push(...batch.filter(row => row !== undefined));
  }
  return { drafts: visible.slice(0, limit).map(metadata),
    ...(propertyDraftsUnavailable ? { propertyDraftsUnavailable: true } : {}) };
}

export async function purgeExpiredDrafts(env: Env): Promise<void> {
  await env.DB.prepare('DELETE FROM office_drafts WHERE updated_at<=?').bind(now() - ttlSeconds).run();
}

export async function deletePrivateResourceDrafts(env: Env, identity: DraftIdentity, kind: 'chat' | 'schedule', resourceId: string): Promise<void> {
  await env.DB.prepare('DELETE FROM office_drafts WHERE organisation_id=? AND user_id=? AND kind=? AND resource_id=?')
    .bind(identity.organisationId, identity.userId, kind, resourceId).run();
}

async function getDraft(env: Env, identity: DraftIdentity, id: string) {
  const row = await env.DB.prepare(`SELECT * FROM office_drafts d WHERE organisation_id=? AND user_id=? AND id=? AND updated_at>? AND ${accessible}`)
    .bind(identity.organisationId, identity.userId, id, now() - ttlSeconds).first<DraftRow>();
  if (!row || !propertyDraftKinds.has(row.kind) || !row.resource_id) return row;
  return await propertyAvailable(env, identity, row.resource_id) ? row : null;
}

async function visibleDraft(env: Env, identity: DraftIdentity, id: string) {
  const row = await getDraft(env, identity, id);
  if (!row?.resource_id) return row;
  return (await deletedDraftResources(env, identity, [row])).has(row.resource_id) ? null : row;
}

async function propertyAvailable(env: Env, identity: DraftIdentity, propertyId: string): Promise<boolean> {
  if (!identity.organisationId) return false;
  try {
    const property = await crmPropertyGet(env, { organisationId: identity.organisationId, userId: identity.userId }, propertyId);
    return property.status !== 'archived';
  } catch (error) {
    if (error instanceof HTTPException && [403, 404].includes(error.status)) return false;
    throw error;
  }
}

async function inputBody(request: Request): Promise<unknown> {
  const bytes = await boundedBody(request, 96 * 1024);
  try { return decodeJsonBytes(bytes); }
  catch { throw new HTTPException(400, { message: 'Invalid draft data' }); }
}

async function handle(request: Request, env: Env, identity: DraftIdentity, id?: string): Promise<Response> {
  if (!identity.organisationId) return json({ error: { code: 'conflict', message: 'Choose an organisation first' } }, 409);
  const active = await env.DB.prepare(`SELECT 1 FROM memberships m JOIN organisations o ON o.id=m.organisation_id
    WHERE m.organisation_id=? AND m.user_id=? AND m.status='active' AND o.deleted_at IS NULL`)
    .bind(identity.organisationId, identity.userId).first();
  if (!active) return json({ error: { code: 'forbidden', message: 'Organisation access is not permitted' } }, 403);
  if (!id) {
    if (request.method !== 'GET') return json({ error: { code: 'method_not_allowed', message: 'Invalid draft operation' } }, 405);
    return json(await listPrivateDrafts(env, identity));
  }
  const draftId = idSchema.parse(id);
  const key = [identity.organisationId, identity.userId, draftId];
  if (request.method === 'GET') {
    const row = await getDraft(env, identity, draftId);
    const chat = row ?? (draftId.startsWith('chat:') ? { kind: 'chat' as const, resource_id: draftId.slice(5) } : null);
    if (chat?.resource_id && (await deletedDraftResources(env, identity, [chat])).has(chat.resource_id)) {
      return deletedChatDraftResponse();
    }
    return row ? json({ draft: draftView(row) }) : json({ error: { code: 'not_found', message: 'Private draft not found' } }, 404);
  }
  if (request.method === 'DELETE') {
    const revision = z.uuid().parse(request.headers.get('if-match')?.replace(/^"(.*)"$/u, '$1'));
    const row = await env.DB.prepare(`DELETE FROM office_drafts AS d WHERE organisation_id=? AND user_id=? AND id=? AND revision=? AND ${accessible} RETURNING id`)
      .bind(...key, revision).first();
    if (row) return new Response(null, { status: 204, headers: privateHeaders });
    const current = await visibleDraft(env, identity, draftId);
    return current ? json({ code: 'draft_conflict', error: 'The private draft changed on another device.', current: draftView(current) }, 409)
      : new Response(null, { status: 204, headers: privateHeaders });
  }
  if (request.method !== 'PUT') return json({ error: { code: 'method_not_allowed', message: 'Invalid draft operation' } }, 405);
  const input = draftInput.parse(await inputBody(request));
  if (input.kind === 'chat' && input.resourceId) {
    const workspace = await privateWorkspace(env, identity);
    return env.WORKSPACES.getByName(workspace.id).saveChatDraft(workspace.id, draftId, input);
  }
  return savePrivateDraft(env, identity, draftId, input);
}

export async function savePrivateDraft(env: Env, identity: DraftIdentity, draftId: string, input: PrivateDraftInput): Promise<Response> {
  const key = [identity.organisationId, identity.userId, draftId];
  const data = JSON.stringify(input.data);
  const base = JSON.stringify(input.baseRevision);
  const resource = input.resourceId ?? null;
  if (propertyDraftKinds.has(input.kind) && (!resource || !await propertyAvailable(env, identity, resource))) {
    return json({ error: { code: 'not_found', message: 'Property not found' } }, 404);
  }
  const time = now();
  const prior = await getDraft(env, identity, draftId);
  const replay = (row: DraftRow) => row.revision === input.writeId && row.data_json === data
    && row.base_revision === base && row.kind === input.kind && row.resource_id === resource;
  if (prior && replay(prior)) return json({ draft: draftView(prior) });

  const row = input.revision === null
    ? await env.DB.prepare(`INSERT INTO office_drafts(organisation_id,user_id,id,kind,resource_id,base_revision,revision,data_json,updated_at)
      SELECT d.* FROM (SELECT ? AS organisation_id,? AS user_id,? AS id,? AS kind,? AS resource_id,? AS base_revision,? AS revision,? AS data_json,? AS updated_at) d
      WHERE ${accessible} AND ((SELECT COUNT(*) FROM office_drafts WHERE organisation_id=d.organisation_id AND user_id=d.user_id AND updated_at>?) < 100
        OR EXISTS (SELECT 1 FROM office_drafts WHERE organisation_id=d.organisation_id AND user_id=d.user_id AND id=d.id))
      ON CONFLICT(organisation_id,user_id,id) DO UPDATE SET
        kind=excluded.kind,resource_id=excluded.resource_id,base_revision=excluded.base_revision,revision=excluded.revision,
        data_json=excluded.data_json,updated_at=excluded.updated_at
      WHERE office_drafts.updated_at<=? RETURNING *`)
      .bind(...key, input.kind, resource, base, input.writeId, data, time, time - ttlSeconds, time - ttlSeconds).first<DraftRow>()
    : await env.DB.prepare(`UPDATE office_drafts AS d SET base_revision=?, revision=?, data_json=?, updated_at=?
      WHERE organisation_id=? AND user_id=? AND id=? AND kind=? AND resource_id IS ? AND revision=? AND revision<>? AND updated_at>? AND ${accessible} RETURNING *`)
      .bind(base, input.writeId, data, time, ...key, input.kind, resource, input.revision, input.writeId, time - ttlSeconds).first<DraftRow>();
  if (row) return json({ draft: draftView(row) });
  const current = await getDraft(env, identity, draftId);
  if (current && replay(current)) return json({ draft: draftView(current) });
  return current || input.revision !== null
    ? json({ code: 'draft_conflict', error: 'The private draft changed on another device.', current: current ? draftView(current) : null }, 409)
    : json({ error: { code: 'unprocessable', message: 'This private draft could not be saved. Check your access and available draft space.' } }, 422);
}

export const drafts = new Hono<AppBindings>();
drafts.get('/', c => handle(c.req.raw, c.env, c.get('principal')));
drafts.on(['GET', 'PUT', 'DELETE'], '/:id', c => handle(c.req.raw, c.env, c.get('principal'), c.req.param('id')));

/** Called only after the workspace gateway validates the browser grant and origin. */
export async function workspaceDraftRequest(request: Request, env: Env, identity: DraftIdentity): Promise<Response> {
  const expected = request.headers.get('x-office-organisation');
  if (expected !== null && expected !== identity.organisationId) return json({ code: 'organisation_changed', error: 'Your organisation changed.' }, 409);
  if (request.method !== 'GET' && !expected) return json({ error: { code: 'precondition_required', message: 'Refresh before editing private drafts.' } }, 428);
  const path = new URL(request.url).pathname;
  try {
    const id = path === '/office-drafts' ? undefined : decodeURIComponent(path.slice('/office-drafts/'.length));
    return await handle(request, env, identity, id);
  } catch (error) {
    if (error instanceof HTTPException) return json({ error: error.message }, error.status);
    if (error instanceof z.ZodError || error instanceof URIError) return json({ error: { code: 'invalid_request', message: 'Invalid draft data' } }, 400);
    console.error(JSON.stringify({ event: 'workspace_draft_failed', category: error instanceof Error ? error.name : 'Unknown' }));
    return json({ error: { code: 'request_failed', message: 'Private draft could not be loaded. Try again.' } }, 500);
  }
}
