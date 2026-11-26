import { auditCompletedMutation, privateWorkspace } from './db.js';
import { deletePrivateResourceDrafts } from './drafts.js';
import { hash } from './security.js';
import type { Env, Principal } from './types.js';

export interface NativeDeleteConfirmation {
  expectedRevision: string;
  expectedWorkspaceId: string;
  sessionHash: string;
  accessHash: string;
}

/** Complete deletion through the private workspace owner for both clients. */
export async function deleteWorkspaceConversation(env: Env, principal: Principal, id: string, confirmation?: NativeDeleteConfirmation) {
  const workspace = await privateWorkspace(env, principal);
  if (confirmation && workspace.id !== confirmation.expectedWorkspaceId) return 'workspace_changed' as const;
  const stub = env.WORKSPACES.getByName(workspace.id);
  const outcome = confirmation ? await stub.deleteHistory(id, confirmation) : await stub.deleteHistory(id);
  if (outcome === 'hidden' || outcome === 'conflict' || outcome === 'busy' || outcome === 'unauthorised') return outcome;
  if (confirmation && outcome === 'absent') return outcome;

  // A lost acknowledgement or an interrupted draft cleanup must be safe to retry.
  await deletePrivateResourceDrafts(env, { userId: principal.userId, organisationId: workspace.organisation_id }, 'chat', id);
  const auditId = confirmation ? await hash(`native-conversation-deleted\0${workspace.id}\0${id}`) : undefined;
  await auditCompletedMutation(env, 'conversation.deleted', principal, id, auditId);
  return outcome;
}

export async function clearConversationValuationHandoffs(storage: DurableObjectStorage, id: string): Promise<void> {
  const draftKey = `valuation-draft-session:${id}`;
  await storage.transaction(async tx => {
    const valuationId = await tx.get<string>(draftKey);
    if (valuationId) {
      const key = `valuation-draft:${valuationId}`;
      if ((await tx.get<{ sessionId: string }>(key))?.sessionId === id) await tx.delete(key);
      await tx.delete(draftKey);
    }
    const handoffKey = 'valuation-enquiry-handoffs';
    const handoffs = await tx.get<Array<{ token: string; sessionId: string; expiresAt: number }>>(handoffKey);
    if (handoffs?.some(handoff => handoff.sessionId === id)) {
      const retained = handoffs.filter(handoff => handoff.sessionId !== id);
      if (retained.length) await tx.put(handoffKey, retained);
      else await tx.delete(handoffKey);
    }
  });
}

export async function clearWorkspaceValuationHandoffs(storage: DurableObjectStorage): Promise<void> {
  for (const prefix of ['valuation-draft:', 'valuation-draft-session:']) {
    while (true) {
      const entries = await storage.list({ prefix, limit: 100 });
      if (!entries.size) break;
      await Promise.all([...entries.keys()].map(key => storage.delete(key)));
    }
  }
  await storage.delete('valuation-enquiry-handoffs');
}
