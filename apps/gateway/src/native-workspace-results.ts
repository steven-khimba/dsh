import type { Handler } from 'hono';
import { z } from 'zod';
import { privateWorkspace } from './db.js';
import { isLiveVoiceIdentity } from './live-voice-identity.js';
import { nativeError } from './native-errors.js';
import { nativeWorkspaceAccessActive } from './native-prompt.js';
import { safeFilename } from './security.js';
import type { AppBindings, Env, WorkspaceRecord } from './types.js';
import { byteStream } from './workspace-runtime-support.js';
import type { PropertyResultReference, WorkspaceStore } from './workspace-store.js';

const maximumResultBytes = 50 * 1024 * 1024;
const conversationIdentifier = z.string().min(1).max(256);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const positiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const decimal = z.string().max(16).transform(Number).pipe(positiveInteger);
const canonicalDecimal = z.string().refine(value => String(Number(value)) === value).pipe(decimal);
const requestQuery = z.strictObject({ version: canonicalDecimal, digest, bytes: canonicalDecimal });
const resultRequest = z.strictObject({
  conversationId: conversationIdentifier, referenceId: z.uuid(), version: positiveInteger, digest, bytes: positiveInteger,
});
const presentationEvent = z.looseObject({
  seq: z.number(), type: z.literal('deliverables/presented'),
  data: z.looseObject({ files: z.array(z.looseObject({ path: z.string(), exact: z.boolean().optional() })) }),
});

export type NativeConversationResultInput = z.infer<typeof resultRequest>;

interface ResultOwner {
  store: WorkspaceStore;
  available: () => boolean;
  read: (conversationId: string, referenceId: string) => Promise<Response>;
}

const unavailable = () => nativeError(404, 'The conversation result is unavailable', 'conversation_result_unavailable');
const changed = () => nativeError(409, 'The conversation result changed. Refresh the conversation.', 'result_changed');
const invalidMetadata = () => nativeError(502, 'The conversation result metadata is invalid');
const tooLarge = () => nativeError(413, 'The conversation result exceeds the download limit');

function verifiedPresentation(owner: ResultOwner, { conversationId, referenceId }: NativeConversationResultInput): PropertyResultReference | null {
  if (!owner.available() || isLiveVoiceIdentity(conversationId)) return null;
  const conversation = owner.store.session(conversationId);
  if (!conversation || conversation.header.origin === 'subagent' || conversation.header.blank === true) return null;
  const result = owner.store.propertyResult(conversationId, referenceId);
  if (!result?.presentationVerified) return null;
  const [event] = owner.store.readEvents(conversationId, result.presentedEventSeq, 1);
  const presented = presentationEvent.safeParse(event).data;
  if (presented?.seq !== result.presentedEventSeq
    || !presented.data.files.some(file => file.exact === true && file.path === `/workspace/${result.filename}`)) return null;
  return result;
}

function matchesRequest(result: PropertyResultReference, expected: NativeConversationResultInput): boolean {
  return result.artifactVersion === expected.version && result.digest === expected.digest && result.bytes === expected.bytes;
}

function encodedResultFilename(filename: string): string | null {
  if (filename.length > 512) return null;
  try {
    for (const part of filename.split('/')) safeFilename(part);
    return encodeURIComponent(filename);
  } catch { return null; }
}

export async function readOwnedNativeConversationResult(input: NativeConversationResultInput, owner: ResultOwner, metadataOnly = false): Promise<Response> {
  const validated = resultRequest.safeParse(input);
  if (!validated.success) return nativeError(400, 'The conversation result request is invalid');
  const expected = validated.data;
  if (expected.bytes > maximumResultBytes) return tooLarge();
  const result = verifiedPresentation(owner, expected);
  if (!result) return unavailable();
  if (!matchesRequest(result, expected)) return changed();
  const filename = encodedResultFilename(result.filename);
  if (!filename) return invalidMetadata();
  const response = await owner.read(expected.conversationId, expected.referenceId);
  if (response.status !== 200 || (metadataOnly ? response.body !== null : response.body === null)) {
    await response.body?.cancel();
    if (response.status === 404) return unavailable();
    if (response.status === 409) return changed();
    return nativeError(503, 'The conversation result could not be read');
  }
  const current = verifiedPresentation(owner, expected);
  if (!current || !matchesRequest(current, expected) || current.artifactId !== result.artifactId
    || current.presentedEventSeq !== result.presentedEventSeq || current.filename !== result.filename
    || current.contentType !== result.contentType) {
    await response.body?.cancel();
    return current ? changed() : unavailable();
  }
  if (response.headers.get('x-office-result-reference') !== expected.referenceId
    || response.headers.get('x-office-result-presentation') !== 'exact'
    || response.headers.get('x-office-result-version') !== String(expected.version)
    || response.headers.get('x-office-result-digest') !== expected.digest
    || response.headers.get('x-office-result-filename') !== filename
    || response.headers.get('content-length') !== String(expected.bytes)
    || response.headers.get('content-type') !== result.contentType) {
    await response.body?.cancel();
    return invalidMetadata();
  }
  return new Response(response.body, { headers: {
    'cache-control': 'private, no-store', 'content-type': result.contentType, 'content-length': String(expected.bytes),
    'x-office-result-reference': expected.referenceId, 'x-office-result-version': String(expected.version),
    'x-office-result-digest': expected.digest, 'x-office-result-filename': filename,
  } });
}

function boundedResultBody(body: ReadableStream<unknown>, length: number): ReadableStream<Uint8Array> {
  if (typeof FixedLengthStream !== 'undefined') {
    const exact = new FixedLengthStream(length);
    void byteStream(body).pipeTo(exact.writable).catch(() => undefined);
    return exact.readable;
  }
  // The Workers byte-counted stream is unavailable in the local Node runtime.
  let remaining = length;
  return byteStream(body).pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (chunk.byteLength > remaining) throw new Error('Conversation result exceeded its recorded size');
      remaining -= chunk.byteLength;
      controller.enqueue(chunk);
    },
    flush() { if (remaining !== 0) throw new Error('Conversation result stopped before its recorded size'); },
  }));
}

/** Resolve an exact, verified presentation inside an already authenticated private workspace. */
export async function exactNativeConversationResult(env: Env, workspace: Pick<WorkspaceRecord, 'id'>, input: NativeConversationResultInput): Promise<Response> {
  const stub = env.WORKSPACES.getByName(workspace.id);
  await stub.initialise(workspace.id);
  const result = await stub.nativeConversationResult(input);
  if (!result.ok) return result;
  if (result.status !== 200 || !result.body) {
    await result.body?.cancel();
    return invalidMetadata();
  }
  return new Response(boundedResultBody(result.body, input.bytes), { headers: result.headers });
}

/** Authorise a derived read against the source's exact ready record without fetching its bytes. */
export async function checkNativeConversationResult(env: Env, workspace: Pick<WorkspaceRecord, 'id'>, input: NativeConversationResultInput): Promise<Response> {
  const stub = env.WORKSPACES.getByName(workspace.id);
  await stub.initialise(workspace.id);
  return stub.nativeConversationResult(input, true);
}

export const downloadNativeConversationResult: Handler<AppBindings> = async c => {
  const entries = [...new URL(c.req.url).searchParams];
  const query = entries.length === 3 ? requestQuery.safeParse(Object.fromEntries(entries)).data : undefined;
  const conversationId = conversationIdentifier.safeParse(c.req.param('conversationId')).data;
  const referenceId = z.uuid().safeParse(c.req.param('referenceId')).data;
  if (!query || !conversationId || !referenceId) return nativeError(400, 'The conversation result request is invalid');
  if (query.bytes > maximumResultBytes) return tooLarge();
  const principal = c.get('nativePrincipal')!;
  const workspace = await privateWorkspace(c.env, principal);
  const result = await exactNativeConversationResult(c.env, workspace, { conversationId, referenceId, ...query });
  if (!result.ok) return result;
  if (!await nativeWorkspaceAccessActive(c.env, workspace, principal.sessionHash, principal.accessHash)) {
    await result.body?.cancel();
    return nativeError(401, 'Sign in to continue');
  }
  const headers = new Headers(result.headers);
  const filename = headers.get('x-office-result-filename')!.split('%2F').at(-1)!;
  const attribute = filename.replace(/['()*]/gu, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  headers.set('content-disposition', `attachment; filename*=UTF-8''${attribute}`);
  headers.set('content-security-policy', "default-src 'none'; sandbox");
  headers.set('x-content-type-options', 'nosniff');
  headers.set('x-office-file-revision', String(query.version));
  headers.set('x-office-file-digest', query.digest);
  return new Response(result.body, { headers });
};
