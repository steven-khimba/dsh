import { z } from 'zod';
import { readNativeWorkSummary } from './native-conversation-summary.js';
import { boundedBody } from './security.js';
import type { WorkspaceStore } from './workspace-store.js';
import { pruneExpiredTodoReceipts, todoReceiptCount, todoReceiptReferencesOrInvalid, todoReceiptState, TODO_RECEIPT_RETENTION } from './todo-receipts.js';
import { visitTodoRecords, type TodoRecords } from './todo-records.js';
import { todoSourceSchema, type TodoSource } from './todo-sources.js';

const inputSchema = z.object({ sessionId: z.uuid(), requestId: z.uuid(), expectedRevision: z.number().int().positive() }).strict();
type TodoLinkTask = { id: string; revision: number; archived: boolean; conversations: string[]; sources?: TodoSource[]; updatedAt: string };
const reservationRetention = 5 * 60 * 1000;
const storedReceiptSchema = z.object({
  taskId: z.uuid(), sessionId: z.uuid(), expectedRevision: z.number().int().positive(), createdAt: z.number(),
  state: z.enum(['reserved', 'linked']).optional(),
}).strict();
const response = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'private, no-store' } });

const linkedConversationQuery = z.strictObject({
  expectedWorkspaceId: z.string().regex(/^[a-f0-9]{32}$/u),
  expectedRevision: z.string().regex(/^[1-9]\d{0,15}$/u).transform(Number).pipe(z.number().int().positive()),
});

export function readTodoConversations(request: Request, store: WorkspaceStore, taskId: string, workspaceId: string): Response {
  const parameters = new URL(request.url).searchParams;
  const query = linkedConversationQuery.safeParse(Object.fromEntries(parameters));
  if (!query.success || parameters.size !== 2) return response({ error: { code: 'invalid_request', message: 'Invalid linked conversation request.' } }, 400);
  if (query.data.expectedWorkspaceId !== workspaceId) {
    return response({ error: { code: 'workspace_changed', message: 'Your private workspace changed.' } }, 409);
  }
  return store.todoTransaction(records => {
    const raw = records.get(`task:${taskId}`);
    if (!raw) return response({ error: { code: 'not_found', message: 'Task not found.' } }, 404);
    const task = JSON.parse(raw) as TodoLinkTask;
    if (task.revision !== query.data.expectedRevision) {
      return response({ error: { code: 'revision_conflict', message: 'The task changed. Reopen the task to see its current conversations.' } }, 409);
    }
    const items = [...new Set(task.conversations)].flatMap(id => {
      const session = readNativeWorkSummary(store, id);
      return session ? [session] : [];
    });
    return response({ items });
  });
}

function unavailableTask(task: TodoLinkTask, expectedRevision: number): Response | undefined {
  if (task.revision !== expectedRevision) return response({ error: { code: 'revision_conflict', message: 'The task changed. Refresh and try again.', current: task } }, 409);
  if (task.archived || task.conversations.length >= 20) return response({ error: { code: 'link_unavailable', message: 'This task cannot accept another conversation.' } }, 409);
  return undefined;
}

function liveReservationCount(records: TodoRecords, taskId: string, expectedRevision: number, stopAt: number): number {
  let count = 0;
  visitTodoRecords(records, 'conversation-receipt:', row => {
    if (todoReceiptState(row.value, TODO_RECEIPT_RETENTION) !== 'live') return true;
    let receipt: z.infer<typeof storedReceiptSchema>;
    try { receipt = storedReceiptSchema.parse(JSON.parse(row.value) as unknown); } catch { return true; }
    if (receipt.state === 'reserved' && receipt.taskId === taskId && receipt.expectedRevision === expectedRevision) count += 1;
    return count < stopAt;
  });
  return count;
}

/**
 * Reserve an exact owner-approved task/request/session tuple before the native
 * shell creates the Session. This is stored in the existing bounded receipt
 * domain and does not weaken the normal requirement for a real root Session.
 */
export async function handleTodoConversationReservation(request: Request, store: WorkspaceStore, taskId: string): Promise<Response> {
  let input: z.infer<typeof inputSchema>;
  try { input = inputSchema.parse(JSON.parse(new TextDecoder().decode(await boundedBody(request, 4096)))); }
  catch { return response({ error: { code: 'invalid_request', message: 'Invalid conversation reservation.' } }, 400); }
  return store.todoTransaction(records => {
    const receiptKey = `conversation-receipt:${input.requestId}`;
    pruneExpiredTodoReceipts(records, receiptKey);
    const saved = records.get(receiptKey);
    if (saved) {
      if (todoReceiptState(saved, TODO_RECEIPT_RETENTION) !== 'live') return response({ error: { code: 'request_expired', message: 'This request can no longer be retried. Refresh and review the task.' } }, 409);
      let receipt: z.infer<typeof storedReceiptSchema>;
      try { receipt = storedReceiptSchema.parse(JSON.parse(saved) as unknown); }
      catch { return response({ error: { code: 'request_conflict', message: 'Conversation request conflicts with an earlier request.' } }, 409); }
      return receipt.taskId === taskId && receipt.sessionId === input.sessionId && receipt.expectedRevision === input.expectedRevision
        ? response({ ok: true, sessionId: input.sessionId, state: receipt.state ?? 'linked' })
        : response({ error: { code: 'request_conflict', message: 'Conversation request conflicts with an earlier request.' } }, 409);
    }
    const raw = records.get(`task:${taskId}`);
    if (!raw) return response({ error: { code: 'not_found', message: 'Task not found.' } }, 404);
    const task = JSON.parse(raw) as TodoLinkTask;
    const unavailable = unavailableTask(task, input.expectedRevision);
    if (unavailable) return unavailable;
    const remainingLinks = 20 - task.conversations.length;
    if (liveReservationCount(records, taskId, input.expectedRevision, remainingLinks) >= remainingLinks) {
      return response({ error: { code: 'link_unavailable', message: 'This task cannot accept another conversation.' } }, 409);
    }
    if (todoReceiptCount(records, 'conversation-receipt:') >= 10000) return response({ error: { code: 'receipt_limit', message: 'The conversation request history is full.' } }, 409);
    // Use the existing 30-day receipt index while giving an unmaterialised
    // reservation a five-minute lease. Promotion to `linked` resets the clock.
    const createdAt = Date.now() - (TODO_RECEIPT_RETENTION - reservationRetention);
    records.put(receiptKey, JSON.stringify({ taskId, sessionId: input.sessionId, expectedRevision: input.expectedRevision, state: 'reserved', createdAt }));
    return response({ ok: true, sessionId: input.sessionId, state: 'reserved' });
  });
}

/** Release only an exact reservation that has not materialised or linked. */
export async function handleTodoConversationReservationCancel(request: Request, store: WorkspaceStore, taskId: string): Promise<Response> {
  let input: z.infer<typeof inputSchema>;
  try { input = inputSchema.parse(JSON.parse(new TextDecoder().decode(await boundedBody(request, 4096)))); }
  catch { return response({ error: { code: 'invalid_request', message: 'Invalid conversation reservation.' } }, 400); }
  return store.todoTransaction(records => {
    const key = `conversation-receipt:${input.requestId}`;
    const raw = records.get(key);
    if (!raw) return response({ ok: true });
    let receipt: z.infer<typeof storedReceiptSchema>;
    try { receipt = storedReceiptSchema.parse(JSON.parse(raw) as unknown); }
    catch { return response({ error: { code: 'request_conflict', message: 'Conversation request conflicts with an earlier request.' } }, 409); }
    if (receipt.taskId !== taskId || receipt.sessionId !== input.sessionId || receipt.expectedRevision !== input.expectedRevision || receipt.state !== 'reserved') {
      return response({ error: { code: 'request_conflict', message: 'Conversation request conflicts with an earlier request.' } }, 409);
    }
    records.remove(key);
    return response({ ok: true });
  });
}

/** Associate only a real root session in this private workspace. */
export async function handleTodoConversationRequest(request: Request, store: WorkspaceStore, taskId: string): Promise<Response> {
  let input: z.infer<typeof inputSchema>;
  try { input = inputSchema.parse(JSON.parse(new TextDecoder().decode(await boundedBody(request, 4096)))); }
  catch { return response({ error: { code: 'invalid_request', message: 'Invalid conversation link.' } }, 400); }
  const session = store.session(input.sessionId);
  if (!session || session.header['origin'] === 'subagent' || session.header['parentSession']) return response({ error: { code: 'session_unavailable', message: 'The private conversation is unavailable.' } }, 404);
  return store.todoTransaction(records => {
    const receiptKey = `conversation-receipt:${input.requestId}`;
    pruneExpiredTodoReceipts(records, receiptKey);
    const receipt = records.get(receiptKey);
    if (receipt) {
      if (todoReceiptState(receipt, TODO_RECEIPT_RETENTION) !== 'live') return response({ error: { code: 'request_expired', message: 'This request can no longer be retried. Refresh and review the task.' } }, 409);
      let previous: z.infer<typeof storedReceiptSchema>;
      try { previous = storedReceiptSchema.parse(JSON.parse(receipt) as unknown); }
      catch { return response({ error: { code: 'request_conflict', message: 'Conversation request conflicts with an earlier request.' } }, 409); }
      if (previous.taskId !== taskId || previous.sessionId !== input.sessionId || previous.expectedRevision !== input.expectedRevision) return response({ error: { code: 'request_conflict', message: 'Conversation request conflicts with an earlier request.' } }, 409);
      const raw = records.get(`task:${taskId}`);
      if (!raw) return response({ error: { code: 'not_found', message: 'Task not found.' } }, 404);
      const task = JSON.parse(raw) as TodoLinkTask;
      if ((previous.state ?? 'linked') === 'linked') {
        if (!task.conversations.includes(input.sessionId)) {
          return response({ error: { code: 'session_unavailable', message: 'The private conversation is unavailable.' } }, 404);
        }
        return response({ task, sessionId: input.sessionId });
      }
      const unavailable = unavailableTask(task, input.expectedRevision);
      if (unavailable) return unavailable;
      const updated = { ...task, conversations: task.conversations.includes(input.sessionId) ? task.conversations : [...task.conversations, input.sessionId], revision: task.revision + 1, updatedAt: new Date().toISOString() };
      records.put(`task:${taskId}`, JSON.stringify(updated));
      records.put(receiptKey, JSON.stringify({ ...previous, state: 'linked', createdAt: Date.now() }));
      return response({ task: updated, sessionId: input.sessionId });
    }
    const key = `task:${taskId}`;
    const raw = records.get(key);
    if (!raw) return response({ error: { code: 'not_found', message: 'Task not found.' } }, 404);
    const task = JSON.parse(raw) as TodoLinkTask;
    const unavailable = unavailableTask(task, input.expectedRevision);
    if (unavailable) return unavailable;
    if (todoReceiptCount(records, 'conversation-receipt:') >= 10000) return response({ error: { code: 'receipt_limit', message: 'The conversation request history is full.' } }, 409);
    const updated = { ...task, conversations: task.conversations.includes(input.sessionId) ? task.conversations : [...task.conversations, input.sessionId], revision: task.revision + 1, updatedAt: new Date().toISOString() };
    records.put(key, JSON.stringify(updated));
    records.put(receiptKey, JSON.stringify({ taskId, sessionId: input.sessionId, expectedRevision: input.expectedRevision, state: 'linked', createdAt: Date.now() }));
    return response({ task: updated, sessionId: input.sessionId });
  });
}

/** Undo only the expected association; never remove or alter its conversation. */
export async function handleTodoConversationUnlink(request: Request, store: WorkspaceStore, taskId: string, sessionId: string): Promise<Response> {
  let input: { expectedRevision: number; requestId: string };
  try { input = z.object({ expectedRevision: z.number().int().positive(), requestId: z.uuid() }).strict().parse(JSON.parse(new TextDecoder().decode(await boundedBody(request, 4096)))); }
  catch { return response({ error: { code: 'invalid_request', message: 'Invalid conversation unlink.' } }, 400); }
  return store.todoTransaction(records => {
    const receiptKey = `conversation-unlink:${input.requestId}`;
    pruneExpiredTodoReceipts(records, receiptKey);
    const saved = records.get(receiptKey);
    if (saved) {
      if (todoReceiptState(saved, TODO_RECEIPT_RETENTION) !== 'live') return response({ error: { code: 'request_expired', message: 'This request can no longer be retried. Refresh and review the task.' } }, 409);
      const receipt = JSON.parse(saved) as { taskId: string; sessionId: string; expectedRevision: number };
      return receipt.taskId === taskId && receipt.sessionId === sessionId && receipt.expectedRevision === input.expectedRevision
        ? response({ ok: true }) : response({ error: { code: 'request_conflict', message: 'Unlink request conflicts with an earlier request.' } }, 409);
    }
    const raw = records.get(`task:${taskId}`);
    if (!raw) return response({ error: { code: 'not_found', message: 'Task not found.' } }, 404);
    const task = JSON.parse(raw) as TodoLinkTask;
    if (task.revision !== input.expectedRevision) return response({ error: { code: 'revision_conflict', message: 'The task changed. Refresh and try again.' } }, 409);
    if (todoReceiptCount(records, 'conversation-unlink:') >= 10000) return response({ error: { code: 'receipt_limit', message: 'The conversation request history is full.' } }, 409);
    if (task.conversations.includes(sessionId)) records.put(`task:${taskId}`, JSON.stringify({ ...task, conversations: task.conversations.filter(id => id !== sessionId), revision: task.revision + 1, updatedAt: new Date().toISOString() }));
    records.put(receiptKey, JSON.stringify({ taskId, sessionId, expectedRevision: input.expectedRevision, createdAt: Date.now() }));
    return response({ ok: true });
  });
}

function proactiveReferencesSessionOrInvalid(raw: string, sessionId: string): boolean {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return true;
    const receipt = value as Record<string, unknown>;
    if (typeof receipt['sessionId'] !== 'string' || typeof receipt['rootSessionId'] !== 'string'
      || receipt['sessionId'] === sessionId || receipt['rootSessionId'] === sessionId) return true;
    const before = receipt['before'];
    if (before === null) return false;
    if (!before || typeof before !== 'object' || Array.isArray(before)) return true;
    const snapshot = before as Record<string, unknown>;
    const conversations = snapshot['conversations'];
    if (!Array.isArray(conversations) || conversations.some(id => typeof id !== 'string' || id === sessionId)) return true;
    if (snapshot['sources'] === undefined) return false;
    const sources = z.array(todoSourceSchema).safeParse(snapshot['sources']);
    return !sources.success || sources.data.some(source => source.type === 'message' && source.parentId === sessionId);
  } catch { return true; }
}

/** Remove declared links when their private session is deleted. */
export function deleteTodoSessionReferences(store: WorkspaceStore, sessionId: string): void {
  store.todoTransaction(records => {
    visitTodoRecords(records, 'task:', row => {
      const task = JSON.parse(row.value) as TodoLinkTask;
      const conversations = task.conversations.filter(id => id !== sessionId);
      const sources = task.sources?.filter(source => source.type !== 'message' || source.parentId !== sessionId);
      if (conversations.length === task.conversations.length && sources?.length === task.sources?.length) return true;
      records.put(row.key, JSON.stringify({ ...task, conversations, sources, revision: task.revision + 1, updatedAt: new Date().toISOString() }));
      return true;
    });
    visitTodoRecords(records, 'conversation-receipt:', row => {
      if (todoReceiptReferencesOrInvalid(row.value, 'sessionId', sessionId)) records.remove(row.key);
      return true;
    });
    visitTodoRecords(records, 'conversation-unlink:', row => {
      if (todoReceiptReferencesOrInvalid(row.value, 'sessionId', sessionId)) records.remove(row.key);
      return true;
    });
    visitTodoRecords(records, 'prompt-grant:', row => {
      if (todoReceiptReferencesOrInvalid(row.value, 'sessionId', sessionId)) records.remove(row.key);
      return true;
    });
    // Proactive receipts include private before snapshots and may refer to a
    // delegated session as well as its root. Drop either exact match.
    visitTodoRecords(records, 'proactive:receipt:', row => {
      if (proactiveReferencesSessionOrInvalid(row.value, sessionId)) records.remove(row.key);
      return true;
    });
  });
}
