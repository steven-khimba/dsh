import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import { audit, privateWorkspace } from './db.js';
import { getCrmScope } from './crm-access.js';
import { base64url, boundedBody, boundedJson as parseBoundedJson, bytesToBase64, decodeJsonBytes, now, requireSameOrigin, seal, sha256Hex, unseal, gatewayIdentifier } from './security.js';
import type { AppBindings, Env, WorkspaceRecord } from './types.js';

const identifier = gatewayIdentifier(128);
const resultId = z.uuid();
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const previewTicketPurpose = 'property-preview-ticket';
const previewTicketLifetimeSeconds = 3600;
interface PreviewTicketBinding { kind: 'result' | 'file'; id: string; artifactVersion: number }
interface PreviewTicketPayload extends PreviewTicketBinding { workspaceId: string; digest: string; expiresAt: number }

/** Server-issued proof that this workspace previewed the exact bytes being shared. */
async function mintPreviewTicket(env: Env, workspaceId: string, binding: PreviewTicketBinding, verifiedDigest: string): Promise<string> {
  const payload: PreviewTicketPayload = { workspaceId, ...binding, digest: verifiedDigest, expiresAt: now() + previewTicketLifetimeSeconds };
  return seal(payload, previewTicketPurpose, env.TOKEN_ENCRYPTION_KEYS);
}

async function verifyPreviewTicket(env: Env, workspaceId: string, ticket: string, expected: PreviewTicketBinding & { digest: string }): Promise<void> {
  let payload: PreviewTicketPayload;
  try { payload = await unseal<PreviewTicketPayload>(ticket, previewTicketPurpose, env.TOKEN_ENCRYPTION_KEYS); }
  catch { throw new HTTPException(409, { message: 'Preview this exact file before sharing it.' }); }
  if (payload.workspaceId !== workspaceId || payload.kind !== expected.kind || payload.id !== expected.id
    || payload.artifactVersion !== expected.artifactVersion || payload.digest !== expected.digest
    || !Number.isSafeInteger(payload.expiresAt) || payload.expiresAt <= now()) {
    throw new HTTPException(409, { message: 'Preview this exact file before sharing it.' });
  }
}
const maximumSharedDocumentBytes = 20 * 1024 * 1024;
const maximumCrmPropertyContextBytes = 1024 * 1024;
const maximumCrmDocumentReceiptBytes = 256 * 1024;

const destination = z.object({
  ownerKind: z.enum(['property', 'instruction']),
  ownerId: identifier,
  classification: z.enum(['generated_report', 'correspondence', 'property_media']),
  mediaKind: z.enum(['photo', 'floor_plan', 'map', 'other']).optional(),
}).strict().superRefine((value, issue) => {
  if (value.classification === 'property_media' && !value.mediaKind) {
    issue.addIssue({ code: 'custom', path: ['mediaKind'], message: 'Choose the type of property media.' });
  }
  if (value.classification !== 'property_media' && value.mediaKind) {
    issue.addIssue({ code: 'custom', path: ['mediaKind'], message: 'Media type applies only to property media.' });
  }
});

const unverifiedDestination = destination.safeExtend({
  propertyId: identifier,
  previewTicket: z.string().min(1).max(8192),
  confirmedUnverifiedOrigin: z.literal(true),
}).strict().superRefine((value, issue) => {
  if (value.ownerKind === 'property' && value.ownerId !== value.propertyId) {
    issue.addIssue({ code: 'custom', path: ['ownerId'], message: 'The property-wide destination must match the selected property.' });
  }
});

const resultDestination = destination.safeExtend({
  propertyId: identifier,
  previewTicket: z.string().min(1).max(8192),
  confirmedUnverifiedOrigin: z.literal(true).optional(),
}).strict().superRefine((value, issue) => {
  if (value.ownerKind === 'property' && value.ownerId !== value.propertyId) {
    issue.addIssue({ code: 'custom', path: ['ownerId'], message: 'The property-wide destination must match the selected property.' });
  }
});

const manualDestination = unverifiedDestination.safeExtend({
  artifactVersion: z.number().int().positive(),
  digest,
  bytes: z.number().int().positive().max(maximumSharedDocumentBytes),
}).strict();

export interface PropertyResultMetadata {
  referenceId: string;
  filename: string;
  contentType: string;
  bytes: number;
  digest: string;
  artifactVersion: number;
  propertyId: string | null;
  instructionId: string | null;
  attributed: boolean;
  presentationVerified: boolean;
}

interface PropertyResultWorkspaceStub {
  initialise(id: string): Promise<void>;
  propertyResults(sessionId: string): Promise<unknown[]>;
  propertyResult(sessionId: string, referenceId: string): Promise<Response>;
  propertyResultAtEvent(sessionId: string, eventSeq: number, index: number): Promise<Response>;
  propertyFiles(): Promise<unknown[]>;
  propertyFile(artifactId: string, artifactVersion: number, digest: string, bytes: number): Promise<Response>;
}

function resultWorkspace(env: Env, id: string): PropertyResultWorkspaceStub {
  return env.WORKSPACES.getByName(id) as unknown as PropertyResultWorkspaceStub;
}

function requiredHeader(response: Response, name: string): string {
  const value = response.headers.get(name);
  if (!value) throw new HTTPException(502, { message: 'The private result metadata is incomplete.' });
  return value;
}

async function boundedJson(request: Request): Promise<unknown> {
  try { return decodeJsonBytes(await boundedBody(request, 16 * 1024)); }
  catch (error) {
    if (error instanceof HTTPException) throw error;
    throw new HTTPException(400, { message: 'The shared-document request is invalid.' });
  }
}

interface PrivatePropertyFileMetadata {
  artifactId: string;
  filename: string;
  contentType: string;
  bytes: number;
  digest: string;
  artifactVersion: number;
}

function privatePropertyFileMetadata(response: Response): PrivatePropertyFileMetadata {
  let filename: string;
  try { filename = decodeURIComponent(requiredHeader(response, 'x-office-private-file-filename')); }
  catch { throw new HTTPException(502, { message: 'The private filename is invalid.' }); }
  const value = {
    artifactId: requiredHeader(response, 'x-office-private-file-id'),
    filename,
    contentType: requiredHeader(response, 'content-type'),
    bytes: Number(requiredHeader(response, 'content-length')),
    digest: requiredHeader(response, 'x-office-private-file-digest'),
    artifactVersion: Number(requiredHeader(response, 'x-office-private-file-version')),
  };
  if (!resultId.safeParse(value.artifactId).success || !digest.safeParse(value.digest).success
    || !Number.isSafeInteger(value.bytes) || value.bytes < 1 || value.bytes > maximumSharedDocumentBytes
    || !Number.isSafeInteger(value.artifactVersion) || value.artifactVersion < 1
    || !value.filename || value.filename.length > 512 || !value.contentType || value.contentType.length > 256) {
    throw new HTTPException(value.bytes > maximumSharedDocumentBytes ? 413 : 502, {
      message: value.bytes > maximumSharedDocumentBytes
        ? 'This private file is larger than the 20 MB shared-document limit.'
        : 'The private file metadata is invalid.',
    });
  }
  return value;
}

async function safePrivatePreview(response: Response, encodedFilename: string, digestHeader: string,
  ticket?: { env: Env; workspaceId: string; binding: PreviewTicketBinding }): Promise<Response> {
  if (!response.ok) {
    await response.body?.cancel();
    return new Response(response.status === 404 ? 'Private file not found' : 'Private file unavailable', { status: response.status });
  }
  let filename: string;
  try { filename = decodeURIComponent(encodedFilename); }
  catch {
    await response.body?.cancel();
    throw new HTTPException(502, { message: 'The private filename is invalid.' });
  }
  const contentType = response.headers.get('content-type') ?? 'application/octet-stream';
  const expectedDigest = response.headers.get(digestHeader);
  const expectedBytes = Number(response.headers.get('content-length'));
  if (!expectedDigest || !digest.safeParse(expectedDigest).success || !Number.isSafeInteger(expectedBytes)
    || expectedBytes < 1 || expectedBytes > maximumSharedDocumentBytes) {
    await response.body?.cancel();
    throw new HTTPException(502, { message: 'The private preview metadata is invalid.' });
  }
  const bytes = await boundedBody(response, maximumSharedDocumentBytes);
  if (bytes.byteLength !== expectedBytes || await sha256Hex(bytes) !== expectedDigest) {
    throw new HTTPException(409, { message: 'The private file changed before it could be previewed.' });
  }
  const mediaType = contentType.split(';', 1)[0]!.trim().toLowerCase();
  const safeInline = mediaType === 'application/pdf' || mediaType === 'text/plain'
    || ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif'].includes(mediaType);
  const headers: Record<string, string> = {
    'content-type': safeInline ? contentType : 'application/octet-stream',
    'content-length': String(bytes.byteLength),
    'content-disposition': `${safeInline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(filename)}`,
    'content-security-policy': "default-src 'none'; sandbox",
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'cache-control': 'private, no-store',
  };
  if (ticket) headers['x-office-preview-ticket'] = await mintPreviewTicket(ticket.env, ticket.workspaceId, ticket.binding, expectedDigest);
  return new Response(bytes, { headers });
}

/** Decode only server-authored headers from the user's private Workspace Durable Object. */
export function propertyResultMetadata(response: Response): PropertyResultMetadata {
  const encodedFilename = requiredHeader(response, 'x-office-result-filename');
  let filename: string;
  try { filename = decodeURIComponent(encodedFilename); }
  catch { throw new HTTPException(502, { message: 'The private result filename is invalid.' }); }
  const attribution = requiredHeader(response, 'x-office-result-attributed');
  const presentation = requiredHeader(response, 'x-office-result-presentation');
  const propertyId = response.headers.get('x-office-result-property');
  const instructionId = response.headers.get('x-office-result-instruction');
  if ((attribution !== '0' && attribution !== '1') || (presentation !== 'exact' && presentation !== 'unverified')) {
    throw new HTTPException(502, { message: 'The private result metadata is invalid.' });
  }
  if (attribution === '1' && (!propertyId || !identifier.safeParse(propertyId).success
    || instructionId !== null && !identifier.safeParse(instructionId).success || presentation !== 'exact')) {
    throw new HTTPException(502, { message: 'The verified private result attribution is invalid.' });
  }
  if (attribution === '0' && (propertyId !== null || instructionId !== null)) {
    throw new HTTPException(502, { message: 'The unverified private result carries invalid attribution.' });
  }
  const value = {
    referenceId: requiredHeader(response, 'x-office-result-reference'),
    filename,
    contentType: requiredHeader(response, 'content-type'),
    bytes: Number(requiredHeader(response, 'content-length')),
    digest: requiredHeader(response, 'x-office-result-digest'),
    artifactVersion: Number(requiredHeader(response, 'x-office-result-version')),
    propertyId,
    instructionId,
    attributed: attribution === '1',
    presentationVerified: presentation === 'exact',
  };
  if (!resultId.safeParse(value.referenceId).success || !digest.safeParse(value.digest).success
    || !Number.isSafeInteger(value.bytes) || value.bytes < 1 || value.bytes > maximumSharedDocumentBytes
    || !Number.isSafeInteger(value.artifactVersion) || value.artifactVersion < 1
    || !value.filename || value.filename.length > 512) {
    throw new HTTPException(value.bytes > maximumSharedDocumentBytes ? 413 : 502, {
      message: value.bytes > maximumSharedDocumentBytes
        ? 'This private file is larger than the 20 MB shared-document limit.'
        : 'The private result metadata is invalid.',
    });
  }
  return value;
}

async function crmDocumentCreate(
  request: Request,
  env: Env,
  actor: { organisationId: string; userId: string },
  input: z.infer<typeof destination>,
  result: PropertyResultMetadata,
  bytes: Uint8Array,
  publication?: {
    source: string;
    sourceReference: string;
    responseSource: Record<string, unknown>;
    verificationStatus?: 'unverified' | 'reviewed';
  },
): Promise<Response> {
  if (await getCrmScope(env, { organisationId: actor.organisationId, userId: actor.userId }) !== 'full') {
    throw new HTTPException(403, { message: 'Shared property documents require full CRM access.' });
  }
  if (!env.CRM) throw new HTTPException(503, { message: 'The CRM is not available in this Office environment.' });
  let contextResponse: Response;
  try {
    contextResponse = await env.CRM.fetch(new Request('https://crm.internal/crm/v1/operations/property.work.get', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-crm-agency-id': actor.organisationId,
        'x-crm-user-id': actor.userId,
      },
      body: JSON.stringify({ input: {
        propertyId: result.propertyId,
        ...(input.ownerKind === 'instruction' ? { instructionId: result.instructionId } : {}),
      } }),
      signal: request.signal,
      redirect: 'manual',
    }));
  } catch {
    throw new HTTPException(503, { message: 'The CRM is not available in this Office environment.' });
  }
  type PropertyContextResponse = {
    result?: { property?: { id?: unknown }; selectedInstruction?: { id?: unknown } | null };
    error?: string | { message?: string };
  };
  const contextBody = await parseBoundedJson(contextResponse, maximumCrmPropertyContextBytes)
    .catch(() => ({})) as PropertyContextResponse;
  if (!contextResponse.ok) {
    const message = typeof contextBody.error === 'string' ? contextBody.error
      : contextBody.error?.message ?? 'The property context is no longer available.';
    throw new HTTPException((contextResponse.status >= 400 && contextResponse.status <= 599 ? contextResponse.status : 502) as ContentfulStatusCode, {
      message: message.slice(0, 500),
    });
  }
  if (contextBody.result?.property?.id !== result.propertyId
    || (input.ownerKind === 'instruction' && contextBody.result.selectedInstruction?.id !== result.instructionId)) {
    throw new HTTPException(409, { message: 'The current CRM context no longer matches this private result.' });
  }
  const keyMaterial = JSON.stringify([
    actor.organisationId, actor.userId, result.referenceId, result.digest,
    input.ownerKind, input.ownerId, input.classification, input.mediaKind ?? null,
  ]);
  const idempotencyKey = `property-result:${await sha256Hex(new TextEncoder().encode(keyMaterial))}`;
  const crmDigest = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
  let response: Response;
  try {
    response = await env.CRM.fetch(new Request('https://crm.internal/crm/v1/operations/document.create', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-crm-agency-id': actor.organisationId,
        'x-crm-user-id': actor.userId,
        'x-crm-human-confirmation': '1',
      },
      body: JSON.stringify({
        idempotencyKey,
        input: {
          ownerKind: input.ownerKind,
          ownerId: input.ownerId,
          classification: input.classification,
          source: publication?.source ?? 'Private assistant result shared by staff',
          sourceReference: publication?.sourceReference ?? `private-result:${result.referenceId}`,
          verificationStatus: publication?.verificationStatus ?? 'unverified',
          accessLevel: 'normal',
          filename: result.filename,
          contentType: result.contentType,
          ...(input.mediaKind ? { mediaKind: input.mediaKind } : {}),
          contentBase64: bytesToBase64(bytes),
        },
      }),
      signal: request.signal,
      redirect: 'manual',
    }));
  } catch {
    throw new HTTPException(503, { message: 'The CRM is not available in this Office environment.' });
  }
  type CrmDocumentResponse = {
    result?: { document?: { id?: unknown; ownerKind?: unknown; ownerId?: unknown; digest?: unknown; filename?: unknown } };
    error?: unknown;
  };
  const body = await parseBoundedJson(response, maximumCrmDocumentReceiptBytes)
    .catch(() => ({})) as CrmDocumentResponse;
  if (!response.ok) {
    const error = typeof body.error === 'string' ? body.error
      : body.error && typeof body.error === 'object' && 'message' in body.error && typeof body.error.message === 'string'
        ? body.error.message : 'The shared document could not be saved.';
    const status = (response.status >= 400 && response.status <= 599 ? response.status : 502) as ContentfulStatusCode;
    throw new HTTPException(status, { message: error.slice(0, 500) });
  }
  const document = body.result?.document;
  if (!document || typeof document.id !== 'string' || document.ownerKind !== input.ownerKind
    || document.ownerId !== input.ownerId || document.digest !== crmDigest || document.filename !== result.filename) {
    throw new HTTPException(502, { message: 'The CRM did not confirm the exact shared document.' });
  }
  return Response.json({ document, source: publication?.responseSource ?? {
    referenceId: result.referenceId, digest: result.digest, bytes: result.bytes,
    propertyId: result.propertyId, instructionId: result.instructionId,
  } });
}

async function sharePropertyResult(
  request: Request,
  env: Env,
  workspace: Pick<WorkspaceRecord, 'id' | 'organisation_id' | 'user_id'>,
  sessionId: string,
  referenceId: string,
): Promise<Response> {
  const input = resultDestination.parse(await boundedJson(request));
  const stub = resultWorkspace(env, workspace.id);
  await stub.initialise(workspace.id);
  const privateResult = await stub.propertyResult(sessionId, referenceId);
  if (!privateResult.ok) {
    await privateResult.body?.cancel();
    throw new HTTPException(privateResult.status === 404 ? 404 : 409, {
      message: privateResult.status === 404 ? 'This private result is no longer available.' : 'This private result is not ready to share.',
    });
  }
  const metadata = propertyResultMetadata(privateResult);
  const bytes = await boundedBody(privateResult, maximumSharedDocumentBytes);
  if (bytes.byteLength !== metadata.bytes || await sha256Hex(bytes) !== metadata.digest) {
    throw new HTTPException(409, { message: 'The private file changed before it could be shared.' });
  }
  await verifyPreviewTicket(env, workspace.id, input.previewTicket,
    { kind: 'result', id: metadata.referenceId, artifactVersion: metadata.artifactVersion, digest: metadata.digest });
  if (metadata.attributed) {
    if (metadata.propertyId !== input.propertyId
      || input.ownerKind === 'property' && input.ownerId !== metadata.propertyId
      || input.ownerKind === 'instruction' && input.ownerId !== metadata.instructionId) {
      throw new HTTPException(409, { message: 'The selected destination does not match this presented result.' });
    }
  } else if (input.confirmedUnverifiedOrigin !== true) {
    throw new HTTPException(400, { message: 'Confirm the unverified result origin before sharing it.' });
  }
  const instructionId = input.ownerKind === 'instruction' ? input.ownerId : null;
  const resultContext = metadata.attributed ? metadata : {
    ...metadata, propertyId: input.propertyId, instructionId, attributed: false,
  };
  const response = await crmDocumentCreate(request, env, {
    organisationId: workspace.organisation_id, userId: workspace.user_id,
  }, input, resultContext, bytes, metadata.attributed ? {
    source: 'Private Office result shared by staff; these exact bytes were presented in the linked property chat',
    sourceReference: `private-result-presented:${metadata.referenceId}:${metadata.digest}`,
    verificationStatus: 'reviewed',
    responseSource: {
      referenceId: metadata.referenceId, digest: metadata.digest, bytes: metadata.bytes,
      artifactVersion: metadata.artifactVersion, propertyId: metadata.propertyId,
      instructionId: metadata.instructionId, provenance: 'verified-presentation',
    },
  } : {
    source: 'Private Office result shared by staff; presentation and property origin unverified',
    sourceReference: `private-result-unverified:${metadata.referenceId}:${metadata.digest}`,
    responseSource: {
      referenceId: metadata.referenceId, digest: metadata.digest, bytes: metadata.bytes,
      artifactVersion: metadata.artifactVersion, provenance: 'unverified',
    },
  });
  await audit(env, metadata.attributed ? 'property.result.shared_presented' : 'property.result.shared_unverified', 'success', {
    organisationId: workspace.organisation_id, userId: workspace.user_id,
  }, referenceId);
  return response;
}

async function sharePrivatePropertyFile(
  request: Request,
  env: Env,
  workspace: Pick<WorkspaceRecord, 'id' | 'organisation_id' | 'user_id'>,
  artifactId: string,
): Promise<Response> {
  const input = manualDestination.parse(await boundedJson(request));
  const stub = resultWorkspace(env, workspace.id);
  await stub.initialise(workspace.id);
  const privateFile = await stub.propertyFile(artifactId, input.artifactVersion, input.digest, input.bytes);
  if (!privateFile.ok) {
    await privateFile.body?.cancel();
    throw new HTTPException(privateFile.status === 404 ? 404 : 409, {
      message: privateFile.status === 404
        ? 'This exact private file version is no longer available.'
        : 'This private file is not ready to share.',
    });
  }
  const metadata = privatePropertyFileMetadata(privateFile);
  if (metadata.artifactId !== artifactId || metadata.artifactVersion !== input.artifactVersion
    || metadata.digest !== input.digest || metadata.bytes !== input.bytes) {
    await privateFile.body?.cancel();
    throw new HTTPException(409, { message: 'The selected private file version changed before it could be shared.' });
  }
  const bytes = await boundedBody(privateFile, maximumSharedDocumentBytes);
  if (bytes.byteLength !== metadata.bytes || await sha256Hex(bytes) !== metadata.digest) {
    throw new HTTPException(409, { message: 'The selected private file bytes changed before they could be shared.' });
  }
  await verifyPreviewTicket(env, workspace.id, input.previewTicket,
    { kind: 'file', id: metadata.artifactId, artifactVersion: metadata.artifactVersion, digest: metadata.digest });
  const instructionId = input.ownerKind === 'instruction' ? input.ownerId : null;
  const response = await crmDocumentCreate(request, env, {
    organisationId: workspace.organisation_id, userId: workspace.user_id,
  }, input, {
    referenceId: metadata.artifactId,
    filename: metadata.filename,
    contentType: metadata.contentType,
    bytes: metadata.bytes,
    digest: metadata.digest,
    artifactVersion: metadata.artifactVersion,
    propertyId: input.propertyId,
    instructionId,
    attributed: false,
    presentationVerified: false,
  }, bytes, {
    source: 'Private Office file shared by staff; property origin unverified',
    sourceReference: `private-file:${metadata.artifactId}:v${metadata.artifactVersion}:${metadata.digest}`,
    responseSource: {
      artifactId: metadata.artifactId, digest: metadata.digest, bytes: metadata.bytes,
      artifactVersion: metadata.artifactVersion, provenance: 'unverified',
    },
  });
  await audit(env, 'property.file.shared_unverified', 'success', {
    organisationId: workspace.organisation_id, userId: workspace.user_id,
  }, artifactId);
  return response;
}

/** Authenticated workspace-origin surface used by the native session companion. */
export async function handlePropertyResultRequest(
  request: Request,
  env: Env,
  workspace: Pick<WorkspaceRecord, 'id' | 'organisation_id' | 'user_id'>,
): Promise<Response | null> {
  const url = new URL(request.url);
  const list = /^\/property-results\/([^/]+)$/.exec(url.pathname);
  const share = /^\/property-results\/([^/]+)\/([0-9a-f-]{36})\/share$/.exec(url.pathname);
  const preview = /^\/property-results\/([^/]+)\/([0-9a-f-]{36})\/preview$/.exec(url.pathname);
  const eventPreview = /^\/property-results\/event\/([^/]+)\/(\d+)\/(\d+)\/preview$/.exec(url.pathname);
  const fileList = url.pathname === '/property-files';
  const fileShare = /^\/property-files\/([0-9a-f-]{36})\/share$/.exec(url.pathname);
  const filePreview = /^\/property-files\/([0-9a-f-]{36})\/preview$/.exec(url.pathname);
  if (!list && !share && !preview && !eventPreview && !fileList && !fileShare && !filePreview) return null;
  if (url.search && !filePreview) throw new HTTPException(400, { message: 'Unexpected property-result query.' });
  const stub = resultWorkspace(env, workspace.id);
  if (fileList && request.method === 'GET') {
    await stub.initialise(workspace.id);
    return Response.json({ files: await stub.propertyFiles() }, { headers: { 'cache-control': 'private, no-store' } });
  }
  if (fileShare && request.method === 'POST') {
    requireSameOrigin(request, url.origin);
    return sharePrivatePropertyFile(request, env, workspace, resultId.parse(fileShare[1]));
  }
  if (filePreview && request.method === 'GET') {
    const query = z.object({
      artifactVersion: z.coerce.number().int().positive(),
      digest,
      bytes: z.coerce.number().int().positive().max(maximumSharedDocumentBytes),
    }).strict().parse(Object.fromEntries(url.searchParams));
    await stub.initialise(workspace.id);
    const file = await stub.propertyFile(resultId.parse(filePreview[1]), query.artifactVersion, query.digest, query.bytes);
    return safePrivatePreview(file, file.headers.get('x-office-private-file-filename') ?? 'private-file', 'x-office-private-file-digest',
      { env, workspaceId: workspace.id, binding: { kind: 'file', id: resultId.parse(filePreview[1]), artifactVersion: query.artifactVersion } });
  }
  if (fileList || fileShare || filePreview) return new Response(null, { status: 405, headers: { allow: fileShare ? 'POST' : 'GET' } });
  let decodedSessionId: string;
  try { decodedSessionId = decodeURIComponent((eventPreview ?? share ?? preview ?? list)![1]!); }
  catch { throw new HTTPException(400, { message: 'The private conversation identifier is invalid.' }); }
  const sessionId = z.string().min(1).max(256).parse(decodedSessionId);
  if (list && request.method === 'GET') {
    await stub.initialise(workspace.id);
    return Response.json({ results: await stub.propertyResults(sessionId) }, { headers: { 'cache-control': 'private, no-store' } });
  }
  if (share && request.method === 'POST') {
    requireSameOrigin(request, url.origin);
    return sharePropertyResult(request, env, workspace, sessionId, resultId.parse(share[2]));
  }
  if (preview && request.method === 'GET') {
    await stub.initialise(workspace.id);
    const result = await stub.propertyResult(sessionId, resultId.parse(preview[2]));
    const metadata = propertyResultMetadata(result);
    return safePrivatePreview(result, result.headers.get('x-office-result-filename') ?? 'private-result', 'x-office-result-digest',
      { env, workspaceId: workspace.id, binding: { kind: 'result', id: metadata.referenceId, artifactVersion: metadata.artifactVersion } });
  }
  if (eventPreview && request.method === 'GET') {
    const seq = z.coerce.number().int().nonnegative().parse(eventPreview[2]);
    const index = z.coerce.number().int().nonnegative().max(7).parse(eventPreview[3]);
    await stub.initialise(workspace.id);
    const result = await stub.propertyResultAtEvent(sessionId, seq, index);
    const metadata = propertyResultMetadata(result);
    return safePrivatePreview(result, result.headers.get('x-office-result-filename') ?? 'private-result', 'x-office-result-digest',
      { env, workspaceId: workspace.id, binding: { kind: 'result', id: metadata.referenceId, artifactVersion: metadata.artifactVersion } });
  }
  return new Response(null, { status: 405, headers: { allow: share ? 'POST' : 'GET' } });
}

export const propertyResults = new Hono<AppBindings>();
export const propertyFiles = new Hono<AppBindings>();

propertyResults.get('/:sessionId', async c => {
  const sessionId = z.string().min(1).max(256).parse(c.req.param('sessionId'));
  const workspace = await privateWorkspace(c.env, c.get('principal'));
  const stub = resultWorkspace(c.env, workspace.id);
  await stub.initialise(workspace.id);
  return c.json({ results: await stub.propertyResults(sessionId) });
});

propertyResults.post('/:sessionId/:referenceId/share', async c => {
  requireSameOrigin(c.req.raw, c.env.APP_ORIGIN);
  const sessionId = z.string().min(1).max(256).parse(c.req.param('sessionId'));
  const referenceId = resultId.parse(c.req.param('referenceId'));
  const principal = c.get('principal');
  const workspace = await privateWorkspace(c.env, principal);
  return sharePropertyResult(c.req.raw, c.env, workspace, sessionId, referenceId);
});

propertyResults.get('/:sessionId/:referenceId/preview', async c => {
  const sessionId = z.string().min(1).max(256).parse(c.req.param('sessionId'));
  const referenceId = resultId.parse(c.req.param('referenceId'));
  const workspace = await privateWorkspace(c.env, c.get('principal'));
  const stub = resultWorkspace(c.env, workspace.id);
  await stub.initialise(workspace.id);
  const result = await stub.propertyResult(sessionId, referenceId);
  const metadata = propertyResultMetadata(result);
  return safePrivatePreview(result, result.headers.get('x-office-result-filename') ?? 'private-result', 'x-office-result-digest',
    { env: c.env, workspaceId: workspace.id, binding: { kind: 'result', id: metadata.referenceId, artifactVersion: metadata.artifactVersion } });
});

propertyResults.get('/event/:sessionId/:eventSeq/:index/preview', async c => {
  const sessionId = z.string().min(1).max(256).parse(c.req.param('sessionId'));
  const eventSeq = z.coerce.number().int().nonnegative().parse(c.req.param('eventSeq'));
  const index = z.coerce.number().int().nonnegative().max(7).parse(c.req.param('index'));
  const workspace = await privateWorkspace(c.env, c.get('principal'));
  const stub = resultWorkspace(c.env, workspace.id);
  await stub.initialise(workspace.id);
  const result = await stub.propertyResultAtEvent(sessionId, eventSeq, index);
  const metadata = propertyResultMetadata(result);
  return safePrivatePreview(result, result.headers.get('x-office-result-filename') ?? 'private-result', 'x-office-result-digest',
    { env: c.env, workspaceId: workspace.id, binding: { kind: 'result', id: metadata.referenceId, artifactVersion: metadata.artifactVersion } });
});

propertyFiles.get('/', async c => {
  const workspace = await privateWorkspace(c.env, c.get('principal'));
  const stub = resultWorkspace(c.env, workspace.id);
  await stub.initialise(workspace.id);
  return c.json({ files: await stub.propertyFiles() });
});

propertyFiles.post('/:artifactId/share', async c => {
  requireSameOrigin(c.req.raw, c.env.APP_ORIGIN);
  const artifactId = resultId.parse(c.req.param('artifactId'));
  const workspace = await privateWorkspace(c.env, c.get('principal'));
  return sharePrivatePropertyFile(c.req.raw, c.env, workspace, artifactId);
});

propertyFiles.get('/:artifactId/preview', async c => {
  const query = z.object({
    artifactVersion: z.coerce.number().int().positive(), digest,
    bytes: z.coerce.number().int().positive().max(maximumSharedDocumentBytes),
  }).strict().parse(c.req.query());
  const workspace = await privateWorkspace(c.env, c.get('principal'));
  const stub = resultWorkspace(c.env, workspace.id);
  await stub.initialise(workspace.id);
  const file = await stub.propertyFile(resultId.parse(c.req.param('artifactId')), query.artifactVersion, query.digest, query.bytes);
  return safePrivatePreview(file, file.headers.get('x-office-private-file-filename') ?? 'private-file', 'x-office-private-file-digest',
    { env: c.env, workspaceId: workspace.id, binding: { kind: 'file', id: resultId.parse(c.req.param('artifactId')), artifactVersion: query.artifactVersion } });
});
