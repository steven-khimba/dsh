import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { boundedBody, integerLimit, now, sha256Hex } from './security.js';
import type { Env, Principal } from './types.js';

const maximumImageBytes = 2 * 1024 * 1024;
const maximumDimension = 3_840;
const reservationSeconds = 24 * 60 * 60;
const unattachedGraceSeconds = 7 * 24 * 60 * 60;
const deletedRetentionSeconds = 30 * 24 * 60 * 60;
const leaseSeconds = 5 * 60;
const maintenanceBatch = 25;
const mediaTypes = z.enum(['image/jpeg', 'image/png', 'image/webp']);
const operationId = z.uuid();

export const websiteNewsHero = z.object({
  mediaId: z.uuid(),
  alt: z.string().trim().min(1).max(300),
}).strict();

interface WebsiteMediaRow {
  id: string;
  organisation_id: string;
  kind: 'news_hero';
  storage_key: string;
  digest: string;
  content_type: z.infer<typeof mediaTypes>;
  bytes: number;
  width: number;
  height: number;
  state: 'pending' | 'ready' | 'delete_pending' | 'deleted';
  upload_operation_id: string;
  upload_fingerprint: string;
  reservation_expires_at: number;
  created_by: string;
  created_at: number;
  verified_at: number | null;
  last_error_code: string | null;
  lease_token: string | null;
  lease_expires_at: number | null;
  delete_requested_at: number | null;
  deleted_at: number | null;
}

function view(row: WebsiteMediaRow) {
  return {
    id: row.id,
    kind: row.kind,
    contentType: row.content_type,
    bytes: row.bytes,
    width: row.width,
    height: row.height,
    state: row.state,
    createdAt: row.created_at,
  };
}

function configuredQuota(env: Env): number {
  if (!env.WEBSITE_MEDIA_MAX_STORAGE_BYTES) {
    throw new HTTPException(503, { message: 'Website image storage is not configured.' });
  }
  try {
    return integerLimit(env.WEBSITE_MEDIA_MAX_STORAGE_BYTES, 0, 1024 * 1024 * 1024 * 1024);
  } catch {
    throw new HTTPException(503, { message: 'Website image storage is not configured.' });
  }
}

function signatureMatches(contentType: z.infer<typeof mediaTypes>, bytes: Uint8Array): boolean {
  if (contentType === 'image/jpeg') return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (contentType === 'image/png') {
    const expected = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    return expected.every((value, index) => bytes[index] === value);
  }
  return new TextDecoder().decode(bytes.subarray(0, 4)) === 'RIFF'
    && new TextDecoder().decode(bytes.subarray(8, 12)) === 'WEBP';
}

function hasExactContainerLength(contentType: z.infer<typeof mediaTypes>, bytes: Uint8Array): boolean {
  if (contentType === 'image/jpeg') return bytes.length >= 4
    && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9;
  if (contentType === 'image/png') return bytes.length >= 20
    && bytes[bytes.length - 12] === 0 && bytes[bytes.length - 11] === 0
    && bytes[bytes.length - 10] === 0 && bytes[bytes.length - 9] === 0
    && new TextDecoder().decode(bytes.subarray(bytes.length - 8, bytes.length - 4)) === 'IEND';
  if (bytes.length < 12) return false;
  const declared = new DataView(bytes.buffer, bytes.byteOffset + 4, 4).getUint32(0, true);
  return declared + 8 === bytes.length;
}

function objectMatches(object: R2Object | null, row: WebsiteMediaRow): boolean {
  return object !== null
    && object.size === row.bytes
    && object.httpMetadata?.contentType === row.content_type
    && object.customMetadata?.['mediaId'] === row.id
    && object.customMetadata?.['organisationId'] === row.organisation_id
    && object.customMetadata?.['sha256'] === row.digest;
}

async function loadOperation(env: Env, principal: Principal, key: string): Promise<WebsiteMediaRow | null> {
  return env.DB.prepare(`SELECT * FROM estate_website_media
    WHERE organisation_id=? AND created_by=? AND upload_operation_id=?`)
    .bind(principal.organisationId, principal.userId, key).first<WebsiteMediaRow>();
}

async function loadReady(env: Env, organisationId: string, mediaId: string): Promise<WebsiteMediaRow | null> {
  return env.DB.prepare(`SELECT * FROM estate_website_media
    WHERE id=? AND organisation_id=? AND kind='news_hero' AND state='ready'`)
    .bind(mediaId, organisationId).first<WebsiteMediaRow>();
}

async function verifyReadyObject(env: Env, row: WebsiteMediaRow): Promise<boolean> {
  try { return objectMatches(await env.FILES.head(row.storage_key), row); }
  catch { return false; }
}

export async function requireReadyWebsiteMedia(
  env: Env,
  organisationId: string,
  mediaId: string,
  verifyObject: boolean,
): Promise<WebsiteMediaRow> {
  const row = await loadReady(env, organisationId, z.uuid().parse(mediaId));
  if (!row || verifyObject && !await verifyReadyObject(env, row)) {
    throw new HTTPException(409, { message: 'The selected News image is unavailable.' });
  }
  return row;
}

export async function uploadWebsiteMedia(
  request: Request,
  env: Env,
  principal: Principal,
  siteId: string,
  reauthorise: () => Promise<void>,
): Promise<{ media: ReturnType<typeof view>; replayed: boolean }> {
  const images = env.ESTATE_IMAGES;
  if (!images) throw new HTTPException(503, { message: 'Website image uploads are temporarily unavailable.' });
  const quota = configuredQuota(env);
  const key = operationId.parse(request.headers.get('x-idempotency-key'));
  const contentType = mediaTypes.safeParse((request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase());
  if (!contentType.success) throw new HTTPException(415, { message: 'Choose a valid JPEG, PNG or WebP image.' });
  const source = await boundedBody(request, maximumImageBytes);
  if (!source.length || !signatureMatches(contentType.data, source)
    || !hasExactContainerLength(contentType.data, source)) {
    throw new HTTPException(415, { message: 'Choose a valid JPEG, PNG or WebP image.' });
  }

  let imageInfo: ImageInfoResponse;
  try { imageInfo = await images.info(new Blob([source]).stream() as ReadableStream<Uint8Array>); }
  catch { throw new HTTPException(422, { message: 'This image could not be decoded.' }); }
  if (!('width' in imageInfo) || imageInfo.format !== contentType.data || imageInfo.fileSize !== source.length
    || imageInfo.width < 1 || imageInfo.height < 1
    || imageInfo.width > maximumDimension || imageInfo.height > maximumDimension) {
    throw new HTTPException(422, { message: `Use an image no larger than ${String(maximumDimension)} × ${String(maximumDimension)} pixels.` });
  }

  const sourceDigest = await sha256Hex(source);
  const fingerprint = await sha256Hex(new TextEncoder().encode(JSON.stringify([
    'website-news-hero-v1', siteId, contentType.data, source.length, sourceDigest,
  ])));
  const replay = (candidate: WebsiteMediaRow) => {
    if (candidate.upload_fingerprint !== fingerprint) {
      throw new HTTPException(409, { message: 'This retry belongs to a different image.' });
    }
    if (candidate.state !== 'pending' && candidate.state !== 'ready') {
      throw new HTTPException(409, { message: 'This image upload has expired or was removed.' });
    }
    if (candidate.state === 'pending' && candidate.reservation_expires_at <= now()) {
      throw new HTTPException(409, { message: 'This image upload reservation expired. Start a new upload.' });
    }
    return candidate;
  };
  const prior = await loadOperation(env, principal, key);
  let row = prior ? replay(prior) : null;
  let replayed = prior !== null;
  if (row?.state === 'ready') return { media: view(row), replayed: true };
  if (row && await verifyReadyObject(env, row)) {
    const recovered = await env.DB.prepare(`UPDATE estate_website_media SET state='ready',verified_at=?,last_error_code=NULL
      WHERE id=? AND organisation_id=? AND state='pending' AND upload_fingerprint=? RETURNING *`)
      .bind(now(), row.id, row.organisation_id, fingerprint).first<WebsiteMediaRow>();
    if (recovered) return { media: view(recovered), replayed: true };
  }

  let normalised: Uint8Array<ArrayBuffer>;
  try {
    const transformed = await images.input(new Blob([source]).stream() as ReadableStream<Uint8Array>)
      .transform({ width: maximumDimension, height: maximumDimension, fit: 'scale-down' })
      .output({ format: contentType.data, quality: 90, anim: false });
    const response = transformed.response();
    if (!response.ok || transformed.contentType() !== contentType.data) throw new Error('Unexpected image output');
    normalised = await boundedBody(response, maximumImageBytes);
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    throw new HTTPException(422, { message: 'This image could not be safely normalised.' });
  }
  if (!normalised.length || !signatureMatches(contentType.data, normalised)
    || !hasExactContainerLength(contentType.data, normalised)) {
    throw new HTTPException(422, { message: 'This image could not be safely normalised.' });
  }
  let normalisedInfo: ImageInfoResponse;
  try { normalisedInfo = await images.info(new Blob([normalised]).stream() as ReadableStream<Uint8Array>); }
  catch { throw new HTTPException(422, { message: 'This image could not be safely normalised.' }); }
  if (!('width' in normalisedInfo) || normalisedInfo.format !== contentType.data
    || normalisedInfo.fileSize !== normalised.length || normalisedInfo.width !== imageInfo.width
    || normalisedInfo.height !== imageInfo.height) {
    throw new HTTPException(422, { message: 'This image could not be safely normalised.' });
  }

  const digest = await sha256Hex(normalised);
  await reauthorise();
  if (!row) {
    const id = crypto.randomUUID();
    const storageKey = `website-news/v1/${principal.organisationId!}/${id}/${digest}`;
    const createdAt = now();
    try {
      row = await env.DB.prepare(`INSERT INTO estate_website_media(
        id,organisation_id,kind,storage_key,digest,content_type,bytes,width,height,state,
        upload_operation_id,upload_fingerprint,reservation_expires_at,created_by,created_at
      ) SELECT ?,?,'news_hero',?,?,?,?,?,?,'pending',?,?,?,?,? WHERE EXISTS(
        SELECT 1 FROM memberships member JOIN organisations organisation ON organisation.id=member.organisation_id
        WHERE member.organisation_id=? AND member.user_id=? AND member.status='active'
          AND member.role IN ('owner','admin') AND organisation.deleted_at IS NULL
      ) AND ? >= ? + COALESCE((SELECT SUM(bytes) FROM estate_website_media
        WHERE organisation_id=? AND state IN ('pending','ready','delete_pending')),0)
      RETURNING *`).bind(
        id, principal.organisationId, storageKey, digest, contentType.data, normalised.length, imageInfo.width, imageInfo.height,
        key, fingerprint, createdAt + reservationSeconds, principal.userId, createdAt,
        principal.organisationId, principal.userId, quota, normalised.length, principal.organisationId,
      ).first<WebsiteMediaRow>();
    } catch (error) {
      const winner = await loadOperation(env, principal, key);
      if (!winner) throw error;
      row = replay(winner);
      replayed = true;
    }
    if (!row) {
      const winner = await loadOperation(env, principal, key);
      if (winner) {
        row = replay(winner);
        replayed = true;
      }
    }
    if (!row) throw new HTTPException(409, { message: 'Website image storage is full or access changed.' });
  }
  if (row.digest !== digest || row.bytes !== normalised.length || row.width !== normalisedInfo.width
    || row.height !== normalisedInfo.height || row.content_type !== contentType.data) {
    await env.DB.prepare(`UPDATE estate_website_media SET last_error_code='normalisation_changed'
      WHERE id=? AND organisation_id=? AND state='pending'`).bind(row.id, row.organisation_id).run();
    throw new HTTPException(503, { message: 'The image could not be reproduced safely. Retry later with the same image.' });
  }

  const put = async () => env.FILES.put(row!.storage_key, normalised, {
    httpMetadata: { contentType: row!.content_type },
    customMetadata: { mediaId: row!.id, organisationId: row!.organisation_id, sha256: row!.digest },
  });
  let verified = await verifyReadyObject(env, row);
  if (!verified) {
    try { await put(); }
    catch { /* A timed-out write can still have reached R2; verify it below. */ }
    verified = await verifyReadyObject(env, row);
  }
  if (!verified) {
    await env.DB.prepare(`UPDATE estate_website_media SET last_error_code='upload_unverified'
      WHERE id=? AND organisation_id=? AND state='pending'`).bind(row.id, row.organisation_id).run();
    throw new HTTPException(503, { message: 'The image upload could not be verified. Retry with the same image.' });
  }
  const verifiedAt = now();
  const ready = await env.DB.prepare(`UPDATE estate_website_media SET state='ready',verified_at=?,last_error_code=NULL
    WHERE id=? AND organisation_id=? AND state='pending' AND upload_fingerprint=? RETURNING *`)
    .bind(verifiedAt, row.id, row.organisation_id, fingerprint).first<WebsiteMediaRow>();
  if (!ready) {
    const winner = await loadOperation(env, principal, key);
    if (winner?.state === 'ready') return { media: view(replay(winner)), replayed: true };
    throw new HTTPException(409, { message: 'This image upload changed before it could be completed.' });
  }
  return { media: view(ready), replayed };
}

export async function publicWebsiteMediaResponse(
  request: Request,
  env: Env,
  organisationId: string,
  mediaId: string,
): Promise<Response> {
  const row = await loadReady(env, organisationId, mediaId);
  if (!row) return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
  try {
    if (request.method === 'HEAD') {
      const object = await env.FILES.head(row.storage_key);
      if (!objectMatches(object, row)) return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
      return new Response(null, { headers: {
        'content-type': row.content_type, 'content-length': String(row.bytes),
        'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      } });
    }
    const object = await env.FILES.get(row.storage_key);
    if (!object || !objectMatches(object, row)) {
      await object?.body.cancel().catch(() => undefined);
      return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
    }
    return new Response(object.body, { headers: {
      'content-type': row.content_type, 'content-length': String(row.bytes),
      'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    } });
  } catch {
    return Response.json({ error: { code: 'unavailable', message: 'Website image is temporarily unavailable.' } },
      { status: 503, headers: { 'cache-control': 'no-store' } });
  }
}

function errorCode(error: unknown): string {
  if (error instanceof Error && error.name === 'AbortError') return 'storage_timeout';
  return 'storage_delete_failed';
}

export async function reconcileWebsiteMedia(env: Env): Promise<void> {
  const timestamp = now();
  await env.DB.batch([
    env.DB.prepare(`UPDATE estate_website_media SET state='delete_pending',delete_requested_at=?,last_error_code=NULL
      WHERE state='pending' AND reservation_expires_at<=?`).bind(timestamp, timestamp),
    env.DB.prepare(`UPDATE estate_website_media SET state='delete_pending',delete_requested_at=?,last_error_code=NULL
      WHERE state='ready' AND created_at<=? AND NOT EXISTS(
        SELECT 1 FROM estate_website_page_versions version
        WHERE json_extract(version.content_json,'$.heroImage.mediaId')=estate_website_media.id
      )`).bind(timestamp, timestamp - unattachedGraceSeconds),
  ]);
  const candidates = await env.DB.prepare(`SELECT * FROM estate_website_media
    WHERE state='delete_pending' AND (lease_token IS NULL OR lease_expires_at<=?)
    ORDER BY delete_requested_at,id LIMIT ?`).bind(timestamp, maintenanceBatch).all<WebsiteMediaRow>();
  for (const candidate of candidates.results) {
    const token = crypto.randomUUID();
    const claimed = await env.DB.prepare(`UPDATE estate_website_media SET lease_token=?,lease_expires_at=?
      WHERE id=? AND state='delete_pending' AND (lease_token IS NULL OR lease_expires_at<=?) RETURNING id`)
      .bind(token, timestamp + leaseSeconds, candidate.id, timestamp).first<{ id: string }>();
    if (!claimed) continue;
    if (!candidate.storage_key.startsWith('website-news/v1/')) {
      await env.DB.prepare(`UPDATE estate_website_media SET last_error_code='invalid_storage_key',lease_token=NULL,lease_expires_at=NULL
        WHERE id=? AND state='delete_pending' AND lease_token=?`).bind(candidate.id, token).run();
      continue;
    }
    try {
      await env.FILES.delete(candidate.storage_key);
      await env.DB.prepare(`UPDATE estate_website_media SET state='deleted',deleted_at=?,last_error_code=NULL,
        lease_token=NULL,lease_expires_at=NULL WHERE id=? AND state='delete_pending' AND lease_token=?`)
        .bind(now(), candidate.id, token).run();
    } catch (error) {
      await env.DB.prepare(`UPDATE estate_website_media SET last_error_code=?,lease_token=NULL,lease_expires_at=NULL
        WHERE id=? AND state='delete_pending' AND lease_token=?`).bind(errorCode(error), candidate.id, token).run();
    }
  }
  await env.DB.prepare(`DELETE FROM estate_website_media WHERE state='deleted' AND deleted_at<=?`)
    .bind(timestamp - deletedRetentionSeconds).run();
  const backlog = await env.DB.prepare(`SELECT COUNT(*) AS count FROM estate_website_media
    WHERE state='pending' AND reservation_expires_at<=? OR state='delete_pending'`)
    .bind(timestamp).first<{ count: number }>();
  if ((backlog?.count ?? 0) > maintenanceBatch) {
    console.warn(JSON.stringify({ event: 'website_media_backlog', count: backlog!.count }));
  }
}
