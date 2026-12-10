import { WorkerEntrypoint } from 'cloudflare:workers';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import {
  dshBrochureRenderRequestSchema,
  dshBrochureRenderResponseSchema,
  maximumBrochureAssetBytes,
  rendererArtifactBytesValid,
  rendererArtifactSchema,
  type DshBrochureRenderRequest,
} from './brochure-contract.js';
import { CataloguePhotoError, fetchCataloguePhoto } from './catalogue-photo.js';
import { bridgeCallerAuthorised } from './crm-bridge.js';
import { estateContentType } from './estate-content-type.js';
import { boundedBody, bytesToBase64, canonicalJsonString, integerLimit, jsonNoStore as json, now as epochNow, sha256Hex, gatewayIdentifier, decodeJsonBytes, boundedJson } from './security.js';
import type { Env } from './types.js';

const identifier = gatewayIdentifier(128);

function parseJson(value: string): unknown {
  return JSON.parse(value) as unknown;
}

const brochureRequest = dshBrochureRenderRequestSchema;
type BrochureInput = DshBrochureRenderRequest;
type CataloguePhoto = NonNullable<DshBrochureRenderRequest['marketing']['cataloguePhotos']>[number];
const maxBrochureSourceBytes = maximumBrochureAssetBytes;
const maxBrochureOutputBytes = maximumBrochureAssetBytes;
const failedBrochureRetentionSeconds = 30 * 24 * 60 * 60;
const crmBrochureCleanupBatchSize = 20;
// Durable Object alarms have a 15-minute wall-clock limit. The CRM container
// is capped below that in estate-container.ts; never let a stale claim outlive
// the alarm ceiling when an operator configures a larger general job timeout.
const crmBrochureAlarmSeconds = 15 * 60;
export const crmBrochureAlarmWorkMilliseconds = 12 * 60 * 1000;
type Reservation = { agency_id: string; idempotency_key: string; request_digest: string; job_id: string; status: string; attempts: number; snapshot_json: string; brand_json: string; issues_json: string; error: string|null; actor_user_id: string; updated_at: number };
const renderedFile = z.object({
  filename: z.string().min(1).max(255).refine(value => [...value].every(character => {
    const code = character.codePointAt(0); return character !== '/' && character !== '\\' && code !== undefined && code > 31 && code !== 127;
  })),
  kind: z.enum(['brochure', 'window-card', 'social', 'social-copy', 'preview', 'listing-copy', 'approval-email']),
  contentType: z.string().min(1).max(100), dataBase64: z.string().min(1),
}).strict();
const brochureIssue = z.object({ code: z.string().max(100), message: z.string().max(1000), blocking: z.boolean() }).strict();
const renderedOutput = z.object({
  result: z.object({ issues: z.array(brochureIssue).max(200).default([]) }).loose(),
  files: z.array(renderedFile).max(100),
}).strict();
const crmBrochureFooter = z.object({ showLicenceNumber: z.boolean(), contactLines: z.array(z.string()) }).loose();
const psraRegistrationLine = /^ *PSRA +(?:(?:licen[cs]e|registration)(?: +(?:number|no\.?))?|number|no\.?)(?: *[:#-] *| +)[0-9]{6} *$/iu;
const brochureAcknowledgementArtifact = z.object({
  id: identifier,
  kind: z.enum(['brochure', 'window_card', 'social', 'preview', 'listing_data', 'social_copy', 'approval_email']),
  filename: z.string().min(1).max(255),
  contentType: z.string().min(1).max(100),
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
  bytes: z.number().int().positive().max(maximumBrochureAssetBytes),
}).strict();
const brochureAcknowledgement = z.object({
  schemaVersion: z.literal(1),
  brochureId: identifier,
  artifacts: z.array(brochureAcknowledgementArtifact).min(1).max(100),
}).strict().superRefine((value, issue) => {
  if (new Set(value.artifacts.map(artifact => artifact.id)).size !== value.artifacts.length) {
    issue.addIssue({ code: 'custom', path: ['artifacts'], message: 'Acknowledged artifact identifiers must be unique' });
  }
});
type BrochureAcknowledgement = z.infer<typeof brochureAcknowledgement>;
const brochureAcknowledgementKey = 'dshDeliveryAcknowledgement';

async function sha256(value: string | Uint8Array): Promise<string> {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  return sha256Hex(bytes);
}
async function digestMatches(bytes: Uint8Array, expected: string): Promise<boolean> {
  const hex = await sha256(bytes);
  if (expected === hex) return true;
  const digestBytes = Uint8Array.from(hex.match(/.{2}/gu)!.map(value => Number.parseInt(value, 16)));
  let binary = ''; for (const byte of digestBytes) binary += String.fromCharCode(byte);
  return expected === btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}
// Legacy locale-sorted canonical form. Retained ONLY to (a) verify digests
// stored before the codepoint sort landed and (b) stamp the brand digest
// that crosses to CRM, whose digest stability must not change silently.
function legacyCanonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(legacyCanonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, legacyCanonical(item)]));
  return value;
}
function decode(value: string): Uint8Array {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) throw new Error('invalid base64');
  const raw = atob(value), bytes = new Uint8Array(raw.length); for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i); return bytes;
}
function dshAssetKind(kind: BrochureInput['assets'][number]['kind']): string { return ['photo','floor_plan','ber'].includes(kind) ? kind : 'other'; }

async function reservation(env: Env, agencyId: string, keyOrJob: string, byJob = false): Promise<Reservation | null> {
  return env.DB.prepare(`SELECT * FROM dsh_brochure_reservations WHERE agency_id=? AND ${byJob ? 'job_id' : 'idempotency_key'}=?`).bind(agencyId, keyOrJob).first<Reservation>();
}

const activeBrochureActor = `SELECT 1 FROM memberships m JOIN organisations o ON o.id=m.organisation_id
  WHERE m.organisation_id=? AND m.user_id=? AND m.status='active' AND o.deleted_at IS NULL`;
class BrochureActorInactive extends Error {
  constructor() { super('The brochure requester no longer has agency authority.'); }
}
class BrochurePermanentFailure extends Error {}
class BrochureStorageQuotaExceeded extends Error {}
class BrochurePreparationIncomplete extends Error {}
class BrochureAcknowledgementConflict extends Error {}
async function checkBrochureActor(env: Env, agencyId: string, userId: string): Promise<void> {
  if (!await env.DB.prepare(activeBrochureActor).bind(agencyId, userId).first()) throw new BrochureActorInactive();
}

function brochureStorageLimit(env: Env): number {
  return integerLimit(env.MAX_STORAGE_BYTES, 1024 * 1024 * 1024, 1024 * 1024 * 1024);
}

function crmBrochureStaleSeconds(env: Env): number {
  return Math.min(integerLimit(env.MAX_RUN_SECONDS, 900, 86400), crmBrochureAlarmSeconds);
}

const brochureStorageUsedSql = `
  COALESCE((SELECT SUM(bytes) FROM dsh_brochure_source_assets WHERE agency_id=?),0)
  + COALESCE((SELECT SUM(bytes) FROM dsh_brochure_files WHERE agency_id=?),0)
  + (SELECT COUNT(*) * ? FROM dsh_brochure_reservations
      WHERE agency_id=? AND status IN ('queued','running','retry'))`;

async function ensureBrochureStorageAvailable(env: Env, agencyId: string, additionalBytes: number): Promise<void> {
  const used = await env.DB.prepare(`SELECT ${brochureStorageUsedSql} AS bytes`)
    .bind(agencyId, agencyId, maxBrochureOutputBytes, agencyId).first<number>('bytes');
  if (!Number.isSafeInteger(used) || used! < 0 || used! + additionalBytes > brochureStorageLimit(env)) {
    throw new BrochureStorageQuotaExceeded('The agency brochure storage limit has been reached.');
  }
}

function sourceObjectPrefix(agencyId: string, jobId: string): string {
  return `crm-estate/${agencyId}/source/${jobId}/`;
}

function outputObjectPrefix(agencyId: string, jobId: string): string {
  return `crm-estate/${agencyId}/output/${jobId}/`;
}

function acknowledgedArtifactKind(kind: string): BrochureAcknowledgement['artifacts'][number]['kind'] | undefined {
  if (kind === 'window-card') return 'window_card';
  if (kind === 'listing-copy') return 'listing_data';
  if (kind === 'social-copy') return 'social_copy';
  if (kind === 'approval-email') return 'approval_email';
  return ['brochure', 'social', 'preview'].includes(kind)
    ? kind as 'brochure' | 'social' | 'preview'
    : undefined;
}

function sameAcknowledgement(left: BrochureAcknowledgement, right: BrochureAcknowledgement): boolean {
  const ordered = (value: BrochureAcknowledgement) => ({ ...value,
    artifacts: [...value.artifacts].sort((a, b) => a.id.localeCompare(b.id)) });
  return JSON.stringify(ordered(left)) === JSON.stringify(ordered(right));
}

function storedAcknowledgement(row: Reservation): BrochureAcknowledgement | null {
  const snapshot = JSON.parse(row.snapshot_json) as Record<string, unknown>;
  const parsed = brochureAcknowledgement.safeParse(snapshot[brochureAcknowledgementKey]);
  return parsed.success ? parsed.data : null;
}

async function finishPreparedBrochure(env: Env, row: Reservation): Promise<Reservation> {
  if (row.status !== 'running' || row.attempts !== 0) return row;
  const sources = await env.DB.prepare(`SELECT storage_key,bytes,digest FROM dsh_brochure_source_assets
    WHERE agency_id=? AND job_id=?`).bind(row.agency_id, row.job_id).all<{ storage_key: string; bytes: number; digest: string }>();
  const prefix = sourceObjectPrefix(row.agency_id, row.job_id);
  if (sources.results.some(source => !source.storage_key.startsWith(prefix))) {
    throw new BrochurePermanentFailure('Unsafe brochure source storage key');
  }
  for (const source of sources.results) {
    const object = await env.FILES.get(source.storage_key);
    if (!object || object.size !== source.bytes) {
      if (object) await object.body.cancel();
      throw new BrochurePreparationIncomplete('The brochure source upload is incomplete.');
    }
    const bytes = new Uint8Array(await object.arrayBuffer());
    if (bytes.length !== source.bytes || !await digestMatches(bytes, source.digest)) {
      throw new BrochurePreparationIncomplete('The brochure source upload failed integrity validation.');
    }
  }
  await env.DB.prepare("UPDATE dsh_brochure_reservations SET status='queued',updated_at=? WHERE agency_id=? AND job_id=? AND status='running' AND attempts=0")
    .bind(epochNow(), row.agency_id, row.job_id).run();
  return (await reservation(env, row.agency_id, row.job_id, true))!;
}

function renderResponse(value: unknown, status = 200): Response {
  const parsed = dshBrochureRenderResponseSchema.safeParse(value);
  return parsed.success ? json(parsed.data, status) : json({ error: { code: 'bad_gateway', message: 'The estate renderer returned an invalid job result.' } }, 502);
}

async function brochureResult(env: Env, row: Reservation): Promise<Response> {
  await checkBrochureActor(env, row.agency_id, row.actor_user_id);
  const brand = parseJson(row.brand_json);
  if (['queued','running','retry'].includes(row.status)) return renderResponse({ status: 'accepted', jobId: row.job_id, brand }, 202);
  if (row.status === 'blocked') {
    return renderResponse({ status: 'blocked', jobId: row.job_id, brand, issues: parseJson(row.issues_json) });
  }
  if (row.status !== 'succeeded') return renderResponse({ status: 'failed', jobId: row.job_id, error: row.error || 'Estate render job failed.' });
  const files = await env.DB.prepare('SELECT id,kind,filename,content_type,storage_key,bytes,digest FROM dsh_brochure_files WHERE job_id=? AND agency_id=? ORDER BY created_at,id').bind(row.job_id, row.agency_id).all<{ id: string; kind: string; filename: string; content_type: string; storage_key: string; bytes: number; digest: string }>();
  const artifacts = [];
  let totalBytes = 0;
  for (const file of files.results) {
    const kind = acknowledgedArtifactKind(file.kind);
    if (!kind) continue;
    const object = await env.FILES.get(file.storage_key); if (!object) return json({ status: 'failed', jobId: row.job_id, error: 'A rendered estate file is unavailable.' });
    totalBytes += file.bytes;
    if (file.bytes < 1 || totalBytes > maximumBrochureAssetBytes || object.size !== file.bytes) {
      await object.body.cancel();
      return json({ status: 'failed', jobId: row.job_id, error: 'A rendered estate file failed integrity validation.' });
    }
    const bytes = new Uint8Array(await object.arrayBuffer());
    const artifact = { id: file.id, kind, filename: file.filename, contentType: file.content_type, digest: file.digest, dataBase64: bytesToBase64(bytes) };
    const parsedArtifact = rendererArtifactSchema.safeParse(artifact);
    if (bytes.length !== file.bytes || !await digestMatches(bytes, file.digest)
      || !parsedArtifact.success || !await rendererArtifactBytesValid(parsedArtifact.data, bytes)) {
      return json({ status: 'failed', jobId: row.job_id, error: 'A rendered estate file failed integrity validation.' });
    }
    artifacts.push(parsedArtifact.data);
  }
  await checkBrochureActor(env, row.agency_id, row.actor_user_id);
  return renderResponse({ status: 'ready', jobId: row.job_id, brand, artifacts, issues: parseJson(row.issues_json) });
}

async function startBrochure(env: Env, agencyId: string, input: BrochureInput, requestDigest: string): Promise<Reservation> {
  const existing = await reservation(env, agencyId, input.idempotencyKey);
  if (existing) {
    if (existing.request_digest !== requestDigest) throw new Error('idempotency conflict');
    return finishPreparedBrochure(env, existing);
  }
  const brandRow = await env.DB.prepare("SELECT id,version,revision,specification_json,source_asset_ids FROM estate_brand_versions WHERE organisation_id=? AND status='active'").bind(agencyId).first<{ id: string; version: number; revision: number; specification_json: string; source_asset_ids: string }>();
  if (!brandRow) throw new Error('active brand required');
  const specification = parseJson(brandRow.specification_json);
  const sourceAssetIds = z.array(identifier).max(100).parse(JSON.parse(brandRow.source_asset_ids || '[]'));
  const brand = { id: brandRow.id, version: brandRow.version, revision: brandRow.revision, status: 'active', specification, digest: await sha256(JSON.stringify(legacyCanonical(specification))) };
  await checkBrochureActor(env, agencyId, input.requestedBy);
  // Reserve the maximum renderer output before downloading or copying inputs.
  // The final insert repeats this check atomically against all durable reservations.
  await ensureBrochureStorageAvailable(env, agencyId, maxBrochureOutputBytes);
  const strictPhotoSelection = input.marketing.cataloguePhotos !== undefined;
  if (strictPhotoSelection && (input.marketing.cataloguePhotoUrls || input.assets.some(item => item.kind === 'photo'))) throw new TypeError('unexpected gallery or document photo');
  const cataloguePhotos: CataloguePhoto[] = input.marketing.cataloguePhotos ?? (input.marketing.cataloguePhotoUrls ?? []).map(url => ({ url }));
  if (cataloguePhotos.length !== new Set(cataloguePhotos.map(photo => photo.url)).size) throw new TypeError('duplicate gallery photo');
  if (input.assets.length + cataloguePhotos.length + sourceAssetIds.length > 100) throw new CataloguePhotoError('too_large', 'The selected photos, documents and required brand files exceed the 100-file limit. Deselect some files and try again.');
  const jobId = crypto.randomUUID(), now = epochNow();
  type SourceMetadata = Pick<BrochureInput['assets'][number], 'filename' | 'kind' | 'contentType' | 'digest'>;
  const stored: Array<{ id: string; key: string; size: number; item: SourceMetadata; bytes: Uint8Array }> = [];
  function stage(item: SourceMetadata, bytes: Uint8Array) {
    const id = crypto.randomUUID(), key = `crm-estate/${agencyId}/source/${jobId}/${id}-${item.digest}-${encodeURIComponent(item.filename)}`;
    stored.push({ id, key, size: bytes.length, item, bytes });
    return id;
  }
  let committed = false;
  try {
    let total = 0;
    for (const item of input.assets) {
      if (item.dataBase64.length > Math.ceil((maxBrochureSourceBytes - total) / 3) * 4 + 4) throw new Error('asset mismatch');
      const bytes = decode(item.dataBase64); total += bytes.length;
      if (item.bytes !== bytes.length || total > maxBrochureSourceBytes || !await digestMatches(bytes, item.digest)) throw new Error('asset mismatch');
      stage(item, bytes);
    }
    const brochurePhotoOrder: string[] = [];
    const brochurePhotoLabels: Record<string, string> = {};
    for (const { url, roomLabel } of cataloguePhotos) {
      const { bytes, ...item } = await fetchCataloguePhoto(url, maxBrochureSourceBytes - total);
      total += bytes.length;
      const id = stage({ ...item, kind: 'photo', digest: await sha256(bytes) }, bytes);
      brochurePhotoOrder.push(id);
      if (roomLabel) brochurePhotoLabels[id] = roomLabel;
    }
    const snapshot = {
      property: input.marketing.property, brand, assetIds: stored.map(item => item.id), brandAssetIds: sourceAssetIds, crmSource: input.marketing.source,
      ...(strictPhotoSelection ? { brochurePhotoSelectionStrict: true, brochurePhotoOrder, brochurePhotoLabels }
        : brochurePhotoOrder.length ? { brochurePhotoOrder } : {}),
    };
    await checkBrochureActor(env, agencyId, input.requestedBy);
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO dsh_brochure_reservations(
          agency_id,idempotency_key,request_digest,job_id,status,snapshot_json,brand_json,actor_user_id,created_at,updated_at
        ) SELECT ?,?,?,?,'running',?,?,?,?,?
        WHERE ? + ${brochureStorageUsedSql} <= ?`)
        .bind(agencyId, input.idempotencyKey, requestDigest, jobId, JSON.stringify(snapshot), JSON.stringify(brand), input.requestedBy, now, now,
          total + maxBrochureOutputBytes, agencyId, agencyId, maxBrochureOutputBytes, agencyId, brochureStorageLimit(env)),
      ...stored.map(({ id, key, size, item }) => env.DB.prepare(`INSERT INTO dsh_brochure_source_assets(
          id,agency_id,job_id,filename,kind,content_type,storage_key,bytes,digest,created_at
        ) SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(
          SELECT 1 FROM dsh_brochure_reservations WHERE agency_id=? AND job_id=?
        )`).bind(id, agencyId, jobId, item.filename, dshAssetKind(item.kind), item.contentType, key, size, item.digest, now, agencyId, jobId)),
    ]);
    const created = await reservation(env, agencyId, input.idempotencyKey);
    if (!created) throw new BrochureStorageQuotaExceeded('The agency brochure storage limit has been reached.');
    if (created.job_id !== jobId) {
      if (created.request_digest !== requestDigest) throw new Error('idempotency conflict');
      return created;
    }
    committed = true;
    for (const item of stored) {
      await env.FILES.put(item.key, item.bytes, { httpMetadata: { contentType: item.item.contentType } });
    }
    return await finishPreparedBrochure(env, created);
  } catch (error) {
    const raced = await reservation(env, agencyId, input.idempotencyKey);
    if (raced && raced.job_id !== jobId) {
      if (raced.request_digest !== requestDigest) throw new Error('idempotency conflict', { cause: error });
      return raced;
    }
    // Once the rows exist, retain them as the durable inventory for any R2
    // writes that completed before an exception. Failed-job retention can then
    // remove every exact key without creating an untracked object.
    if (committed) {
      await env.DB.prepare("UPDATE dsh_brochure_reservations SET status='failed',error=?,updated_at=? WHERE agency_id=? AND job_id=? AND status='running' AND attempts=0")
        .bind((error instanceof Error ? error.message : 'Source upload failed').slice(0, 1000), epochNow(), agencyId, jobId).run();
    }
    throw error;
  }
}

async function blockBrochure(env: Env, claim: Reservation, issues: z.infer<typeof brochureIssue>[], message: string): Promise<Reservation> {
  await env.DB.prepare("UPDATE dsh_brochure_reservations SET status='blocked',issues_json=?,error=?,updated_at=? WHERE agency_id=? AND job_id=? AND status='running' AND attempts=?")
    .bind(JSON.stringify(issues), message, epochNow(), claim.agency_id, claim.job_id, claim.attempts).run();
  return (await reservation(env, claim.agency_id, claim.job_id, true))!;
}

async function clearTrackedBrochureOutputs(env: Env, agencyId: string, jobId: string, claimedAttempts?: number): Promise<void> {
  if (claimedAttempts !== undefined) {
    // A superseded attempt must not delete outputs staged by the attempt that
    // now owns the job. Only the current running claim may clear outputs.
    const current = await env.DB.prepare(`SELECT 1 AS owned FROM dsh_brochure_reservations
      WHERE agency_id=? AND job_id=? AND status='running' AND attempts=?`)
      .bind(agencyId, jobId, claimedAttempts).first('owned');
    if (current !== 1) return;
  }
  const files = await env.DB.prepare(`SELECT storage_key FROM dsh_brochure_files
    WHERE agency_id=? AND job_id=?`).bind(agencyId, jobId).all<{ storage_key: string }>();
  const prefix = outputObjectPrefix(agencyId, jobId);
  if (files.results.some(file => !file.storage_key.startsWith(prefix))) {
    throw new BrochurePermanentFailure('Unsafe brochure output storage key');
  }
  // Delete objects first. If any deletion fails every row remains a durable,
  // quota-counted inventory and the next retry can safely repeat the deletes.
  await Promise.all(files.results.map(file => env.FILES.delete(file.storage_key)));
  await env.DB.prepare('DELETE FROM dsh_brochure_files WHERE agency_id=? AND job_id=?')
    .bind(agencyId, jobId).run();
}

async function processBrochure(env: Env, row: Reservation, deadlineAt: number): Promise<Reservation> {
  const now = epochNow();
  const claimed = await env.DB.prepare("UPDATE dsh_brochure_reservations SET status='running',attempts=attempts+1,updated_at=? WHERE agency_id=? AND job_id=? AND attempts<3 AND (status IN ('queued','retry') OR (status='running' AND updated_at<?)) RETURNING *")
    .bind(now, row.agency_id, row.job_id, now - crmBrochureStaleSeconds(env)).first<Reservation>();
  if (!claimed) return (await reservation(env, row.agency_id, row.job_id, true))!;
  try {
    await checkBrochureActor(env, row.agency_id, claimed.actor_user_id);
    await clearTrackedBrochureOutputs(env, row.agency_id, row.job_id, claimed.attempts);
    const snapshot = JSON.parse(claimed.snapshot_json) as { brand: { specification: Record<string, unknown> }; brandAssetIds?: string[] };
    const footer = crmBrochureFooter.safeParse(snapshot.brand?.specification?.footer);
    const psraLines = footer.success ? footer.data.contactLines.filter(line => /\bPSRA\b/iu.test(line)) : [];
    if (!footer.success || psraLines.length !== 1 || !psraRegistrationLine.test(psraLines[0]!)) {
      const issue = psraLines.length > 1
        ? { code: 'psra_registration_number_conflict', message: 'The approved brand footer must contain only one PSRA registration number line.', blocking: true }
        : { code: 'psra_registration_number_required', message: 'Add an explicitly labelled six-digit PSRA registration number to a dedicated footer contact line and approve the brand.', blocking: true };
      return await blockBrochure(env, claimed, [issue], issue.message);
    }
    // The approved contact line supplies the number. Skip the renderer's separate licence field.
    const renderBrand = { ...snapshot.brand, specification: { ...snapshot.brand.specification, footer: { ...footer.data, showLicenceNumber: false } } };
    const sources = await env.DB.prepare('SELECT id,filename,kind,content_type,storage_key,bytes,digest FROM dsh_brochure_source_assets WHERE agency_id=? AND job_id=? ORDER BY id')
      .bind(row.agency_id, row.job_id).all<{id:string;filename:string;kind:string;content_type:string;storage_key:string;bytes:number;digest:string}>();
    const brandIds = z.array(identifier).max(100).parse(snapshot.brandAssetIds ?? []);
    const brandRows = brandIds.length ? await env.DB.prepare(`SELECT id,filename,kind,content_type,storage_key,bytes,digest FROM estate_assets WHERE organisation_id=? AND brand_version_id IS NOT NULL AND deleted_at IS NULL AND delete_requested_at IS NULL AND is_generated=0 AND id IN (${brandIds.map(() => '?').join(',')})`)
      .bind(row.agency_id, ...brandIds).all<{id:string;filename:string;kind:string;content_type:string;storage_key:string;bytes:number;digest:string}>() : { results: [] };
    if (brandRows.results.length !== new Set(brandIds).size || sources.results.length + brandRows.results.length > 100) throw new Error('A snapshotted brand asset is unavailable');
    const assets = [];
    let total = 0;
    for (const source of [...sources.results, ...brandRows.results]) {
      const object = await env.FILES.get(source.storage_key); if (!object) throw new Error('CRM brochure source is unavailable');
      if (source.bytes < 1 || object.size !== source.bytes) {
        await object.body.cancel();
        throw new BrochurePermanentFailure('A snapshotted render asset failed integrity validation');
      }
      const bytes = new Uint8Array(await object.arrayBuffer()); total += bytes.length;
      if (bytes.length !== source.bytes || !await digestMatches(bytes, source.digest)) {
        throw new BrochurePermanentFailure('A snapshotted render asset failed integrity validation');
      }
      if (total > 20 * 1024 * 1024) throw new BrochurePermanentFailure('The snapshotted render assets exceed the renderer limit');
      assets.push({ id: source.id, filename: source.filename, kind: source.kind, contentType: estateContentType(source.content_type, source.filename), dataBase64: bytesToBase64(bytes) });
    }
    await checkBrochureActor(env, row.agency_id, claimed.actor_user_id);
    const output = renderedOutput.parse(await Promise.resolve(env.ESTATE_CONTAINERS.getByName(row.job_id).runCrm(row.job_id, {
      type: 'campaign-render', organisationId: row.agency_id, payload: { ...snapshot, brand: renderBrand }, assets,
    }, deadlineAt)));
    await checkBrochureActor(env, row.agency_id, claimed.actor_user_id);
    const blocking = output.result.issues.find(issue => issue.blocking);
    if (blocking) {
      return await blockBrochure(env, claimed, output.result.issues, blocking.message);
    }
    const ts = epochNow();
    const currentClaim = `SELECT 1 FROM dsh_brochure_reservations
      WHERE agency_id=? AND job_id=? AND status='running' AND attempts=? AND EXISTS (${activeBrochureActor})`;
    const claimBindings = [row.agency_id, row.job_id, claimed.attempts, row.agency_id, claimed.actor_user_id];
    let generatedBytes = 0;
    const validatedFiles = [];
    for (const file of output.files) {
      const bytes = decode(file.dataBase64); generatedBytes += bytes.length;
      if (generatedBytes > maxBrochureOutputBytes) throw new BrochurePermanentFailure('The rendered brochure pack exceeds the output limit');
      const kind = file.kind === 'window-card' ? 'window_card'
        : file.kind === 'listing-copy' ? 'listing_data'
        : file.kind === 'social-copy' ? 'social_copy'
        : file.kind === 'approval-email' ? 'approval_email'
        : file.kind;
      const id = crypto.randomUUID(), hash = await sha256(bytes);
      const artifact = { id, kind, filename: file.filename, contentType: file.contentType, digest: hash, dataBase64: file.dataBase64 };
      const parsedArtifact = rendererArtifactSchema.safeParse(artifact);
      if (!parsedArtifact.success || !await rendererArtifactBytesValid(parsedArtifact.data, bytes)) {
        throw new BrochurePermanentFailure('The renderer returned an invalid artifact');
      }
      validatedFiles.push({ file, artifact: parsedArtifact.data, bytes });
    }
    const complete = dshBrochureRenderResponseSchema.safeParse({
      status: 'ready', jobId: row.job_id, brand: parseJson(claimed.brand_json),
      artifacts: validatedFiles.map(item => item.artifact), issues: output.result.issues,
    });
    if (!complete.success) throw new BrochurePermanentFailure('The renderer returned an incomplete artifact manifest');
    const fileRows = validatedFiles.map(({ file, artifact, bytes }) => {
      const key = `crm-estate/${row.agency_id}/output/${row.job_id}/${artifact.id}-${artifact.digest}-${encodeURIComponent(file.filename)}`;
      return { file, artifact, bytes, key };
    });
    const inserted = await env.DB.batch(fileRows.map(({ file, artifact, bytes, key }) =>
      env.DB.prepare(`INSERT INTO dsh_brochure_files SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS (${currentClaim}) RETURNING id`)
        .bind(artifact.id, row.agency_id, row.job_id, file.kind, file.filename, file.contentType, key, bytes.length, artifact.digest, ts, ...claimBindings)));
    if (inserted.some(result => result.results.length !== 1)) {
      await checkBrochureActor(env, row.agency_id, claimed.actor_user_id);
      throw new Error('CRM brochure claim changed before output staging');
    }
    for (const { file, bytes, key } of fileRows) {
      await env.FILES.put(key, bytes, { httpMetadata: { contentType: file.contentType } });
    }
    const committed = (await env.DB.prepare(`UPDATE dsh_brochure_reservations SET status='succeeded',issues_json=?,error=NULL,updated_at=?
      WHERE agency_id=? AND job_id=? AND status='running' AND attempts=? AND EXISTS (${activeBrochureActor}) RETURNING job_id`)
      .bind(JSON.stringify(output.result.issues), ts, ...claimBindings).run()).results.length;
    if (!committed) {
      await checkBrochureActor(env, row.agency_id, claimed.actor_user_id);
      throw new Error('CRM brochure claim changed before output commit');
    }
  } catch (error) {
    try { await clearTrackedBrochureOutputs(env, row.agency_id, row.job_id, claimed.attempts); }
    catch (cleanupError) {
      console.warn(JSON.stringify({ event: 'dsh_brochure_output_cleanup_failed', agencyId: row.agency_id,
        jobId: row.job_id, category: cleanupError instanceof Error ? cleanupError.name : 'Unknown' }));
    }
    const message = (error instanceof Error ? error.message : 'Render failed').slice(0, 1000);
    const retry = !(error instanceof BrochureActorInactive || error instanceof BrochurePermanentFailure
      || message.startsWith('Permanent job failure:')) && claimed.attempts < 3;
    await env.DB.prepare("UPDATE dsh_brochure_reservations SET status=?,error=?,updated_at=? WHERE agency_id=? AND job_id=? AND status='running' AND attempts=?")
      .bind(retry ? 'retry' : 'failed', message, epochNow(), row.agency_id, row.job_id, claimed.attempts).run();
  } finally { await env.ESTATE_CONTAINERS.getByName(row.job_id).cancel().catch(() => {}); }
  return (await reservation(env, row.agency_id, row.job_id, true))!;
}

export interface CrmBrochureJobResult { status: string; retryAt: number | null }

/** Execute one CRM brochure from a Durable Object alarm and describe any required re-arm. */
export async function runCrmBrochureJob(env: Env, agencyId: string, jobId: string,
  deadlineAt = Date.now() + crmBrochureAlarmWorkMilliseconds): Promise<CrmBrochureJobResult> {
  let row = await reservation(env, agencyId, jobId, true);
  if (!row) return { status: 'missing', retryAt: null };
  const staleAfter = crmBrochureStaleSeconds(env);
  const nowSeconds = epochNow();
  if (row.status === 'running' && row.attempts >= 3 && row.updated_at < nowSeconds - staleAfter) {
    await env.DB.prepare(`UPDATE dsh_brochure_reservations
      SET status='failed',error='The brochure render could not be recovered.',updated_at=?
      WHERE agency_id=? AND job_id=? AND status='running' AND attempts>=3 AND updated_at=?`)
      .bind(nowSeconds, agencyId, jobId, row.updated_at).run();
    row = (await reservation(env, agencyId, jobId, true))!;
  } else if (['queued', 'retry', 'running'].includes(row.status)) {
    row = await processBrochure(env, row, deadlineAt);
  }
  if (row.status === 'queued') return { status: row.status, retryAt: Date.now() + 1_000 };
  if (row.status === 'retry') {
    return { status: row.status, retryAt: Date.now() + Math.min(300_000, 1_000 * 2 ** Math.max(1, row.attempts)) };
  }
  if (row.status === 'running') {
    return { status: row.status, retryAt: (row.updated_at + staleAfter + 1) * 1_000 };
  }
  return { status: row.status, retryAt: null };
}

async function cleanupFailedCrmBrochures(env: Env): Promise<unknown[]> {
  const cutoff = epochNow() - failedBrochureRetentionSeconds;
  const total = await env.DB.prepare(`SELECT COUNT(*) AS total FROM dsh_brochure_reservations
    WHERE status='failed' AND updated_at<?`).bind(cutoff).first<number>('total') ?? 0;
  const offset = total > crmBrochureCleanupBatchSize
    ? (Math.floor(Date.now() / 3_600_000) * crmBrochureCleanupBatchSize) % total
    : 0;
  const load = (limit: number, start: number) => env.DB.prepare(`SELECT agency_id,job_id,updated_at
    FROM dsh_brochure_reservations WHERE status='failed' AND updated_at<?
    ORDER BY updated_at,agency_id,job_id LIMIT ? OFFSET ?`)
    .bind(cutoff, limit, start).all<{ agency_id: string; job_id: string; updated_at: number }>();
  const first = await load(Math.min(total, crmBrochureCleanupBatchSize), offset);
  const wrapped = first.results.length < Math.min(total, crmBrochureCleanupBatchSize)
    ? await load(Math.min(total, crmBrochureCleanupBatchSize) - first.results.length, 0)
    : { results: [] };
  const expired = [...first.results, ...wrapped.results];
  const failures: unknown[] = [];
  await Promise.all(expired.map(async row => {
    try {
      const stored = await env.DB.prepare(`SELECT storage_key,'source' AS storage_type FROM dsh_brochure_source_assets WHERE agency_id=? AND job_id=?
        UNION ALL SELECT storage_key,'output' AS storage_type FROM dsh_brochure_files WHERE agency_id=? AND job_id=?`)
        .bind(row.agency_id, row.job_id, row.agency_id, row.job_id).all<{ storage_key: string; storage_type: 'source'|'output' }>();
      if (stored.results.some(item => !item.storage_key.startsWith(item.storage_type === 'source'
        ? sourceObjectPrefix(row.agency_id, row.job_id)
        : outputObjectPrefix(row.agency_id, row.job_id)))) {
        throw new Error('Unsafe brochure storage key');
      }
      await Promise.all(stored.results.map(item => env.FILES.delete(item.storage_key)));
      await env.DB.prepare(`DELETE FROM dsh_brochure_reservations
        WHERE agency_id=? AND job_id=? AND status='failed' AND updated_at=?`)
        .bind(row.agency_id, row.job_id, row.updated_at).run();
    } catch (error) {
      failures.push(error);
      console.warn(JSON.stringify({ event: 'dsh_brochure_retention_failed', agencyId: row.agency_id,
        jobId: row.job_id, category: error instanceof Error ? error.name : 'Unknown' }));
    }
  }));
  return failures;
}

/** Recover CRM brochure alarms and apply the conservative failed-job retention policy. */
export async function processCrmBrochureJobs(env: Env): Promise<void> {
  const failures: unknown[] = [];
  try {
    failures.push(...await cleanupFailedCrmBrochures(env));
  } catch (error) {
    failures.push(error);
    console.error(JSON.stringify({ event: 'dsh_brochure_retention_scan_failed',
      category: error instanceof Error ? error.name : 'Unknown' }));
  }
  const stale = epochNow() - crmBrochureStaleSeconds(env) - 1;
  try {
    const reconcileBatchSize = 50;
    const total = await env.DB.prepare(`SELECT COUNT(*) AS total FROM dsh_brochure_reservations
      WHERE status IN ('queued','retry') OR (status='running' AND updated_at<?)`)
      .bind(stale).first<number>('total') ?? 0;
    const offset = total > reconcileBatchSize
      ? (Math.floor(Date.now() / 3_600_000) * reconcileBatchSize) % total
      : 0;
    const load = (limit: number, start: number) => env.DB.prepare(`SELECT agency_id,job_id
      FROM dsh_brochure_reservations
      WHERE status IN ('queued','retry') OR (status='running' AND updated_at<?)
      ORDER BY updated_at,agency_id,job_id LIMIT ? OFFSET ?`).bind(stale, limit, start)
      .all<{ agency_id: string; job_id: string }>();
    const first = await load(Math.min(total, reconcileBatchSize), offset);
    const wrapped = first.results.length < Math.min(total, reconcileBatchSize)
      ? await load(Math.min(total, reconcileBatchSize) - first.results.length, 0)
      : { results: [] };
    await Promise.all([...first.results, ...wrapped.results].map(async row => {
      try {
        await env.ESTATE_JOBS.getByName(row.job_id).enqueueCrm(row.agency_id, row.job_id);
      } catch (error) {
        failures.push(error);
        console.error(JSON.stringify({ event: 'dsh_brochure_rearm_failed', agencyId: row.agency_id,
          jobId: row.job_id, category: error instanceof Error ? error.name : 'Unknown' }));
      }
    }));
  } catch (error) {
    failures.push(error);
    console.error(JSON.stringify({ event: 'dsh_brochure_reconciliation_scan_failed',
      category: error instanceof Error ? error.name : 'Unknown' }));
  }
  if (failures.length) throw new AggregateError(failures, 'CRM brochure maintenance completed with failures.');
}

async function acknowledgeBrochure(env: Env, agencyId: string, jobId: string, input: BrochureAcknowledgement): Promise<Response> {
  let row = await reservation(env, agencyId, jobId, true);
  if (!row) return json({ error: { code: 'not_found', message: 'Job not found.' } }, 404);
  const snapshot = JSON.parse(row.snapshot_json) as Record<string, unknown>;
  const existing = storedAcknowledgement(row);
  if (existing) {
    if (!sameAcknowledgement(existing, input)) throw new BrochureAcknowledgementConflict('The acknowledgement does not match the consumed brochure pack.');
    return json({ status: 'acknowledged', jobId });
  }
  if (Object.hasOwn(snapshot, brochureAcknowledgementKey)) {
    throw new BrochureAcknowledgementConflict('The stored brochure acknowledgement is invalid.');
  }
  const source = snapshot.crmSource as { brochureId?: unknown } | undefined;
  if (row.status !== 'succeeded' || source?.brochureId !== input.brochureId) {
    throw new BrochureAcknowledgementConflict('The acknowledgement does not match a completed brochure job.');
  }
  const files = await env.DB.prepare(`SELECT id,kind,filename,content_type,storage_key,bytes,digest
    FROM dsh_brochure_files WHERE agency_id=? AND job_id=? ORDER BY id`)
    .bind(agencyId, jobId).all<{ id: string; kind: string; filename: string; content_type: string; storage_key: string; bytes: number; digest: string }>();
  const persistedArtifacts = files.results.map(file => {
    const kind = acknowledgedArtifactKind(file.kind);
    if (!kind) throw new BrochureAcknowledgementConflict('The persisted brochure manifest is invalid.');
    return brochureAcknowledgementArtifact.parse({ id: file.id, kind, filename: file.filename,
      contentType: file.content_type, bytes: file.bytes, digest: file.digest });
  });
  const persisted = brochureAcknowledgement.parse({ schemaVersion: 1, brochureId: input.brochureId, artifacts: persistedArtifacts });
  if (!sameAcknowledgement(persisted, input)) {
    throw new BrochureAcknowledgementConflict('The acknowledgement does not contain the complete persisted brochure manifest.');
  }
  const sources = await env.DB.prepare(`SELECT storage_key FROM dsh_brochure_source_assets
    WHERE agency_id=? AND job_id=?`).bind(agencyId, jobId).all<{ storage_key: string }>();
  if (sources.results.some(item => !item.storage_key.startsWith(sourceObjectPrefix(agencyId, jobId)))
    || files.results.some(item => !item.storage_key.startsWith(outputObjectPrefix(agencyId, jobId)))) {
    throw new BrochureAcknowledgementConflict('The brochure storage inventory is unsafe.');
  }
  // The CRM has durably copied this exact manifest. Delete every object before
  // removing its database inventory; a partial R2 failure leaves all rows for
  // an idempotent retry. The reservation remains as the idempotency tombstone.
  await Promise.all([...sources.results, ...files.results].map(item => env.FILES.delete(item.storage_key)));
  const nextSnapshot = JSON.stringify({ ...snapshot, [brochureAcknowledgementKey]: input });
  await env.DB.batch([
    env.DB.prepare(`UPDATE dsh_brochure_reservations SET snapshot_json=?,updated_at=?
      WHERE agency_id=? AND job_id=? AND status='succeeded' AND snapshot_json=?`)
      .bind(nextSnapshot, epochNow(), agencyId, jobId, row.snapshot_json),
    env.DB.prepare('DELETE FROM dsh_brochure_source_assets WHERE agency_id=? AND job_id=?').bind(agencyId, jobId),
    env.DB.prepare('DELETE FROM dsh_brochure_files WHERE agency_id=? AND job_id=?').bind(agencyId, jobId),
  ]);
  row = (await reservation(env, agencyId, jobId, true))!;
  const committed = storedAcknowledgement(row);
  if (!committed || !sameAcknowledgement(committed, input)) {
    throw new BrochureAcknowledgementConflict('The acknowledgement could not be committed.');
  }
  return json({ status: 'acknowledged', jobId });
}

async function brochure(request: Request, env: Env, schedule: (task: Promise<unknown>) => void): Promise<Response> {
  const agencyId = identifier.safeParse(request.headers.get('x-crm-agency-id'));
  if (!agencyId.success) return json({ error: { code: 'forbidden', message: 'Forbidden.' } }, 403);
  try {
    const url = new URL(request.url);
    if (url.search) return json({ error: { code: 'not_found', message: 'Not found.' } }, 404);
    if (request.method === 'POST' && url.pathname === '/crm/brochures/render') {
      const bytes = await boundedBody(request, 72 * 1024 * 1024);
      const input = brochureRequest.parse(decodeJsonBytes(bytes));
      if (input.marketing.source.agencyId !== agencyId.data) return json({ error: { code: 'forbidden', message: 'Forbidden.' } }, 403);
      const requestDigest = await sha256(canonicalJsonString(input)), existing = await reservation(env, agencyId.data, input.idempotencyKey);
      const legacyDigest = existing ? await sha256(JSON.stringify(legacyCanonical(input))) : requestDigest;
      if (existing && existing.request_digest !== requestDigest && existing.request_digest !== legacyDigest) return json({ error: { code: 'conflict', message: 'This idempotency key belongs to another render request.' } }, 409);
      const current = await startBrochure(env, agencyId.data, input, existing?.request_digest ?? requestDigest);
      if (['queued','retry'].includes(current.status)) schedule(env.ESTATE_JOBS.getByName(current.job_id).enqueueCrm(current.agency_id, current.job_id));
      return await brochureResult(env, current);
    }
    const acknowledgementMatch = /^\/crm\/brochures\/jobs\/([^/]+)\/acknowledge$/u.exec(url.pathname);
    if (request.method === 'POST' && acknowledgementMatch) {
      const input = brochureAcknowledgement.parse(await boundedJson(request, 256 * 1024));
      const jobId = identifier.parse(decodeURIComponent(acknowledgementMatch[1]!));
      return await acknowledgeBrochure(env, agencyId.data, jobId, input);
    }
    const match = /^\/crm\/brochures\/jobs\/([^/]+)$/u.exec(url.pathname);
    if (request.method === 'GET' && match) {
      let row = await reservation(env, agencyId.data, decodeURIComponent(match[1]!), true);
      if (!row) return json({ error: { code: 'not_found', message: 'Job not found.' } }, 404);
      row = await finishPreparedBrochure(env, row);
      if (['queued','retry','running'].includes(row.status)) schedule(env.ESTATE_JOBS.getByName(row.job_id).enqueueCrm(row.agency_id, row.job_id));
      return await brochureResult(env, row);
    }
    return json({ error: { code: 'not_found', message: 'Not found.' } }, 404);
  } catch (error) {
    if (error instanceof URIError) return json({ error: { code: 'invalid_request', message: 'The CRM brochure request is invalid.' } }, 400);
    if (error instanceof z.ZodError || error instanceof SyntaxError || error instanceof TypeError) return json({ error: { code: 'invalid_request', message: 'Invalid CRM brochure render request.' } }, 400);
    if (error instanceof HTTPException && error.status === 413) return json({ error: { code: 'payload_too_large', message: 'The CRM brochure request exceeds the renderer limit.' } }, 413);
    if (error instanceof BrochureActorInactive) return json({ error: error.message }, 403);
    if (error instanceof BrochureStorageQuotaExceeded) return json({ error: error.message }, 507);
    if (error instanceof BrochurePreparationIncomplete) return json({ error: error.message }, 503);
    if (error instanceof BrochureAcknowledgementConflict) return json({ error: error.message }, 409);
    if (error instanceof CataloguePhotoError) return json({ status: 'failed', jobId: null, error: error.message });
    if (error instanceof Error && error.message === 'idempotency conflict') return json({ error: { code: 'conflict', message: 'This idempotency key belongs to another render request.' } }, 409);
    return json({ error: { code: 'unavailable', message: 'The estate brochure renderer is unavailable.' } }, 503);
  }
}

/** CRM-to-DSH private named entrypoint backed by DSH's existing estate campaign jobs. */
export class CrmEstateBridge extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    if (!await bridgeCallerAuthorised(request, this.env)) return json({ error: { code: 'unauthenticated', message: 'Bridge caller is not authenticated.' } }, 401);
    return brochure(request, this.env, task => this.ctx.waitUntil(task));
  }
}
