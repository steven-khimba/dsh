import type { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { crmPropertyGet } from './crm-property-store.js';
import { boundedBody, integerLimit, now, safeFilename } from './security.js';
import type { AppBindings, Env, Principal } from './types.js';

const ttl = 30 * 86400;
const maximumFiles = 25;
const maximumBytes = 100 * 1024 * 1024;
const kindSchema = z.enum(['photo', 'floor_plan', 'ber', 'particulars', 'other']);
const mediaTypes = new Set(['image/jpeg', 'image/png', 'application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']);

interface MaterialRow {
  id: string;
  filename: string;
  kind: z.infer<typeof kindSchema>;
  bytes: number;
  content_type: string;
  storage_key: string;
  digest: string;
  property_id: string | null;
  delete_requested_at: number | null;
}

function view(row: MaterialRow) {
  return { id: row.id, filename: row.filename, kind: row.kind, bytes: row.bytes, contentType: row.content_type,
    ...(row.property_id ? { downloadUrl: `/api/estate-agents/properties/${row.property_id}/assets/${row.id}` } : {}) };
}

export async function purgeEstateDraftMaterial(env: Env): Promise<void> {
  await env.DB.prepare(`
    DELETE FROM estate_draft_material WHERE created_at<=? OR delete_requested_at IS NOT NULL OR NOT EXISTS(
      SELECT 1 FROM memberships member JOIN organisations org ON org.id=member.organisation_id
      WHERE member.user_id=estate_draft_material.user_id AND member.organisation_id=estate_draft_material.organisation_id
        AND member.status='active' AND org.deleted_at IS NULL
    )
  `).bind(now() - ttl).run();
}

export function registerEstateDraftMaterial(
  app: Hono<AppBindings>, enabled: (env: Env, principal: Principal) => Promise<string>,
) {
  app.get('/draft-material/assets', async c => {
    const user = c.get('principal'), org = await enabled(c.env, user);
    const result = await c.env.DB.prepare(`
      SELECT * FROM estate_draft_material WHERE organisation_id=? AND user_id=? AND property_id IS NULL
        AND delete_requested_at IS NULL AND created_at>?
      ORDER BY created_at,id LIMIT ?
    `).bind(org, user.userId, now() - ttl, maximumFiles).all<MaterialRow>();
    return c.json({ assets: result.results.map(view) });
  });

  // The estate upload middleware has already checked the filename, declared type and signature.
  app.post('/draft-material/assets', async c => {
    const user = c.get('principal'), org = await enabled(c.env, user);
    const operationId = z.uuid().parse(c.req.header('x-idempotency-key'));
    const kind = kindSchema.parse(c.req.header('x-asset-kind'));
    const filename = safeFilename(decodeURIComponent(c.req.header('x-filename') ?? ''));
    const contentType = (c.req.header('content-type') ?? '').split(';')[0]!.toLowerCase();
    if (!mediaTypes.has(contentType) || (kind === 'photo' && !contentType.startsWith('image/'))) {
      throw new HTTPException(415, { message: 'Choose a JPEG or PNG photograph, PDF or Word document.' });
    }
    const bytes = await boundedBody(c.req.raw, Math.min(integerLimit(c.env.MAX_FILE_BYTES, 52428800, 52428800), 50 * 1024 * 1024));
    if (!bytes.length) throw new HTTPException(400, { message: 'The file is empty.' });
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
    const lookup = () => c.env.DB.prepare(
      'SELECT * FROM estate_draft_material WHERE organisation_id=? AND user_id=? AND operation_id=?'
    ).bind(org, user.userId, operationId).first<MaterialRow>();
    const replay = (prior: MaterialRow) => {
      if (prior.digest !== digest || prior.filename !== filename || prior.content_type !== contentType || prior.kind !== kind) {
        throw new HTTPException(409, { message: 'This retry belongs to a different file.' });
      }
      if (prior.delete_requested_at !== null) throw new HTTPException(409, { message: 'This draft file was removed.' });
      return c.json({ asset: view(prior) }, 201);
    };
    const prior = await lookup();
    if (prior) return replay(prior);

    const id = crypto.randomUUID(), key = `estate/private-material/${org}/${id}`, createdAt = now();
    await c.env.FILES.put(key, bytes, { httpMetadata: { contentType } });
    let row: MaterialRow | null;
    try {
      row = await c.env.DB.prepare(`
        INSERT INTO estate_draft_material(id,organisation_id,user_id,operation_id,kind,filename,content_type,storage_key,bytes,digest,created_at)
        SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(
          SELECT 1 FROM memberships m JOIN organisations o ON o.id=m.organisation_id
          JOIN estate_settings e ON e.organisation_id=m.organisation_id
          WHERE m.organisation_id=? AND m.user_id=? AND m.status='active' AND o.deleted_at IS NULL AND e.enabled=1
        ) AND (
          SELECT COUNT(*)<? AND COALESCE(SUM(bytes),0)+?<=? FROM estate_draft_material
          WHERE organisation_id=? AND user_id=? AND property_id IS NULL AND delete_requested_at IS NULL
        ) RETURNING *
      `).bind(id, org, user.userId, operationId, kind, filename, contentType, key, bytes.length, digest, createdAt,
        org, user.userId, maximumFiles, bytes.length, maximumBytes, org, user.userId).first<MaterialRow>();
    } catch (error) {
      const winner = await lookup();
      if (winner?.id !== id) await cleanUnlinkedMaterial(c.env, org, key, bytes.length);
      if (winner) return replay(winner);
      throw error;
    }
    if (!row) {
      await cleanUnlinkedMaterial(c.env, org, key, bytes.length);
      throw new HTTPException(409, { message: 'Draft storage is full or access changed. Remove unused files and try again.' });
    }
    return c.json({ asset: view(row) }, 201);
  });

  app.delete('/draft-material/assets/:id', async c => {
    const user = c.get('principal'), org = await enabled(c.env, user);
    await c.env.DB.prepare(`
      DELETE FROM estate_draft_material WHERE id=? AND organisation_id=? AND user_id=? AND property_id IS NULL
    `).bind(c.req.param('id'), org, user.userId).run();
    return c.json({ ok: true });
  });

  app.post('/properties/:id/draft-material', async c => {
    const user = c.get('principal'), org = await enabled(c.env, user);
    const propertyId = c.req.param('id');
    const property = await crmPropertyGet(c.env, { organisationId: org, userId: user.userId }, propertyId);
    if (property.status === 'archived') throw new HTTPException(404, { message: 'Property not found.' });
    const { assetIds } = z.object({ assetIds: z.array(z.uuid()).min(1).max(maximumFiles)
      .refine(ids => new Set(ids).size === ids.length) }).strict().parse(await c.req.json());
    const ids = JSON.stringify(assetIds), timestamp = now();
    await c.env.DB.batch([
      c.env.DB.prepare(`
        INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at)
        SELECT id,organisation_id,?,kind,filename,content_type,storage_key,bytes,digest,user_id,?
        FROM estate_draft_material d WHERE d.organisation_id=? AND d.user_id=? AND d.property_id IS NULL
          AND d.id IN (SELECT value FROM json_each(?))
          AND EXISTS (
            SELECT 1 FROM memberships m JOIN estate_settings e ON e.organisation_id=m.organisation_id
            JOIN organisations o ON o.id=m.organisation_id
            WHERE m.organisation_id=d.organisation_id AND m.user_id=d.user_id AND m.status='active'
              AND e.enabled=1 AND o.deleted_at IS NULL
          ) AND (
            SELECT COUNT(*) FROM estate_draft_material candidate
            WHERE candidate.organisation_id=d.organisation_id AND candidate.user_id=d.user_id
              AND candidate.id IN (SELECT value FROM json_each(?))
              AND (candidate.property_id=? OR (candidate.property_id IS NULL
                AND candidate.delete_requested_at IS NULL AND candidate.created_at>?))
          )=?
      `).bind(propertyId, timestamp, org, user.userId, ids, ids, propertyId, timestamp - ttl, assetIds.length),
      c.env.DB.prepare(`
        UPDATE estate_draft_material SET property_id=?
        WHERE organisation_id=? AND user_id=? AND property_id IS NULL AND id IN (SELECT value FROM json_each(?))
          AND EXISTS(SELECT 1 FROM estate_assets a WHERE a.id=estate_draft_material.id AND a.property_id=?
            AND a.organisation_id=estate_draft_material.organisation_id AND a.storage_key=estate_draft_material.storage_key)
      `).bind(propertyId, org, user.userId, ids, propertyId),
    ]);
    const result = await c.env.DB.prepare(`
      SELECT d.* FROM estate_draft_material d JOIN estate_assets a ON a.id=d.id
      WHERE d.organisation_id=? AND d.user_id=? AND d.property_id=? AND d.id IN (SELECT value FROM json_each(?))
        AND a.deleted_at IS NULL AND a.delete_requested_at IS NULL
    `).bind(org, user.userId, propertyId, ids).all<MaterialRow>();
    if (result.results.length !== assetIds.length) throw new HTTPException(409, { message: 'Some private files are unavailable for this property.' });
    return c.json({ assets: result.results.map(view) });
  });
}

async function cleanUnlinkedMaterial(env: Env, org: string, key: string, bytes: number) {
  try { await env.FILES.delete(key); }
  catch {
    await env.DB.prepare('INSERT OR IGNORE INTO estate_storage_deletions(storage_key,organisation_id,bytes,created_at) VALUES(?,?,?,?)')
      .bind(key, org, bytes, now()).run();
  }
}
