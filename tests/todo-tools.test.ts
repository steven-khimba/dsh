import { describe, expect, it, vi } from 'vitest';
import { todoTools } from '../packages/hosted-office/src/todo-tools.js';
import { handleTodoRequest } from '../apps/gateway/src/todo.js';
import { handleTodoProactiveRequest } from '../apps/gateway/src/todo-proactive.js';
import { WorkspaceStore } from '../apps/gateway/src/workspace-store.js';
import { database } from './helpers.js';

const byName = (name: string, request: any) => {
  const tool = todoTools(request).find(candidate => candidate.name === name);
  if (!tool) throw new Error(`Missing ${name}`);
  return tool as any;
};
const execution = { agent: { id: 'child-session' }, signal: new AbortController().signal } as any;

describe('personal To-Do agent tools', () => {
  it('preserves combined filters when following a paginated result', async () => {
    const request = vi.fn().mockResolvedValueOnce({ tasks: [], nextCursor: '100' }).mockResolvedValueOnce({ tasks: [], nextCursor: null });
    const list = byName('todo_list', request);
    const filters = { archived: true, query: 'a & b', status: 'waiting', priority: 'high', due_on: '2026-11-17', due_before: '2026-11-18', due_through: '2026-11-17' };
    const first = await list.execute(filters, execution);
    await list.execute({ ...filters, cursor: first.nextCursor }, execution);
    const firstUrl = new URL(request.mock.calls[0]![0], 'http://office.internal');
    const secondUrl = new URL(request.mock.calls[1]![0], 'http://office.internal');
    expect(Object.fromEntries(firstUrl.searchParams)).toEqual({ limit: '100', archived: 'true', q: 'a & b', status: 'waiting', priority: 'high', dueOn: '2026-11-17', dueBefore: '2026-11-18', dueThrough: '2026-11-17' });
    expect(Object.fromEntries(secondUrl.searchParams)).toEqual({ ...Object.fromEntries(firstUrl.searchParams), cursor: '100' });
    expect(request.mock.calls[1]![1]).toMatchObject({ sessionId: 'child-session' });
  });

  it('filters actual owner records and exposes the saved workspace timezone', async () => {
    const store = new WorkspaceStore(database().storage as never);
    const create = async (title: string, status: string, priority: string, dueDate: string) => {
      const response = await handleTodoRequest(new Request('http://office.internal/todo/tasks', { method: 'POST', body: JSON.stringify({ title, status, priority, dueDate }) }), store);
      expect(response.status).toBe(201);
    };
    await create('High waiting', 'waiting', 'high', '2026-11-16');
    await create('Normal waiting', 'waiting', 'normal', '2026-11-16');
    await create('High today', 'waiting', 'high', '2026-11-17');
    await create('High done', 'done', 'high', '2026-11-16');
    await create('Low waiting', 'waiting', 'low', '2026-11-16');
    const request = async (path: string) => {
      const req = new Request(`http://office.internal${path}`);
      const response = path.startsWith('/todo/preferences') ? await handleTodoProactiveRequest(req, store) : await handleTodoRequest(req, store);
      if (!response.ok) throw new Error(`Owner rejected request (${response.status})`);
      return response.json();
    };
    const list = byName('todo_list', request);
    for (const priority of ['low', 'normal', 'high']) {
      const result = await list.execute({ status: 'waiting', priority, due_before: '2026-11-17' }, execution);
      expect(result.tasks.map((task: { title: string }) => task.title)).toEqual([`${priority === 'low' ? 'Low' : priority === 'normal' ? 'Normal' : 'High'} waiting`]);
    }
    const today = await list.execute({ status: 'waiting', priority: 'high', due_on: '2026-11-17' }, execution);
    expect(today.tasks.map((task: { title: string }) => task.title)).toEqual(['High today']);
    const through = await list.execute({ status: 'done', due_through: '2026-11-17' }, execution);
    expect(through.tasks).toEqual([]);
    const preferences = await byName('todo_preferences', request).execute({}, execution);
    expect(preferences.timeZone).toBe('Europe/Dublin');
  });

  it('paginates the matching owner records without admitting other priorities', async () => {
    const store = new WorkspaceStore(database().storage as never);
    for (let index = 0; index < 102; index += 1) {
      const response = await handleTodoRequest(new Request('http://office.internal/todo/tasks', { method: 'POST', body: JSON.stringify({ title: `Follow up ${index}`, status: 'waiting', priority: 'high', dueDate: '2026-11-16' }) }), store);
      expect(response.status).toBe(201);
    }
    await handleTodoRequest(new Request('http://office.internal/todo/tasks', { method: 'POST', body: JSON.stringify({ title: 'Different priority', status: 'waiting', priority: 'low', dueDate: '2026-11-16' }) }), store);
    const request = async (path: string) => (await handleTodoRequest(new Request(`http://office.internal${path}`), store)).json();
    const list = byName('todo_list', request);
    const filters = { status: 'waiting', priority: 'high', due_before: '2026-11-17' };
    const first = await list.execute(filters, execution);
    const second = await list.execute({ ...filters, cursor: first.nextCursor }, execution);
    expect(first.tasks).toHaveLength(100);
    expect(second.tasks).toHaveLength(2);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.tasks, ...second.tasks].map((task: { id: string }) => task.id)).size).toBe(102);
    expect([...first.tasks, ...second.tasks].every((task: { priority: string }) => task.priority === 'high')).toBe(true);
  });
  it('passes the trusted agent identity and the revision to the shared owner', async () => {
    const request = vi.fn().mockResolvedValue({ item: { id: 'item-1', revision: 3 } });
    await byName('todo_update', request).execute({ task_id: 'item-1', expected_revision: 2, request_id: 'operation-id', status: 'done' }, execution);
    expect(request).toHaveBeenCalledWith('/todo/tasks/item-1', expect.objectContaining({ method: 'PATCH', sessionId: 'child-session', requestId: 'operation-id', body: { expectedRevision: 2, status: 'done' } }));
  });
  it('rejects calls with no live agent identity', async () => {
    const request = vi.fn();
    await expect(byName('todo_list', request).execute({}, { signal: execution.signal })).rejects.toThrow('live private conversation');
    expect(request).not.toHaveBeenCalled();
  });
  it('passes a stable create request ID to the transport', async () => {
    const request = vi.fn().mockResolvedValue({ task: { id: 'task-1' } });
    await byName('todo_create', request).execute({ title: 'Call seller', request_id: 'operation-id' }, execution);
    expect(request).toHaveBeenCalledWith('/todo/tasks', expect.objectContaining({ requestId: 'operation-id', sessionId: 'child-session', body: { title: 'Call seller' } }));
  });
  it('links the server-derived current conversation without a model-provided session ID', async () => {
    const request = vi.fn().mockResolvedValue({ task: { id: 'task-1' } });
    await byName('todo_link_conversation', request).execute({ task_id: 'task-1', expected_revision: 2, request_id: 'operation-id' }, execution);
    expect(request).toHaveBeenCalledWith('/todo/tasks/task-1/current-conversation', expect.objectContaining({ sessionId: 'child-session', body: { requestId: 'operation-id', expectedRevision: 2 } }));
  });
  it('offers a prepare action only for an accessible unarchived task, without creating a session', async () => {
    const request = vi.fn().mockResolvedValue({ task: { id: 'task-1', archived: false } });
    const tool = byName('todo_prepare_conversation', request);
    expect(await tool.execute({ task_id: 'task-1' }, execution)).toEqual({ taskId: 'task-1', action: 'prepare_conversation' });
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith('/todo/tasks/task-1', expect.objectContaining({ sessionId: 'child-session' }));
    request.mockResolvedValue({ task: { id: 'task-1', archived: true } });
    await expect(tool.execute({ task_id: 'task-1' }, execution)).rejects.toThrow('unavailable or archived');
  });
  it('attaches tool execution provenance outside model-controlled arguments', async () => {
    const request = vi.fn().mockResolvedValue({ receiptId: 'receipt' });
    const tool = todoTools(request, async () => ({ callId: 'actual-call', rootCallId: 'actual-root', turnStartSeq: 42 })).find(candidate => candidate.name === 'todo_capture') as any;
    await tool.execute({ title: 'Call seller', request_id: 'operation-id' }, execution);
    expect(request).toHaveBeenCalledWith('/todo/proactive', expect.objectContaining({ sessionId: 'child-session', provenance: { callId: 'actual-call', rootCallId: 'actual-root', turnStartSeq: 42 } }));
  });
});
