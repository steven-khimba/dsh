import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { privateWorkspace } from './db.js';
import { isLiveVoiceIdentity } from './live-voice-identity.js';
import { nativeError } from './native-errors.js';
import { nativeForkBody } from './native-conversation-fork.js';
import { nativeLiveVoiceRoute } from './native-live-voice.js';
import { nativeCreateBody } from './native-conversation-create.js';
import {
  nativePropertyContextVerificationBody, nativePropertyConversationBody,
} from './native-property-conversation.js';
import { nativeRenameBody } from './native-conversation-rename.js';
import { stopNativeConversation } from './native-conversation-stop.js';
import { normaliseNativeConversationTitle } from './native-conversation-summary.js';
import { nativeConversationQueue } from './native-conversation-queue.js';
import { base64url, boundedJson, unbase64url } from './security.js';
import { streamNativeConversation } from './native-workspace-stream.js';
import { downloadNativeConversationResult } from './native-workspace-results.js';
import { deleteWorkspaceConversation } from './workspace-conversation-deletion.js';
import {
  nativeValuationLiveActivityInput, nativeValuationLiveActivityRemoval,
} from './native-valuation-live-activity.js';
import { verifyPropertyWorkContext } from './property-work-context.js';
import type { AppBindings, Env, Principal } from './types.js';

const maximumConversationPageSize = 100;
const maximumStoredConversations = 500;

const listQuery = z.object({
  cursor: z.string().min(1).max(512).optional(),
  limit: z.string().regex(/^[1-9]\d{0,2}$/u).transform(Number)
    .pipe(z.number().int().min(1).max(maximumConversationPageSize)).optional(),
}).strict();

const historyQuery = z.object({
  expectedWorkspaceId: z.string().regex(/^[a-f0-9]{32}$/u).optional(),
  before: z.string().regex(/^(0|[1-9]\d{0,4})$/u).transform(Number)
    .pipe(z.number().int().nonnegative().max(50_000)).optional(),
  limit: z.string().regex(/^[1-9]\d{0,2}$/u).transform(Number)
    .pipe(z.number().int().min(1).max(maximumConversationPageSize)).optional(),
}).strict();

const conversationId = z.string().min(1).max(256);
const prewarmBody = nativeCreateBody.pick({ expectedWorkspaceId: true });
const deletionBody = z.strictObject({
  expectedRevision: z.string().regex(/^(0|[1-9]\d{0,15})$/u),
  expectedWorkspaceId: z.string().regex(/^[a-f0-9]{32}$/u),
});

const conversationSnapshot = z.object({
  header: z.looseObject({
    id: z.string().min(1).max(256),
    createdAt: z.number().int().nonnegative().optional(),
    origin: z.string().max(64).optional(),
    blank: z.boolean().optional(),
  }),
  eventCount: z.number().int().nonnegative(),
  revision: z.string().min(1).max(64),
  title: z.string().max(65_536),
}).loose();

const cursorPayload = z.object({
  version: z.literal(1),
  createdAt: z.number().int().nonnegative(),
  id: z.string().min(1).max(256),
}).strict();

export interface NativeConversationSummary {
  id: string;
  title: string;
  createdAt: number;
  eventCount: number;
  revision: string;
}

interface WorkspaceStatus {
  runtime: unknown;
  conversations: unknown;
}

function summaries(value: unknown): NativeConversationSummary[] {
  const snapshots = z.array(conversationSnapshot).max(maximumStoredConversations).parse(value);
  return snapshots.flatMap(snapshot => {
    if (snapshot.header.origin === 'subagent' || snapshot.header.blank === true || isLiveVoiceIdentity(snapshot.header.id)) return [];
    return [{
      id: snapshot.header.id,
      title: normaliseNativeConversationTitle(snapshot.title),
      createdAt: snapshot.header.createdAt ?? 0,
      eventCount: snapshot.eventCount,
      revision: snapshot.revision,
    }];
  }).sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id));
}

function decodeCursor(value: string | undefined): z.infer<typeof cursorPayload> | undefined {
  if (value === undefined) return undefined;
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(unbase64url(value));
    return cursorPayload.parse(JSON.parse(decoded) as unknown);
  } catch {
    throw new HTTPException(400, { message: 'The conversation cursor is invalid.' });
  }
}

function encodeCursor(item: NativeConversationSummary): string {
  return base64url(new TextEncoder().encode(JSON.stringify({
    version: 1,
    createdAt: item.createdAt,
    id: item.id,
  })));
}

function conversationPage(value: unknown, queryValue: Record<string, string>) {
  const parsed = listQuery.safeParse(queryValue);
  if (!parsed.success) throw new HTTPException(400, { message: 'The conversation page request is invalid.' });
  const limit = parsed.data.limit ?? 50;
  const cursor = decodeCursor(parsed.data.cursor);
  const available = summaries(value).filter(item => cursor === undefined
    || item.createdAt < cursor.createdAt
    || item.createdAt === cursor.createdAt && item.id.localeCompare(cursor.id) < 0);
  const items = available.slice(0, limit);
  return {
    items,
    nextCursor: available.length > limit ? encodeCursor(items[items.length - 1]!) : null,
  };
}

function readiness(runtime: unknown): 'ready' | 'starting' | 'stopped' {
  if (runtime === 'running' || runtime === 'ready') return 'ready';
  if (runtime === 'stopped') return 'stopped';
  return 'starting';
}

async function ownerStatus(env: Env, principal: Principal): Promise<{
  workspaceId: string;
  status: WorkspaceStatus;
}> {
  const { workspaceId, stub } = await ownerStub(env, principal);
  const status = await (stub.status() as unknown as Promise<WorkspaceStatus>);
  return { workspaceId, status };
}

async function ownerStub(env: Env, principal: Principal) {
  const workspace = await privateWorkspace(env, principal);
  const stub = env.WORKSPACES.getByName(workspace.id);
  await stub.initialise(workspace.id);
  return { workspaceId: workspace.id, stub };
}

/**
 * Stable mobile adapter over the private workspace owner.
 *
 * The parent mobile router authenticates and organisation-scopes the request.
 * This adapter resolves the workspace from that principal, so a client cannot
 * select another private workspace by ID. It deliberately exposes neither raw
 * session headers nor runtime/browser grants.
 */
export const nativeWorkspace = new Hono<AppBindings>();

nativeWorkspace.get('/live-voice', nativeLiveVoiceRoute(false));
nativeWorkspace.get('/live-voice/session', nativeLiveVoiceRoute(true));

nativeWorkspace.get('/', async c => {
  const { workspaceId, status } = await ownerStatus(c.env, c.get('principal'));
  return c.json({
    workspace: { id: workspaceId, readiness: readiness(status.runtime) },
    conversations: conversationPage(status.conversations, c.req.query()),
  });
});

nativeWorkspace.get('/conversations', async c => {
  const { status } = await ownerStatus(c.env, c.get('principal'));
  return c.json(conversationPage(status.conversations, c.req.query()));
});

nativeWorkspace.post('/prewarm', async c => {
  const { expectedWorkspaceId } = prewarmBody.parse(await boundedJson(c.req.raw, 1024));
  const principal = c.get('nativePrincipal')!;
  const workspace = await privateWorkspace(c.env, principal);
  if (workspace.id !== expectedWorkspaceId) return nativeError(409, 'Your private workspace changed', 'workspace_changed');
  const stub = c.env.WORKSPACES.getByName(workspace.id);
  await stub.initialise(workspace.id);
  await stub.prewarm(principal.sessionHash, principal.accessHash);
  return c.body(null, 202, { 'Cache-Control': 'private, no-store' });
});

nativeWorkspace.post('/conversations', async c => {
  const input = nativeCreateBody.parse(await boundedJson(c.req.raw, 1024));
  const principal = c.get('nativePrincipal')!;
  const workspace = await privateWorkspace(c.env, principal);
  if (workspace.id !== input.expectedWorkspaceId) return nativeError(409, 'Your private workspace changed', 'workspace_changed');
  const stub = c.env.WORKSPACES.getByName(workspace.id);
  await stub.initialise(workspace.id);
  return stub.createNativeConversation(input, principal.sessionHash, principal.accessHash);
});

nativeWorkspace.post('/property-conversations', async c => {
  const input = nativePropertyConversationBody.parse(await boundedJson(c.req.raw, 2048));
  const principal = c.get('nativePrincipal')!;
  const workspace = await privateWorkspace(c.env, principal);
  if (workspace.id !== input.expectedWorkspaceId) {
    return nativeError(409, 'Your private workspace changed', 'workspace_changed');
  }
  const stub = c.env.WORKSPACES.getByName(workspace.id);
  await stub.initialise(workspace.id);
  // Probe the deterministic owner receipt first. A lost response must recover
  // the already-bound conversation even if CRM moved on afterwards.
  let response = await stub.createNativePropertyConversation(
    input, principal.sessionHash, principal.accessHash, false,
  );
  const missing = response.status === 404 && z.object({ code: z.literal('property_conversation_missing') })
    .safeParse(await boundedJson(response.clone(), 2048).catch(() => null)).success;
  if (!missing) return response;
  await response.body?.cancel();
  const verified = await verifyPropertyWorkContext(c.env, {
    userId: workspace.user_id, organisationId: workspace.organisation_id,
  }, { propertyId: input.propertyId }, c.req.raw.signal);
  if (verified.propertyRevision !== input.expectedPropertyRevision) {
    return nativeError(409, 'The property changed. Reopen it before saving this scan.', 'property_context_changed');
  }
  response = await stub.createNativePropertyConversation(
    input, principal.sessionHash, principal.accessHash, true,
  );
  return response;
});

nativeWorkspace.post('/property-context-verifications', async c => {
  const input = nativePropertyContextVerificationBody.parse(await boundedJson(c.req.raw, 1024));
  const principal = c.get('nativePrincipal')!;
  const workspace = await privateWorkspace(c.env, principal);
  if (workspace.id !== input.expectedWorkspaceId) {
    return nativeError(409, 'Your private workspace changed', 'workspace_changed');
  }
  const verified = await verifyPropertyWorkContext(c.env, {
    userId: workspace.user_id, organisationId: workspace.organisation_id,
  }, { propertyId: input.propertyId }, c.req.raw.signal);
  if (verified.propertyRevision !== input.expectedPropertyRevision) {
    return nativeError(409, 'The property changed. Reopen it before saving this scan.', 'property_context_changed');
  }
  return c.body(null, 204, { 'Cache-Control': 'private, no-store' });
});

nativeWorkspace.get('/conversations/:conversationId/history', async c => {
  const id = conversationId.safeParse(c.req.param('conversationId'));
  const query = historyQuery.safeParse(c.req.query());
  if (!id.success || !query.success) {
    throw new HTTPException(400, { message: 'The conversation history request is invalid.' });
  }
  const { workspaceId, stub } = await ownerStub(c.env, c.get('principal'));
  if (query.data.expectedWorkspaceId && workspaceId !== query.data.expectedWorkspaceId) {
    return nativeError(409, 'Your private workspace changed', 'workspace_changed');
  }
  const activities = c.req.header('x-reagent-activity') === '1';
  const page = await stub.nativeConversationHistory(
    id.data, query.data.before, query.data.limit ?? 50, ...(activities ? [true] as const : []),
  );
  if (!page) throw new HTTPException(404, { message: 'The conversation is unavailable.' });
  return c.json(page, 200, { 'cache-control': 'private, no-store' });
});

nativeWorkspace.get('/conversations/:conversationId/stream', streamNativeConversation);
nativeWorkspace.post('/conversations/:conversationId/stop', stopNativeConversation);
nativeWorkspace.get('/conversations/:conversationId/queue', nativeConversationQueue);
nativeWorkspace.post('/conversations/:conversationId/queue', nativeConversationQueue);
nativeWorkspace.get('/conversations/:conversationId/results/:referenceId/content', downloadNativeConversationResult);

nativeWorkspace.put('/valuations/:conversationId/live-activity', async c => {
  const id = conversationId.parse(c.req.param('conversationId'));
  const input = nativeValuationLiveActivityInput.parse(await boundedJson(c.req.raw, 2048));
  const principal = c.get('nativePrincipal')!;
  const workspace = await privateWorkspace(c.env, principal);
  if (workspace.id !== input.expectedWorkspaceId) {
    return nativeError(409, 'Your private workspace changed', 'workspace_changed');
  }
  const stub = c.env.WORKSPACES.getByName(workspace.id);
  await stub.initialise(workspace.id);
  return stub.registerNativeValuationLiveActivity(input, id, principal.sessionHash, principal.accessHash);
});

nativeWorkspace.delete('/valuations/:conversationId/live-activity', async c => {
  const id = conversationId.parse(c.req.param('conversationId'));
  const input = nativeValuationLiveActivityRemoval.parse(await boundedJson(c.req.raw, 1024));
  const principal = c.get('nativePrincipal')!;
  const workspace = await privateWorkspace(c.env, principal);
  if (workspace.id !== input.expectedWorkspaceId) {
    return nativeError(409, 'Your private workspace changed', 'workspace_changed');
  }
  const stub = c.env.WORKSPACES.getByName(workspace.id);
  await stub.initialise(workspace.id);
  return stub.unregisterNativeValuationLiveActivity(input, id, principal.sessionHash, principal.accessHash);
});

nativeWorkspace.post('/conversations/:conversationId/fork', async c => {
  const sourceId = conversationId.parse(c.req.param('conversationId'));
  const input = nativeForkBody.parse(await boundedJson(c.req.raw, 1024));
  const principal = c.get('nativePrincipal')!;
  const workspace = await privateWorkspace(c.env, principal);
  if (workspace.id !== input.expectedWorkspaceId) return nativeError(409, 'Your private workspace changed', 'workspace_changed');
  const stub = c.env.WORKSPACES.getByName(workspace.id);
  await stub.initialise(workspace.id);
  return stub.forkNativeConversation({ ...input, sourceId }, principal.sessionHash, principal.accessHash);
});

nativeWorkspace.patch('/conversations/:conversationId', async c => {
  const id = conversationId.parse(c.req.param('conversationId'));
  const input = nativeRenameBody.parse(await boundedJson(c.req.raw, 4096));
  const principal = c.get('nativePrincipal')!;
  const workspace = await privateWorkspace(c.env, principal);
  if (workspace.id !== input.expectedWorkspaceId) return nativeError(409, 'Your private workspace changed', 'workspace_changed');
  const stub = c.env.WORKSPACES.getByName(workspace.id);
  await stub.initialise(workspace.id);
  return stub.renameNativeConversation({ ...input, conversationId: id }, principal.sessionHash, principal.accessHash);
});

nativeWorkspace.delete('/conversations/:conversationId', async c => {
  const id = conversationId.parse(c.req.param('conversationId'));
  const confirmation = deletionBody.parse(await boundedJson(c.req.raw, 1024));
  const principal = c.get('nativePrincipal')!;
  const { sessionHash, accessHash } = principal;
  const result = await deleteWorkspaceConversation(c.env, principal, id, { ...confirmation, sessionHash, accessHash });
  if (result === 'unauthorised') return nativeError(401, 'Sign in to continue');
  if (result === 'workspace_changed') return nativeError(409, 'Your private workspace changed', 'workspace_changed');
  if (result === 'hidden' || result === 'absent') return nativeError(404, 'Conversation is unavailable', 'conversation_unavailable');
  if (result === 'conflict') return nativeError(409, 'The conversation changed. Review it before deleting.', 'revision_conflict');
  if (result === 'busy') return nativeError(409, 'Wait for the current workspace task to finish before deleting.', 'workspace_busy');
  return c.body(null, 204, { 'cache-control': 'private, no-store' });
});
