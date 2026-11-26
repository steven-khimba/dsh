import { z } from 'zod';
import { HTTPException } from 'hono/http-exception';
import { createThroughRuntime, nativeCreateBody, type NativeCreateInput } from './native-conversation-create.js';
import { readNativeWorkSummary } from './native-conversation-summary.js';
import { nativeError } from './native-errors.js';
import { commitNativeTodoLaunch, readNativeTodoLaunch } from './native-todo-launch-store.js';
import { hash } from './security.js';
import type { WorkspaceStore } from './workspace-store.js';
import type { Env, WorkspaceRecord } from './types.js';
import { verifyPropertyWorkContext } from './property-work-context.js';
import { parseNativeTodoLaunchTask, todoLaunchSourcePropertyId } from './native-todo-launch-context.js';
import { validateTodoSources } from './todo-sources.js';

const propertyId = z.string().min(1).max(128);
export const todoLaunchIntent = z.strictObject({
  taskId: z.uuid(),
  expectedRevision: z.number().int().positive(),
  propertyId: propertyId.optional(),
  prepared: z.strictObject({
    contextFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
    property: z.strictObject({ propertyId, propertyRevision: z.number().int().positive() }).optional(),
  }).optional(),
});
export type NativeTodoLaunchIntent = z.infer<typeof todoLaunchIntent>;
type LaunchProperty = NonNullable<NonNullable<NativeTodoLaunchIntent['prepared']>['property']>;

export async function verifyNativeTodoLaunchProperty(env: Env, workspace: WorkspaceRecord, store: WorkspaceStore,
  intent: NativeTodoLaunchIntent, property: LaunchProperty): Promise<boolean> {
  try {
    const raw = store.todoTransaction(records => records.get(`task:${intent.taskId}`));
    if (!raw) return false;
    const current = parseNativeTodoLaunchTask(JSON.parse(raw) as unknown);
    if (current.revision !== intent.expectedRevision) return false;
    const actor = { userId: workspace.user_id, organisationId: workspace.organisation_id };
    const candidates = current.sources.filter(source => todoLaunchSourcePropertyId(source) === property.propertyId);
    const checks = await Promise.allSettled(candidates.map(source => validateTodoSources(env, actor, [source], async () => false)));
    if (!checks.some(check => check.status === 'fulfilled')) {
      const failure = checks.find(check => check.status === 'rejected' && !(check.reason instanceof HTTPException && [403, 404, 409].includes(check.reason.status)));
      if (failure?.status === 'rejected') throw failure.reason as unknown;
      return false;
    }
    const checked = await verifyPropertyWorkContext(env, actor, { propertyId: property.propertyId });
    return checked.propertyRevision === property.propertyRevision;
  } catch (error) {
    if (error instanceof HTTPException && [403, 404, 409].includes(error.status)) return false;
    throw error;
  }
}

function failure(state: string): Response {
  switch (state) {
    case 'missing':
      return nativeError(404, 'This launch has not been committed.', 'todo_launch_missing');
    case 'task_not_found':
      return nativeError(404, 'This To-Do is no longer available.', 'todo_launch_task_missing');
    case 'revision_conflict':
      return nativeError(409, 'The To-Do changed. Reopen it to start from its current context.', 'revision_conflict');
    case 'property_context_changed':
      return nativeError(409, 'The property changed. Reopen the To-Do to select its current context.', 'property_context_changed');
    case 'link_unavailable':
      return nativeError(409, 'This To-Do cannot accept another conversation.', 'link_unavailable');
    case 'request_expired':
      return nativeError(409, 'This launch is too old to retry. Review the linked conversations.', 'request_expired');
    case 'session_deleted':
      return nativeError(410, 'The conversation created by this launch was deleted.', 'conversation_deleted');
    case 'capacity':
      return nativeError(409, 'Delete an old conversation before creating another.', 'workspace_conversation_limit');
    case 'receipt_limit':
      return nativeError(409, 'The To-Do conversation request history is full.', 'receipt_limit');
    case 'request_conflict':
    case 'session_conflict':
      return nativeError(409, 'This request cannot be reused. Review the linked conversations.', 'request_conflict');
    default:
      return nativeError(503, 'The launch could not be confirmed. Retry the original request.', 'create_unconfirmed');
  }
}

export async function createTodoThroughRuntime(owner: object, store: WorkspaceStore, input: NativeCreateInput, intent: NativeTodoLaunchIntent,
  verifyProperty: (property: LaunchProperty) => Promise<boolean>, maintainReceipts: (start: () => Promise<Response>) => Promise<Response>,
  authorised: () => Promise<boolean>, forward: (request: Request) => Promise<Response>): Promise<Response> {
  const parsed = todoLaunchIntent.safeParse(intent);
  const creation = nativeCreateBody.safeParse(input);
  if (!creation.success || !parsed.success
    || (parsed.data.propertyId && parsed.data.prepared && parsed.data.prepared.property?.propertyId !== parsed.data.propertyId)) {
    return nativeError(400, 'The To-Do launch request is invalid.');
  }
  const { taskId, expectedRevision, propertyId: selectedPropertyId, prepared } = parsed.data;
  const conversationId = 'ios-' + await hash(['native-todo-launch', creation.data.expectedWorkspaceId,
    creation.data.requestId, taskId, String(expectedRevision), selectedPropertyId ?? ''].join('\0'));
  if (!await authorised()) return nativeError(401, 'Sign in to continue.');
  const launch = { requestId: creation.data.requestId, taskId, expectedRevision, conversationId, propertyId: selectedPropertyId };

  const result = (stored: ReturnType<typeof readNativeTodoLaunch>) => {
    if (stored.state !== 'committed') return failure(stored.state);
    const conversation = readNativeWorkSummary(store, conversationId);
    if (!conversation) return failure('session_deleted');
    return Response.json({ conversation, contextFingerprint: stored.contextMatchesBinding ? stored.contextFingerprint : null,
      taskRevision: stored.task.revision }, { headers: { 'cache-control': 'private, no-store' } });
  };
  const existing = readNativeTodoLaunch(store, launch);
  if (existing.state !== 'missing' || !prepared) return result(existing);
  let rejected: string | undefined;
  const response = await maintainReceipts(() => createThroughRuntime(owner, creation.data, id => store.sessionWasDeleted(id), authorised, forward,
    id => store.session(id)?.eventCount, () => store.sessionCapacityReached(), {
      id: conversationId,
      beforeCommit: async () => {
        if (!prepared.property || await verifyProperty(prepared.property)) return true;
        rejected = 'property_context_changed';
        return false;
      },
      commit: body => {
        const committed = commitNativeTodoLaunch(store, body, { ...launch, ...prepared });
        if (committed.state === 'committed') return store.session(conversationId);
        rejected = committed.state;
        throw new Error('The To-Do launch was rejected by its owner');
      },
    }));
  if (!await authorised()) {
    await response.body?.cancel();
    return nativeError(401, 'Sign in to continue.');
  }
  const committed = readNativeTodoLaunch(store, launch);
  if (committed.state !== 'missing' || rejected) {
    await response.body?.cancel();
    return committed.state !== 'missing' ? result(committed) : failure(rejected ?? 'missing');
  }
  if (!response.ok) return response;
  await response.body?.cancel();
  return failure('unconfirmed');
}
