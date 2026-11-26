import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { crmBrochureArtifact, crmDocumentContent, crmDraftBrochure } from './crm-integration.js';
import { crmPropertyGet } from './crm-property-store.js';
import { membership, privateWorkspace } from './db.js';
import { checkNativeConversationResult, exactNativeConversationResult } from './native-workspace-results.js';
import {
  base64url, boundedBody, boundedJson, bytesToBase64, hash, requireSameOrigin, seal, sha256Hex, unseal,
} from './security.js';
import type { AppBindings, Env, Principal, WorkspaceRecord } from './types.js';

const maximumBytes = 20 * 1024 * 1024;
const previewJsonMaximumBytes = 64 * 1024;
const tokenLifetimeSeconds = 60 * 60;
const rendererVersion = 'document-preview-v1';
const identifier = z.string().min(1).max(256).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const supportedContentTypes = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]);

type PreviewDiagnosticStage =
  | 'create.input'
  | 'create.resolve'
  | 'create.identity'
  | 'create.token'
  | 'create.encode'
  | 'create.response'
  | 'runtime.stub'
  | 'runtime.initialise'
  | 'runtime.request'
  | 'runtime.rpc';

async function diagnoseTypeError<T>(stage: PreviewDiagnosticStage, operation: () => T | Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (error) {
    if (error instanceof Error && error.name === 'TypeError') {
      console.error(JSON.stringify({
        event: 'document_preview_type_error', stage, category: 'TypeError',
        message: error.message.replace(/[\r\n\t]+/gu, ' ').slice(0, 300),
      }));
    }
    throw error;
  }
}

export const documentPreviewSource = z.union([
  z.object({ owner: z.literal('crm'), documentId: identifier }).strict(),
  z.object({ owner: z.literal('crm-brochure'), brochureId: identifier, artifactId: identifier }).strict(),
  z.object({ owner: z.literal('crm-draft-brochure'), propertyId: identifier, instructionId: identifier.optional() }).strict(),
  z.object({ owner: z.literal('estate-asset'), scope: z.literal('property'), propertyId: identifier, assetId: z.uuid() }).strict(),
  z.object({ owner: z.literal('estate-asset'), scope: z.literal('brand'), assetId: z.uuid() }).strict(),
  z.object({ owner: z.literal('estate-campaign'), campaignId: z.uuid(), fileId: z.uuid() }).strict(),
  z.object({ owner: z.literal('workspace-result'), sessionId: z.string().min(1).max(256), referenceId: z.uuid() }).strict(),
  z.object({
    owner: z.literal('workspace-result'), sessionId: z.string().min(1).max(256), referenceId: z.uuid(),
    artifactVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    digest, bytes: z.number().int().positive().max(maximumBytes),
  }).strict(),
  z.object({ owner: z.literal('workspace-event'), sessionId: z.string().min(1).max(256), eventSeq: z.number().int().nonnegative(), index: z.number().int().min(0).max(7) }).strict(),
  z.object({
    owner: z.literal('workspace-file'), artifactId: z.uuid(), artifactVersion: z.number().int().positive(),
    digest: digest.optional(), bytes: z.number().int().positive().max(maximumBytes).optional(),
  }).strict(),
]);
export type DocumentPreviewSource = z.infer<typeof documentPreviewSource>;
type ExactConversationResultSource = Extract<DocumentPreviewSource, { owner: 'workspace-result'; artifactVersion: number }>;

function conversationResultInput(source: ExactConversationResultSource) {
  return {
    conversationId: source.sessionId, referenceId: source.referenceId,
    version: source.artifactVersion, digest: source.digest, bytes: source.bytes,
  };
}

const createInput = z.object({ source: documentPreviewSource, retry: z.literal(true).optional() }).strict();
const runtimePage = z.object({
  page: z.number().int().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  text: z.string().max(16_384).optional(),
}).strict();
const runtimeManifest = z.object({
  status: z.enum(['preparing', 'ready', 'failed']),
  pageCount: z.number().int().nonnegative().optional(),
  pages: z.array(runtimePage).max(100).optional(),
  error: z.string().max(500).optional(),
}).loose();

interface ExactSource {
  source: DocumentPreviewSource;
  filename: string;
  contentType: string;
  bytes: Uint8Array;
  authoritativeDigest: string;
  runtimeDigest: string;
  revision: string;
}

interface PreviewToken {
  workspaceId: string;
  source: DocumentPreviewSource;
  filename: string;
  contentType: string;
  bytes: number;
  authoritativeDigest: string;
  runtimeDigest: string;
  revision: string;
  runtimeId: string;
  issuedAt: number;
}

type PreviewWorkspace = WorkspaceRecord & { deleted_at: number | null };
type PreviewWorkspaceStub = {
  initialise(id: string): Promise<void>;
  propertyResult(sessionId: string, referenceId: string): Promise<Response>;
  propertyResultAtEvent(sessionId: string, eventSeq: number, index: number): Promise<Response>;
  propertyFile(artifactId: string, artifactVersion: number, digest: string, bytes: number): Promise<Response>;
  documentArtifact(artifactId: string, artifactVersion: number, digest?: string, bytes?: number): Promise<Response>;
  documentPreviewRequest(request: Request): Promise<Response>;
};

function previewWorkspace(env: Env, id: string): PreviewWorkspaceStub {
  return env.WORKSPACES.getByName(id) as unknown as PreviewWorkspaceStub;
}

type PreviewAudience = 'browser' | 'native';

function tokenBinding(principal: Principal, audience: PreviewAudience): string {
  // Preserve the deployed browser binding so an in-flight one-hour preview is
  // not invalidated by adding the separately bound native surface.
  return audience === 'browser'
    ? `document-preview:${principal.userId}:${principal.organisationId ?? 'none'}`
    : `document-preview:native:${principal.userId}:${principal.organisationId ?? 'none'}`;
}

function decodeFilename(value: string | null, fallback: string): string {
  if (!value) return fallback;
  try { return decodeURIComponent(value); } catch { throw new HTTPException(502, { message: 'The document filename is invalid.' }); }
}

function base64Bytes(value: string): Uint8Array {
  try { return Uint8Array.from(atob(value), character => character.charCodeAt(0)); }
  catch { throw new HTTPException(502, { message: 'The CRM returned invalid document content.' }); }
}

function assertSupported(source: Pick<ExactSource, 'filename' | 'contentType' | 'bytes'>): void {
  if (!supportedContentTypes.has(source.contentType)) throw new HTTPException(415, { message: 'Preview supports PDF, DOCX, XLSX and PPTX files.' });
  if (source.bytes.byteLength < 1 || source.bytes.byteLength > maximumBytes) throw new HTTPException(413, { message: 'This document is larger than the 20 MB preview limit.' });
  if (!source.filename || source.filename.length > 512) throw new HTTPException(502, { message: 'The document filename is invalid.' });
}

async function exactWorkspaceResponse(
  response: Response,
  source: DocumentPreviewSource,
  filenameHeader: string,
  digestHeader: string,
  versionHeader: string,
): Promise<ExactSource> {
  if (!response.ok) {
    await response.body?.cancel();
    throw new HTTPException(response.status as 400, { message: response.status === 404 ? 'Document not found.' : 'Document is unavailable.' });
  }
  const contentType = (response.headers.get('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase();
  const expectedBytes = Number(response.headers.get('content-length'));
  const expectedDigest = response.headers.get(digestHeader) ?? '';
  const filename = decodeFilename(response.headers.get(filenameHeader), 'document');
  const revision = response.headers.get(versionHeader) ?? ('eventSeq' in source ? `${source.eventSeq}:${source.index}` : '1');
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 1 || expectedBytes > maximumBytes || !digest.safeParse(expectedDigest).success) {
    await response.body?.cancel();
    throw new HTTPException(502, { message: 'The private document metadata is invalid.' });
  }
  const bytes = await boundedBody(response, maximumBytes);
  const actualDigest = await sha256Hex(bytes);
  if (bytes.byteLength !== expectedBytes || actualDigest !== expectedDigest) throw new HTTPException(409, { message: 'The private document changed while opening its preview.' });
  const result = { source, filename, contentType, bytes, authoritativeDigest: expectedDigest, runtimeDigest: actualDigest, revision };
  assertSupported(result);
  return result;
}

async function requireEstate(env: Env, principal: Principal): Promise<string> {
  await membership(env, principal);
  if (!principal.organisationId) throw new HTTPException(409, { message: 'Choose an organisation first.' });
  const enabled = await env.DB.prepare('SELECT enabled FROM estate_settings WHERE organisation_id=?').bind(principal.organisationId).first<{ enabled: number }>();
  if (enabled?.enabled !== 1) throw new HTTPException(404, { message: 'Estate agents is not enabled for this agency.' });
  return principal.organisationId;
}

async function estateObject(env: Env, row: {
  filename: string; content_type: string; bytes: number; digest: string; storage_key: string;
}, source: DocumentPreviewSource, revision: string): Promise<ExactSource> {
  if (!Number.isSafeInteger(row.bytes) || row.bytes < 1 || row.bytes > maximumBytes || !digest.safeParse(row.digest).success) {
    throw new HTTPException(502, { message: 'The document metadata is invalid.' });
  }
  const object = await env.FILES.get(row.storage_key);
  if (!object) throw new HTTPException(503, { message: 'The document could not be restored.' });
  const bytes = await boundedBody(new Response(object.body, { headers: { 'content-length': String(row.bytes) } }), maximumBytes);
  const actualDigest = await sha256Hex(bytes);
  if (bytes.byteLength !== row.bytes || actualDigest !== row.digest) throw new HTTPException(503, { message: 'The document failed integrity validation.' });
  const result = { source, filename: row.filename, contentType: row.content_type, bytes, authoritativeDigest: row.digest, runtimeDigest: actualDigest, revision };
  assertSupported(result);
  return result;
}

async function resolveSource(
  env: Env, principal: Principal, workspace: PreviewWorkspace, source: DocumentPreviewSource, audience: PreviewAudience,
): Promise<ExactSource> {
  if (source.owner === 'workspace-result' && 'artifactVersion' in source) {
    const response = await exactNativeConversationResult(env, workspace, conversationResultInput(source));
    return exactWorkspaceResponse(response, source,
      'x-office-result-filename', 'x-office-result-digest', 'x-office-result-version');
  }
  const stub = previewWorkspace(env, workspace.id);
  if (source.owner === 'workspace-result') {
    if (audience === 'native') throw new HTTPException(400, { message: 'Choose the exact version of this conversation result.' });
    await stub.initialise(workspace.id);
    return exactWorkspaceResponse(await stub.propertyResult(source.sessionId, source.referenceId), source,
      'x-office-result-filename', 'x-office-result-digest', 'x-office-result-version');
  }
  if (source.owner.startsWith('workspace-')) await stub.initialise(workspace.id);
  if (source.owner === 'workspace-event') {
    return exactWorkspaceResponse(await stub.propertyResultAtEvent(source.sessionId, source.eventSeq, source.index), source,
      'x-office-result-filename', 'x-office-result-digest', 'x-office-result-version');
  }
  if (source.owner === 'workspace-file') {
    return exactWorkspaceResponse(await stub.documentArtifact(source.artifactId, source.artifactVersion, source.digest, source.bytes), source,
      'x-office-private-file-filename', 'x-office-private-file-digest', 'x-office-private-file-version');
  }
  if (source.owner === 'crm') {
    const result = await crmDocumentContent(env, principal, source.documentId);
    if (result.document.id !== source.documentId) throw new HTTPException(502, { message: 'The CRM returned another document.' });
    const bytes = base64Bytes(result.contentBase64);
    if (bytes.byteLength !== result.document.bytes) throw new HTTPException(502, { message: 'The CRM returned incomplete document content.' });
    const runtimeDigest = await sha256Hex(bytes);
    const crmDigest = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
    if (crmDigest !== result.document.digest) throw new HTTPException(502, { message: 'The CRM document failed integrity validation.' });
    const exact = {
      source, filename: result.document.filename, contentType: result.document.contentType, bytes,
      authoritativeDigest: result.document.digest, runtimeDigest, revision: String(result.document.revision),
    };
    assertSupported(exact);
    return exact;
  }
  if (source.owner === 'crm-brochure') {
    const result = await crmBrochureArtifact(env, principal, source.brochureId, source.artifactId);
    if (result.id !== source.artifactId) throw new HTTPException(502, { message: 'The CRM returned another brochure artifact.' });
    const bytes = base64Bytes(result.contentBase64);
    const runtimeDigest = await sha256Hex(bytes);
    const crmDigest = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
    if (bytes.byteLength !== result.bytes || crmDigest !== result.digest) throw new HTTPException(502, { message: 'The CRM brochure failed integrity validation.' });
    const exact = {
      source, filename: result.filename, contentType: result.contentType, bytes,
      authoritativeDigest: result.digest, runtimeDigest, revision: `${source.brochureId}:${result.digest}`,
    };
    assertSupported(exact);
    return exact;
  }
  if (source.owner === 'crm-draft-brochure') {
    const draft = await crmDraftBrochure(env, principal, source.propertyId, source.instructionId, AbortSignal.timeout(30_000));
    const runtimeDigest = await sha256Hex(draft.bytes);
    const exact = {
      source, filename: draft.filename, contentType: 'application/pdf', bytes: draft.bytes,
      authoritativeDigest: runtimeDigest, runtimeDigest, revision: String(draft.revision),
    };
    assertSupported(exact);
    return exact;
  }
  const organisationId = await requireEstate(env, principal);
  if (source.owner === 'estate-asset') {
    const row = source.scope === 'property'
      ? await env.DB.prepare(`SELECT filename,content_type,bytes,digest,storage_key,created_at FROM estate_assets
        WHERE id=? AND organisation_id=? AND property_id=? AND deleted_at IS NULL AND delete_requested_at IS NULL`)
        .bind(source.assetId, organisationId, source.propertyId).first<{ filename: string; content_type: string; bytes: number; digest: string; storage_key: string; created_at: number }>()
      : await env.DB.prepare(`SELECT filename,content_type,bytes,digest,storage_key,created_at FROM estate_assets
        WHERE id=? AND organisation_id=? AND brand_version_id IS NOT NULL AND deleted_at IS NULL AND delete_requested_at IS NULL`)
        .bind(source.assetId, organisationId).first<{ filename: string; content_type: string; bytes: number; digest: string; storage_key: string; created_at: number }>();
    if (!row) throw new HTTPException(404, { message: 'Document not found.' });
    if (source.scope === 'property') await crmPropertyGet(env, { organisationId, userId: principal.userId }, source.propertyId);
    return estateObject(env, row, source, String(row.created_at));
  }
  const row = await env.DB.prepare(`SELECT file.filename,file.content_type,file.bytes,file.digest,file.storage_key,
      campaign.revision,campaign.property_id,campaign.property_revision
    FROM estate_campaign_files file JOIN estate_campaigns campaign
      ON campaign.id=file.campaign_id AND campaign.organisation_id=file.organisation_id
    JOIN estate_brand_versions brand ON brand.id=campaign.brand_version_id AND brand.organisation_id=campaign.organisation_id
    WHERE file.id=? AND file.campaign_id=? AND file.organisation_id=? AND campaign.status='approved' AND brand.status='active'
      AND file.kind<>'preview' AND file.kind NOT IN ('video-narration','video-narration-timing','video-render-manifest')`)
    .bind(source.fileId, source.campaignId, organisationId).first<{
      filename: string; content_type: string; bytes: number; digest: string; storage_key: string;
      revision: number; property_id: string; property_revision: number;
    }>();
  if (!row) throw new HTTPException(404, { message: 'Approved campaign document not found.' });
  const property = await crmPropertyGet(env, { organisationId, userId: principal.userId }, row.property_id);
  if (property.revision !== row.property_revision || property.status === 'archived') throw new HTTPException(409, { message: 'The campaign document no longer matches the current property.' });
  return estateObject(env, row, source, String(row.revision));
}

function exactMatches(token: PreviewToken, exact: ExactSource): boolean {
  return token.filename === exact.filename && token.contentType === exact.contentType && token.bytes === exact.bytes.byteLength
    && token.authoritativeDigest === exact.authoritativeDigest && token.runtimeDigest === exact.runtimeDigest && token.revision === exact.revision;
}

async function runtimeRequest(env: Env, workspaceId: string, path: string, init?: RequestInit): Promise<Response> {
  const stub = await diagnoseTypeError('runtime.stub', () => previewWorkspace(env, workspaceId));
  await diagnoseTypeError('runtime.initialise', () => stub.initialise(workspaceId));
  const request = await diagnoseTypeError('runtime.request', () => new Request(`https://office.internal${path}`, init));
  return diagnoseTypeError('runtime.rpc', () => stub.documentPreviewRequest(request));
}

function publicManifest(token: string, payload: PreviewToken, raw: unknown, pathPrefix: string) {
  const manifest = runtimeManifest.parse(raw);
  const renderedPages = manifest.pages;
  if (manifest.status === 'ready' && (!renderedPages || manifest.pageCount !== renderedPages.length
    || !renderedPages.every((page, index) => page.page === index + 1))) {
    throw new HTTPException(502, { message: 'The document preview is incomplete.' });
  }
  const pages = manifest.status === 'ready' ? renderedPages!.map(page => ({
    ...page, url: `${pathPrefix}/${encodeURIComponent(token)}/pages/${page.page}`,
  })) : undefined;
  return {
    previewId: token,
    status: manifest.status,
    filename: payload.filename,
    contentType: payload.contentType,
    converted: payload.contentType !== 'application/pdf',
    spreadsheetLayout: payload.contentType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    downloadUrl: `${pathPrefix}/${encodeURIComponent(token)}/original`,
    ...(manifest.error ? { error: manifest.error } : {}),
    ...(manifest.status === 'ready' ? { pageCount: manifest.pageCount ?? pages?.length ?? 0, pages: pages ?? [] } : {}),
  };
}

async function tokenPayload(
  env: Env,
  principal: Principal,
  workspace: WorkspaceRecord,
  token: string,
  audience: PreviewAudience,
): Promise<PreviewToken> {
  let payload: PreviewToken;
  try { payload = await unseal<PreviewToken>(token, tokenBinding(principal, audience), env.TOKEN_ENCRYPTION_KEYS); }
  catch { throw new HTTPException(404, { message: 'Preview not found.' }); }
  if (payload.workspaceId !== workspace.id || !Number.isSafeInteger(payload.issuedAt)
    || payload.issuedAt < Math.floor(Date.now() / 1000) - tokenLifetimeSeconds
    || !documentPreviewSource.safeParse(payload.source).success || !digest.safeParse(payload.runtimeDigest).success) {
    throw new HTTPException(404, { message: 'Preview expired.' });
  }
  return payload;
}

async function requireMatchingPreviewBytes(
  env: Env,
  principal: Principal,
  workspace: WorkspaceRecord,
  payload: PreviewToken,
  audience: PreviewAudience,
): Promise<ExactSource> {
  const exact = await resolveSource(env, principal, workspace as PreviewWorkspace, payload.source, audience);
  if (!exactMatches(payload, exact)) throw new HTTPException(409, { message: 'The source document changed. Open a new preview.' });
  return exact;
}

async function authorisedRenderToken(
  env: Env, principal: Principal, workspace: WorkspaceRecord, token: string, audience: PreviewAudience,
): Promise<PreviewToken> {
  const payload = await tokenPayload(env, principal, workspace, token, audience);
  const source = payload.source;
  if (source.owner !== 'workspace-result' || !('artifactVersion' in source)) {
    await requireMatchingPreviewBytes(env, principal, workspace, payload, audience);
    return payload;
  }
  // Creation already hashed the original into the renderer identity. Recheck
  // owner authority and exact metadata here without restoring it for every page.
  const response = await checkNativeConversationResult(env, workspace, conversationResultInput(source));
  await response.body?.cancel();
  if (!response.ok) {
    throw new HTTPException(response.status as 400, { message: 'The conversation result is unavailable.' });
  }
  const contentType = (response.headers.get('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase();
  if (decodeFilename(response.headers.get('x-office-result-filename'), '') !== payload.filename
    || contentType !== payload.contentType || response.headers.get('content-length') !== String(payload.bytes)
    || response.headers.get('x-office-result-version') !== payload.revision
    || response.headers.get('x-office-result-digest') !== payload.authoritativeDigest) {
    throw new HTTPException(409, { message: 'The source document changed. Open a new preview.' });
  }
  return payload;
}

export const documentPreviews = new Hono<AppBindings>();

async function createPreview(
  request: Request,
  env: Env,
  principal: Principal,
  workspace: PreviewWorkspace,
  pathPrefix: string,
  audience: PreviewAudience,
  expectedOrigin?: string,
): Promise<Response> {
  if (expectedOrigin) requireSameOrigin(request, expectedOrigin);
  const input = await diagnoseTypeError('create.input', async () => createInput.parse(await boundedJson(request, previewJsonMaximumBytes)));
  const exact = await diagnoseTypeError('create.resolve', () => resolveSource(env, principal, workspace, input.source, audience));
  const runtimeId = await diagnoseTypeError('create.identity', () => hash(JSON.stringify([
    rendererVersion, workspace.id, principal.userId, principal.organisationId, input.source,
    exact.revision, exact.authoritativeDigest, exact.runtimeDigest, exact.bytes.byteLength,
  ])));
  const payload: PreviewToken = {
    workspaceId: workspace.id, source: input.source, filename: exact.filename, contentType: exact.contentType,
    bytes: exact.bytes.byteLength, authoritativeDigest: exact.authoritativeDigest, runtimeDigest: exact.runtimeDigest,
    revision: exact.revision, runtimeId, issuedAt: Math.floor(Date.now() / 1000),
  };
  const token = await diagnoseTypeError('create.token', () => seal(payload, tokenBinding(principal, audience), env.TOKEN_ENCRYPTION_KEYS));
  const body = await diagnoseTypeError('create.encode', () => JSON.stringify({
    previewId: runtimeId, filename: exact.filename, contentType: exact.contentType,
    digest: exact.runtimeDigest, bytesBase64: bytesToBase64(exact.bytes), ...(input.retry ? { retry: true } : {}),
  }));
  const response = await runtimeRequest(env, workspace.id, '/__office/document-previews', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body, signal: request.signal,
  });
  const raw = await diagnoseTypeError('create.response', () => response.json()
    .catch(() => ({ status: 'failed', error: 'Document preview could not be prepared.' })));
  if (!response.ok && response.status !== 202) throw new HTTPException(response.status as 400, { message: 'Document preview could not be prepared.' });
  return Response.json(publicManifest(token, payload, raw, pathPrefix), { status: response.status === 202 ? 202 : 200, headers: {
    'cache-control': 'private, no-store', 'x-office-organisation': principal.organisationId ?? '',
  } });
}

async function previewStatus(
  request: Request,
  env: Env,
  principal: Principal,
  workspace: PreviewWorkspace,
  token: string,
  pathPrefix: string,
  audience: PreviewAudience,
): Promise<Response> {
  const payload = await authorisedRenderToken(env, principal, workspace, token, audience);
  const response = await runtimeRequest(env, workspace.id, `/__office/document-previews/${encodeURIComponent(payload.runtimeId)}`, { signal: request.signal });
  if (!response.ok) throw new HTTPException(response.status as 400, { message: 'Document preview is unavailable.' });
  return Response.json(publicManifest(token, payload, await response.json(), pathPrefix), { headers: {
    'cache-control': 'private, no-store', 'x-office-organisation': principal.organisationId ?? '',
  } });
}

async function previewPage(
  request: Request,
  env: Env,
  principal: Principal,
  workspace: PreviewWorkspace,
  token: string,
  rawPage: string,
  audience: PreviewAudience,
): Promise<Response> {
  const page = z.coerce.number().int().positive().max(100).parse(rawPage);
  const payload = await authorisedRenderToken(env, principal, workspace, token, audience);
  const response = await runtimeRequest(env, workspace.id,
    `/__office/document-previews/${encodeURIComponent(payload.runtimeId)}/pages/${page}`, { signal: request.signal });
  if (!response.ok) {
    await response.body?.cancel();
    throw new HTTPException(response.status as 400, { message: 'Preview page is unavailable.' });
  }
  return new Response(response.body, { headers: {
    'content-type': 'image/png', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox", 'cross-origin-resource-policy': 'same-origin',
    'x-office-organisation': principal.organisationId ?? '',
  } });
}

async function previewOriginal(
  env: Env,
  principal: Principal,
  workspace: PreviewWorkspace,
  token: string,
  audience: PreviewAudience,
): Promise<Response> {
  const payload = await tokenPayload(env, principal, workspace, token, audience);
  const exact = await requireMatchingPreviewBytes(env, principal, workspace, payload, audience);
  return new Response(exact.bytes, { headers: {
    'content-type': payload.contentType, 'content-length': String(exact.bytes.byteLength),
    'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(payload.filename)}`,
    'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'x-office-organisation': principal.organisationId ?? '',
  } });
}

async function handlePreviewRequest(
  request: Request,
  env: Env,
  principal: Principal,
  workspace: WorkspaceRecord,
  pathPrefix: string,
  audience: PreviewAudience,
  expectedOrigin?: string,
): Promise<Response> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(pathPrefix)) return new Response('Document preview route not found', { status: 404 });
  const path = url.pathname.slice(pathPrefix.length) || '/';
  if (url.search) throw new HTTPException(400, { message: 'Document preview queries are not supported.' });
  if (path === '/' && request.method === 'POST') {
    return createPreview(request, env, principal, workspace as PreviewWorkspace, pathPrefix, audience, expectedOrigin);
  }
  const status = /^\/([^/]+)$/u.exec(path);
  if (status && request.method === 'GET') {
    return previewStatus(request, env, principal, workspace as PreviewWorkspace, status[1]!, pathPrefix, audience);
  }
  const page = /^\/([^/]+)\/pages\/([^/]+)$/u.exec(path);
  if (page && request.method === 'GET') {
    return previewPage(request, env, principal, workspace as PreviewWorkspace, page[1]!, page[2]!, audience);
  }
  const original = /^\/([^/]+)\/original$/u.exec(path);
  if (original && request.method === 'GET') {
    return previewOriginal(env, principal, workspace as PreviewWorkspace, original[1]!, audience);
  }
  return new Response('Document preview route not found', { status: 404, headers: { 'cache-control': 'private, no-store' } });
}

/** Handle the same authenticated preview surface from account and dedicated workspace hosts. */
export function handleDocumentPreviewRequest(
  request: Request,
  env: Env,
  principal: Principal,
  workspace: WorkspaceRecord,
  expectedOrigin: string,
): Promise<Response> {
  return handlePreviewRequest(
    request, env, principal, workspace, '/api/document-previews', 'browser', expectedOrigin,
  );
}

/**
 * Native bearer requests have no browser origin. The caller must run this only
 * behind native authentication and organisation scoping; all source, revision
 * and membership checks remain identical to the browser preview surface.
 */
export function handleNativeDocumentPreviewRequest(
  request: Request,
  env: Env,
  principal: Principal,
  workspace: WorkspaceRecord,
): Promise<Response> {
  return handlePreviewRequest(request, env, principal, workspace, '/api/mobile/v1/files/previews', 'native');
}

documentPreviews.all('*', async c => {
  const principal = c.get('principal');
  const workspace = await privateWorkspace(c.env, principal);
  return handleDocumentPreviewRequest(c.req.raw, c.env, principal, workspace, c.env.APP_ORIGIN);
});
