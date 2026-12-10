import type { Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { crmPropertyGet, crmPropertyInvalidate } from './crm-property-store.js';
import { deleteEstateStorageObject } from './estate-storage-cleanup.js';
import { boundedBody, boundedJson, decodeURIComponentHeader, integerLimit, now, safeFilename, sha256Hex, verifyDigest } from './security.js';
import type { AppBindings, Env, Principal } from './types.js';

export const voiceMaximumBytes = 50 * 1024 * 1024;
const chunkMaximumBytes = 2 * 1024 * 1024;
const maximumChunks = 720;
const maximumUserDrafts = 5;
const maximumAgencyDrafts = 20;
const draftLifetime = 30 * 86400;
const maximumDuration = 1200;
const voiceControlJsonMaximumBytes = 16 * 1024;
const voiceTypes = new Set([
  'audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/mpeg', 'audio/mp3',
  'audio/wav', 'audio/x-wav', 'audio/wave', 'audio/webm', 'video/webm', 'video/mp4',
]);
const typesByExtension: Record<string, string> = {
  m4a: 'audio/mp4', mp4: 'video/mp4', mp3: 'audio/mpeg', wav: 'audio/wav', webm: 'audio/webm',
};
const segmentSchema = z.object({
  id: z.string().min(1).max(32), start: z.number().min(0).max(maximumDuration),
  end: z.number().min(0).max(maximumDuration), text: z.string().trim().min(1).max(2000),
}).strict().refine(segment => segment.end >= segment.start);
const segmentsSchema = z.array(segmentSchema).min(1).max(3000).refine(segments =>
  new Set(segments.map(segment => segment.id)).size === segments.length
  && segments.every((segment, index) => index === 0 || segment.start >= segments[index - 1]!.start)
  && segments.reduce((sum, segment) => sum + segment.text.length, 0) <= 180_000);
const transcriptResultSchema = z.object({ segments: segmentsSchema, duration: z.number().positive().max(maximumDuration) }).strict();

type Segment = z.infer<typeof segmentSchema>;
type TranscriptResult = z.infer<typeof transcriptResultSchema>;
interface VoiceDraft {
  id: string; property_id: string | null; filename: string; content_type: string; updated_at: number; expected_chunks: number | null;
}
interface VoiceChunk {
  chunk_index: number; bytes: number; digest: string; storage_key: string;
}
interface VoiceAsset {
  id: string; filename: string; content_type: string; storage_key: string; bytes: number; digest: string; created_at: number;
  property_id: string; operation_key: string; fingerprint: string; draft_id: string | null;
}
interface VoiceTranscript {
  id: string; source_asset_id: string; document_asset_id: string; revision: number; segments_json: string; created_at: number;
}
interface VoiceJob {
  id: string; organisation_id: string; actor_user_id: string; target_id: string; snapshot_json: string;
  attempts: number;
}
interface JobSummary { id: string; status: string; error: string | null; created_at: number }
interface VoiceRoutes {
  enabled(env: Env, principal: Principal): Promise<string>;
  enqueue(env: Env, jobId: string): Promise<void>;
  extract(c: Context<AppBindings>, propertyId: string, assetId: string, input: { revision: number; idempotencyKey: string }): Promise<Response>;
}

export function voiceUploadType(filename: string, header: string | undefined): string {
  const type = header?.split(';')[0]?.trim().toLowerCase() ?? '';
  const extension = filename.toLowerCase().split('.').at(-1) ?? '';
  const detected = type && type !== 'application/octet-stream' ? type : typesByExtension[extension];
  if (!detected || !voiceTypes.has(detected)) {
    throw new HTTPException(415, { message: 'Choose an M4A, MP3, WAV, MP4 or WebM recording.' });
  }
  return detected;
}

function uploadMetadata(c: Context<AppBindings>) {
  const raw = c.req.header('x-filename');
  if (!raw) throw new HTTPException(400, { message: 'Choose a filename for this recording.' });
  let filename: string;
  try { filename = safeFilename(decodeURIComponentHeader(raw, 'filename')); }
  catch { throw new HTTPException(400, { message: 'This recording has an invalid filename.' }); }
  return { filename, contentType: voiceUploadType(filename, c.req.header('content-type')) };
}

async function checkedProperty(env: Env, org: string, userId: string, propertyId: string) {
  const property = await crmPropertyGet(env, { organisationId: org, userId }, propertyId);
  if (property.status === 'archived') throw new HTTPException(404, { message: 'Property not found.' });
  return property;
}

export async function estateVoiceEnabled(env: Env, org: string): Promise<boolean> {
  return Boolean(env.DEEPGRAM_API_KEY && await env.DB.prepare('SELECT 1 FROM estate_settings WHERE organisation_id=? AND enabled=1 AND voice_enabled=1').bind(org).first());
}

async function requireVoiceIntake(env: Env, org: string) {
  if (!await estateVoiceEnabled(env, org)) throw new HTTPException(503, { message: 'Voice intake is unavailable for this agency.' });
}

function assetView(asset: VoiceAsset) {
  const base = `/api/estate-agents/properties/${asset.property_id}/voice-notes/${asset.id}`;
  return {
    id: asset.id, kind: 'voice_note', filename: asset.filename, contentType: asset.content_type, bytes: asset.bytes,
    digest: asset.digest, createdAt: asset.created_at, audioUrl: `${base}/audio`,
    downloadUrl: `/api/estate-agents/properties/${asset.property_id}/assets/${asset.id}`,
  };
}

function transcriptView(row: VoiceTranscript) {
  return {
    id: row.id, revision: row.revision, sourceAssetId: row.source_asset_id, documentAssetId: row.document_asset_id,
    segments: segmentsSchema.parse(JSON.parse(row.segments_json)),
  };
}

async function noteById(env: Env, org: string, propertyId: string, assetId: string): Promise<VoiceAsset> {
  const row = await env.DB.prepare(`SELECT a.*,v.operation_key,v.fingerprint,v.draft_id
    FROM estate_voice_notes v JOIN estate_assets a ON a.id=v.asset_id
    WHERE v.organisation_id=? AND v.property_id=? AND v.asset_id=? AND a.deleted_at IS NULL AND a.delete_requested_at IS NULL`)
    .bind(org, propertyId, assetId).first<VoiceAsset>();
  if (!row) throw new HTTPException(404, { message: 'Voice note not found.' });
  return row;
}

async function latestJob(env: Env, org: string, propertyId: string, assetId: string) {
  return env.DB.prepare(`SELECT id,status,error,created_at FROM estate_jobs
    WHERE organisation_id=? AND target_id=? AND type='property_transcription' AND json_extract(snapshot_json,'$.sourceAssetId')=?
    ORDER BY created_at DESC, retry_of IS NOT NULL DESC, id DESC LIMIT 1`)
    .bind(org, propertyId, assetId).first<JobSummary>();
}

async function latestTranscript(env: Env, org: string, propertyId: string, assetId: string) {
  return env.DB.prepare(`SELECT * FROM estate_transcripts WHERE organisation_id=? AND property_id=? AND source_asset_id=?
    ORDER BY revision DESC LIMIT 1`).bind(org, propertyId, assetId).first<VoiceTranscript>();
}

async function privateDraft(env: Env, org: string, userId: string, id: string) {
  return env.DB.prepare(`SELECT id,property_id,filename,content_type,updated_at,expected_chunks FROM estate_voice_drafts
    WHERE id=? AND organisation_id=? AND user_id=? AND deleted_at IS NULL AND updated_at>?`)
    .bind(id, org, userId, now() - draftLifetime).first<VoiceDraft>();
}

async function draftChunks(env: Env, id: string) {
  return (await env.DB.prepare('SELECT chunk_index,bytes,digest,storage_key FROM estate_voice_chunks WHERE draft_id=? ORDER BY chunk_index')
    .bind(id).all<VoiceChunk>()).results;
}

async function draftView(env: Env, draft: VoiceDraft) {
  const chunks = await draftChunks(env, draft.id);
  return {
    id: draft.id, propertyId: draft.property_id, filename: draft.filename, contentType: draft.content_type, updatedAt: draft.updated_at, expectedChunks: draft.expected_chunks,
    chunks: chunks.map(chunk => ({ index: chunk.chunk_index, bytes: chunk.bytes, digest: chunk.digest })),
  };
}

async function disposeDraft(env: Env, org: string, id: string) {
  const chunks = await draftChunks(env, id);
  if (chunks.length) {
    try { await env.FILES.delete(chunks.map(chunk => chunk.storage_key)); }
    catch {
      for (const chunk of chunks) await deleteEstateStorageObject(env, org, chunk.storage_key, chunk.bytes);
    }
    await env.DB.prepare('DELETE FROM estate_voice_chunks WHERE draft_id=?').bind(id).run();
  }
  await env.DB.prepare('DELETE FROM estate_voice_drafts WHERE id=? AND organisation_id=? AND deleted_at IS NOT NULL').bind(id, org).run();
}

export async function purgeEstateVoiceDrafts(env: Env) {
  const expired = await env.DB.prepare(`UPDATE estate_voice_drafts SET deleted_at=? WHERE id IN (
    SELECT d.id FROM estate_voice_drafts d LEFT JOIN memberships m
    ON m.organisation_id=d.organisation_id AND m.user_id=d.user_id
    JOIN organisations o ON o.id=d.organisation_id
    WHERE d.deleted_at IS NOT NULL OR d.updated_at<=? OR m.status IS NULL OR m.status<>'active'
    OR o.deleted_at IS NOT NULL
    ORDER BY d.updated_at LIMIT 20) RETURNING id,organisation_id`)
    .bind(now(), now() - draftLifetime).all<{ id: string; organisation_id: string }>();
  for (const draft of expired.results) await disposeDraft(env, draft.organisation_id, draft.id);
  await env.DB.prepare('DELETE FROM estate_voice_quota WHERE utc_day<? AND NOT EXISTS(SELECT 1 FROM estate_voice_notes n WHERE n.asset_id=estate_voice_quota.source_asset_id)').bind(Math.floor(Date.now() / 86400000) - 30).run();
}

async function writeChunk(c: Context<AppBindings>, org: string, userId: string) {
  await requireVoiceIntake(c.env, org);
  const id = z.uuid().parse(c.req.param('draftId'));
  const index = z.coerce.number().int().min(0).max(maximumChunks - 1).parse(c.req.param('index'));
  const { filename, contentType } = uploadMetadata(c);
  const propertyId = z.uuid().optional().parse(c.req.header('x-voice-property-id')) ?? null;
  if (propertyId) await checkedProperty(c.env, org, userId, propertyId);
  const expectedCountHeader = c.req.header('x-voice-expected-chunks');
  const expectedChunks = expectedCountHeader === undefined ? null : z.coerce.number().int().min(1).max(maximumChunks).parse(expectedCountHeader);
  if (expectedChunks !== null && index >= expectedChunks) throw new HTTPException(400, { message: 'Recording chunk is out of range.' });
  const expected = z.string().regex(/^[a-f0-9]{64}$/).parse(c.req.header('x-chunk-sha256'));
  const bytes = await boundedBody(c.req.raw, chunkMaximumBytes);
  if (!bytes.length || !await verifyDigest(bytes, expected)) {
    throw new HTTPException(400, { message: 'The recording chunk did not pass its checksum.' });
  }
  const ts = now();
  await c.env.DB.prepare(`INSERT OR IGNORE INTO estate_voice_drafts(id,organisation_id,user_id,property_id,filename,content_type,updated_at,expected_chunks)
    SELECT ?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM estate_voice_notes WHERE draft_id=?)
      AND (SELECT COUNT(*) FROM estate_voice_drafts WHERE organisation_id=? AND user_id=?)<?
      AND (SELECT COUNT(*) FROM estate_voice_drafts WHERE organisation_id=?)<?`)
    .bind(id, org, userId, propertyId, filename, contentType, ts, expectedChunks, id,
      org, userId, maximumUserDrafts, org, maximumAgencyDrafts).run();
  const draft = await privateDraft(c.env, org, userId, id);
  if (!draft) {
    // Pending deletion still reserves capacity until its chunks are reclaimed.
    const counts = await c.env.DB.prepare(`SELECT COUNT(*) AS agency,COUNT(CASE WHEN user_id=? THEN 1 END) AS personal
      FROM estate_voice_drafts WHERE organisation_id=?`).bind(userId, org).first<{ agency: number; personal: number }>();
    if (counts && (counts.personal >= maximumUserDrafts || counts.agency >= maximumAgencyDrafts)) {
      throw new HTTPException(429, { message: 'Recording draft capacity has been reached. Attach or delete an existing draft before starting a new one.' });
    }
  }
  if (!draft || draft.filename !== filename || draft.content_type !== contentType || (propertyId !== null && draft.property_id !== propertyId) || draft.expected_chunks !== expectedChunks) {
    throw new HTTPException(409, { message: 'This recording draft no longer matches. Open its saved copy and try again.' });
  }
  if (!propertyId && draft.property_id) await checkedProperty(c.env, org, userId, draft.property_id);
  const existing = await c.env.DB.prepare('SELECT digest FROM estate_voice_chunks WHERE draft_id=? AND chunk_index=?')
    .bind(id, index).first<{ digest: string }>();
  if (existing) {
    if (existing.digest !== expected) throw new HTTPException(409, { message: 'A different recording chunk already occupies this position.' });
    await c.env.DB.prepare('UPDATE estate_voice_drafts SET updated_at=? WHERE id=? AND deleted_at IS NULL').bind(ts, id).run();
    return c.json({ index, bytes: bytes.length, digest: expected });
  }
  // Distinct staging keys let a losing retry clean up without deleting the winner.
  const key = `estate/${org}/voice-drafts/${id}/${index}-${crypto.randomUUID()}`;
  await c.env.FILES.put(key, bytes, { httpMetadata: { contentType } });
  let retained = false;
  try {
    const result = await c.env.DB.batch([
      c.env.DB.prepare(`INSERT OR IGNORE INTO estate_voice_chunks(draft_id,chunk_index,bytes,digest,storage_key)
        SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM estate_voice_drafts WHERE id=? AND deleted_at IS NULL AND updated_at>?)
        AND ?+(SELECT COALESCE(SUM(bytes),0) FROM estate_voice_chunks WHERE draft_id=?)<=?`)
        .bind(id, index, bytes.length, expected, key, id, ts - draftLifetime, bytes.length, id, voiceMaximumBytes),
      c.env.DB.prepare('UPDATE estate_voice_drafts SET updated_at=? WHERE id=? AND deleted_at IS NULL').bind(ts, id),
    ]);
    retained = result[0]?.meta.changes === 1;
    if (!retained) {
      const winner = await c.env.DB.prepare('SELECT digest FROM estate_voice_chunks WHERE draft_id=? AND chunk_index=?')
        .bind(id, index).first<{ digest: string }>();
      if (winner?.digest !== expected) throw new HTTPException(409, { message: 'The recording changed or reached its 50 MB limit.' });
    }
    return c.json({ index, bytes: bytes.length, digest: expected });
  } finally {
    if (!retained) await deleteEstateStorageObject(c.env, org, key, bytes.length);
  }
}

async function priorUpload(env: Env, org: string, userId: string, operationKey: string) {
  return env.DB.prepare(`SELECT a.*,v.operation_key,v.fingerprint,v.draft_id FROM estate_voice_notes v
    JOIN estate_assets a ON a.id=v.asset_id WHERE v.organisation_id=? AND v.user_id=? AND v.operation_key=?
    AND a.deleted_at IS NULL AND a.delete_requested_at IS NULL`).bind(org, userId, operationKey).first<VoiceAsset>();
}

function validateUploadReplay(prior: VoiceAsset | null, fingerprint: string, propertyId: string) {
  if (prior && (prior.fingerprint !== fingerprint || prior.property_id !== propertyId)) {
    throw new HTTPException(409, { message: 'This upload ID was already used for a different recording.' });
  }
  return prior;
}

async function jobReply(c: Context<AppBindings>, deps: VoiceRoutes, org: string, asset: VoiceAsset) {
  const job = await latestJob(c.env, org, asset.property_id, asset.id);
  if (!job) throw new HTTPException(503, { message: 'The recording was saved. Refresh to see its transcription.' });
  if (job.status === 'queued') {
    try { await deps.enqueue(c.env, job.id); }
    catch { /* The existing estate reconciler schedules pending jobs. */ }
  }
  return c.json({ asset: assetView(asset), job }, job.status === 'succeeded' ? 200 : 202);
}

async function uploadReplayReply(
  c: Context<AppBindings>, deps: VoiceRoutes, org: string, userId: string,
  operationKey: string, fingerprint: string, propertyId: string,
): Promise<Response | null> {
  const prior = validateUploadReplay(await priorUpload(c.env, org, userId, operationKey), fingerprint, propertyId);
  return prior ? jobReply(c, deps, org, prior) : null;
}

async function attachVoice(c: Context<AppBindings>, deps: VoiceRoutes, org: string, userId: string, propertyId: string) {
  await requireVoiceIntake(c.env, org);
  const property = await checkedProperty(c.env, org, userId, propertyId);
  const fromDraft = c.req.header('content-type')?.split(';')[0]?.trim() === 'application/json';
  let draftId: string | null = null, filename: string, contentType: string, bytes: Uint8Array<ArrayBuffer>;
  let operationKey: string, fingerprint: string, chunkCount = 0;
  if (fromDraft) {
    const input = z.object({ draftId: z.uuid(), chunkCount: z.number().int().min(1).max(maximumChunks), idempotencyKey: z.uuid() }).strict()
      .parse(await boundedJson(c.req.raw, 4096));
    draftId = input.draftId;
    chunkCount = input.chunkCount;
    operationKey = input.idempotencyKey;
    fingerprint = `draft:${draftId}:${chunkCount}`;
    const replay = await uploadReplayReply(c, deps, org, userId, operationKey, fingerprint, propertyId);
    if (replay) return replay;
    const draft = await privateDraft(c.env, org, userId, draftId);
    if (!draft || draft.property_id && draft.property_id !== propertyId) throw new HTTPException(404, { message: 'Recording draft not found.' });
    const chunks = await draftChunks(c.env, draftId);
    if (draft.expected_chunks !== null && draft.expected_chunks !== chunkCount || chunks.length !== chunkCount || chunks.some((chunk, index) => chunk.chunk_index !== index)) {
      throw new HTTPException(409, { message: 'Some recording chunks are missing. Wait for the draft to sync and try again.' });
    }
    filename = draft.filename;
    contentType = draft.content_type;
    const size = chunks.reduce((sum, chunk) => sum + chunk.bytes, 0);
    if (!size || size > voiceMaximumBytes) throw new HTTPException(413, { message: 'The recording exceeds 50 MB.' });
    bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      const object = await c.env.FILES.get(chunk.storage_key);
      if (!object || object.size !== chunk.bytes) throw new HTTPException(503, { message: 'A recording chunk could not be restored.' });
      const part = new Uint8Array(await object.arrayBuffer());
      if (await sha256Hex(part) !== chunk.digest) throw new HTTPException(503, { message: 'A recording chunk failed verification.' });
      bytes.set(part, offset);
      offset += part.length;
    }
  } else {
    operationKey = z.uuid().parse(c.req.header('x-operation-id'));
    ({ filename, contentType } = uploadMetadata(c));
    bytes = await boundedBody(c.req.raw, voiceMaximumBytes);
    if (!bytes.length) throw new HTTPException(400, { message: 'The recording is empty.' });
    fingerprint = JSON.stringify([filename, contentType, await sha256Hex(bytes)]);
    const replay = await uploadReplayReply(c, deps, org, userId, operationKey, fingerprint, propertyId);
    if (replay) return replay;
  }
  const id = crypto.randomUUID(), jobId = crypto.randomUUID(), ts = now();
  const key = `estate/${org}/property/${propertyId}/${id}`;
  const digest = await sha256Hex(bytes);
  await c.env.FILES.put(key, bytes, { httpMetadata: { contentType } });
  let retained = false;
  try {
    const draftGuard = draftId
      ? 'AND EXISTS(SELECT 1 FROM estate_voice_drafts d WHERE d.id=? AND d.organisation_id=m.organisation_id AND d.user_id=m.user_id AND d.deleted_at IS NULL AND d.updated_at>? AND (SELECT COUNT(*) FROM estate_voice_chunks WHERE draft_id=d.id)=?)'
      : '';
    const result = await c.env.DB.batch([
      c.env.DB.prepare(`INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at)
        SELECT ?,m.organisation_id,?,'voice_note',?,?,?,?,?,m.user_id,? FROM memberships m
        JOIN estate_settings s ON s.organisation_id=m.organisation_id
        JOIN organisations o ON o.id=m.organisation_id
        WHERE m.organisation_id=? AND m.user_id=? AND m.status='active'
        AND s.enabled=1 AND s.voice_enabled=1 AND o.deleted_at IS NULL ${draftGuard}`)
        .bind(id, propertyId, filename, contentType, key, bytes.length, digest, ts, org, userId, ...(draftId ? [draftId, ts - draftLifetime, chunkCount] : [])),
      c.env.DB.prepare(`INSERT INTO estate_voice_notes(asset_id,organisation_id,property_id,user_id,operation_key,fingerprint,draft_id)
        SELECT id,organisation_id,property_id,created_by,?,?,? FROM estate_assets WHERE id=?`).bind(operationKey, fingerprint, draftId, id),
      c.env.DB.prepare(`INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at)
        SELECT ?,organisation_id,created_by,'property_transcription',property_id,'queued',?,?,? FROM estate_assets WHERE id=?`)
        .bind(jobId, JSON.stringify({ assetIds: [id], sourceAssetId: id, propertyRevision: property.revision }), ts, ts, id),
      ...(draftId ? [c.env.DB.prepare('UPDATE estate_voice_drafts SET deleted_at=? WHERE id=? AND EXISTS(SELECT 1 FROM estate_voice_notes WHERE asset_id=?)').bind(ts, draftId, id)] : []),
    ]);
    retained = result[0]?.meta.changes === 1;
    if (!retained) throw new HTTPException(409, { message: 'The property, recording or your access changed. Refresh and try again.' });
  } catch (error) {
    const prior = validateUploadReplay(await priorUpload(c.env, org, userId, operationKey), fingerprint, propertyId);
    if (prior) {
      retained = prior.id === id;
      return await jobReply(c, deps, org, prior);
    }
    if (draftId && await c.env.DB.prepare('SELECT 1 FROM estate_voice_notes WHERE draft_id=?').bind(draftId).first()) {
      throw new HTTPException(409, { message: 'This recording draft has already been attached.' });
    }
    throw error;
  } finally {
    if (!retained) await deleteEstateStorageObject(c.env, org, key, bytes.length);
  }
  return jobReply(c, deps, org, await noteById(c.env, org, propertyId, id));
}

async function audioResponse(c: Context<AppBindings>, asset: VoiceAsset) {
  const range = c.req.header('range');
  let offset: number | undefined, length: number | undefined;
  if (range) {
    const matched = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (matched && (matched[1] || matched[2])) {
      const start = matched[1] ? Number(matched[1]) : Math.max(0, asset.bytes - Number(matched[2]));
      const end = matched[1] && matched[2] ? Math.min(asset.bytes - 1, Number(matched[2])) : asset.bytes - 1;
      if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end && end < asset.bytes) {
        offset = start;
        length = end - start + 1;
      }
    }
    if (offset === undefined) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${asset.bytes}` } });
  }
  const object = await c.env.FILES.get(asset.storage_key, offset === undefined ? undefined : { range: { offset, length } });
  if (!object) throw new HTTPException(503, { message: 'The recording could not be restored.' });
  return new Response(object.body, { status: offset === undefined ? 200 : 206, headers: {
    'content-type': asset.content_type, 'content-length': String(length ?? asset.bytes), 'accept-ranges': 'bytes',
    'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
    ...(offset !== undefined && length !== undefined ? { 'content-range': `bytes ${offset}-${offset + length - 1}/${asset.bytes}` } : {}),
  } });
}

function timestamp(seconds: number) {
  const whole = Math.floor(seconds);
  return [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60].map(value => String(value).padStart(2, '0')).join(':');
}

async function stageTranscript(env: Env, org: string, propertyId: string, revision: number, segments: Segment[]) {
  const id = crypto.randomUUID(), documentId = crypto.randomUUID();
  const filename = `Voice note transcript v${revision}.txt`;
  const key = `estate/${org}/property/${propertyId}/${documentId}`;
  const document = new Uint8Array(new TextEncoder().encode(segments.map(segment => `[${timestamp(segment.start)}] ${segment.text}`).join('\n')));
  const digest = await sha256Hex(document);
  await env.FILES.put(key, document, { httpMetadata: { contentType: 'text/plain' } });
  return { id, documentId, filename, key, bytes: document.length, digest };
}

async function correctTranscript(c: Context<AppBindings>, org: string, propertyId: string, assetId: string, userId: string) {
  await noteById(c.env, org, propertyId, assetId);
  const property = await checkedProperty(c.env, org, userId, propertyId);
  const current = await latestTranscript(c.env, org, propertyId, assetId);
  if (!current) throw new HTTPException(404, { message: 'The transcript is not ready.' });
  const input = z.object({
    revision: z.number().int().positive(),
    segments: z.array(z.object({ id: z.string().min(1).max(32), text: z.string().trim().min(1).max(2000) }).strict()).min(1).max(3000),
  }).strict().parse(await boundedJson(c.req.raw, 512 * 1024));
  const existing = segmentsSchema.parse(JSON.parse(current.segments_json));
  const changes = new Map(input.segments.map(segment => [segment.id, segment.text]));
  if (current.revision !== input.revision) {
    if (current.revision === input.revision + 1 && changes.size === input.segments.length
      && input.segments.every(change => existing.some(segment => segment.id === change.id && segment.text === change.text))) {
      return c.json({ transcript: transcriptView(current) });
    }
    throw new HTTPException(409, { message: 'The transcript changed. Review the latest version before saving.' });
  }
  if (changes.size !== input.segments.length || [...changes.keys()].some(id => !existing.some(segment => segment.id === id))) {
    throw new HTTPException(400, { message: 'Some transcript segments are no longer available.' });
  }
  const segments = segmentsSchema.parse(existing.map(segment => ({ ...segment, text: changes.get(segment.id) ?? segment.text })));
  if (segments.every((segment, index) => segment.text === existing[index]?.text)) return c.json({ transcript: transcriptView(current) });
  const revision = current.revision + 1, ts = now();
  const supersededSources = (await c.env.DB.prepare(`SELECT document_asset_id FROM estate_transcripts
    WHERE source_asset_id=? AND revision<=? ORDER BY revision`).bind(assetId, input.revision)
    .all<{ document_asset_id: string }>()).results.map(row => row.document_asset_id);
  // CRM is invalidated before new evidence is persisted so stale proposals are never served.
  // A local failure can conservatively remove proposals early; CRM treats a retry with no
  // remaining matching source IDs as a revision-preserving no-op and confirmed facts stay intact.
  await crmPropertyInvalidate(c.env, { organisationId: org, userId }, {
    id: propertyId,
    expectedRevision: property.revision,
    reason: `voice-transcript-corrected:${assetId}:${revision}`,
    sourceAssetIds: supersededSources,
    invalidateConfirmedFacts: false,
    idempotencyKey: `voice-transcript:${assetId}:${revision}:${property.revision}`,
  });
  const staged = await stageTranscript(c.env, org, propertyId, revision, segments);
  let retained = false;
  try {
    const result = await c.env.DB.batch([
      c.env.DB.prepare(`INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at,is_generated)
        SELECT ?,a.organisation_id,a.property_id,'transcript',?,'text/plain',?,?,?,?,?,1 FROM estate_assets a
        JOIN memberships m ON m.organisation_id=a.organisation_id AND m.user_id=? AND m.status='active'
        JOIN estate_settings s ON s.organisation_id=a.organisation_id AND s.enabled=1
        JOIN organisations o ON o.id=a.organisation_id AND o.deleted_at IS NULL
        WHERE a.id=? AND a.organisation_id=? AND a.property_id=? AND a.deleted_at IS NULL AND a.delete_requested_at IS NULL
        AND (SELECT MAX(revision) FROM estate_transcripts WHERE source_asset_id=a.id)=?`)
        .bind(staged.documentId, staged.filename, staged.key, staged.bytes, staged.digest, userId, ts, userId, assetId, org, propertyId, input.revision),
      c.env.DB.prepare(`INSERT INTO estate_transcripts(id,organisation_id,property_id,source_asset_id,document_asset_id,revision,segments_json,created_by,created_at)
        SELECT ?,organisation_id,property_id,?,id,?,?,created_by,created_at FROM estate_assets WHERE id=?`)
        .bind(staged.id, assetId, revision, JSON.stringify(segments), staged.documentId),
    ]);
    retained = result[1]?.meta.changes === 1;
    if (!retained) throw new HTTPException(409, { message: 'The transcript or your access changed. Refresh and try again.' });
  } finally {
    if (!retained) await deleteEstateStorageObject(c.env, org, staged.key, staged.bytes);
  }
  return c.json({ transcript: { id: staged.id, sourceAssetId: assetId, documentAssetId: staged.documentId, revision, segments } });
}

export function registerEstateVoice(app: Hono<AppBindings>, deps: VoiceRoutes) {
  app.get('/voice-status', async c => {
    const org = await deps.enabled(c.env, c.get('principal'));
    return c.json({ enabled: await estateVoiceEnabled(c.env, org) });
  });
  app.put('/voice-status', async c => {
    const principal = c.get('principal'), org = await deps.enabled(c.env, principal);
    const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(await boundedJson(c.req.raw, voiceControlJsonMaximumBytes));
    if (enabled && !c.env.DEEPGRAM_API_KEY) throw new HTTPException(503, { message: 'The transcription service has not been configured.' });
    const result = await c.env.DB.prepare(`UPDATE estate_settings SET voice_enabled=? WHERE organisation_id=? AND enabled=1
      AND EXISTS(SELECT 1 FROM memberships WHERE organisation_id=? AND user_id=? AND status='active' AND role IN ('admin','owner'))`)
      .bind(enabled ? 1 : 0, org, org, principal.userId).run();
    if (!result.meta.changes) throw new HTTPException(403, { message: 'Only an agency administrator can change voice intake.' });
    return c.json({ enabled });
  });
  app.get('/voice-drafts', async c => {
    const principal = c.get('principal'), org = await deps.enabled(c.env, principal);
    const propertyId = z.uuid().optional().parse(c.req.query('propertyId')) ?? null;
    if (propertyId) await checkedProperty(c.env, org, principal.userId, propertyId);
    const drafts = await c.env.DB.prepare(`SELECT id,property_id,filename,content_type,updated_at,expected_chunks FROM estate_voice_drafts
      WHERE organisation_id=? AND user_id=? AND property_id IS ? AND deleted_at IS NULL AND updated_at>?
      ORDER BY updated_at DESC LIMIT 25`).bind(org, principal.userId, propertyId, now() - draftLifetime).all<VoiceDraft>();
    return c.json({ drafts: await Promise.all(drafts.results.map(draft => draftView(c.env, draft))) });
  });
  app.get('/voice-drafts/:draftId', async c => {
    const principal = c.get('principal'), org = await deps.enabled(c.env, principal);
    const draft = await privateDraft(c.env, org, principal.userId, c.req.param('draftId'));
    if (!draft) throw new HTTPException(404, { message: 'Recording draft not found.' });
    if (draft.property_id) await checkedProperty(c.env, org, principal.userId, draft.property_id);
    return c.json({ draft: await draftView(c.env, draft) });
  });
  app.post('/voice-drafts/:draftId/bind', async c => {
    const principal = c.get('principal'), org = await deps.enabled(c.env, principal);
    const id = z.uuid().parse(c.req.param('draftId'));
    const { propertyId } = z.object({ propertyId: z.uuid() }).strict().parse(await boundedJson(c.req.raw, voiceControlJsonMaximumBytes));
    await checkedProperty(c.env, org, principal.userId, propertyId);
    const draft = await c.env.DB.prepare(`UPDATE estate_voice_drafts SET property_id=?,updated_at=?
      WHERE id=? AND organisation_id=? AND user_id=? AND deleted_at IS NULL AND updated_at>?
      AND (property_id IS NULL OR property_id=?)
      RETURNING id,property_id,filename,content_type,updated_at,expected_chunks`)
      .bind(propertyId, now(), id, org, principal.userId, now() - draftLifetime, propertyId).first<VoiceDraft>();
    if (!draft) throw new HTTPException(404, { message: 'The recording draft or property is no longer available.' });
    return c.json({ draft: await draftView(c.env, draft) });
  });
  app.put('/voice-drafts/:draftId/chunks/:index', async c => {
    const principal = c.get('principal'), org = await deps.enabled(c.env, principal);
    return writeChunk(c, org, principal.userId);
  });
  app.get('/voice-drafts/:draftId/chunks/:index', async c => {
    const principal = c.get('principal'), org = await deps.enabled(c.env, principal);
    const draft = await privateDraft(c.env, org, principal.userId, c.req.param('draftId'));
    const index = z.coerce.number().int().min(0).max(maximumChunks - 1).parse(c.req.param('index'));
    if (!draft) throw new HTTPException(404, { message: 'Recording draft not found.' });
    if (draft.property_id) await checkedProperty(c.env, org, principal.userId, draft.property_id);
    const chunk = await c.env.DB.prepare('SELECT storage_key,bytes FROM estate_voice_chunks WHERE draft_id=? AND chunk_index=?')
      .bind(draft.id, index).first<VoiceChunk>();
    if (!chunk) throw new HTTPException(404, { message: 'Recording chunk not found.' });
    const object = await c.env.FILES.get(chunk.storage_key);
    if (!object) throw new HTTPException(503, { message: 'A recording chunk could not be restored.' });
    return new Response(object.body, { headers: { 'content-type': draft.content_type, 'content-length': String(chunk.bytes), 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' } });
  });
  app.delete('/voice-drafts/:draftId', async c => {
    const principal = c.get('principal'), org = await deps.enabled(c.env, principal);
    const id = c.req.param('draftId');
    const result = await c.env.DB.prepare('UPDATE estate_voice_drafts SET deleted_at=? WHERE id=? AND organisation_id=? AND user_id=?')
      .bind(now(), id, org, principal.userId).run();
    if (result.meta.changes) await disposeDraft(c.env, org, id);
    return c.json({ ok: true });
  });
  app.post('/properties/:id/voice-notes', async c => {
    const principal = c.get('principal'), org = await deps.enabled(c.env, principal);
    return attachVoice(c, deps, org, principal.userId, c.req.param('id'));
  });
  app.get('/properties/:id/voice-notes', async c => {
    const principal = c.get('principal'), org = await deps.enabled(c.env, principal), propertyId = c.req.param('id');
    await checkedProperty(c.env, org, principal.userId, propertyId);
    const assets = await c.env.DB.prepare(`SELECT a.*,v.operation_key,v.fingerprint,v.draft_id,
      j.id AS job_id,j.status AS job_status,j.error AS job_error,j.created_at AS job_created_at,
      t.id AS transcript_id,t.revision AS transcript_revision,t.document_asset_id
      FROM estate_voice_notes v JOIN estate_assets a ON a.id=v.asset_id
      LEFT JOIN estate_jobs j ON j.id=(SELECT recent.id FROM estate_jobs recent
        WHERE recent.organisation_id=v.organisation_id AND recent.target_id=v.property_id
        AND recent.type='property_transcription' AND json_extract(recent.snapshot_json,'$.sourceAssetId')=v.asset_id
        ORDER BY recent.created_at DESC, recent.retry_of IS NOT NULL DESC, recent.id DESC LIMIT 1)
      LEFT JOIN estate_transcripts t ON t.id=(SELECT revision.id FROM estate_transcripts revision
        WHERE revision.source_asset_id=v.asset_id ORDER BY revision.revision DESC LIMIT 1)
      WHERE v.organisation_id=? AND v.property_id=? AND a.deleted_at IS NULL AND a.delete_requested_at IS NULL
      ORDER BY a.created_at DESC,a.id DESC LIMIT 50`)
      .bind(org, propertyId).all<VoiceAsset & {
        job_id: string | null; job_status: string; job_error: string | null; job_created_at: number;
        transcript_id: string | null; transcript_revision: number; document_asset_id: string;
      }>();
    return c.json({ notes: assets.results.map(asset => ({
      asset: assetView(asset),
      job: asset.job_id ? { id: asset.job_id, status: asset.job_status, error: asset.job_error, created_at: asset.job_created_at } : null,
      transcript: asset.transcript_id ? {
        id: asset.transcript_id, revision: asset.transcript_revision, sourceAssetId: asset.id, documentAssetId: asset.document_asset_id,
      } : null,
    })) });
  });
  app.get('/properties/:id/voice-notes/:assetId', async c => {
    const principal = c.get('principal'), org = await deps.enabled(c.env, principal), propertyId = c.req.param('id'), assetId = c.req.param('assetId');
    await checkedProperty(c.env, org, principal.userId, propertyId);
    const [asset, job, transcript] = await Promise.all([noteById(c.env, org, propertyId, assetId), latestJob(c.env, org, propertyId, assetId), latestTranscript(c.env, org, propertyId, assetId)]);
    return c.json({ asset: assetView(asset), job, transcript: transcript ? transcriptView(transcript) : null });
  });
  app.get('/properties/:id/voice-notes/:assetId/audio', async c => {
    const principal = c.get('principal'), org = await deps.enabled(c.env, principal);
    await checkedProperty(c.env, org, principal.userId, c.req.param('id'));
    return audioResponse(c, await noteById(c.env, org, c.req.param('id'), c.req.param('assetId')));
  });
  app.patch('/properties/:id/voice-notes/:assetId/transcript', async c => {
    const principal = c.get('principal'), org = await deps.enabled(c.env, principal);
    return correctTranscript(c, org, c.req.param('id'), c.req.param('assetId'), principal.userId);
  });
  app.post('/properties/:id/voice-notes/:assetId/extract', async c => {
    const principal = c.get('principal'), org = await deps.enabled(c.env, principal), propertyId = c.req.param('id'), assetId = c.req.param('assetId');
    await checkedProperty(c.env, org, principal.userId, propertyId);
    const input = z.object({ revision: z.number().int().positive(), transcriptRevision: z.number().int().positive().optional(), idempotencyKey: z.uuid() }).strict()
      .parse(await boundedJson(c.req.raw, voiceControlJsonMaximumBytes));
    await noteById(c.env, org, propertyId, assetId);
    const transcript = await latestTranscript(c.env, org, propertyId, assetId);
    if (!transcript) throw new HTTPException(409, { message: 'Review the transcript before suggesting property details.' });
    if (input.transcriptRevision !== undefined && input.transcriptRevision !== transcript.revision) {
      throw new HTTPException(409, { message: 'The transcript changed. Review its latest version before suggesting details.' });
    }
    return deps.extract(c, propertyId, transcript.document_asset_id, { revision: input.revision, idempotencyKey: input.idempotencyKey });
  });
}

async function activeVoiceSource(env: Env, jobId: string) {
  const source = await env.DB.prepare(`SELECT a.*,v.provider_json,j.attempts,j.actor_user_id FROM estate_jobs j
    JOIN estate_voice_notes v ON v.asset_id=json_extract(j.snapshot_json,'$.sourceAssetId')
      AND v.organisation_id=j.organisation_id AND v.property_id=j.target_id
    JOIN estate_assets a ON a.id=v.asset_id AND a.kind='voice_note' AND a.deleted_at IS NULL AND a.delete_requested_at IS NULL
    JOIN memberships m ON m.organisation_id=j.organisation_id AND m.user_id=j.actor_user_id AND m.status='active'
    JOIN estate_settings s ON s.organisation_id=j.organisation_id AND s.enabled=1
    JOIN organisations o ON o.id=j.organisation_id AND o.deleted_at IS NULL
    WHERE j.id=? AND j.type='property_transcription' AND j.status='running'`)
    .bind(jobId).first<VoiceAsset & { organisation_id: string; provider_json: string | null; attempts: number; actor_user_id: string }>();
  if (!source) return null;
  try {
    await checkedProperty(env, source.organisation_id, source.actor_user_id, source.property_id);
    return source;
  } catch (error) {
    if (error instanceof HTTPException && [403, 404].includes(error.status)) return null;
    throw error;
  }
}

const providerWordSchema = z.object({
  word: z.string().min(1).max(200), punctuated_word: z.string().min(1).max(200).optional(),
  start: z.number().nonnegative(), end: z.number().nonnegative(),
});
const providerResultSchema = z.object({
  results: z.object({ channels: z.array(z.object({ alternatives: z.array(z.object({
    words: z.array(providerWordSchema).max(30_000),
  })).min(1) })).min(1) }),
});

export function normaliseVoiceTranscript(raw: unknown, duration: number): TranscriptResult | null {
  const words = providerResultSchema.parse(raw).results.channels[0]!.alternatives[0]!.words;
  const segments: Segment[] = [];
  let active: Segment | undefined;
  for (const word of words) {
    if (word.start >= duration || word.end < word.start || (active && word.start < active.start)) continue;
    const text = (word.punctuated_word ?? word.word).trim();
    if (!text) continue;
    if (!active || word.start - active.end > 0.8 || word.end - active.start > 14 || active.text.length + text.length > 500 || /[.!?]$/.test(active.text)) {
      active = { id: String(segments.length + 1), start: word.start, end: Math.min(duration, word.end), text };
      segments.push(active);
    } else {
      active.end = Math.max(active.end, Math.min(duration, word.end));
      active.text += ' ' + text;
    }
  }
  return segments.length ? transcriptResultSchema.parse({ duration, segments }) : null;
}

export async function estateVoiceBroker(request: Request, env: Env, jobId: string, signal: AbortSignal, isCurrent: () => Promise<boolean>) {
  const source = await activeVoiceSource(env, jobId);
  if (!source || !await isCurrent()) return new Response('Stale voice job', { status: 403 });
  const path = new URL(request.url).pathname;
  if (request.method === 'GET' && path === '/voice/source') {
    const object = await env.FILES.get(source.storage_key);
    if (!object || object.size !== source.bytes || object.size > voiceMaximumBytes) return new Response('Recording unavailable', { status: 422 });
    return new Response(object.body, { headers: { 'content-type': source.content_type, 'content-length': String(object.size), 'cache-control': 'no-store' } });
  }
  if (request.method !== 'POST' || path !== '/voice/transcribe') return new Response('Not permitted', { status: 403 });
  const duration = Number(request.headers.get('x-audio-duration'));
  if (!Number.isFinite(duration) || duration <= 0 || duration > maximumDuration || request.headers.get('content-type') !== 'audio/flac') {
    return Response.json({ error: { code: 'unprocessable', message: 'Choose a supported recording of at most 20 minutes.' } }, { status: 422 });
  }
  if (source.provider_json) {
    await request.body?.cancel();
    return Response.json(transcriptResultSchema.parse(JSON.parse(source.provider_json)), { headers: { 'cache-control': 'no-store' } });
  }
  const secret = env.DEEPGRAM_API_KEY;
  if (!secret) return Response.json({ error: { code: 'unprocessable', message: 'The transcription service is not configured.' } }, { status: 422 });
  const length = Number(request.headers.get('content-length'));
  if (!Number.isSafeInteger(length) || length <= 0 || length > voiceMaximumBytes || !request.body) {
    return Response.json({ error: { code: 'unprocessable', message: 'The normalised recording exceeds the processing limit.' } }, { status: 422 });
  }
  const allowance = integerLimit(env.ESTATE_VOICE_DAILY_MINUTES, 120, 86400) * 60;
  const day = Math.floor(Date.now() / 86400000), seconds = Math.ceil(duration);
  await env.DB.prepare(`INSERT OR IGNORE INTO estate_voice_quota(source_asset_id,organisation_id,utc_day,seconds)
    SELECT ?,?,?,? WHERE ?+(SELECT COALESCE(SUM(seconds),0) FROM estate_voice_quota WHERE organisation_id=? AND utc_day=?)<=?`)
    .bind(source.id, source.organisation_id, day, seconds, seconds, source.organisation_id, day, allowance).run();
  const reservation = await env.DB.prepare('SELECT 1 FROM estate_voice_quota WHERE source_asset_id=? AND organisation_id=?').bind(source.id, source.organisation_id).first();
  if (!reservation) return Response.json({ error: { code: 'unprocessable', message: 'Your agency has reached its daily transcription limit. Retry tomorrow.' } }, { status: 422 });
  if (!await isCurrent() || !await activeVoiceSource(env, jobId)) return new Response('Stale voice job', { status: 403 });
  const body = new FixedLengthStream(length);
  const forwardingAbort = new AbortController();
  const forwarding = request.body.pipeTo(body.writable, { signal: AbortSignal.any([signal, forwardingAbort.signal]) }).catch(() => undefined);
  try {
    const response = await fetch('https://api.deepgram.com/v1/listen?model=nova-3&language=en&smart_format=true&mip_opt_out=true', {
      method: 'POST', headers: { authorization: `Token ${secret}`, 'content-type': 'audio/flac' }, body: body.readable,
      redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(240_000)]),
    });
    console.log(JSON.stringify({ event: 'estate_voice_provider_status', jobId, seconds, status: response.status, attempt: source.attempts }));
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429 || response.status >= 500) return Response.json({ error: { code: 'bad_gateway', message: 'Transcription is temporarily unavailable. Retry shortly.' } }, { status: 502 });
      return Response.json({ error: { code: 'unprocessable', message: 'The transcription service rejected the recording or its configuration.' } }, { status: 422 });
    }
    const raw: unknown = await boundedJson(response, 8 * 1024 * 1024);
    const result = normaliseVoiceTranscript(raw, duration);
    if (!result) return Response.json({ error: { code: 'unprocessable', message: 'No speech was detected. Add another recording or enter the details manually.' } }, { status: 422 });
    if (!await isCurrent() || !await activeVoiceSource(env, jobId)) return new Response('Stale voice job', { status: 403 });
    const committed = await env.DB.prepare(`UPDATE estate_voice_notes SET provider_json=COALESCE(provider_json,?)
      WHERE asset_id=? AND EXISTS(SELECT 1 FROM estate_jobs WHERE id=? AND attempts=? AND status='running') RETURNING provider_json`)
      .bind(JSON.stringify(result), source.id, jobId, source.attempts).first<{ provider_json: string }>();
    if (!committed) return new Response('Stale voice job', { status: 403 });
    return Response.json(transcriptResultSchema.parse(JSON.parse(committed.provider_json)), { headers: { 'cache-control': 'no-store' } });
  } finally {
    forwardingAbort.abort();
    await forwarding;
  }
}

export async function runEstateTranscription(env: Env, job: VoiceJob) {
  const source = await activeVoiceSource(env, job.id);
  if (!source) throw new Error('Permanent job failure: The recording or access is no longer available.');
  const raw = source.provider_json ? { result: JSON.parse(source.provider_json) as unknown }
    : await Promise.resolve(env.ESTATE_CONTAINERS.getByName(job.id).run(job.id, {
      type: 'property-transcription', organisationId: job.organisation_id, payload: {}, assets: [],
    }));
  const { result: { segments } } = z.object({ result: transcriptResultSchema }).parse(raw);
  if (!await activeVoiceSource(env, job.id)) throw new Error('Permanent job failure: The recording or CRM property is no longer available.');
  const staged = await stageTranscript(env, job.organisation_id, job.target_id, 1, segments);
  const ts = now();
  let retained = false;
  try {
    const result = await env.DB.batch([
      env.DB.prepare(`INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at,is_generated,generated_by_job_id)
        SELECT ?,j.organisation_id,j.target_id,'transcript',?,'text/plain',?,?,?,j.actor_user_id,?,1,j.id FROM estate_jobs j
        JOIN memberships m ON m.organisation_id=j.organisation_id AND m.user_id=j.actor_user_id AND m.status='active'
        JOIN estate_settings s ON s.organisation_id=j.organisation_id AND s.enabled=1
        JOIN organisations o ON o.id=j.organisation_id AND o.deleted_at IS NULL
        JOIN estate_assets a ON a.id=? AND a.organisation_id=j.organisation_id AND a.property_id=j.target_id AND a.deleted_at IS NULL AND a.delete_requested_at IS NULL
        WHERE j.id=? AND j.status='running' AND j.attempts=?
        AND NOT EXISTS(SELECT 1 FROM estate_transcripts WHERE source_asset_id=a.id)`)
        .bind(staged.documentId, staged.filename, staged.key, staged.bytes, staged.digest, ts, source.id, job.id, job.attempts),
      env.DB.prepare(`INSERT INTO estate_transcripts(id,organisation_id,property_id,source_asset_id,document_asset_id,revision,segments_json,created_by,created_at)
        SELECT ?,organisation_id,property_id,?,id,1,?,created_by,created_at FROM estate_assets WHERE id=?`)
        .bind(staged.id, source.id, JSON.stringify(segments), staged.documentId),
      env.DB.prepare(`UPDATE estate_jobs SET status='succeeded',result_json=?,error=NULL,finished_at=?,updated_at=?
        WHERE id=? AND status='running' AND attempts=? AND EXISTS(SELECT 1 FROM estate_transcripts WHERE id=?)`)
        .bind(JSON.stringify({ transcriptId: staged.id, sourceAssetId: source.id, revision: 1 }), ts, ts, job.id, job.attempts, staged.id),
    ]);
    retained = result[1]?.meta.changes === 1;
    if (!retained) throw new Error('Permanent job failure: The recording or access changed before the transcript could be saved.');
  } finally {
    if (!retained) await deleteEstateStorageObject(env, job.organisation_id, staged.key, staged.bytes);
  }
}

export async function enrichVoiceSuggestions<T extends { sourceAssetId: string; sourceText: string }>(
  env: Env, org: string, propertyId: string, suggestions: T[],
) {
  if (!suggestions.length) return suggestions;
  const documents = await env.DB.prepare(`SELECT t.* FROM estate_transcripts t
    JOIN estate_assets source ON source.id=t.source_asset_id AND source.deleted_at IS NULL AND source.delete_requested_at IS NULL
    WHERE t.organisation_id=? AND t.property_id=? AND t.document_asset_id IN (SELECT value FROM json_each(?))`)
    .bind(org, propertyId, JSON.stringify([...new Set(suggestions.map(item => item.sourceAssetId))])).all<VoiceTranscript>();
  if (!documents.results.length) return suggestions;
  const transcripts = new Map(documents.results.map(row => [row.document_asset_id, { row, segments: segmentsSchema.parse(JSON.parse(row.segments_json)) }]));
  const normalise = (value: string) => value.normalize('NFKC').toLocaleLowerCase('en').replace(/\s+/g, ' ').trim();
  return suggestions.map(suggestion => {
    const source = transcripts.get(suggestion.sourceAssetId);
    if (!source) return suggestion;
    const quote = normalise(suggestion.sourceText);
    if (!quote) return suggestion;
    for (const [index, start] of source.segments.entries()) {
      let text = normalise(start.text);
      let end = start;
      for (const next of source.segments.slice(index + 1, index + 4)) {
        if (text.includes(quote)) break;
        text += ' ' + normalise(next.text);
        end = next;
      }
      if (text.includes(quote)) {
        return { ...suggestion, voiceSource: { sourceAssetId: source.row.source_asset_id, transcriptRevision: source.row.revision, start: start.start, end: end.end } };
      }
    }
    return suggestion;
  });
}
