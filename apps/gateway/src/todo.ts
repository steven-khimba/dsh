import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { membership, privateWorkspace } from './db.js';
import { boundedBody, hash } from './security.js';
import type { AppBindings } from './types.js';
import type { WorkspaceStore } from './workspace-store.js';
import type { TodoSource } from './todo-sources.js';
import { todoSourceSchema } from './todo-sources.js';
import { validateSharedTodoEmail } from './email.js';

const identifier = z.string().min(1).max(512);
const status = z.enum(['todo', 'in_progress', 'waiting', 'done']);
const checklist = z.array(z.object({ id: identifier, title: z.string().trim().min(1).max(300), done: z.boolean() }).strict()).max(100);
const source = z.object({ type: z.enum(['property', 'person', 'email', 'calendar', 'file', 'message', 'marketing', 'enquiry', 'crm_task']), id: identifier, parentId: identifier.optional() }).strict();
const fields = z.object({
  title: z.string().trim().min(1).max(200), notes: z.string().max(10000).default(''),
  dueDate: z.iso.date().nullable().default(null), priority: z.enum(['low', 'normal', 'high']).default('normal'),
  status: status.default('todo'), checklist: checklist.default([]), sources: z.array(source).max(20).default([]),
}).strict();
const changes = fields.partial().extend({ expectedRevision: z.number().int().positive(), archived: z.boolean().optional() }).strict();
type Task = z.infer<typeof fields> & { id: string; conversations: string[]; archived: boolean; revision: number; createdAt: string; updatedAt: string; order: number };
class TodoError extends Error { constructor(readonly status: number, readonly code: string, message: string, readonly current?: unknown) { super(message); } }
const reply = (body: unknown, statusCode = 200) => Response.json(body, { status: statusCode, headers: { 'cache-control': 'private, no-store' } });
async function readBody(request: Request): Promise<unknown> {
  try { return JSON.parse(new TextDecoder().decode(await boundedBody(request, 128 * 1024))); }
  catch { throw new TodoError(400, 'invalid_request', 'The request body is invalid or too large.'); }
}
const key = (id: string) => `task:${id}`;
/** Check a run lease inside the same synchronous transaction as every write. */
export function guardedTodoStore(store: WorkspaceStore, valid: () => boolean): WorkspaceStore {
  return new Proxy(store, {
    get: (target, property) => {
      if (property === 'todoTransaction') return (callback: (records: unknown) => unknown) => target.todoTransaction(records => {
        if (!valid()) throw new HTTPException(403, { message: 'To-Do run lease expired.' });
        return callback(records);
      });
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? (...args: unknown[]): unknown => Reflect.apply(value, target, args) as unknown : value;
    },
  });
}
type TodoRecords = Parameters<Parameters<WorkspaceStore['todoTransaction']>[0]>[0];
function reserveReceipt(records: TodoRecords): void {
  const rows = records.list('receipt:');
  if (rows.length < 10000) return;
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  for (const row of rows) {
    const receipt = JSON.parse(row.value) as { createdAt?: number };
    if (receipt.createdAt !== undefined && receipt.createdAt < cutoff) records.remove(row.key);
  }
  if (records.list('receipt:').length >= 10000) throw new TodoError(409, 'receipt_limit', 'To-Do has reached its request history limit.');
}

export async function handleTodoRequest(request: Request, store: WorkspaceStore, validateSources?: (sources: readonly TodoSource[]) => Promise<void>): Promise<Response> {
  try {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/(?:api\/)?todo/u, '');
    const match = /^\/tasks\/([0-9a-f-]+)$/iu.exec(path);
    const sourceMatch = /^\/tasks\/([0-9a-f-]+)\/sources\/(\d+)$/iu.exec(path);
    if (sourceMatch?.[1] && sourceMatch[2] && request.method === 'GET') {
      const taskId = sourceMatch[1];
      const index = Number(sourceMatch[2]);
      const expectedRevision = z.coerce.number().int().positive().parse(url.searchParams.get('revision'));
      const expected = todoSourceSchema.parse({ type: url.searchParams.get('type'), id: url.searchParams.get('id'), ...(url.searchParams.has('parentId') ? { parentId: url.searchParams.get('parentId') } : {}) });
      const readReference = () => store.todoTransaction(records => {
        const raw = records.get(key(taskId));
        if (!raw) throw new TodoError(404, 'not_found', 'Task not found.');
        const task = JSON.parse(raw) as Task;
        const source = task.sources[index];
        if (task.revision !== expectedRevision || !source || source.type !== expected.type || source.id !== expected.id || source.parentId !== expected.parentId) throw new TodoError(409, 'revision_conflict', 'The linked item changed. Refresh and try again.');
        return source;
      });
      const reference = readReference();
      if (!validateSources) throw new TodoError(503, 'source_validation_unavailable', 'Source linking is temporarily unavailable.');
      await validateSources([reference]);
      readReference();
      return reply({ source: reference });
    }
    const move = /^\/tasks\/([0-9a-f-]+)\/move$/iu.exec(path);
    if (move?.[1] && request.method === 'POST') {
      const id = move[1];
      const input = z.object({ expectedRevision: z.number().int().positive(), expectedBoardRevision: z.number().int().nonnegative(), status, beforeId: z.uuid().nullable() }).strict().parse(await readBody(request));
      const requestId = request.headers.get('idempotency-key');
      if (requestId !== null && !z.uuid().safeParse(requestId).success) throw new TodoError(400, 'invalid_request_id', 'The request ID is invalid.');
      const fingerprint = requestId ? await hash(`move:${id}:${JSON.stringify(input)}`) : undefined;
      return store.todoTransaction(records => {
        if (requestId) {
          const saved = records.get(`receipt:${requestId}`);
          if (saved) {
            const receipt = JSON.parse(saved) as { fingerprint: string; taskId: string; boardRevision: number };
            if (receipt.fingerprint !== fingerprint) throw new TodoError(409, 'request_conflict', 'This request ID was already used.');
            const task = records.get(key(receipt.taskId));
            if (!task) throw new TodoError(409, 'task_deleted', 'This task was deleted.');
            return reply({ task: JSON.parse(task) as Task, boardRevision: receipt.boardRevision });
          }
          reserveReceipt(records);
        }
        const raw = records.get(key(id));
        if (!raw) throw new TodoError(404, 'not_found', 'Task not found.');
        const current = JSON.parse(raw) as Task;
        const boardRevision = Number(records.get('boardRevision') ?? '0');
        if (current.revision !== input.expectedRevision || boardRevision !== input.expectedBoardRevision) throw new TodoError(409, 'revision_conflict', 'The board changed. Refresh and try again.', current);
        if (current.archived) throw new TodoError(409, 'archived', 'Restore the task before moving it.');
        const siblings = records.list('task:').map(row => JSON.parse(row.value) as Task).filter(task => !task.archived && task.status === input.status && task.id !== id).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
        const index = input.beforeId === null ? siblings.length : siblings.findIndex(task => task.id === input.beforeId);
        if (index < 0) throw new TodoError(409, 'revision_conflict', 'The destination changed. Refresh and try again.');
        const changed = { ...current, status: input.status, revision: current.revision + 1, updatedAt: new Date().toISOString() };
        siblings.splice(index, 0, changed);
        siblings.forEach((task, order) => { task.order = order; records.put(key(task.id), JSON.stringify(task)); });
        records.put('boardRevision', String(boardRevision + 1));
        if (requestId) records.put(`receipt:${requestId}`, JSON.stringify({ fingerprint, taskId: id, boardRevision: boardRevision + 1, createdAt: Date.now() }));
        return reply({ task: changed, boardRevision: boardRevision + 1 });
      });
    }
    if (path === '/tasks' && request.method === 'GET') {
      const limit = z.coerce.number().int().min(1).max(100).default(100).parse(url.searchParams.get('limit') ?? undefined);
      const cursor = z.coerce.number().int().min(0).max(10000).default(0).parse(url.searchParams.get('cursor') ?? undefined);
      const dueThrough = url.searchParams.get('dueThrough');
      const dueBefore = url.searchParams.get('dueBefore');
      const dueOn = url.searchParams.get('dueOn');
      if (dueThrough) z.iso.date().parse(dueThrough);
      if (dueBefore) z.iso.date().parse(dueBefore);
      if (dueOn) z.iso.date().parse(dueOn);
      const priority = url.searchParams.get('priority');
      if (priority) z.enum(['low', 'normal', 'high']).parse(priority);
      const filterStatus = url.searchParams.get('status');
      if (filterStatus) status.parse(filterStatus);
      const archived = url.searchParams.get('archived') === 'true';
      const query = (url.searchParams.get('q') ?? '').trim().toLocaleLowerCase();
      return store.todoTransaction(records => {
        let tasks = records.list('task:').map(row => JSON.parse(row.value) as Task).filter(task => task.archived === archived);
        if (filterStatus) tasks = tasks.filter(task => task.status === filterStatus);
        if (priority) tasks = tasks.filter(task => task.priority === priority);
        if (dueThrough) tasks = tasks.filter(task => task.dueDate !== null && task.dueDate <= dueThrough && task.status !== 'done');
        if (dueBefore) tasks = tasks.filter(task => task.dueDate !== null && task.dueDate < dueBefore && task.status !== 'done');
        if (dueOn) tasks = tasks.filter(task => task.dueDate === dueOn && task.status !== 'done');
        if (query) tasks = tasks.filter(task => `${task.title} ${task.notes}`.toLocaleLowerCase().includes(query));
        tasks.sort(dueThrough ? (a, b) => (a.dueDate ?? '').localeCompare(b.dueDate ?? '') || a.id.localeCompare(b.id) : (a, b) => a.order - b.order || a.id.localeCompare(b.id));
        const total = tasks.length;
        const boardRevision = Number(records.get('boardRevision') ?? '0');
        return reply({ tasks: tasks.slice(cursor, cursor + limit), total, boardRevision, nextCursor: cursor + limit < total ? String(cursor + limit) : null });
      });
    }
    if (path === '/tasks' && request.method === 'POST') {
      const input = fields.parse(await readBody(request));
      if (input.sources.length) {
        if (!validateSources) throw new TodoError(503, 'source_validation_unavailable', 'Source linking is temporarily unavailable.');
        await validateSources(input.sources);
      }
      const requestId = request.headers.get('idempotency-key');
      if (requestId !== null && !z.uuid().safeParse(requestId).success) throw new TodoError(400, 'invalid_request_id', 'The request ID is invalid.');
      const fingerprint = requestId ? await hash(JSON.stringify(input)) : undefined;
      return store.todoTransaction(records => {
        if (requestId) {
          const rawReceipt = records.get(`receipt:${requestId}`);
          if (rawReceipt) {
            const receipt = JSON.parse(rawReceipt) as { fingerprint: string; taskId: string };
            if (receipt.fingerprint !== fingerprint) throw new TodoError(409, 'request_conflict', 'This request ID was already used for different task details.');
            const saved = records.get(key(receipt.taskId));
            if (!saved) throw new TodoError(409, 'task_deleted', 'This task was deleted.');
            return reply({ task: JSON.parse(saved) as Task, boardRevision: Number(records.get('boardRevision') ?? '0') });
          }
          reserveReceipt(records);
        }
        const tasks = records.list('task:').map(row => JSON.parse(row.value) as Task);
        if (tasks.length >= 10000 || tasks.filter(task => !task.archived).length >= 2000) throw new TodoError(409, 'todo_full', 'Your To-Do list is full. Archive or delete tasks to make room.');
        const now = new Date().toISOString();
        const task: Task = { ...input, id: crypto.randomUUID(), conversations: [], archived: false, revision: 1, createdAt: now, updatedAt: now, order: Date.now() };
        records.put(key(task.id), JSON.stringify(task));
        if (requestId) records.put(`receipt:${requestId}`, JSON.stringify({ fingerprint, taskId: task.id, createdAt: Date.now() }));
        const boardRevision = Number(records.get('boardRevision') ?? '0') + 1;
        records.put('boardRevision', String(boardRevision));
        return reply({ task, boardRevision }, 201);
      });
    }
    if (match?.[1]) {
      const id = match[1];
      if (request.method === 'GET') return store.todoTransaction(records => {
        const raw = records.get(key(id));
        if (!raw) throw new TodoError(404, 'not_found', 'Task not found.');
        return reply({ task: JSON.parse(raw) as Task, boardRevision: Number(records.get('boardRevision') ?? '0') });
      });
      if (request.method === 'PATCH' || request.method === 'DELETE') {
        const body = await readBody(request);
        if (request.method === 'DELETE') z.object({ expectedRevision: z.number().int().positive() }).strict().parse(body);
        const input = changes.parse(body);
        if (input.sources?.length) {
          if (!validateSources) throw new TodoError(503, 'source_validation_unavailable', 'Source linking is temporarily unavailable.');
          await validateSources(input.sources);
        }
        const requestId = request.headers.get('idempotency-key');
        if (requestId !== null && !z.uuid().safeParse(requestId).success) throw new TodoError(400, 'invalid_request_id', 'The request ID is invalid.');
        const fingerprint = requestId ? await hash(`${request.method}:${id}:${JSON.stringify(input)}`) : undefined;
        return store.todoTransaction(records => {
          if (requestId) {
            const saved = records.get(`receipt:${requestId}`);
            if (saved) {
              const receipt = JSON.parse(saved) as { fingerprint: string; taskId: string; boardRevision: number; deleted?: boolean };
              if (receipt.fingerprint !== fingerprint) throw new TodoError(409, 'request_conflict', 'This request ID was already used.');
              if (receipt.deleted) return reply({ boardRevision: receipt.boardRevision });
              const savedTask = records.get(key(receipt.taskId));
              if (!savedTask) throw new TodoError(409, 'task_deleted', 'This task was deleted.');
              return reply({ task: JSON.parse(savedTask) as Task, boardRevision: receipt.boardRevision });
            }
            reserveReceipt(records);
          }
          const raw = records.get(key(id));
          if (!raw) throw new TodoError(404, 'not_found', 'Task not found.');
          const current = JSON.parse(raw) as Task;
          if (current.revision !== input.expectedRevision) throw new TodoError(409, 'revision_conflict', 'The task changed. Refresh and try again.', current);
          if (request.method === 'DELETE') {
            if (!current.archived) throw new TodoError(409, 'not_archived', 'Archive the task before deleting it.');
            records.remove(key(id));
            for (const row of records.list('proactive:receipt:')) if ((JSON.parse(row.value) as { taskId: string }).taskId === id) records.remove(row.key);
            for (const row of records.list('conversation-receipt:')) if ((JSON.parse(row.value) as { taskId: string }).taskId === id) records.remove(row.key);
          } else {
            const { expectedRevision: _expectedRevision, ...values } = input;
            if (current.archived && values.archived === false && records.list('task:').filter(row => !(JSON.parse(row.value) as Task).archived).length >= 2000) throw new TodoError(409, 'todo_full', 'Your To-Do list is full. Archive another task before restoring this one.');
            const task: Task = { ...current, ...values, revision: current.revision + 1, updatedAt: new Date().toISOString() };
            records.put(key(id), JSON.stringify(task));
          }
          const boardRevision = Number(records.get('boardRevision') ?? '0') + 1;
          records.put('boardRevision', String(boardRevision));
          if (requestId) records.put(`receipt:${requestId}`, JSON.stringify({ fingerprint, taskId: id, boardRevision, deleted: request.method === 'DELETE', createdAt: Date.now() }));
          return reply({ ...(request.method === 'PATCH' ? { task: JSON.parse(records.get(key(id))!) as Task } : {}), boardRevision });
        });
      }
    }
    throw new TodoError(404, 'not_found', 'To-Do operation not found.');
  } catch (error) {
    if (error instanceof HTTPException) return reply({ error: { code: 'source_unavailable', message: error.message } }, error.status);
    if (error instanceof TodoError) return reply({ error: { code: error.code, message: error.message, ...(error.current === undefined ? {} : { current: error.current }) } }, error.status);
    if (error instanceof z.ZodError) return reply({ error: { code: 'invalid_request', message: 'The To-Do request is invalid.' } }, 400);
    console.error(JSON.stringify({ event: 'todo_failed', category: error instanceof Error ? error.name : 'Unknown' }));
    return reply({ error: { code: 'todo_unavailable', message: 'To-Do is temporarily unavailable.' } }, 500);
  }
}

export const todo = new Hono<AppBindings>();
todo.all('*', async c => {
  const principal = c.get('principal');
  await membership(c.env, principal);
  const workspace = await privateWorkspace(c.env, principal);
  const url = new URL(c.req.url);
  url.pathname = `/todo${url.pathname.replace(/^\/api\/todo/u, '')}`;
  const stub = c.env.WORKSPACES.getByName(workspace.id);
  let candidates: unknown = [];
  if (['POST', 'PATCH'].includes(c.req.method) && /^\/todo\/tasks(?:\/[0-9a-f-]+)?$/iu.test(url.pathname)) {
    const body: unknown = await readBody(c.req.raw.clone()).catch(() => null);
    if (typeof body === 'object' && body !== null && 'sources' in body) candidates = body.sources;
  }
  const sourcePath = /^\/todo\/tasks\/([0-9a-f-]+)\/sources\/(\d+)$/iu.exec(url.pathname);
  if (sourcePath?.[1] && sourcePath[2] && c.req.method === 'GET') {
    const response = await stub.todoRequest(new Request(`https://office.internal/todo/tasks/${sourcePath[1]}`));
    if (!response.ok) return response;
    const value: unknown = await response.json();
    const result = z.object({ task: z.object({ revision: z.number().int(), sources: z.array(todoSourceSchema) }) }).safeParse(value);
    const expected = todoSourceSchema.safeParse({ type: url.searchParams.get('type'), id: url.searchParams.get('id'), ...(url.searchParams.has('parentId') ? { parentId: url.searchParams.get('parentId') } : {}) });
    const reference = result.success ? result.data.task.sources[Number(sourcePath[2])] : undefined;
    if (result.success && expected.success && result.data.task.revision === Number(url.searchParams.get('revision')) && reference
      && reference.type === expected.data.type && reference.id === expected.data.id && reference.parentId === expected.data.parentId) candidates = [reference];
  }
  const verifiedSources: TodoSource[] = [];
  const parsed = z.array(todoSourceSchema).max(20).safeParse(candidates);
  if (parsed.success) for (const source of parsed.data) {
    if (source.type !== 'email' || !source.parentId?.startsWith('shared:')) continue;
    await validateSharedTodoEmail(c, source.parentId.slice('shared:'.length), source.id);
    verifiedSources.push(source);
  }
  return stub.todoRequest(new Request(url, c.req.raw), undefined, undefined, verifiedSources);
});
