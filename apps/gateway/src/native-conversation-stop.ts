import type { Handler } from 'hono';
import { z } from 'zod';
import { privateWorkspace } from './db.js';
import { isLiveVoiceIdentity } from './live-voice-identity.js';
import { withNativeConversationAdmission } from './native-conversation-rename.js';
import { nativeError, nativeOwnerResponse } from './native-errors.js';
import { boundedJson } from './security.js';
import type { AppBindings } from './types.js';

const conversationId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const stopBody = z.strictObject({
  expectedWorkspaceId: z.string().regex(/^[a-f0-9]{32}$/u),
  turnSequence: z.number().int().min(0).max(49_999),
  turnStartedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
const stopInput = stopBody.extend({ conversationId });
const receipt = z.strictObject({ accepted: z.literal(true) });
export type NativeStopInput = z.infer<typeof stopInput>;

export async function stopThroughRuntime(
  owner: object, input: NativeStopInput, header: Record<string, unknown> | undefined,
  authorised: () => Promise<boolean>, forward: (request: Request) => Promise<Response>,
): Promise<Response> {
  const parsed = stopInput.safeParse(input);
  if (!parsed.success) return nativeError(400, 'Invalid stop response request');
  const { conversationId: id, turnSequence, turnStartedAt } = parsed.data;
  if (!header || header.origin === 'subagent' || header.blank === true || isLiveVoiceIdentity(id)) {
    return nativeError(404, 'Conversation is unavailable', 'conversation_unavailable');
  }
  const unconfirmed = () => nativeError(503, 'The stop request could not be confirmed. Refresh the conversation.', 'stop_unconfirmed');
  let response: Response;
  try {
    response = await withNativeConversationAdmission(owner, id, authorised, admissionId => forward(new Request(
      'http://office.internal/__bridge/native-session-cancel',
      {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-office-conversation-admission': admissionId },
        body: JSON.stringify({ conversationId: id, turnSequence, turnStartedAt }),
      },
    )));
  } catch { return unconfirmed(); }
  if (response.status === 404) {
    await response.body?.cancel();
    return nativeError(503, 'Stopping responses is temporarily unavailable in this workspace.', 'stop_unavailable');
  }
  if (!response.ok) return nativeOwnerResponse(response);
  const result = receipt.safeParse(await boundedJson(response, 1024).catch(() => null));
  if (!result.success) return unconfirmed();
  return Response.json(result.data, { headers: { 'cache-control': 'private, no-store' } });
}

export const stopNativeConversation: Handler<AppBindings> = async c => {
  const id = conversationId.parse(c.req.param('conversationId'));
  const input = stopBody.parse(await boundedJson(c.req.raw, 1024));
  const principal = c.get('nativePrincipal');
  if (!principal) return nativeError(401, 'Sign in to continue');
  const workspace = await privateWorkspace(c.env, principal);
  if (workspace.id !== input.expectedWorkspaceId) return nativeError(409, 'Your private workspace changed', 'workspace_changed');
  const stub = c.env.WORKSPACES.getByName(workspace.id);
  await stub.initialise(workspace.id);
  return stub.stopNativeResponse({ ...input, conversationId: id }, principal.sessionHash, principal.accessHash);
};
