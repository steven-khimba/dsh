import { Hono } from 'hono';
import type { Handler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { privateWorkspace } from './db.js';
import { handleNativeDocumentPreviewRequest } from './document-previews.js';
import { nativeError } from './native-errors.js';
import { nativeWorkspaceAccessActive, readNativeWorkspaceAccess } from './native-prompt.js';
import {
  boundedBody, decodeURIComponentHeader, now, safeFilename, seal, sha256Hex, unseal,
} from './security.js';
import type { AppBindings, Env, Principal, WorkspaceRecord } from './types.js';
import { isValidUsdzArchive } from './usdz.js';

const maximumPageSize = 100;
const maximumCursorAgeSeconds = 60 * 60;
const maximumNativeFileBytes = 50 * 1024 * 1024;
const maximumRoomPlanEvidenceBytes = 20 * 1024 * 1024;
const fileId = z.uuid();
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const listQuery = z.object({
  cursor: z.string().min(1).max(512).optional(),
  limit: z.string().regex(/^[1-9]\d{0,2}$/u).transform(Number)
    .pipe(z.number().int().min(1).max(maximumPageSize)).optional(),
}).strict();
const contentQuery = z.object({
  version: z.string().regex(/^[1-9]\d{0,15}$/u).transform(Number)
    .pipe(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)),
  digest,
  bytes: z.string().regex(/^(0|[1-9]\d{0,8})$/u).transform(Number)
    .pipe(z.number().int().nonnegative()),
}).strict();
const ownerFile = z.object({
  id: fileId,
  filename: z.string().min(1).max(512),
  contentType: z.string().min(1).max(256),
  bytes: z.number().int().nonnegative(),
  digest,
  kind: z.enum(['source', 'generated']),
  version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  createdAt: z.number().int().nonnegative(),
}).strict();
const ownerPage = z.object({
  revision: z.string().regex(/^(0|[1-9]\d*)$/u).max(16),
  items: z.array(ownerFile).max(maximumPageSize),
  nextBeforeVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
}).strict();
const cursorPayload = z.object({
  version: z.literal(1),
  workspaceId: z.string().min(1).max(64),
  snapshotVersion: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  beforeVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  issuedAt: z.number().int().nonnegative(),
}).strict();

export type NativeWorkspaceFile = z.infer<typeof ownerFile>;

function cursorBinding(principal: Principal): string {
  return `native-files:${principal.userId}:${principal.organisationId ?? 'none'}`;
}

async function decodeCursor(
  value: string | undefined,
  env: Env,
  principal: Principal,
  workspaceId: string,
): Promise<z.infer<typeof cursorPayload> | undefined> {
  if (value === undefined) return undefined;
  try {
    const payload = cursorPayload.parse(await unseal<unknown>(value, cursorBinding(principal), env.TOKEN_ENCRYPTION_KEYS));
    if (payload.workspaceId !== workspaceId || payload.issuedAt < now() - maximumCursorAgeSeconds
      || payload.issuedAt > now() + 60 || payload.beforeVersion > payload.snapshotVersion + 1) throw new Error('Invalid cursor');
    return payload;
  } catch {
    throw new HTTPException(400, { message: 'The file cursor is invalid.' });
  }
}

async function encodeCursor(
  env: Env,
  principal: Principal,
  workspaceId: string,
  snapshotVersion: number,
  beforeVersion: number,
): Promise<string> {
  return seal({ version: 1, workspaceId, snapshotVersion, beforeVersion, issuedAt: now() },
    cursorBinding(principal), env.TOKEN_ENCRYPTION_KEYS);
}

async function workspaceOwner(env: Env, principal: Principal): Promise<{
  workspace: WorkspaceRecord;
  stub: ReturnType<Env['WORKSPACES']['getByName']>;
}> {
  const workspace = await privateWorkspace(env, principal);
  const stub = env.WORKSPACES.getByName(workspace.id);
  await stub.initialise(workspace.id);
  return { workspace, stub };
}

function invalidFileRequest(): never {
  throw new HTTPException(400, { message: 'The file request is invalid.' });
}

async function ownerFailure(response: Response): Promise<Response> {
  const status = response.status >= 400 && response.status <= 599 ? response.status : 502;
  await response.body?.cancel();
  if (status === 404) return nativeError(404, 'The file is unavailable');
  if (status === 409) return nativeError(409, 'The file changed; refresh the file list');
  if (status === 413) return nativeError(413, 'The file exceeds the native download limit');
  return nativeError(status, 'The private file could not be read');
}

/** Read-only native adapter for user-visible files in the principal's private workspace. */
export const nativeFiles = new Hono<AppBindings>();

nativeFiles.post('/roomplan', async c => {
  const principal = c.get('nativePrincipal');
  if (!principal) return nativeError(401, 'Sign in to continue');
  if (c.req.header('content-type')?.toLowerCase() !== 'model/vnd.usdz+zip') {
    return nativeError(415, 'RoomPlan evidence must be a USDZ file');
  }
  let filename: string;
  try { filename = safeFilename(decodeURIComponentHeader(c.req.header('x-filename'), 'filename')); }
  catch (error) {
    if (error instanceof URIError) return nativeError(400, 'The RoomPlan filename is invalid');
    throw error;
  }
  if (!filename.toLowerCase().endsWith('.usdz')) return nativeError(400, 'The RoomPlan filename is invalid');
  const declaredBytes = z.coerce.number().int().positive().max(maximumRoomPlanEvidenceBytes)
    .safeParse(c.req.header('x-file-bytes'));
  const declaredDigest = digest.safeParse(c.req.header('x-file-digest'));
  if (!declaredBytes.success || !declaredDigest.success) {
    return nativeError(400, 'The RoomPlan file identity is invalid');
  }
  const { workspace, stub } = await workspaceOwner(c.env, principal);
  if (c.req.header('x-office-workspace') !== workspace.id) {
    return nativeError(409, 'Your private workspace changed', 'workspace_changed');
  }
  if (!await nativeWorkspaceAccessActive(c.env, workspace, principal.sessionHash, principal.accessHash)) {
    return nativeError(401, 'Sign in to continue');
  }
  const bytes = await boundedBody(c.req.raw, maximumRoomPlanEvidenceBytes);
  if (bytes.length !== declaredBytes.data || await sha256Hex(bytes) !== declaredDigest.data) {
    return nativeError(409, 'The RoomPlan file changed before it was saved');
  }
  if (!isValidUsdzArchive(bytes)) {
    return nativeError(422, 'The RoomPlan file is not a USDZ archive');
  }
  if (!await nativeWorkspaceAccessActive(c.env, workspace, principal.sessionHash, principal.accessHash)) {
    return nativeError(401, 'Sign in to continue');
  }
  const saved = await stub.putArtifact(filename, bytes, 'model/vnd.usdz+zip', 'source');
  const file = ownerFile.parse(await stub.nativeFileMetadata(saved.id));
  if (file.filename !== filename || file.bytes !== bytes.length || file.digest !== declaredDigest.data
    || file.contentType !== 'model/vnd.usdz+zip' || file.kind !== 'source' || file.id !== saved.id
    || file.version !== saved.version) {
    throw new HTTPException(502, { message: 'The private file owner returned an invalid RoomPlan receipt.' });
  }
  if (!await nativeWorkspaceAccessActive(c.env, workspace, principal.sessionHash, principal.accessHash)) {
    return nativeError(401, 'Sign in to continue');
  }
  return c.json({ file }, 200, { 'cache-control': 'private, no-store' });
});

nativeFiles.get('/', async c => {
  const query = listQuery.safeParse(c.req.query());
  if (!query.success) invalidFileRequest();
  const principal = c.get('nativePrincipal');
  if (!principal) return nativeError(401, 'Sign in to continue');
  const { workspace, stub } = await workspaceOwner(c.env, principal);
  const cursor = await decodeCursor(query.data.cursor, c.env, principal, workspace.id);
  const rawPage = await stub.nativeFilePage(
    cursor?.snapshotVersion,
    cursor?.beforeVersion,
    query.data.limit ?? 50,
  );
  const page = ownerPage.parse(rawPage);
  if (page.items.some(item => item.bytes > maximumNativeFileBytes)) {
    throw new HTTPException(502, { message: 'The private file metadata exceeds the configured file limit.' });
  }
  const snapshotVersion = cursor?.snapshotVersion ?? Number(page.revision);
  if (!Number.isSafeInteger(snapshotVersion) || snapshotVersion < 0) {
    throw new HTTPException(502, { message: 'The private file revision is invalid.' });
  }
  const nextCursor = page.nextBeforeVersion === null ? null : await encodeCursor(
    c.env, principal, workspace.id, snapshotVersion, page.nextBeforeVersion,
  );
  if (!await readNativeWorkspaceAccess(c.env, workspace.id, principal.sessionHash, principal.accessHash)) {
    return nativeError(401, 'Sign in to continue');
  }
  return c.json({
    revision: page.revision,
    items: page.items,
    nextCursor,
  }, 200, { 'cache-control': 'private, no-store' });
});

nativeFiles.get('/:fileId/content', async c => {
  const id = fileId.safeParse(c.req.param('fileId'));
  const query = contentQuery.safeParse(c.req.query());
  if (!id.success || !query.success) invalidFileRequest();
  if (query.data.bytes > maximumNativeFileBytes) return nativeError(413, 'The file exceeds the native download limit');
  const principal = c.get('nativePrincipal');
  if (!principal) return nativeError(401, 'Sign in to continue');
  const { workspace, stub } = await workspaceOwner(c.env, principal);
  const response = await stub.documentArtifact(id.data, query.data.version, query.data.digest, query.data.bytes);
  if (!response.ok) return ownerFailure(response);
  if (!await readNativeWorkspaceAccess(c.env, workspace.id, principal.sessionHash, principal.accessHash)) {
    await response.body?.cancel();
    return nativeError(401, 'Sign in to continue');
  }
  let filename: string;
  try { filename = decodeURIComponent(response.headers.get('x-office-private-file-filename') ?? ''); }
  catch { filename = ''; }
  const metadataMatches = response.headers.get('x-office-private-file-id') === id.data
    && response.headers.get('x-office-private-file-version') === String(query.data.version)
    && response.headers.get('x-office-private-file-digest') === query.data.digest
    && response.headers.get('content-length') === String(query.data.bytes)
    && filename.length > 0 && filename.length <= 512;
  if (!metadataMatches) {
    await response.body?.cancel();
    return nativeError(502, 'The private file metadata is invalid');
  }
  const contentType = response.headers.get('content-type') ?? 'application/octet-stream';
  if (!contentType || contentType.length > 256) {
    await response.body?.cancel();
    return nativeError(502, 'The private file metadata is invalid');
  }
  return new Response(response.body, { headers: {
    'content-type': contentType,
    'content-length': String(query.data.bytes),
    'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    'cache-control': 'private, no-store',
    'content-security-policy': "default-src 'none'; sandbox",
    'x-content-type-options': 'nosniff',
    'x-office-file-revision': String(query.data.version),
    'x-office-file-digest': query.data.digest,
  } });
});

const nativePreview: Handler<AppBindings> = async c => {
  const principal = c.get('nativePrincipal');
  if (!principal) return nativeError(401, 'Sign in to continue');
  const workspace = await privateWorkspace(c.env, principal);
  const response = await handleNativeDocumentPreviewRequest(c.req.raw, c.env, principal, workspace);
  if (!response.ok) return response;
  const active = await readNativeWorkspaceAccess(c.env, workspace.id, principal.sessionHash, principal.accessHash);
  if (active) return response;
  await response.body?.cancel();
  return nativeError(401, 'Sign in to continue');
};

nativeFiles.all('/previews', nativePreview);
nativeFiles.all('/previews/*', nativePreview);

nativeFiles.get('/:fileId', async c => {
  const id = fileId.safeParse(c.req.param('fileId'));
  if (!id.success || new URL(c.req.url).search) invalidFileRequest();
  const principal = c.get('nativePrincipal');
  if (!principal) return nativeError(401, 'Sign in to continue');
  const { workspace, stub } = await workspaceOwner(c.env, principal);
  const value = await stub.nativeFileMetadata(id.data);
  if (!await readNativeWorkspaceAccess(c.env, workspace.id, principal.sessionHash, principal.accessHash)) {
    return nativeError(401, 'Sign in to continue');
  }
  if (!value) return nativeError(404, 'The file is unavailable');
  const file = ownerFile.safeParse(value);
  if (!file.success || file.data.id !== id.data) return nativeError(502, 'The private file metadata is invalid');
  if (file.data.bytes > maximumNativeFileBytes) return nativeError(413, 'The file exceeds the native download limit');
  return c.json({ file: file.data }, 200, { 'cache-control': 'private, no-store' });
});
