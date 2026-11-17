import { z } from 'zod';
import { boundedBody } from './security.js';
import type { WorkspaceStore } from './workspace-store.js';

export interface TodoActor { sessionId: string; rootSessionId: string; callId?: string; turnStartSeq?: number }
type Task = { id: string; title: string; notes: string; dueDate: string | null; priority: string; status: string; checklist: { id: string; title: string; done: boolean }[]; sources: unknown[]; conversations: string[]; archived: boolean; revision: number; createdAt: string; updatedAt: string; order: number };
type Receipt = { id: string; fingerprint: string; sessionId: string; rootSessionId: string; callId: string; turnStartSeq: number; sourceMode: 'proactive'; taskId: string; before: Task | null; afterRevision: number; createdAt: number; undone: boolean };
const input = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('create'), requestId: z.uuid(), title: z.string().trim().min(1).max(200), notes: z.string().max(10000).optional() }).strict(),
  z.object({ operation: z.literal('update'), requestId: z.uuid(), taskId: z.uuid(), expectedRevision: z.number().int().positive(), title: z.string().trim().min(1).max(200).optional(), notes: z.string().max(10000).optional(), status: z.enum(['todo', 'in_progress', 'waiting', 'done']).optional(), checklist: z.array(z.object({ id: z.string().min(1).max(512), title: z.string().trim().min(1).max(300), done: z.boolean() }).strict()).max(100).optional() }).strict(),
]);
const reply = (value: unknown, code = 200) => Response.json(value, { status: code, headers: { 'cache-control': 'private, no-store' } });
const fail = (message: string, code: number) => reply({ error: { message } }, code);
async function body(req: Request) { return JSON.parse(new TextDecoder().decode(await boundedBody(req, 128 * 1024))) as unknown; }
const timeZone = z.string().min(1).max(128).refine(value => {
  try { new Intl.DateTimeFormat('en-IE', { timeZone: value }); return true; }
  catch { return false; }
});

/** Routes share the private workspace transaction and never accept actor identity from the model. */
export async function handleTodoProactiveRequest(req: Request, store: WorkspaceStore, actor?: TodoActor): Promise<Response> {
  const path = new URL(req.url).pathname.replace(/^\/(?:api\/)?todo/u, '');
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
      const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
      const receipts = r.list('proactive:receipt:').map(row => JSON.parse(row.value) as Receipt)
        .filter(receipt => !receipt.undone && receipt.createdAt >= cutoff)
        .sort((a, b) => b.createdAt - a.createdAt).slice(0, 10);
      return reply({ changes: receipts.flatMap(receipt => {
        const raw = r.get(`task:${receipt.taskId}`);
        if (!raw) return [];
        const task = JSON.parse(raw) as Task;
        return [{ receiptId: receipt.id, taskId: task.id, title: task.title, createdAt: new Date(receipt.createdAt).toISOString(), sessionId: receipt.sessionId, rootSessionId: receipt.rootSessionId, callId: receipt.callId ?? null, turnStartSeq: receipt.turnStartSeq ?? null, sourceMode: receipt.sourceMode ?? 'proactive', undoable: task.revision === receipt.afterRevision }];
      }) });
    });
    if (path === '/proactive' && req.method === 'POST') {
      if (!actor) return fail('A live interactive conversation is required.', 403);
      if (!actor.callId || actor.callId.length > 256 || !Number.isSafeInteger(actor.turnStartSeq) || (actor.turnStartSeq ?? -1) < 0) return fail('A live conversation tool call is required.', 403);
      const value = input.parse(await body(req));
      const fingerprint = JSON.stringify({ sessionId: actor.sessionId, rootSessionId: actor.rootSessionId, value });
      return store.todoTransaction(r => {
        if (r.get('proactive:enabled') === 'false') return fail('Proactive To-Do is switched off.', 403);
        const receiptKey = `proactive:receipt:${value.requestId}`;
        const stored = r.get(receiptKey);
        if (stored) {
          const receipt = JSON.parse(stored) as Receipt;
          if (receipt.fingerprint !== fingerprint) return fail('This request ID belongs to another operation.', 409);
          const task = r.get(`task:${receipt.taskId}`);
          return reply({ receiptId: receipt.id, task: task ? JSON.parse(task) as Task : null, undone: receipt.undone });
        }
        const receipts = r.list('proactive:receipt:');
        const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
        for (const row of receipts) if ((JSON.parse(row.value) as Receipt).createdAt < cutoff) r.remove(row.key);
        if (r.list('proactive:receipt:').length >= 1000) return fail('Too many recent To-Do changes. Try again later.', 409);
        const now = new Date().toISOString();
        let before: Task | null = null;
        let task: Task;
        if (value.operation === 'create') {
          const tasks = r.list('task:').map(row => JSON.parse(row.value) as Task);
          if (tasks.length >= 10000 || tasks.filter(t => !t.archived).length >= 2000) return fail('Your To-Do list is full.', 409);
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
        const receipt: Receipt = { id: value.requestId, fingerprint, sessionId: actor.sessionId, rootSessionId: actor.rootSessionId, callId: actor.callId!, turnStartSeq: actor.turnStartSeq!, sourceMode: 'proactive', taskId: task.id, before, afterRevision: task.revision, createdAt: Date.now(), undone: false };
        r.put(`task:${task.id}`, JSON.stringify(task));
        r.put(receiptKey, JSON.stringify(receipt));
        r.put('boardRevision', String(Number(r.get('boardRevision') ?? '0') + 1));
        return reply({ task, receiptId: receipt.id }, value.operation === 'create' ? 201 : 200);
      });
    }
    const match = /^\/proactive\/([0-9a-f-]+)\/undo$/iu.exec(path);
    if (match?.[1] && req.method === 'POST') return store.todoTransaction(r => {
      const receiptKey = `proactive:receipt:${match[1]}`;
      const raw = r.get(receiptKey);
      if (!raw) return fail('This change can no longer be undone.', 404);
      const receipt = JSON.parse(raw) as Receipt;
      if (receipt.createdAt < Date.now() - 7 * 24 * 60 * 60 * 1000) {
        r.remove(receiptKey);
        return fail('This change can no longer be undone.', 404);
      }
      if (receipt.undone) return reply({ undone: true });
      const current = r.get(`task:${receipt.taskId}`);
      if (!current) return fail('This task no longer exists.', 409);
      const task = JSON.parse(current) as Task;
      if (task.revision !== receipt.afterRevision) return fail('This task changed since the AI update. Review it before undoing.', 409);
      if (receipt.before) r.put(`task:${receipt.taskId}`, JSON.stringify({ ...receipt.before, revision: task.revision + 1, updatedAt: new Date().toISOString() }));
      else r.remove(`task:${receipt.taskId}`);
      receipt.undone = true;
      receipt.before = null;
      r.put(receiptKey, JSON.stringify(receipt));
      r.put('boardRevision', String(Number(r.get('boardRevision') ?? '0') + 1));
      return reply({ undone: true });
    });
    return fail('To-Do operation not found.', 404);
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError) return fail('The To-Do request is invalid.', 400);
    return fail('To-Do is temporarily unavailable.', 500);
  }
}
