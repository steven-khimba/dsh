import type { Handler } from 'hono';
import { z } from 'zod';
import { privateWorkspace } from './db.js';
import { isLiveVoiceIdentity } from './live-voice-identity.js';
import { withNativeConversationAdmission } from './native-conversation-rename.js';
import { nativeAIAllowed } from './native-ai.js';
import { nativeError, nativeOwnerResponse } from './native-errors.js';
import { nativeWorkspaceAccessActive } from './native-prompt.js';
import { boundedJson } from './security.js';
import type { AppBindings } from './types.js';

const conversationId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const workspaceId = z.string().regex(/^[a-f0-9]{32}$/u);
const itemId = z.string().min(1).max(256);
const revision = z.string().regex(/^[a-f0-9]{64}$/u);
const cursor = z.string().regex(/^[1-9]\d{0,4}\.[a-f0-9]{64}$/u)
  .refine(value => Number(value.split('.', 1)[0]) <= 50_000);
const text = z.string().max(32_000);
const editFields = { itemId, expectedRevision: revision };
const edit = z.strictObject({ kind: z.literal('edit'), ...editFields, text: text.refine(value => value.trim().length > 0) });
const remove = z.strictObject({ kind: z.literal('remove'), ...editFields });
const steer = z.strictObject({ kind: z.literal('steer'), ...editFields });
const action = z.discriminatedUnion('kind', [edit, remove, steer]);
const workspaceScope = { expectedWorkspaceId: workspaceId };
const mutationBody = z.discriminatedUnion('kind', [
  edit.extend(workspaceScope), remove.extend(workspaceScope), steer.extend(workspaceScope),
]);
const queueCommand = z.union([z.strictObject({ kind: z.literal('list'), cursor: cursor.optional() }), action]);
const queueRequest = z.strictObject({ conversationId, expectedWorkspaceId: workspaceId, command: queueCommand });
const pageQuery = z.strictObject({ expectedWorkspaceId: workspaceId, cursor: cursor.optional() });
const queuePage = z.strictObject({
  available: z.boolean(),
  items: z.array(z.strictObject({
    id: itemId, revision, text, placement: z.enum(['queued', 'steering']),
    canEdit: z.boolean(), canSteer: z.boolean(), hasAttachments: z.boolean(),
  })).max(10),
  nextCursor: cursor.nullable(),
});
const queueReceipt = z.strictObject({ accepted: z.literal(true) });
export type NativeQueueRequest = z.infer<typeof queueRequest>;

export function queueNeedsAI(request: NativeQueueRequest): boolean {
  return request.command.kind === 'edit' || request.command.kind === 'steer';
}

const aiConsentRequired = () => nativeError(403, 'Review and accept the current AI privacy information before changing a pending prompt.', 'ai_consent_required');
const queueUnconfirmed = () => nativeError(503, 'The pending message update could not be confirmed. Refresh the queue.', 'queue_unconfirmed');
const queueUnavailable = () => nativeError(503, 'The pending message queue is temporarily unavailable.', 'queue_unavailable');

export async function queueThroughRuntime(
  owner: object, input: NativeQueueRequest, header: Record<string, unknown> | undefined,
  authorised: () => Promise<boolean>, forward: (request: Request) => Promise<Response>,
): Promise<Response> {
  const parsed = queueRequest.safeParse(input);
  if (!parsed.success) return nativeError(400, 'Invalid pending message request');
  const { conversationId: id, command } = parsed.data;
  if (!header || header.origin === 'subagent' || header.blank === true || isLiveVoiceIdentity(id)) {
    return nativeError(404, 'Conversation is unavailable', 'conversation_unavailable');
  }
  const listing = command.kind === 'list';
  const invalid = listing ? queueUnavailable : queueUnconfirmed;
  let response: Response;
  try {
    response = await withNativeConversationAdmission(owner, id, authorised, admissionId => forward(new Request(
      'http://office.internal/__bridge/native-session-queue', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-office-conversation-admission': admissionId },
        body: JSON.stringify({ conversationId: id, ...command }),
      },
    )));
  } catch { return invalid(); }
  if (response.status === 404) {
    await response.body?.cancel();
    return queueUnavailable();
  }
  if (!response.ok) return nativeOwnerResponse(response);
  const body = await boundedJson(response, listing ? 1024 * 1024 : 1024).catch(() => null);
  const result = (listing ? queuePage : queueReceipt).safeParse(body);
  if (!result.success) return invalid();
  return Response.json(result.data, { headers: { 'cache-control': 'private, no-store' } });
}

export const nativeConversationQueue: Handler<AppBindings> = async c => {
  const id = conversationId.parse(c.req.param('conversationId'));
  const principal = c.get('nativePrincipal');
  if (!principal) return nativeError(401, 'Sign in to continue');
  const workspace = await privateWorkspace(c.env, principal);
  let input: NativeQueueRequest;
  if (c.req.method === 'GET') {
    const parameters = [...new URL(c.req.url).searchParams];
    const query = Object.fromEntries(parameters);
    if (parameters.length !== Object.keys(query).length) return nativeError(400, 'Invalid pending message request');
    const { expectedWorkspaceId, cursor: pageCursor } = pageQuery.parse(query);
    if (workspace.id !== expectedWorkspaceId) return nativeError(409, 'Your private workspace changed', 'workspace_changed');
    input = { conversationId: id, expectedWorkspaceId, command: { kind: 'list', cursor: pageCursor } };
  } else {
    if (new URL(c.req.url).search) return nativeError(400, 'Invalid pending message request');
    const { expectedWorkspaceId, ...command } = mutationBody.parse(await boundedJson(c.req.raw, 192 * 1024));
    if (workspace.id !== expectedWorkspaceId) return nativeError(409, 'Your private workspace changed', 'workspace_changed');
    input = { conversationId: id, expectedWorkspaceId, command };
    if (queueNeedsAI(input) && !await nativeAIAllowed(c.env, principal.userId)) return aiConsentRequired();
  }
  const stub = c.env.WORKSPACES.getByName(workspace.id);
  await stub.initialise(workspace.id);
  const result = await stub.nativeConversationQueue(input, principal.sessionHash, principal.accessHash);
  if (result.status === 401 && queueNeedsAI(input)
    && await nativeWorkspaceAccessActive(c.env, workspace, principal.sessionHash, principal.accessHash)
    && !await nativeAIAllowed(c.env, principal.userId)) {
    await result.body?.cancel();
    return aiConsentRequired();
  }
  return result;
};
