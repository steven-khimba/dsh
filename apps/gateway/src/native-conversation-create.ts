import { z } from 'zod';
import { withNativeConversationAdmission } from './native-conversation-rename.js';
import { nativeError, nativeOwnerResponse } from './native-errors.js';
import { boundedJson, hash } from './security.js';

export const nativeCreateBody = z.strictObject({
  requestId: z.uuid().transform(value => value.toLowerCase()),
  expectedWorkspaceId: z.string().regex(/^[a-f0-9]{32}$/u),
});
export type NativeCreateInput = z.infer<typeof nativeCreateBody>;
const receipt = z.strictObject({
  id: z.string().regex(/^ios-[A-Za-z0-9_-]{43}$/u), title: z.string().min(1).max(200),
  createdAt: z.number().int().nonnegative(), eventCount: z.number().int().min(0).max(50_000),
  revision: z.string().min(1).max(5),
});

interface CreationScope {
  allowed: () => Promise<boolean>;
  beforeCommit?: () => Promise<boolean>;
  commit?: (body: unknown) => unknown;
}

const creationScopes = new WeakMap<object, Map<string, Map<string, CreationScope>>>();
const nativeSessionId = /^ios-[A-Za-z0-9_-]{43}$/u;

export async function nativeConversationId(workspaceId: string, requestId: string): Promise<string> {
  return 'ios-' + await hash(['native-conversation-create', workspaceId, requestId].join('\0'));
}

export async function nativeSessionCreationAllowed(owner: object, id: unknown, admissionId: unknown): Promise<boolean> {
  if (typeof id !== 'string' || !nativeSessionId.test(id)) return true;
  if (typeof admissionId !== 'string') return false;
  const scope = creationScopes.get(owner)?.get(id)?.get(admissionId);
  return scope !== undefined && await scope.allowed();
}

export async function commitRuntimeSessionCreation(owner: object, body: unknown, runtimeIsCurrent: () => Promise<boolean>,
  ordinaryCreate: (body: unknown) => unknown): Promise<Response> {
  const mutation = z.looseObject({ header: z.looseObject({ id: z.string() }), nativeCreateAdmissionId: z.unknown().optional() }).safeParse(body).data;
  const id = mutation?.header.id;
  const admission = mutation?.nativeCreateAdmissionId;
  if (!await nativeSessionCreationAllowed(owner, id, admission)) return new Response('Conversation creation authority expired', { status: 401 });
  if (!await runtimeIsCurrent()) return new Response('Stale runtime', { status: 403 });
  if (id && nativeSessionId.test(id)) {
    if (typeof admission !== 'string') return new Response('Conversation creation authority expired', { status: 401 });
    const scope = creationScopes.get(owner)?.get(id)?.get(admission);
    if (!scope) return new Response('Conversation creation authority expired', { status: 401 });
    if (scope.beforeCommit && (!await scope.beforeCommit() || !await scope.allowed() || !await runtimeIsCurrent()
      || creationScopes.get(owner)?.get(id)?.get(admission) !== scope)) {
      return new Response('Conversation creation context changed', { status: 409 });
    }
    if (scope.commit && mutation) {
      const { nativeCreateAdmissionId: _admission, ...session } = mutation;
      return Response.json(scope.commit(session));
    }
  }
  return Response.json(ordinaryCreate(mutation ?? body));
}

export async function createThroughRuntime(owner: object, input: NativeCreateInput, wasDeleted: (id: string) => boolean,
  authorised: () => Promise<boolean>, forward: (request: Request) => Promise<Response>,
  durableCount: (id: string) => number | undefined, atCapacity: () => boolean,
  contextual?: { id: string; commit(body: unknown): unknown; beforeCommit?: () => Promise<boolean> }): Promise<Response> {
  const parsed = nativeCreateBody.safeParse(input);
  if (!parsed.success) return nativeError(400, 'Invalid new conversation request');
  const id = contextual?.id ?? await nativeConversationId(parsed.data.expectedWorkspaceId, parsed.data.requestId);
  if (!await authorised()) return nativeError(401, 'Sign in to continue');
  if (wasDeleted(id)) return nativeError(410, 'This conversation was deleted.', 'conversation_deleted');
  if (durableCount(id) === undefined && atCapacity()) {
    return nativeError(409, 'Delete an old conversation before creating another.', 'workspace_conversation_limit');
  }
  const unconfirmed = () => nativeError(503, 'The new conversation could not be confirmed. Retry the original request.', 'create_unconfirmed');
  let workspaceScopes = creationScopes.get(owner);
  if (!workspaceScopes) { workspaceScopes = new Map(); creationScopes.set(owner, workspaceScopes); }
  let scopes = workspaceScopes.get(id);
  if (!scopes) { scopes = new Map(); workspaceScopes.set(id, scopes); }
  let admitted = false;
  let response: Response;
  try {
    response = await withNativeConversationAdmission(owner, id, async () => {
      admitted = await authorised();
      return admitted;
    }, async admissionId => {
      scopes.set(admissionId, { allowed: async () => admitted && await authorised(), commit: contextual?.commit, beforeCommit: contextual?.beforeCommit });
      try {
        return await forward(new Request('http://office.internal/__bridge/native-session-create', {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-office-conversation-admission': admissionId },
          body: JSON.stringify({ conversationId: id }),
        }));
      } finally {
        scopes.delete(admissionId);
        if (!scopes.size) workspaceScopes.delete(id);
      }
    });
  } catch { return unconfirmed(); }
  if (!response.ok) return nativeOwnerResponse(response);
  const accepted = receipt.safeParse(await boundedJson(response, 2048).catch(() => null));
  if (!accepted.success || accepted.data.id !== id || String(accepted.data.eventCount) !== accepted.data.revision
    || (durableCount(id) ?? -1) < accepted.data.eventCount) return unconfirmed();
  return Response.json(accepted.data, { headers: { 'cache-control': 'private, no-store' } });
}
