import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { membership, privateWorkspace } from './db.js';
import { validateSharedTodoEmail } from './email.js';
import { nativeCreateBody } from './native-conversation-create.js';
import { nativeError } from './native-errors.js';
import { nativeWorkspaceAccessActive } from './native-prompt.js';
import { buildNativeTodoLaunchContext, nativeTodoPropertyVerifier, parseNativeTodoLaunchTask, type NativeTodoLaunchTask } from './native-todo-launch-context.js';
import { propertyContextId } from './property-work-context.js';
import { boundedJson } from './security.js';
import type { AppBindings } from './types.js';
import type { Workspace } from './workspace.js';

const expectedWorkspaceId = nativeCreateBody.shape.expectedWorkspaceId;
const previewQuery = z.strictObject({
  expectedWorkspaceId, expectedRevision: z.string().regex(/^[1-9]\d{0,15}$/u).transform(Number).pipe(z.number().int().positive()),
});
const launchBody = nativeCreateBody.extend({ expectedRevision: z.number().int().positive(), propertyId: propertyContextId.optional() });
const launchReceipt = z.strictObject({
  conversation: z.strictObject({
    id: z.string().regex(/^ios-[A-Za-z0-9_-]{43}$/u), title: z.string().min(1).max(200),
    createdAt: z.number().int().nonnegative(), eventCount: z.number().int().nonnegative(), revision: z.string(),
  }),
  contextFingerprint: z.string().regex(/^[a-f0-9]{64}$/u).nullable(), taskRevision: z.number().int().positive(),
});

async function checkedWorkspace(c: Context<AppBindings>, expected: string) {
  const principal = c.get('principal');
  await membership(c.env, principal);
  const workspace = await privateWorkspace(c.env, principal);
  if (workspace.id !== expected) return null;
  const stub = c.env.WORKSPACES.getByName(workspace.id);
  await stub.initialise(workspace.id);
  return { workspace, stub };
}

async function loadTask(stub: DurableObjectStub<Workspace>, path: string): Promise<NativeTodoLaunchTask> {
  const response = await stub.todoRequest(new Request(`https://office.internal${path}`));
  if (!response.ok) {
    await response.body?.cancel();
    throw new HTTPException(response.status === 404 ? 404 : 503, { message: 'The To-Do could not be opened.' });
  }
  // Separately valid field edits can together produce a larger task than the
  // single-write limit. Bound the combined checklist, notes and source data.
  const envelope = z.object({ task: z.unknown() }).parse(await boundedJson(response, 512 * 1024));
  return parseNativeTodoLaunchTask(envelope.task);
}

function context(c: Context<AppBindings>, stub: DurableObjectStub<Workspace>, path: string, task: NativeTodoLaunchTask,
  expectedRevision: number, selectedPropertyId?: string) {
  const principal = c.get('principal');
  if (!principal.organisationId) throw new HTTPException(409, { message: 'Choose an organisation first.' });
  return buildNativeTodoLaunchContext({
    task, expectedRevision, selectedPropertyId,
    verifyProperty: nativeTodoPropertyVerifier(c.env, { userId: principal.userId, organisationId: principal.organisationId }, c.req.raw.signal),
    verifySource: async (index, revision) => {
      const source = task.sources[index];
      if (!source) throw new HTTPException(409, { message: 'The To-Do changed.' });
      const verifiedEmail = source.type === 'email' && source.parentId?.startsWith('shared:');
      if (verifiedEmail && source.parentId) await validateSharedTodoEmail(c, source.parentId.slice('shared:'.length), source.id);
      const url = new URL(`https://office.internal${path}/sources/${index}`);
      url.searchParams.set('revision', String(revision));
      url.searchParams.set('type', source.type);
      url.searchParams.set('id', source.id);
      if (source.parentId !== undefined) url.searchParams.set('parentId', source.parentId);
      const response = await stub.todoRequest(new Request(url), undefined, undefined, verifiedEmail ? [source] : []);
      if (!response.ok) {
        await response.body?.cancel();
        const status = response.status === 403 || response.status === 404 || response.status === 409 ? response.status : 503;
        throw new HTTPException(status, { message: 'A linked item could not be verified.' });
      }
      return z.object({ source: z.unknown() }).parse(await boundedJson(response, 4096)).source;
    },
  });
}

export const nativeTodoLaunch = new Hono<AppBindings>();

nativeTodoLaunch.get('/tasks/:taskId/conversation-context', async c => {
  const taskId = z.uuid().safeParse(c.req.param('taskId'));
  const search = new URL(c.req.url).searchParams;
  const controls = previewQuery.safeParse(Object.fromEntries(search));
  if (!taskId.success || !controls.success || search.size !== 2) return nativeError(400, 'The To-Do launch request is invalid.');
  const owner = await checkedWorkspace(c, controls.data.expectedWorkspaceId);
  if (!owner) return nativeError(409, 'Your private workspace changed.', 'workspace_changed');
  const path = `/todo/tasks/${taskId.data}`;
  const task = await loadTask(owner.stub, path);
  const verified = await context(c, owner.stub, path, task, controls.data.expectedRevision);
  const current = await loadTask(owner.stub, path);
  const native = c.get('nativePrincipal');
  if (!native || !await nativeWorkspaceAccessActive(c.env, owner.workspace, native.sessionHash, native.accessHash)) {
    return nativeError(401, 'Sign in to continue.');
  }
  if (current.revision !== task.revision) return nativeError(409, 'The To-Do changed. Reopen it to continue.', 'revision_conflict');
  return c.json({ revision: task.revision, properties: verified.properties });
});

nativeTodoLaunch.post('/tasks/:taskId/conversation-launches', async c => {
  const taskId = z.uuid().safeParse(c.req.param('taskId'));
  const parsed = launchBody.safeParse(await boundedJson(c.req.raw, 4096).catch(() => null));
  if (!taskId.success || !parsed.success) return nativeError(400, 'The To-Do launch request is invalid.');
  const native = c.get('nativePrincipal');
  if (!native) return nativeError(401, 'Sign in to continue.');
  const { requestId, expectedWorkspaceId: workspaceId, expectedRevision, propertyId } = parsed.data;
  const owner = await checkedWorkspace(c, workspaceId);
  if (!owner) return nativeError(409, 'Your private workspace changed.', 'workspace_changed');
  const { stub } = owner;
  const path = `/todo/tasks/${taskId.data}`;
  const input = { requestId, expectedWorkspaceId: workspaceId };
  const intent = { taskId: taskId.data, expectedRevision, propertyId };
  // Probe before revalidating mutable context, so a lost acknowledgement
  // still recovers the exact linked conversation after a later task edit.
  let response = await stub.createNativeConversation(input, native.sessionHash, native.accessHash, intent);
  if (response.status === 404 && z.object({ code: z.literal('todo_launch_missing') })
    .safeParse(await boundedJson(response.clone(), 4096).catch(() => null)).success) {
    await response.body?.cancel();
    const task = await loadTask(stub, path);
    const verified = await context(c, stub, path, task, expectedRevision, propertyId);
    if (verified.properties.length > 0 && propertyId === undefined) {
      return nativeError(409, 'Choose which property this conversation should work on.', 'property_choice_required');
    }
    response = await stub.createNativeConversation(input, native.sessionHash, native.accessHash, {
      ...intent, prepared: { contextFingerprint: verified.contextFingerprint, property: verified.property },
    });
  }
  if (!response.ok) return response;
  const acknowledged = launchReceipt.safeParse(await boundedJson(response, 4096).catch(() => null));
  if (!acknowledged.success) return nativeError(503, 'The launch could not be confirmed.', 'create_unconfirmed');
  const beforeContext = acknowledged.data;
  let candidate: { text: string; baseRevision: string; contextFingerprint: string } | undefined;
  if (beforeContext.taskRevision === expectedRevision + 1 && beforeContext.conversation.eventCount === 0 && beforeContext.contextFingerprint) {
    try {
      const task = await loadTask(stub, path);
      const verified = await context(c, stub, path, task, beforeContext.taskRevision, propertyId);
      if (verified.contextFingerprint === beforeContext.contextFingerprint) candidate = {
        text: verified.prompt, baseRevision: beforeContext.conversation.revision, contextFingerprint: verified.contextFingerprint,
      };
    } catch (error) {
      // An already-linked conversation remains acknowledged, but never
      // repopulate context after deterministic access or revision changes.
      if (!(error instanceof HTTPException) || ![403, 404, 409].includes(error.status)) throw error;
    }
  }
  // Context lookups may await several owners. Reconfirm both device authority
  // and the durable link after them before emitting private conversation data.
  const current = await stub.createNativeConversation(input, native.sessionHash, native.accessHash, intent);
  if (!current.ok) return current;
  const rechecked = launchReceipt.safeParse(await boundedJson(current, 4096).catch(() => null));
  if (!rechecked.success || rechecked.data.conversation.id !== beforeContext.conversation.id) {
    return nativeError(503, 'The launch could not be confirmed.', 'create_unconfirmed');
  }
  const { conversation, taskRevision, contextFingerprint } = rechecked.data;
  const draft = candidate && taskRevision === expectedRevision + 1 && conversation.eventCount === 0
    && contextFingerprint === candidate.contextFingerprint && conversation.revision === candidate.baseRevision
    ? { text: candidate.text, baseRevision: candidate.baseRevision } : null;
  return c.json({ conversation, taskRevision, draft }, 200, { 'cache-control': 'private, no-store' });
});
