import type { OfficeClient } from './office-client.js';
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
  const taskResponse = (value: Record<string, unknown>) => {
    if (!isTodoTask(value['task'])) throw new Error('To-Do returned an invalid task.');
    return value['task'];
  };
  return {
    async list(archived: boolean, cursor?: string, filters?: { query?: string; priority?: 'high'; dueOn?: string; dueBefore?: string }): Promise<TodoList> {
      const query = new URLSearchParams({ limit: '100', ...(archived ? { archived: 'true' } : {}), ...(cursor ? { cursor } : {}), ...(filters?.query ? { q: filters.query } : {}), ...(filters?.priority ? { priority: filters.priority } : {}), ...(filters?.dueOn ? { dueOn: filters.dueOn } : {}), ...(filters?.dueBefore ? { dueBefore: filters.dueBefore } : {}) });
      const result = await request(`/tasks?${query.toString()}`);
      if (!Array.isArray(result['tasks']) || !result['tasks'].every(isTodoTask) || typeof result['boardRevision'] !== 'number') throw new Error('To-Do returned an invalid list.');
      return { tasks: result['tasks'], boardRevision: result['boardRevision'], ...(typeof result['nextCursor'] === 'string' ? { nextCursor: result['nextCursor'] } : {}) };
    },
    async create(title: string, sources?: readonly TodoSource[], requestId?: string) {
      const init = json('POST', { title, ...(sources ? { sources } : {}) });
      if (requestId) init.headers = { 'content-type': 'application/json', 'idempotency-key': requestId };
      const task = taskResponse(await request('/tasks', init)); notifyTodoChanged(); return task;
    },
    async recent(): Promise<readonly TodoChange[]> {
      const result = await request('/proactive/recent');
      if (!Array.isArray(result['changes']) || !result['changes'].every((value: unknown) => object(value) && typeof value['receiptId'] === 'string' && typeof value['taskId'] === 'string' && typeof value['title'] === 'string' && typeof value['createdAt'] === 'string' && typeof value['undoable'] === 'boolean' && typeof value['sessionId'] === 'string' && typeof value['rootSessionId'] === 'string')) throw new Error('To-Do returned invalid recent changes.');
      return result['changes'] as TodoChange[];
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
      if (!object(value) || typeof value['type'] !== 'string' || typeof value['id'] !== 'string') throw new Error('This linked item is unavailable.');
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
      const result = await request(`/tasks/${encodeURIComponent(task.id)}/move`, json('POST', { expectedRevision: task.revision, expectedBoardRevision: boardRevision, status, beforeId }));
      if (typeof result['boardRevision'] !== 'number') throw new Error('To-Do returned an invalid board revision.');
      const moved = taskResponse(result); notifyTodoChanged(); return { task: moved, boardRevision: result['boardRevision'] };
    },
    async update(task: TodoTask, fields: TodoFields) { const result = taskResponse(await request(`/tasks/${encodeURIComponent(task.id)}`, json('PATCH', { expectedRevision: task.revision, ...fields }))); notifyTodoChanged(); return result; },
    async remove(task: TodoTask) { await request(`/tasks/${encodeURIComponent(task.id)}`, json('DELETE', { expectedRevision: task.revision })); notifyTodoChanged(); },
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
