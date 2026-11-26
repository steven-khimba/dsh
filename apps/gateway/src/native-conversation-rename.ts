import { z } from 'zod';
import { isLiveVoiceIdentity } from './live-voice-identity.js';
import { nativeError, nativeOwnerResponse } from './native-errors.js';
import { boundedJson } from './security.js';

const revision = z.string().regex(/^(0|[1-9]\d{0,4})$/u)
  .refine(value => Number(value) <= 50_000 && String(Number(value)) === value);
const conversationId = z.string().min(1).max(256);
export const nativeRenameBody = z.strictObject({
  title: z.string().min(1).max(512), expectedRevision: revision,
  expectedWorkspaceId: z.string().regex(/^[a-f0-9]{32}$/u),
});
const renameInput = nativeRenameBody.extend({ conversationId });
const ownerReceipt = z.strictObject({
  title: z.string().min(1).max(80).refine(value => new TextEncoder().encode(value).length <= 80), revision,
});
export type NativeRenameInput = z.infer<typeof renameInput>;
const admissions = new WeakMap<object, Map<string, { id: string; authorised: () => Promise<boolean> }>>();

export async function checkNativeRenameAdmission(owner: object, request: Request): Promise<Response> {
  const input = z.strictObject({ admissionId: z.uuid(), conversationId }).safeParse(await boundedJson(request, 2048).catch(() => null));
  if (!input.success) return new Response(null, { status: 401 });
  return new Response(null, { status: await consumeNativeConversationAdmission(owner, input.data.conversationId, input.data.admissionId) ? 204 : 401 });
}

export async function consumeNativeConversationAdmission(owner: object, id: string, admissionId: string): Promise<boolean> {
  const pending = admissions.get(owner);
  const admission = pending?.get(admissionId);
  if (!admission || admission.id !== id) return false;
  pending!.delete(admissionId);
  return admission.authorised();
}

export async function withNativeConversationAdmission(owner: object, id: string, authorised: () => Promise<boolean>,
  forward: (admissionId: string) => Promise<Response>): Promise<Response> {
  let pending = admissions.get(owner);
  if (!pending) { pending = new Map(); admissions.set(owner, pending); }
  const admissionId = crypto.randomUUID();
  pending.set(admissionId, { id, authorised });
  try { return await forward(admissionId); }
  finally { pending.delete(admissionId); }
}

export async function renameThroughRuntime(
  owner: object, input: NativeRenameInput, header: Record<string, unknown> | undefined,
  authorised: () => Promise<boolean>, forward: (request: Request) => Promise<Response>,
) {
  const parsed = renameInput.safeParse(input);
  if (!parsed.success) return nativeError(400, 'Invalid conversation rename request');
  const { conversationId: id, expectedRevision, title } = parsed.data;
  if (!header || header.origin === 'subagent' || header.blank === true || isLiveVoiceIdentity(id)) {
    return nativeError(404, 'Conversation is unavailable', 'conversation_unavailable');
  }
  const unconfirmed = () => nativeError(503, 'The rename could not be confirmed. Retry the original request.', 'rename_unconfirmed');
  let response: Response;
  try {
    response = await withNativeConversationAdmission(owner, id, authorised, admissionId => forward(new Request('http://office.internal/__bridge/native-session-rename', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-office-rename-admission': admissionId },
      body: JSON.stringify({ conversationId: id, expectedRevision, title }),
    })));
  } catch { return unconfirmed(); }
  if (!response.ok) return nativeOwnerResponse(response);
  const receipt = ownerReceipt.safeParse(await boundedJson(response, 1024).catch(() => null));
  if (!receipt.success || Number(receipt.data.revision) <= Number(expectedRevision)) return unconfirmed();
  return Response.json({ id, ...receipt.data }, { headers: { 'cache-control': 'private, no-store' } });
}
