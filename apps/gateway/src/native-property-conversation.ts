import { z } from 'zod';
import { createThroughRuntime, nativeCreateBody } from './native-conversation-create.js';
import { nativeError } from './native-errors.js';
import { propertyContextId } from './property-work-context.js';
import { hash } from './security.js';
import type { WorkspaceStore } from './workspace-store.js';

export const nativePropertyConversationBody = nativeCreateBody.extend({
  propertyId: propertyContextId,
  expectedPropertyRevision: z.number().int().positive(),
});
export type NativePropertyConversationInput = z.infer<typeof nativePropertyConversationBody>;
export const nativePropertyContextVerificationBody = nativePropertyConversationBody.pick({
  expectedWorkspaceId: true, propertyId: true, expectedPropertyRevision: true,
});

const sessionBody = z.strictObject({
  header: z.looseObject({ id: z.string().regex(/^ios-[A-Za-z0-9_-]{43}$/u) }),
  inheritedEventCount: z.literal(0).optional(),
});

function launchMatches(store: WorkspaceStore, binding: {
  sessionId: string; propertyId: string; propertyRevision: number; receipt: string; bindingMode: 'launch';
}): boolean {
  const current = store.sessionBinding(binding.sessionId);
  if (!current || current.propertyId !== binding.propertyId || current.propertyRevision !== binding.propertyRevision
    || current.instructionId !== null || current.instructionRevision !== null || current.bindingMode !== 'launch') return false;
  try { store.bindPropertySession(binding); return true; }
  catch { return false; }
}

function commitLaunch(store: WorkspaceStore, body: unknown, binding: Parameters<typeof launchMatches>[1]) {
  const existing = store.session(binding.sessionId);
  if (existing) {
    if (!launchMatches(store, binding)) throw new Error('This conversation is already linked to another property context');
    return existing;
  }
  return store.createSession(body, binding);
}

function failure(state: 'missing' | 'request_conflict' | 'property_context_changed'): Response {
  switch (state) {
    case 'missing':
      return nativeError(404, 'This property conversation has not been committed.', 'property_conversation_missing');
    case 'request_conflict':
      return nativeError(409, 'This request cannot be reused for another property context.', 'request_conflict');
    case 'property_context_changed':
      return nativeError(409, 'The property changed. Reopen it before saving this scan.', 'property_context_changed');
  }
}

/**
 * Create one immutable property-bound native conversation.
 *
 * An unprepared call is a read-only recovery probe. The gateway verifies the
 * reviewed CRM revision before retrying with `prepared`, and this owner checks
 * it again at the atomic Session/binding commit boundary.
 */
export async function createPropertyConversationThroughRuntime(
  owner: object,
  store: WorkspaceStore,
  rawInput: NativePropertyConversationInput,
  prepared: boolean,
  verifyProperty: () => Promise<boolean>,
  authorised: () => Promise<boolean>,
  forward: (request: Request) => Promise<Response>,
): Promise<Response> {
  const parsed = nativePropertyConversationBody.safeParse(rawInput);
  if (!parsed.success) return nativeError(400, 'The property conversation request is invalid.');
  const input = parsed.data;
  const id = 'ios-' + await hash([
    'native-property-conversation-create', input.expectedWorkspaceId, input.requestId,
  ].join('\0'));
  const binding = {
    sessionId: id,
    propertyId: input.propertyId,
    propertyRevision: input.expectedPropertyRevision,
    receipt: `native-property:${input.requestId}`,
    bindingMode: 'launch' as const,
  };
  if (!await authorised()) return nativeError(401, 'Sign in to continue.');
  const existing = store.session(id);
  if (existing && !launchMatches(store, binding)) return failure('request_conflict');
  if (!existing && !prepared) return failure('missing');

  let contextChanged = false;
  const response = await createThroughRuntime(
    owner,
    { requestId: input.requestId, expectedWorkspaceId: input.expectedWorkspaceId },
    sessionId => store.sessionWasDeleted(sessionId),
    authorised,
    forward,
    sessionId => store.session(sessionId)?.eventCount,
    () => store.sessionCapacityReached(),
    {
      id,
      beforeCommit: existing ? undefined : async () => {
        const verified = await verifyProperty();
        if (!verified) contextChanged = true;
        return verified;
      },
      commit: body => {
        const parsedBody = sessionBody.parse(body);
        if (parsedBody.header.id !== id || parsedBody.header.origin === 'subagent'
          || parsedBody.header.parentSession || parsedBody.header.blank === true) {
          throw new Error('The property conversation Session is invalid');
        }
        return commitLaunch(store, parsedBody, binding);
      },
    },
  );
  if (contextChanged) {
    await response.body?.cancel();
    return failure('property_context_changed');
  }
  if (!response.ok) return response;
  if (!launchMatches(store, binding)) {
    await response.body?.cancel();
    return nativeError(503, 'The property conversation could not be confirmed. Retry the original request.', 'create_unconfirmed');
  }
  return response;
}
