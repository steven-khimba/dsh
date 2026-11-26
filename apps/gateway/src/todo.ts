import { Hono } from 'hono';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { membership, privateWorkspace } from './db.js';
import { nativeError, nativeOwnerResponse } from './native-errors.js';
import { boundedBody, hash } from './security.js';
import type { AppBindings } from './types.js';
import type { WorkspaceStore } from './workspace-store.js';
import type { TodoSource } from './todo-sources.js';
import { todoSourceSchema } from './todo-sources.js';
import { todoMessageSourceExists } from './todo-workspace-sources.js';
import { validateSharedTodoEmail } from './email.js';
import { pruneExpiredTodoReceipts, todoReceiptCount, todoReceiptReferencesOrInvalid, todoReceiptState, TODO_RECEIPT_RETENTION } from './todo-receipts.js';
import { todoTaskCapacityReached, visitTodoRecords } from './todo-records.js';
import { todoChecklist } from './todo-checklist.js';
import { nativeTodoSourceDetail } from './native-todo-source-detail.js';
import { nativeTodoAssistant } from './native-todo-assistant.js';
import { nativeTodoLaunch } from './native-todo-launch.js';

const identifier = z.string().min(1).max(512);
const status = z.enum(['todo', 'in_progress', 'waiting', 'done']);
const source = z.object({ type: z.enum(['property', 'person', 'email', 'calendar', 'file', 'message', 'marketing', 'enquiry', 'crm_task']), id: z.string().min(1).max(1024), parentId: identifier.optional() }).strict();
const fields = z.object({
  title: z.string().trim().min(1).max(200), notes: z.string().max(10000),
  dueDate: z.iso.date().nullable(), priority: z.enum(['low', 'normal', 'high']),
  status, checklist: todoChecklist, sources: z.array(source).max(20),
}).strict();
// Zod applies defaults even inside partial objects. Keep them exclusively on
// creates so an unrelated PATCH never clears omitted task fields.
const createFields = fields.extend({
  notes: fields.shape.notes.default(''), dueDate: fields.shape.dueDate.default(null),
  priority: fields.shape.priority.default('normal'), status: fields.shape.status.default('todo'),
  checklist: fields.shape.checklist.default([]), sources: fields.shape.sources.default([]),
});
const changeBase = fields.partial().extend({ expectedRevision: z.number().int().positive(), archived: z.boolean().optional() }).strict();
const changes = changeBase.refine(value => Object.keys(value).some(key => key !== 'expectedRevision'), 'At least one task field is required.');
type Task = z.infer<typeof createFields> & { id: string; conversations: string[]; archived: boolean; revision: number; createdAt: string; updatedAt: string; order: number };
class TodoError extends Error { constructor(readonly status: number, readonly code: string, message: string, readonly current?: unknown) { super(message); } }
const reply = (body: unknown, statusCode = 200) => Response.json(body, { status: statusCode, headers: { 'cache-control': 'private, no-store' } });
async function readBody(request: Request): Promise<unknown> {
  try { return JSON.parse(new TextDecoder().decode(await boundedBody(request, 128 * 1024))); }
  catch { throw new TodoError(400, 'invalid_request', 'The request body is invalid or too large.'); }
}
const key = (id: string) => `task:${id}`;
const workspaceDate = (instant: Date, timeZone: string): string => {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(instant);
  const year = parts.find(part => part.type === 'year')?.value;
  const month = parts.find(part => part.type === 'month')?.value;
  const day = parts.find(part => part.type === 'day')?.value;
  if (!year || !month || !day) throw new TodoError(500, 'date_unavailable', 'The workspace date could not be determined.');
  return `${year}-${month}-${day}`;
};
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
  if (todoReceiptCount(records, 'receipt:') >= 10000) throw new TodoError(409, 'receipt_limit', 'To-Do has reached its request history limit.');
}
function requireLiveReceipt(raw: string): void {
  const state = todoReceiptState(raw, TODO_RECEIPT_RETENTION);
  if (state === 'expired') throw new TodoError(409, 'request_expired', 'This request is too old to retry. Refresh and start a new action.');
  if (state !== 'live') throw new TodoError(409, 'request_receipt_invalid', 'This request cannot be retried. Refresh and review the task.');
}

function replayTodoCreation(records: TodoRecords, requestId: string, fingerprint: string): Response | undefined {
  const raw = records.get(`receipt:${requestId}`);
  if (!raw) return undefined;
  requireLiveReceipt(raw);
  const receipt = JSON.parse(raw) as { fingerprint: string; taskId: string };
  if (receipt.fingerprint !== fingerprint) throw new TodoError(409, 'request_conflict', 'This request ID was already used for different task details.');
  const task = records.get(key(receipt.taskId));
  if (!task) throw new TodoError(409, 'task_deleted', 'This task was deleted.');
  return reply({ task: JSON.parse(task) as Task, boardRevision: Number(records.get('boardRevision') ?? '0') });
}

// Ownership checks can await other services. Recheck local messages inside
// the write transaction so a concurrent session deletion cannot leave a link.
function requireTodoMessageSources(sources: readonly TodoSource[], store: WorkspaceStore): void {
  if (sources.some(source => source.type === 'message' && !todoMessageSourceExists(source, store))) {
    throw new TodoError(403, 'source_unavailable', 'The linked message is no longer available.');
  }
}

export async function handleTodoRequest(request: Request, store: WorkspaceStore, validateSources?: (sources: readonly TodoSource[]) => Promise<void>, now: Date = new Date()): Promise<Response> {
  try {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/(?:api\/)?todo/u, '');
    if (path === '/tasks/due-summary' && request.method === 'GET') {
      return store.todoTransaction(records => {
        const today = workspaceDate(now, records.get('preference:timeZone') ?? 'Europe/Dublin');
        const tasks = records.list('task:')
          .map(row => JSON.parse(row.value) as Task)
          .filter(task => !task.archived && task.status !== 'done' && task.dueDate !== null && task.dueDate <= today)
          .sort((left, right) => (left.dueDate ?? '').localeCompare(right.dueDate ?? '') || left.id.localeCompare(right.id));
        return reply({ tasks: tasks.slice(0, 3), today, boardRevision: Number(records.get('boardRevision') ?? '0') });
      });
    }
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
        pruneExpiredTodoReceipts(records, requestId ? `receipt:${requestId}` : undefined);
        if (requestId) {
          const saved = records.get(`receipt:${requestId}`);
          if (saved) {
            requireLiveReceipt(saved);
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
      const cursorValue = url.searchParams.get('cursor');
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
      // A cursor is valid only for the same result set and board revision. An
      // offset alone silently skips or duplicates records if a task changes
      // between pages. The digest binds all filters and the requested page size.
      const scope = await hash(JSON.stringify([archived, query, filterStatus, priority, dueThrough, dueBefore, dueOn, limit]));
      let cursor = 0;
      let expectedBoardRevision: number | undefined;
      if (cursorValue !== null) {
        // Older clients may still hold an offset-only cursor during rollout.
        // It cannot be used safely, so ask them to restart from the first page.
        if (/^\d+$/u.test(cursorValue)) throw new TodoError(409, 'pagination_stale', 'The task list changed. Refresh it before loading more.');
        const parsed = /^v1\.(\d{1,5})\.(\d+)\.([A-Za-z0-9_-]{43})$/u.exec(cursorValue);
        if (!parsed || parsed[3] !== scope) throw new TodoError(400, 'invalid_cursor', 'The To-Do page cursor is invalid.');
        cursor = Number(parsed[1]);
        expectedBoardRevision = Number(parsed[2]);
        if (cursor < 1 || cursor > 10000 || !Number.isSafeInteger(expectedBoardRevision)) throw new TodoError(400, 'invalid_cursor', 'The To-Do page cursor is invalid.');
      }
      return store.todoTransaction(records => {
        const boardRevision = Number(records.get('boardRevision') ?? '0');
        if (expectedBoardRevision !== undefined && boardRevision !== expectedBoardRevision) throw new TodoError(409, 'pagination_stale', 'The task list changed. Refresh it before loading more.');
        let tasks = records.list('task:').map(row => JSON.parse(row.value) as Task).filter(task => task.archived === archived);
        if (filterStatus) tasks = tasks.filter(task => task.status === filterStatus);
        if (priority) tasks = tasks.filter(task => task.priority === priority);
        if (dueThrough) tasks = tasks.filter(task => task.dueDate !== null && task.dueDate <= dueThrough && task.status !== 'done');
        if (dueBefore) tasks = tasks.filter(task => task.dueDate !== null && task.dueDate < dueBefore && task.status !== 'done');
        if (dueOn) tasks = tasks.filter(task => task.dueDate === dueOn && task.status !== 'done');
        if (query) tasks = tasks.filter(task => `${task.title} ${task.notes}`.toLocaleLowerCase().includes(query));
        tasks.sort(dueThrough ? (a, b) => (a.dueDate ?? '').localeCompare(b.dueDate ?? '') || a.id.localeCompare(b.id) : (a, b) => a.order - b.order || a.id.localeCompare(b.id));
        const total = tasks.length;
        return reply({ tasks: tasks.slice(cursor, cursor + limit), total, boardRevision, nextCursor: cursor + limit < total ? `v1.${cursor + limit}.${boardRevision}.${scope}` : null });
      });
    }
    if (path === '/tasks' && request.method === 'POST') {
      const input = createFields.parse(await readBody(request));
      const requestId = request.headers.get('idempotency-key');
      if (requestId !== null && !z.uuid().safeParse(requestId).success) throw new TodoError(400, 'invalid_request_id', 'The request ID is invalid.');
      const fingerprint = requestId ? await hash(JSON.stringify(input)) : undefined;
      if (input.sources.length) {
        // A committed task can outlive the source. Confirm the existing
        // receipt before asking an external owner to revalidate a new write.
        if (requestId && fingerprint) {
          const replay = store.todoTransaction(records => replayTodoCreation(records, requestId, fingerprint));
          if (replay) return replay;
        }
        if (!validateSources) throw new TodoError(503, 'source_validation_unavailable', 'Source linking is temporarily unavailable.');
        await validateSources(input.sources);
      }
      return store.todoTransaction(records => {
        pruneExpiredTodoReceipts(records, requestId ? `receipt:${requestId}` : undefined);
        if (requestId && fingerprint) {
          const replay = replayTodoCreation(records, requestId, fingerprint);
          if (replay) return replay;
          reserveReceipt(records);
        }
        requireTodoMessageSources(input.sources, store);
        if (todoTaskCapacityReached(records)) throw new TodoError(409, 'todo_full', 'Your To-Do list is full. Archive or delete tasks to make room.');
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
        const input = (request.method === 'DELETE' ? changeBase : changes).parse(body);
        if (input.sources?.length) {
          if (!validateSources) throw new TodoError(503, 'source_validation_unavailable', 'Source linking is temporarily unavailable.');
          await validateSources(input.sources);
        }
        const requestId = request.headers.get('idempotency-key');
        if (requestId !== null && !z.uuid().safeParse(requestId).success) throw new TodoError(400, 'invalid_request_id', 'The request ID is invalid.');
        const fingerprint = requestId ? await hash(`${request.method}:${id}:${JSON.stringify(input)}`) : undefined;
        return store.todoTransaction(records => {
          pruneExpiredTodoReceipts(records, requestId ? `receipt:${requestId}` : undefined);
          if (requestId) {
            const saved = records.get(`receipt:${requestId}`);
            if (saved) {
              requireLiveReceipt(saved);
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
            for (const prefix of ['proactive:receipt:', 'conversation-receipt:', 'conversation-unlink:']) {
              visitTodoRecords(records, prefix, row => {
                if (todoReceiptReferencesOrInvalid(row.value, 'taskId', id)) records.remove(row.key);
                return true;
              });
            }
          } else {
            const { expectedRevision: _expectedRevision, ...values } = input;
            if (values.sources) requireTodoMessageSources(values.sources, store);
            if (current.archived && values.archived === false && todoTaskCapacityReached(records)) throw new TodoError(409, 'todo_full', 'Your To-Do list is full. Archive another task before restoring this one.');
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

async function accountTodo(c: Context<AppBindings>, detail = false, creation: 'ordinary' | 'message' | undefined = undefined): Promise<Response> {
  const principal = c.get('principal');
  await membership(c.env, principal);
  const workspace = await privateWorkspace(c.env, principal);
  const url = new URL(c.req.url);
  url.pathname = url.pathname.replace(/^\/api(?:\/mobile\/v1)?\/todo(?=\/|$)/u, '/todo');
  if (detail) url.pathname = url.pathname.replace(/\/detail$/u, '');
  if (creation === 'message') url.pathname = '/todo/tasks';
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
  if (creation) {
    const workspaceIDs = url.searchParams.getAll('expectedWorkspaceId');
    if (creation === 'message' || workspaceIDs.length || parsed.data?.some(candidate => candidate.type === 'message')) {
      const [expected] = workspaceIDs;
      if (workspaceIDs.length !== 1 || !expected || !/^[a-f0-9]{32}$/u.test(expected)) {
        return reply({ error: { code: 'invalid_request', message: 'A valid private workspace ID is required.' } }, 400);
      }
      if (expected !== workspace.id) return reply({ error: { code: 'workspace_changed', message: 'Your private workspace changed.' } }, 409);
    }
    if (creation === 'message' && (!parsed.success || parsed.data.length !== 1 || parsed.data[0]?.type !== 'message')) {
      return reply({ error: { code: 'invalid_request', message: 'Choose one conversation message to capture.' } }, 400);
    }
  }
  if (parsed.success) for (const source of parsed.data) {
    if (source.type !== 'email' || !source.parentId?.startsWith('shared:')) continue;
    await validateSharedTodoEmail(c, source.parentId.slice('shared:'.length), source.id);
    verifiedSources.push(source);
  }
  return stub.todoRequest(new Request(url, c.req.raw), undefined, undefined, verifiedSources);
}

export const todo = new Hono<AppBindings>();
todo.all('*', c => accountTodo(c));

const nativeTodoRequest = async (c: Context<AppBindings>) => nativeOwnerResponse(await accountTodo(c));
const nativeTaskMutation = async (c: Context<AppBindings>, creation?: 'ordinary' | 'message') => {
  if (!z.uuid().safeParse(c.req.header('Idempotency-Key')).success) return nativeError(400, 'A valid idempotency key is required');
  return nativeOwnerResponse(await accountTodo(c, false, creation));
};

export const nativeTodo = new Hono<AppBindings>();
nativeTodo.get('/tasks', nativeTodoRequest);
nativeTodo.get('/tasks/due-summary', nativeTodoRequest);
nativeTodo.get('/tasks/:id', nativeTodoRequest);
nativeTodo.get('/tasks/:id/conversations', nativeTodoRequest);
nativeTodo.get('/tasks/:id/sources/:index', nativeTodoRequest);
nativeTodo.route('/', nativeTodoSourceDetail(c => accountTodo(c, true)));
nativeTodo.post('/tasks', c => nativeTaskMutation(c, 'ordinary'));
nativeTodo.post('/tasks/from-message', c => nativeTaskMutation(c, 'message'));
nativeTodo.post('/tasks/:id/move', c => nativeTaskMutation(c));
nativeTodo.on(['PATCH', 'DELETE'], '/tasks/:id', c => nativeTaskMutation(c));
nativeTodo.on(['GET', 'PATCH'], '/preferences', nativeTodoRequest);
nativeTodo.route('/assistant-changes', nativeTodoAssistant);
nativeTodo.route('/', nativeTodoLaunch);
