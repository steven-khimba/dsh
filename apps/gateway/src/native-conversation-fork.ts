import { z } from 'zod';
import { isLiveVoiceIdentity } from './live-voice-identity.js';
import { nativeCreateBody } from './native-conversation-create.js';
import { withNativeConversationAdmission } from './native-conversation-rename.js';
import { nativeError, nativeOwnerResponse } from './native-errors.js';
import { boundedJson, hash } from './security.js';
import type { WorkspaceStore } from './workspace-store.js';

const canonicalRevision = z.string().regex(/^[1-9]\d{0,4}$/u)
  .refine(value => String(Number(value)) === value && Number(value) <= 50_000);
const sourceId = z.string().min(1).max(256);
const childId = z.string().regex(/^ios-[A-Za-z0-9_-]{43}$/u);
export const nativeForkBody = nativeCreateBody.extend({ expectedRevision: canonicalRevision });
const nativeForkInput = nativeForkBody.extend({ sourceId });
export type NativeForkInput = z.infer<typeof nativeForkInput>;
const ownerInput = z.strictObject({
  conversationId: childId, sourceId, expectedRevision: canonicalRevision, admissionId: z.uuid(),
  inheritedEventCount: z.number().int().positive().max(49_999), suffix: z.array(z.unknown()).max(32),
  agentPreset: z.string().min(1).max(256).optional(),
});
const receipt = z.strictObject({
  id: childId, title: z.string().min(1).max(200), createdAt: z.number().int().nonnegative(),
  eventCount: z.number().int().positive().max(50_000), revision: canonicalRevision,
});

interface InFlightFork {
  child: string;
  source: string;
  revision: string;
  authorised: () => Promise<boolean>;
  prepareTrace: () => Promise<void>;
}
const inFlightForks = new WeakMap<object, Map<string, InFlightFork>>();

export async function forkThroughRuntime(owner: object, store: WorkspaceStore, input: NativeForkInput,
  authorised: () => Promise<boolean>, forward: (request: Request) => Promise<Response>, prepareTrace: (id: string) => Promise<void>): Promise<Response> {
  const parsed = nativeForkInput.safeParse(input);
  if (!parsed.success) return nativeError(400, 'Invalid conversation fork request');
  if (!await authorised()) return nativeError(401, 'Sign in to continue');
  const { sourceId: source, expectedRevision, expectedWorkspaceId, requestId } = parsed.data;
  const id = 'ios-' + await hash(['native-conversation-fork', expectedWorkspaceId, source, expectedRevision, requestId].join('\0'));
  if (store.sessionWasDeleted(id)) return nativeError(410, 'The forked conversation was deleted.', 'conversation_deleted');
  if (!store.session(id)) {
    const parent = store.session(source);
    if (!parent || isLiveVoiceIdentity(source) || parent.header.origin === 'subagent' || parent.header.blank === true) {
      return nativeError(404, 'Conversation is unavailable', 'conversation_unavailable');
    }
    if (parent.revision !== expectedRevision) return nativeError(409, 'The conversation changed. Review it before forking.', 'revision_conflict');
    if (store.sessionCapacityReached()) return nativeError(409, 'Delete an old conversation before forking.', 'workspace_conversation_limit');
  }
  const unconfirmed = () => nativeError(503, 'The fork could not be confirmed. Retry the original request.', 'fork_unconfirmed');
  let requests = inFlightForks.get(owner);
  if (!requests) { requests = new Map(); inFlightForks.set(owner, requests); }
  let tracePreparation: Promise<void> | undefined;
  const prepareCommittedTrace = () => {
    tracePreparation ??= prepareTrace(id);
    return tracePreparation;
  };
  let admitted = false;
  let response: Response;
  try {
    response = await withNativeConversationAdmission(owner, id, async () => {
      admitted = await authorised();
      return admitted;
    }, async admissionId => {
      requests.set(admissionId, {
        child: id, source, revision: expectedRevision,
        authorised: async () => admitted && await authorised(), prepareTrace: prepareCommittedTrace,
      });
      try {
        return await forward(new Request('http://office.internal/__bridge/native-session-fork', {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-office-conversation-admission': admissionId },
          body: JSON.stringify({ conversationId: id, sourceId: source, expectedRevision }),
        }));
      } finally { requests.delete(admissionId); }
    });
  } catch { return unconfirmed(); }
  if (!response.ok) return nativeOwnerResponse(response);
  const accepted = receipt.safeParse(await boundedJson(response, 2048).catch(() => null));
  const durable = store.session(id);
  if (!accepted.success || accepted.data.id !== id || String(accepted.data.eventCount) !== accepted.data.revision
    || durable?.header.isSeeded !== true || durable.eventCount < accepted.data.eventCount) return unconfirmed();
  try { await prepareCommittedTrace(); } catch { return unconfirmed(); }
  return Response.json(accepted.data, { headers: { 'cache-control': 'private, no-store' } });
}

export async function commitRuntimeNativeFork(owner: object, store: WorkspaceStore, request: Request,
  epochActive: () => Promise<boolean>): Promise<Response> {
  const parsed = ownerInput.safeParse(await boundedJson(request, 32 * 1024).catch(() => null));
  if (!parsed.success) return nativeError(400, 'Invalid conversation fork commit');
  const { admissionId, ...input } = parsed.data;
  const pending = inFlightForks.get(owner)?.get(admissionId);
  if (!pending || pending.child !== input.conversationId || pending.source !== input.sourceId
    || pending.revision !== input.expectedRevision || !await pending.authorised() || !await epochActive()) {
    return nativeError(401, 'Sign in to continue');
  }
  const result = store.commitNativeFork(input);
  switch (result.state) {
    case 'committed':
      try { await pending.prepareTrace(); } catch {
        return nativeError(503, 'The fork could not be confirmed. Retry the original request.', 'fork_unconfirmed');
      }
      return Response.json(result.summary, { headers: { 'cache-control': 'private, no-store' } });
    case 'source_unavailable': return nativeError(404, 'Conversation is unavailable', 'conversation_unavailable');
    case 'conflict': return nativeError(409, 'The conversation changed. Review it before forking.', 'revision_conflict');
    case 'fork_unavailable': return nativeError(409, 'There is no eligible completed turn to fork.', 'fork_unavailable');
    case 'deleted': return nativeError(410, 'The forked conversation was deleted.', 'conversation_deleted');
    case 'capacity': return nativeError(409, 'Delete an old conversation before forking.', 'workspace_conversation_limit');
  }
}
