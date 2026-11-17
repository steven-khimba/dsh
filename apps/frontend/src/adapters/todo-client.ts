import { OfficeRequestError, type OfficeClient } from './office-client.js';
import { notifyTodoChanged } from './todo-invalidation.js';

export type TodoStatus = 'todo' | 'in_progress' | 'waiting' | 'done';
export type TodoPriority = 'low' | 'normal' | 'high';
export interface TodoChecklistItem { readonly id: string; readonly title: string; readonly done: boolean }
export interface TodoSource { readonly type: string; readonly id: string; readonly [key: string]: unknown }
export interface TodoTask {
  readonly id: string; readonly title: string; readonly notes: string; readonly dueDate: string | null;
  readonly priority: TodoPriority; readonly status: TodoStatus; readonly checklist: readonly TodoChecklistItem[];
  readonly sources: readonly TodoSource[]; readonly conversations: readonly string[]; readonly archived: boolean;
  readonly revision: number; readonly createdAt: string; readonly updatedAt: string;
}
export interface TodoChange { readonly receiptId: string; readonly taskId: string; readonly title: string; readonly createdAt: string; readonly undoable: boolean; readonly sessionId: string; readonly rootSessionId: string }
export interface TodoFields {
  readonly title?: string; readonly notes?: string; readonly dueDate?: string | null; readonly priority?: TodoPriority;
  readonly status?: TodoStatus; readonly checklist?: readonly TodoChecklistItem[]; readonly sources?: readonly TodoSource[]; readonly archived?: boolean;
}
export interface TodoList { readonly tasks: readonly TodoTask[]; readonly boardRevision: number; readonly nextCursor?: string | null }
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
export function isTodoTask(value: unknown): value is TodoTask {
  return object(value) && typeof value['id'] === 'string' && typeof value['title'] === 'string'
    && typeof value['notes'] === 'string' && (value['dueDate'] === null || typeof value['dueDate'] === 'string')
    && ['low', 'normal', 'high'].includes(String(value['priority'])) && ['todo', 'in_progress', 'waiting', 'done'].includes(String(value['status']))
    && Array.isArray(value['checklist']) && value['checklist'].every((item: unknown) => object(item) && typeof item['id'] === 'string' && typeof item['title'] === 'string' && typeof item['done'] === 'boolean')
    && Array.isArray(value['sources']) && Array.isArray(value['conversations']) && value['conversations'].every((id: unknown) => typeof id === 'string') && typeof value['archived'] === 'boolean'
    && typeof value['revision'] === 'number' && typeof value['createdAt'] === 'string' && typeof value['updatedAt'] === 'string';
}
export function createTodoClient(office: Pick<OfficeClient, 'request'>) {
  async function request(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
    const value = await office.request<unknown>(`/api/todo${path}`, init);
    if (!object(value)) throw new Error('To-Do returned an invalid response.');
    return value;
  }
  const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  // A retry of an uncertain mutation reuses the exact receipt key until the
  // server confirms it or returns a definitive client error.
  const pending = new Map<string, { readonly id: string; readonly startedAt: number; readonly expired?: boolean }>();
  const retryWindowMs = 30 * 24 * 60 * 60 * 1000;
  let pendingCreate: string | undefined;
  let creating = false;
  async function mutate(path: string, method: string, body: unknown, requestId?: string): Promise<Record<string, unknown>> {
    const fingerprint = `${method}:${path}:${JSON.stringify(body)}`;
    const isCreate = path === '/tasks' && method === 'POST';
    if (isCreate && (creating || pendingCreate !== undefined && pendingCreate !== fingerprint)) throw new OfficeRequestError('An earlier to-do may already have been saved. Review your to-dos before starting a new attempt.', 0, 'todo_uncertain');
    const previous = pending.get(fingerprint);
    if (previous && requestId && previous.id !== requestId) throw new OfficeRequestError('An earlier attempt for this change is still unconfirmed. Refresh and review your to-dos before making a new change.', 0, 'todo_uncertain');
    if (previous && (!requestId || previous.id === requestId)) {
      const age = Date.now() - previous.startedAt;
      // Once the server's receipt window has passed, retrying the same key
      // could create a second mutation after its old receipt was reclaimed.
      if (previous.expired || age < 0 || age >= retryWindowMs) throw new OfficeRequestError('This change could not be confirmed and its retry window has expired. Refresh and review your to-dos before making a new change.', 0, 'todo_retry_expired');
    }
    const id = requestId ?? previous?.id ?? crypto.randomUUID();
    if (!previous || previous.id !== id) pending.set(fingerprint, { id, startedAt: Date.now() });
    const init = json(method, body);
    init.headers = { 'content-type': 'application/json', 'idempotency-key': id };
    if (isCreate) init.signal = AbortSignal.timeout(30_000);
    if (isCreate) { creating = true; pendingCreate = fingerprint; }
    try {
      const value = await request(path, init);
      if (isCreate && !isTodoTask(value['task'])) throw new Error('To-Do returned an invalid task.');
      pending.delete(fingerprint);
      if (isCreate) pendingCreate = undefined;
      return value;
    } catch (error) {
      if (error instanceof OfficeRequestError && (error.code === 'request_expired' || error.code === 'request_receipt_invalid')) {
        const record = pending.get(fingerprint);
        if (record?.id === id) pending.set(fingerprint, { ...record, expired: true });
        throw new OfficeRequestError('This change could not be confirmed and its retry window has expired. Refresh and review your to-dos before making a new change.', error.status, 'todo_retry_expired');
      }
      // organisation_changed can be raised locally after the server committed
      // but before its response passed the identity fence. Keep that receipt.
      if (error instanceof OfficeRequestError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429
        && error.code !== 'organisation_changed' && error.code !== 'request_conflict') {
        pending.delete(fingerprint);
        if (isCreate) pendingCreate = undefined;
        throw error;
      }
      throw new OfficeRequestError('Could not confirm the change. Refresh to check its status, or retry the same action.', error instanceof OfficeRequestError ? error.status : 0, 'todo_uncertain');
    } finally { if (isCreate) creating = false; }
  }
  const taskResponse = (value: Record<string, unknown>) => {
    if (!isTodoTask(value['task'])) throw new Error('To-Do returned an invalid task.');
    return value['task'];
  };
  return {
    async get(id: string) { return taskResponse(await request(`/tasks/${encodeURIComponent(id)}`)); },
    async list(archived: boolean, cursor?: string, filters?: { query?: string; priority?: TodoPriority; status?: TodoStatus; dueOn?: string; dueBefore?: string }): Promise<TodoList> {
      const query = new URLSearchParams({ limit: '100', ...(archived ? { archived: 'true' } : {}), ...(cursor ? { cursor } : {}), ...(filters?.query ? { q: filters.query } : {}), ...(filters?.priority ? { priority: filters.priority } : {}), ...(filters?.status ? { status: filters.status } : {}), ...(filters?.dueOn ? { dueOn: filters.dueOn } : {}), ...(filters?.dueBefore ? { dueBefore: filters.dueBefore } : {}) });
      const result = await request(`/tasks?${query.toString()}`);
      if (!Array.isArray(result['tasks']) || !result['tasks'].every(isTodoTask) || typeof result['boardRevision'] !== 'number') throw new Error('To-Do returned an invalid list.');
      return { tasks: result['tasks'], boardRevision: result['boardRevision'], ...(typeof result['nextCursor'] === 'string' ? { nextCursor: result['nextCursor'] } : {}) };
    },
    async create(title: string, sources?: readonly TodoSource[], requestId?: string) {
      const task = taskResponse(await mutate('/tasks', 'POST', { title, ...(sources ? { sources } : {}) }, requestId)); notifyTodoChanged(); return task;
    },
    discardUncertainCreate(title: string, sources?: readonly TodoSource[], requestId?: string): boolean {
      const fingerprint = `POST:/tasks:${JSON.stringify({ title, ...(sources ? { sources } : {}) })}`;
      const previous = pending.get(fingerprint);
      // A remounted surface has no process-local entry; its durable receipt is
      // still authoritative and can be discarded by the recovery adapter.
      if (creating) return false;
      if (pendingCreate === undefined && previous === undefined) return true;
      if (pendingCreate !== fingerprint || !previous || requestId && previous.id !== requestId) return false;
      pending.delete(fingerprint); pendingCreate = undefined; return true;
    },
    async recent(cursor?: string): Promise<{ changes: readonly TodoChange[]; nextCursor?: string }> {
      const result = await request(`/proactive/recent${cursor ? `?${new URLSearchParams({ cursor }).toString()}` : ''}`);
      if (!Array.isArray(result['changes']) || !result['changes'].every((value: unknown) => object(value) && typeof value['receiptId'] === 'string' && typeof value['taskId'] === 'string' && typeof value['title'] === 'string' && typeof value['createdAt'] === 'string' && typeof value['undoable'] === 'boolean' && typeof value['sessionId'] === 'string' && typeof value['rootSessionId'] === 'string')) throw new Error('To-Do returned invalid recent changes.');
      if (result['nextCursor'] !== undefined && result['nextCursor'] !== null && typeof result['nextCursor'] !== 'string') throw new Error('To-Do returned an invalid history cursor.');
      return { changes: result['changes'] as TodoChange[], ...(typeof result['nextCursor'] === 'string' ? { nextCursor: result['nextCursor'] } : {}) };
    },
    async undo(receiptId: string) {
      await request(`/proactive/${encodeURIComponent(receiptId)}/undo`, json('POST', {})); notifyTodoChanged();
    },
    async source(task: TodoTask, index: number): Promise<TodoSource> {
      const source = task.sources[index];
      if (!source || typeof source.type !== 'string' || typeof source.id !== 'string' || source['parentId'] !== undefined && typeof source['parentId'] !== 'string') throw new Error('This linked item is unavailable.');
      const query = new URLSearchParams({ revision: String(task.revision), type: source.type, id: source.id, ...(typeof source['parentId'] === 'string' ? { parentId: source['parentId'] } : {}) });
      const result = await request(`/tasks/${encodeURIComponent(task.id)}/sources/${String(index)}?${query.toString()}`);
      const value = result['source'];
      if (!object(value) || value['type'] !== source.type || value['id'] !== source.id || value['parentId'] !== source['parentId']) throw new Error('This linked item is unavailable.');
      return value as TodoSource;
    },
    async preferences(): Promise<{ proactive: boolean; view: 'board' | 'list'; timeZone: string }> {
      const result = await request('/preferences');
      if (typeof result['proactive'] !== 'boolean' || (result['view'] !== 'board' && result['view'] !== 'list') || typeof result['timeZone'] !== 'string') throw new Error('To-Do returned invalid preferences.');
      return { proactive: result['proactive'], view: result['view'], timeZone: result['timeZone'] };
    },
    async setPreferences(fields: { proactive?: boolean; view?: 'board' | 'list'; timeZone?: string }): Promise<{ proactive: boolean; view: 'board' | 'list'; timeZone: string }> {
      const result = await request('/preferences', json('PATCH', fields));
      if (typeof result['proactive'] !== 'boolean' || (result['view'] !== 'board' && result['view'] !== 'list') || typeof result['timeZone'] !== 'string') throw new Error('To-Do returned invalid preferences.');
      notifyTodoChanged();
      return { proactive: result['proactive'], view: result['view'], timeZone: result['timeZone'] };
    },
    async move(task: TodoTask, boardRevision: number, status: TodoStatus, beforeId: string | null) {
      const result = await mutate(`/tasks/${encodeURIComponent(task.id)}/move`, 'POST', { expectedRevision: task.revision, expectedBoardRevision: boardRevision, status, beforeId });
      if (typeof result['boardRevision'] !== 'number') throw new Error('To-Do returned an invalid board revision.');
      const moved = taskResponse(result); notifyTodoChanged(); return { task: moved, boardRevision: result['boardRevision'] };
    },
    async update(task: TodoTask, fields: TodoFields) { const result = taskResponse(await mutate(`/tasks/${encodeURIComponent(task.id)}`, 'PATCH', { expectedRevision: task.revision, ...fields })); notifyTodoChanged(); return result; },
    async complete(id: string, revision: number) { await mutate(`/tasks/${encodeURIComponent(id)}`, 'PATCH', { expectedRevision: revision, status: 'done' }); notifyTodoChanged(); },
    async remove(task: TodoTask) { await mutate(`/tasks/${encodeURIComponent(task.id)}`, 'DELETE', { expectedRevision: task.revision }); notifyTodoChanged(); },
  };
}
export type TodoClient = ReturnType<typeof createTodoClient>;

/** Download through the existing authenticated private-file endpoint. */
export function downloadTodoFile(id: string): void {
  const link = document.createElement('a');
  link.href = `/api/files/${encodeURIComponent(id)}`;
  link.download = '';
  link.click();
}
