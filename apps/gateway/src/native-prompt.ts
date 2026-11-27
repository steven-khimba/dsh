import type { Handler } from 'hono';
import { z } from 'zod';
import { privateWorkspace } from './db.js';
import { nativeAIAllowed } from './native-ai.js';
import { consumeNativeConversationAdmission, withNativeConversationAdmission } from './native-conversation-rename.js';
import { nativeError } from './native-errors.js';
import { nativeOrganisationEnabled, nativeTokenPattern } from './native-sessions.js';
import { boundedJson, hash, now } from './security.js';
import { todoReceiptState, TODO_PROMPT_GRANT_RETENTION } from './todo-receipts.js';
import type { AppBindings, Env, WorkspaceRecord } from './types.js';
import type { WorkspaceStore } from './workspace-store.js';

const timeZone = z.string().min(1).max(128).refine(value => {
  try { new Intl.DateTimeFormat('en-IE', { timeZone: value }); return true; }
  catch { return false; }
});
const conversationId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const promptBody = z.strictObject({
  requestId: z.uuid().transform(value => value.toLowerCase()),
  mode: z.enum(['queue', 'steer']),
  text: z.string().min(1).max(32_000).refine(text => text.trim().length > 0),
  timeZone: timeZone.optional(),
  expectedWorkspaceId: z.string().regex(/^[a-f0-9]{32}$/u).optional(),
});

export const nativePromptInput = promptBody.extend({ conversationId });
export type NativePromptInput = z.infer<typeof nativePromptInput>;
export const nativePromptNamespace = 'reagent-ios:';

const promptBindingFields = {
  sessionId: z.string().max(256), sessionHash: z.string().regex(nativeTokenPattern), createdAt: z.number(),
};
const storedPromptAuthority = z.union([
  z.strictObject({ ...promptBindingFields, workspaceGrantHash: z.string().regex(nativeTokenPattern) }),
  z.strictObject({ ...promptBindingFields, authority: z.literal('ios') }),
]);

export async function activePromptAuthority(store: WorkspaceStore, sessionId: string, requestId = store.currentTurnPromptId(sessionId)) {
  if (!requestId) return undefined;
  const key = `prompt-grant:${await hash(`${sessionId}\u0000${requestId}`)}`;
  const raw = store.todoTransaction(records => records.get(key));
  if (!raw || todoReceiptState(raw, TODO_PROMPT_GRANT_RETENTION) !== 'live') return undefined;
  const parsed = storedPromptAuthority.safeParse(JSON.parse(raw) as unknown);
  return parsed.success && parsed.data.sessionId === sessionId ? { ...parsed.data, requestId } : undefined;
}

const nativeWorkspaceSession = `FROM sessions s
  JOIN memberships m ON m.organisation_id=s.organisation_id AND m.user_id=s.user_id
  JOIN organisations o ON o.id=m.organisation_id AND o.deleted_at IS NULL`;
const activeNativeWorkspaceSession = `s.token_kind='ios' AND s.token_hash=?
  AND m.status='active' AND m.role IN ('owner','admin','member') AND s.expires_at>? AND s.absolute_expires_at>?
  AND (? IS NULL OR (s.access_hash=? AND s.access_expires_at>?))`;

function nativeWorkspaceSessionBindings(sessionHash: string, accessHash?: string) {
  const time = now();
  return [sessionHash, time, time, accessHash ?? null, accessHash ?? null, time];
}

export async function nativeWorkspaceAccessActive(env: Env, workspace: WorkspaceRecord, sessionHash: string, accessHash?: string): Promise<boolean> {
  if (!nativeOrganisationEnabled(env, workspace.organisation_id)) return false;
  const live = await env.DB.prepare(`SELECT s.token_hash ${nativeWorkspaceSession}
    WHERE ${activeNativeWorkspaceSession} AND s.user_id=? AND s.organisation_id=?`)
    .bind(...nativeWorkspaceSessionBindings(sessionHash, accessHash), workspace.user_id, workspace.organisation_id).first();
  return Boolean(live);
}

export async function readNativeWorkspaceAccess(
  env: Env, workspaceId: string, sessionHash: string, accessHash: string,
): Promise<WorkspaceRecord | null> {
  const row = await env.DB.prepare(`SELECT w.* ${nativeWorkspaceSession}
    JOIN workspaces w ON w.user_id=s.user_id AND w.organisation_id=s.organisation_id
    WHERE ${activeNativeWorkspaceSession} AND w.id=? AND w.deleted_at IS NULL`)
    .bind(...nativeWorkspaceSessionBindings(sessionHash, accessHash), workspaceId).first<WorkspaceRecord>();
  return row && nativeOrganisationEnabled(env, row.organisation_id) ? row : null;
}

export async function nativeWorkspaceAuthorised(env: Env, workspace: WorkspaceRecord, sessionHash: string, accessHash?: string): Promise<boolean> {
  return await nativeWorkspaceAccessActive(env, workspace, sessionHash, accessHash) && await nativeAIAllowed(env, workspace.user_id);
}

const harnessResponse = z.object({ rpcId: z.string(), result: z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), value: z.object({ accepted: z.literal(true) }) }),
  z.object({ ok: z.literal(false), error: z.object({ code: z.string().max(128) }) }),
]) });

function nativePromptAdmissionKey(sessionId: string, requestId: string): string {
  return `prompt:${sessionId}\u0000${requestId}`;
}

export function nativePromptBridgeRequest(input: NativePromptInput, rpcId: string, admissionId: string): Request {
  const method = 'session/prompt';
  // Keep a stable native identity in the persisted Harness event after its
  // short-lived authority record expires. The original UUID is preserved.
  const request = { sessionId: input.conversationId, requestId: `${nativePromptNamespace}${input.requestId}`, mode: input.mode,
    content: [{ type: 'text', text: input.text }], ...(input.timeZone ? { clientTimeZone: input.timeZone } : {}) };
  return new Request(`http://office.internal/api/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Office-Prompt-Admission': admissionId },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: { request } } }), });
}

export async function submitThroughPromptBridge(
  owner: object, input: NativePromptInput, authorised: () => Promise<boolean>, forward: (request: Request) => Promise<Response>,
): Promise<Response> {
  const rpcId = crypto.randomUUID();
  const key = nativePromptAdmissionKey(input.conversationId, nativePromptNamespace + input.requestId);
  const response = await withNativeConversationAdmission(owner, key, authorised,
    admissionId => forward(nativePromptBridgeRequest(input, rpcId, admissionId)));
  return nativePromptResult(response, rpcId, input.requestId);
}

export async function claimPromptReceipt(
  owner: object, store: WorkspaceStore, request: Request, body: unknown, epochActive: () => Promise<boolean>,
): Promise<Response> {
  const { sessionId, requestId } = z.object({ sessionId: z.string(), requestId: z.string() }).parse(body);
  if (requestId.startsWith(nativePromptNamespace)) {
    const admission = z.uuid().safeParse(request.headers.get('X-Office-Prompt-Admission'));
    if (!admission.success || !await consumeNativeConversationAdmission(owner, nativePromptAdmissionKey(sessionId, requestId), admission.data)
      || !await epochActive()) return new Response(null, { status: 401 });
  }
  return Response.json(store.claimPrompt(body));
}

export async function nativePromptResult(response: Response, rpcId: string, requestId: string): Promise<Response> {
  if (response.status === 401 || response.status === 404) {
    await response.body?.cancel();
    return response.status === 401 ? nativeError(401, 'Sign in to continue') : nativeError(404, 'Conversation is unavailable');
  }
  const parsed = harnessResponse.safeParse(await boundedJson(response, 32 * 1024).catch(() => null));
  if (parsed.success && parsed.data.rpcId === rpcId) {
    const result = parsed.data.result;
    if (result.ok && response.ok) return Response.json({ requestId, accepted: true });
    if (!result.ok && result.error.code === 'gateway/conflict') {
      return nativeError(409, 'This message retry ID is already in use', 'request_conflict');
    }
  }
  return nativeError(503, 'The message outcome could not be confirmed. Check the conversation or retry the same request.', 'prompt_unconfirmed');
}

export const submitNativePrompt: Handler<AppBindings> = async c => {
  const principal = c.get('nativePrincipal')!;
  if (!await nativeAIAllowed(c.env, principal.userId)) return nativeError(403, 'Review and accept the current AI privacy information before sending.', 'ai_consent_required');
  const input = promptBody.parse(await boundedJson(c.req.raw, 256 * 1024));
  const id = conversationId.parse(c.req.param('conversationId'));
  const workspace = await privateWorkspace(c.env, principal);
  if (input.expectedWorkspaceId !== undefined && input.expectedWorkspaceId !== workspace.id) {
    return nativeError(409, 'Your private workspace changed', 'workspace_changed');
  }
  const stub = c.env.WORKSPACES.getByName(workspace.id);
  await stub.initialise(workspace.id);
  return stub.submitNativeMessage({ ...input, conversationId: id }, principal.sessionHash, principal.accessHash);
};
