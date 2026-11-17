import { z } from 'zod';
import { boundedBody } from './security.js';
import type { WorkspaceStore } from './workspace-store.js';

const inputSchema = z.object({ sessionId: z.uuid(), requestId: z.uuid(), expectedRevision: z.number().int().positive() }).strict();
type TodoLinkTask = { id: string; revision: number; archived: boolean; conversations: string[]; updatedAt: string };
const response = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'private, no-store' } });

/** Associate only a real root session in this private workspace. */
export async function handleTodoConversationRequest(request: Request, store: WorkspaceStore, taskId: string): Promise<Response> {
  let input: z.infer<typeof inputSchema>;
  try { input = inputSchema.parse(JSON.parse(new TextDecoder().decode(await boundedBody(request, 4096)))); }
  catch { return response({ error: { code: 'invalid_request', message: 'Invalid conversation link.' } }, 400); }
  const session = store.session(input.sessionId);
  if (!session || session.header['origin'] === 'subagent' || session.header['parentSession']) return response({ error: { code: 'session_unavailable', message: 'The private conversation is unavailable.' } }, 404);
  return store.todoTransaction(records => {
    const receiptKey = `conversation-receipt:${input.requestId}`;
    const receipt = records.get(receiptKey);
    if (receipt) {
      const previous = JSON.parse(receipt) as { taskId: string; sessionId: string; expectedRevision: number };
      if (previous.taskId !== taskId || previous.sessionId !== input.sessionId || previous.expectedRevision !== input.expectedRevision) return response({ error: { code: 'request_conflict', message: 'Conversation request conflicts with an earlier request.' } }, 409);
      const raw = records.get(`task:${taskId}`);
      return raw ? response({ task: JSON.parse(raw) as unknown, sessionId: input.sessionId }) : response({ error: { code: 'not_found', message: 'Task not found.' } }, 404);
    }
    const key = `task:${taskId}`;
    const raw = records.get(key);
    if (!raw) return response({ error: { code: 'not_found', message: 'Task not found.' } }, 404);
    const task = JSON.parse(raw) as TodoLinkTask;
    if (task.revision !== input.expectedRevision) return response({ error: { code: 'revision_conflict', message: 'The task changed. Refresh and try again.', current: task } }, 409);
    if (task.archived || task.conversations.length >= 20) return response({ error: { code: 'link_unavailable', message: 'This task cannot accept another conversation.' } }, 409);
    const receipts = records.list('conversation-receipt:');
    if (receipts.length >= 10000) {
      const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
      for (const row of receipts) {
        const previous = JSON.parse(row.value) as { createdAt?: number };
        if (previous.createdAt === undefined || previous.createdAt < cutoff) records.remove(row.key);
      }
      if (records.list('conversation-receipt:').length >= 10000) return response({ error: { code: 'receipt_limit', message: 'The conversation request history is full.' } }, 409);
    }
    const updated = { ...task, conversations: task.conversations.includes(input.sessionId) ? task.conversations : [...task.conversations, input.sessionId], revision: task.revision + 1, updatedAt: new Date().toISOString() };
    records.put(key, JSON.stringify(updated));
    records.put(receiptKey, JSON.stringify({ taskId, sessionId: input.sessionId, expectedRevision: input.expectedRevision, createdAt: Date.now() }));
    return response({ task: updated, sessionId: input.sessionId });
  });
}

/** Remove declared links when their private session is deleted. */
export function deleteTodoSessionReferences(store: WorkspaceStore, sessionId: string): void {
  store.todoTransaction(records => {
    for (const row of records.list('task:')) {
      const task = JSON.parse(row.value) as TodoLinkTask;
      if (!task.conversations.includes(sessionId)) continue;
      records.put(row.key, JSON.stringify({ ...task, conversations: task.conversations.filter(id => id !== sessionId), revision: task.revision + 1, updatedAt: new Date().toISOString() }));
    }
    for (const row of records.list('conversation-receipt:')) {
      if ((JSON.parse(row.value) as { sessionId: string }).sessionId === sessionId) records.remove(row.key);
    }
  });
}
