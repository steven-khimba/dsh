import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { boundedJson, jsonPrivate } from './security.js';
import type { WorkspaceStore } from './workspace-store.js';
import { pruneExpiredTodoReceipts, todoReceiptCount, todoReceiptState, TODO_PROACTIVE_RETENTION } from './todo-receipts.js';
import { todoTaskCapacityReached, visitTodoRecords } from './todo-records.js';
import { todoChecklist } from './todo-checklist.js';
import { readNativeWorkSummary } from './native-conversation-summary.js';

export interface TodoActor { sessionId: string; rootSessionId: string; callId?: string; rootCallId?: string; turnStartSeq?: number }
type Task = { id: string; title: string; notes: string; dueDate: string | null; priority: string; status: string; checklist: { id: string; title: string; done: boolean }[]; sources: unknown[]; conversations: string[]; archived: boolean; revision: number; createdAt: string; updatedAt: string; order: number };
type Receipt = { id: string; fingerprint: string; sessionId: string; rootSessionId: string; callId: string; rootCallId: string; turnStartSeq: number; sourceMode: 'proactive'; callMode: 'direct' | 'nested'; taskId: string; before: Task | null; afterRevision: number; createdAt: number; undone: boolean };
type RecentReceipt = Pick<Receipt, 'id' | 'taskId' | 'createdAt' | 'afterRevision' | 'sessionId' | 'rootSessionId' | 'callId' | 'rootCallId' | 'turnStartSeq' | 'sourceMode' | 'callMode'>;
const recentPageSize = 10;
const receiptSchema = z.looseObject({ id: z.uuid(), fingerprint: z.string(), sessionId: z.string(), rootSessionId: z.string(), taskId: z.uuid(), before: z.record(z.string(), z.unknown()).nullable(), afterRevision: z.number().int().positive(), createdAt: z.number(), undone: z.boolean() });
function readReceipt(raw: string): Receipt | undefined {
  try {
    const parsed = receiptSchema.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data as unknown as Receipt : undefined;
  } catch { return undefined; }
}
const input = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('create'), requestId: z.uuid(), title: z.string().trim().min(1).max(200), notes: z.string().max(10000).optional() }).strict(),
  z.object({ operation: z.literal('update'), requestId: z.uuid(), taskId: z.uuid(), expectedRevision: z.number().int().positive(), title: z.string().trim().min(1).max(200).optional(), notes: z.string().max(10000).optional(), status: z.enum(['todo', 'in_progress', 'waiting', 'done']).optional(), checklist: todoChecklist.optional() }).strict(),
]);
const reply = jsonPrivate;
const fail = (message: string, status: number, code?: string) => reply({ error: { message, ...(code ? { code } : {}) } }, status);
function matchesNativeReceipt(url: URL, receipt: Receipt): boolean {
  return url.searchParams.get('expectedTaskId') === receipt.taskId
    && url.searchParams.get('expectedAfterRevision') === String(receipt.afterRevision);
}
function body(req: Request) { return boundedJson(req, 128 * 1024); }
const timeZone = z.string().min(1).max(128).refine(value => {
  try { new Intl.DateTimeFormat('en-IE', { timeZone: value }); return true; }
  catch { return false; }
});

/** Routes share the private workspace transaction and never accept actor identity from the model. */
export async function handleTodoProactiveRequest(req: Request, store: WorkspaceStore, actor?: TodoActor): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/(?:api\/)?todo/u, '');
  const nativeProjection = url.searchParams.get('projection') === 'native';
  try {
    if (path === '/preferences' && req.method === 'GET') return store.todoTransaction(r => reply({ proactive: r.get('proactive:enabled') !== 'false', view: r.get('preference:view') === 'list' ? 'list' : 'board', timeZone: r.get('preference:timeZone') ?? 'Europe/Dublin' }));
    if (path === '/preferences' && req.method === 'PATCH') {
      if (actor) return fail('Change this preference in To-Do settings.', 403);
      const value = z.object({ proactive: z.boolean().optional(), view: z.enum(['board', 'list']).optional(), timeZone: timeZone.optional() }).strict().refine(value => value.proactive !== undefined || value.view !== undefined || value.timeZone !== undefined).parse(await body(req));
      return store.todoTransaction(r => {
        if (value.proactive !== undefined) r.put('proactive:enabled', String(value.proactive));
        if (value.view !== undefined) r.put('preference:view', value.view);
        if (value.timeZone !== undefined) r.put('preference:timeZone', value.timeZone);
        return reply({ proactive: r.get('proactive:enabled') !== 'false', view: r.get('preference:view') === 'list' ? 'list' : 'board', timeZone: r.get('preference:timeZone') ?? 'Europe/Dublin' });
      });
    }
    if (path === '/proactive/recent' && req.method === 'GET') return store.todoTransaction(r => {
      const cursor = url.searchParams.get('cursor');
      const cursorMatch = cursor === null ? null : /^(\d{1,16}):([0-9a-f-]{36})$/iu.exec(cursor);
      if (cursor !== null && (!cursorMatch || !Number.isSafeInteger(Number(cursorMatch[1])) || !z.uuid().safeParse(cursorMatch[2]).success)) return fail('The change history cursor is invalid.', 400);
      const receipts: RecentReceipt[] = [];
      const cursorTime = cursorMatch ? Number(cursorMatch[1]) : undefined;
      visitTodoRecords(r, 'proactive:receipt:', row => {
        if (todoReceiptState(row.value, TODO_PROACTIVE_RETENTION) !== 'live') return true;
        const receipt = readReceipt(row.value);
        if (!receipt || receipt.undone || row.key !== `proactive:receipt:${receipt.id}`) return true;
        const { id, taskId, createdAt, afterRevision, sessionId, rootSessionId, callId, rootCallId, turnStartSeq, sourceMode, callMode } = receipt;
        if (cursorTime !== undefined && cursorMatch && (createdAt > cursorTime || createdAt === cursorTime && id >= cursorMatch[2]!)) return true;
        const oldest = receipts.length > recentPageSize ? receipts[recentPageSize] : undefined;
        if (oldest && (createdAt < oldest.createdAt || createdAt === oldest.createdAt && id <= oldest.id)) return true;
        if (r.get(`task:${taskId}`) === undefined) return true;
        receipts.push({ id, taskId, createdAt, afterRevision, sessionId, rootSessionId, callId, rootCallId, turnStartSeq, sourceMode, callMode });
        receipts.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
        if (receipts.length > recentPageSize + 1) receipts.pop();
        return true;
      });
      const page = receipts.slice(0, recentPageSize);
      const last = page.at(-1);
      return reply({ changes: page.flatMap(receipt => {
        const raw = r.get(`task:${receipt.taskId}`);
        if (!raw) return [];
        const task = JSON.parse(raw) as Task;
        const title = nativeProjection ? task.title.replace(/[\uD800-\uDFFF]/gu, '\ufffd') : task.title;
        const summary = { receiptId: receipt.id, taskId: task.id, title, createdAt: new Date(receipt.createdAt).toISOString(), undoable: task.revision === receipt.afterRevision };
        return [nativeProjection ? { ...summary, afterRevision: receipt.afterRevision } : { ...summary, sessionId: receipt.sessionId, rootSessionId: receipt.rootSessionId, callId: receipt.callId ?? null, rootCallId: receipt.rootCallId ?? null, turnStartSeq: receipt.turnStartSeq ?? null, sourceMode: receipt.sourceMode ?? 'proactive', callMode: receipt.callMode ?? null }];
      }), nextCursor: receipts.length > page.length && last ? `${String(last.createdAt)}:${last.id}` : null });
    });
    if (path === '/proactive' && req.method === 'POST') {
      if (!actor) return fail('A live interactive conversation is required.', 403);
      if (!actor.callId || actor.callId.length > 256 || !actor.rootCallId || actor.rootCallId.length > 256 || !Number.isSafeInteger(actor.turnStartSeq) || (actor.turnStartSeq ?? -1) < 0) return fail('A live conversation tool call is required.', 403);
      const value = input.parse(await body(req));
      const fingerprint = JSON.stringify({ sessionId: actor.sessionId, rootSessionId: actor.rootSessionId, value });
      return store.todoTransaction(r => {
        if (r.get('proactive:enabled') === 'false') return fail('Proactive To-Do is switched off.', 403);
        const receiptKey = `proactive:receipt:${value.requestId}`;
        pruneExpiredTodoReceipts(r, receiptKey);
        const stored = r.get(receiptKey);
        if (stored) {
          const receipt = readReceipt(stored);
          if (!receipt || todoReceiptState(stored, TODO_PROACTIVE_RETENTION) !== 'live') return fail('This request can no longer be retried. Refresh and review the task.', 409);
          if (receipt.fingerprint !== fingerprint) return fail('This request ID belongs to another operation.', 409);
          const task = r.get(`task:${receipt.taskId}`);
          return reply({ receiptId: receipt.id, task: task ? JSON.parse(task) as Task : null, undone: receipt.undone });
        }
        if (todoReceiptCount(r, 'proactive:receipt:') >= 1000) return fail('Too many recent To-Do changes. Try again later.', 409);
        const now = new Date().toISOString();
        let before: Task | null = null;
        let task: Task;
        if (value.operation === 'create') {
          if (todoTaskCapacityReached(r)) return fail('Your To-Do list is full.', 409);
          task = { id: crypto.randomUUID(), title: value.title, notes: value.notes ?? '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: [], conversations: [], archived: false, revision: 1, createdAt: now, updatedAt: now, order: Date.now() };
        } else {
          const raw = r.get(`task:${value.taskId}`);
          if (!raw) return fail('Task not found.', 404);
          before = JSON.parse(raw) as Task;
          if (before.revision !== value.expectedRevision) return fail('The task changed. Refresh and try again.', 409);
          const { operation: _operation, requestId: _requestId, taskId: _taskId, expectedRevision: _expectedRevision, ...changes } = value;
          if (!Object.keys(changes).length) return fail('Provide a task change.', 400);
          task = { ...before, ...changes, revision: before.revision + 1, updatedAt: now };
        }
        const receipt: Receipt = { id: value.requestId, fingerprint, sessionId: actor.sessionId, rootSessionId: actor.rootSessionId, callId: actor.callId!, rootCallId: actor.rootCallId!, turnStartSeq: actor.turnStartSeq!, sourceMode: 'proactive', callMode: actor.callId === actor.rootCallId ? 'direct' : 'nested', taskId: task.id, before, afterRevision: task.revision, createdAt: Date.now(), undone: false };
        r.put(`task:${task.id}`, JSON.stringify(task));
        r.put(receiptKey, JSON.stringify(receipt));
        r.put('boardRevision', String(Number(r.get('boardRevision') ?? '0') + 1));
        return reply({ task, receiptId: receipt.id }, value.operation === 'create' ? 201 : 200);
      });
    }
    const conversation = /^\/proactive\/([0-9a-f-]+)\/conversation$/iu.exec(path);
    if (conversation?.[1] && req.method === 'GET' && nativeProjection && !actor) return store.todoTransaction(r => {
      const unavailable = () => fail('The linked conversation is unavailable.', 404, 'conversation_unavailable');
      const raw = r.get(`proactive:receipt:${conversation[1]}`);
      if (!raw || todoReceiptState(raw, TODO_PROACTIVE_RETENTION) !== 'live') return unavailable();
      const receipt = readReceipt(raw);
      if (!receipt || receipt.id !== conversation[1] || !matchesNativeReceipt(url, receipt)
        || receipt.undone || !r.get(`task:${receipt.taskId}`)) return unavailable();
      const root = readNativeWorkSummary(store, receipt.rootSessionId);
      return root ? reply(root) : unavailable();
    });
    const match = /^\/proactive\/([0-9a-f-]+)\/undo$/iu.exec(path);
    if (match?.[1] && req.method === 'POST' && nativeProjection && actor) return fail('Undo this change from To-Do.', 403);
    if (match?.[1] && req.method === 'POST') return store.todoTransaction(r => {
      const receiptKey = `proactive:receipt:${match[1]}`;
      const raw = r.get(receiptKey);
      if (!raw) return fail('This change can no longer be undone.', 404, 'undo_expired');
      const state = todoReceiptState(raw, TODO_PROACTIVE_RETENTION);
      if (state === 'expired') return fail('This change can no longer be undone.', 404, 'undo_expired');
      if (state !== 'live') return fail('This change can no longer be undone.', 409);
      const receipt = readReceipt(raw);
      if (!receipt || receipt.id !== match[1]) return fail('This change can no longer be undone.', 409);
      if (nativeProjection && !matchesNativeReceipt(url, receipt)) return fail('This assistant change was replaced. Refresh and review the task.', 409, 'undo_conflict');
      const acknowledgement = nativeProjection
        ? { undone: true, receiptId: receipt.id, taskId: receipt.taskId, afterRevision: receipt.afterRevision }
        : { undone: true };
      if (receipt.undone) return reply(acknowledgement);
      const current = r.get(`task:${receipt.taskId}`);
      if (!current) return fail('This task no longer exists.', 409, 'undo_conflict');
      const task = JSON.parse(current) as Task;
      if (task.revision !== receipt.afterRevision) return fail('This task changed since the AI update. Review it before undoing.', 409, 'undo_conflict');
      const before = receipt.before;
      if (!before) r.remove(`task:${receipt.taskId}`);
      receipt.undone = true;
      receipt.before = null;
      r.put(receiptKey, JSON.stringify(receipt));
      // Release the receipt snapshot's storage before restoring it. A move of
      // another card can rewrite this card's order without changing its revision.
      if (before) r.put(`task:${receipt.taskId}`, JSON.stringify({ ...before, order: task.order, revision: task.revision + 1, updatedAt: new Date().toISOString() }));
      r.put('boardRevision', String(Number(r.get('boardRevision') ?? '0') + 1));
      return reply(acknowledgement);
    });
    return fail('To-Do operation not found.', 404);
  } catch (error) {
    if (error instanceof z.ZodError || (error instanceof HTTPException && error.status === 400)) return fail('The To-Do request is invalid.', 400);
    if (error instanceof HTTPException) return fail(error.message, error.status);
    return fail('To-Do is temporarily unavailable.', 500);
  }
}
