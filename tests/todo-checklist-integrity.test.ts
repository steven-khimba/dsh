import { describe, expect, it } from 'vitest';
import { WorkspaceStore } from '../apps/gateway/src/workspace-store.js';
import { handleTodoRequest } from '../apps/gateway/src/todo.js';
import { handleTodoProactiveRequest } from '../apps/gateway/src/todo-proactive.js';
import { todoTools } from '../packages/hosted-office/src/todo-tools.js';
import { database } from './helpers.js';

const duplicate = [
  { id: 'same', title: 'Call', done: false },
  { id: 'same', title: 'Email', done: false },
];
const valid = [duplicate[0]!, { ...duplicate[1]!, id: 'different' }];
const actor = { sessionId: 'child', rootSessionId: 'root', callId: 'call', rootCallId: 'call', turnStartSeq: 1 };
const exec = { agent: { id: 'child' }, signal: new AbortController().signal } as any;

function request(path: string, method: string, body: unknown, requestId?: string): Request {
  return new Request(`http://office.internal/todo${path}`, {
    method, headers: { 'content-type': 'application/json', ...(requestId ? { 'idempotency-key': requestId } : {}) },
    body: JSON.stringify(body),
  });
}

describe('To-Do checklist identity', () => {
  it('keeps every omitted field and rejects empty edits without consuming a retry ID', async () => {
    const store = new WorkspaceStore(database().storage as never);
    const original = { title: 'Follow up', notes: 'Keep these notes', dueDate: '2026-12-01', priority: 'high', status: 'waiting', checklist: valid, sources: [{ type: 'property', id: 'property-1' }] };
    const response = await handleTodoRequest(request('/tasks', 'POST', original), store, async () => {});
    expect(response.status).toBe(201);
    const created = await response.json() as { task: { id: string }; boardRevision: number };
    const requestId = crypto.randomUUID();
    expect((await handleTodoRequest(request(`/tasks/${created.task.id}`, 'PATCH', { expectedRevision: 1 }, requestId), store)).status).toBe(400);
    const unchanged = await (await handleTodoRequest(new Request(`http://office.internal/todo/tasks/${created.task.id}`), store)).json() as { task: { revision: number }; boardRevision: number };
    expect(unchanged.task).toMatchObject({ ...original, revision: 1 });
    expect(unchanged.boardRevision).toBe(created.boardRevision);
    const edit = await handleTodoRequest(request(`/tasks/${created.task.id}`, 'PATCH', { expectedRevision: 1, title: 'Renamed' }, requestId), store);
    expect(edit.status).toBe(200);
    const updated = await edit.json() as { task: unknown };
    expect(updated.task).toMatchObject({ ...original, title: 'Renamed', revision: 2 });
    const moveStatus = await handleTodoRequest(request(`/tasks/${created.task.id}`, 'PATCH', { expectedRevision: 2, status: 'done' }), store);
    expect((await moveStatus.json() as { task: unknown }).task).toMatchObject({ ...original, title: 'Renamed', status: 'done', revision: 3 });
  });

  it('rejects duplicate IDs on create and edit without changing task, board or retry receipt', async () => {
    const store = new WorkspaceStore(database().storage as never);
    const requestId = crypto.randomUUID();
    expect((await handleTodoRequest(request('/tasks', 'POST', { title: 'Follow up', checklist: duplicate }, requestId), store)).status).toBe(400);
    const empty = await (await handleTodoRequest(new Request('http://office.internal/todo/tasks'), store)).json() as { tasks: unknown[]; boardRevision: number };
    expect(empty).toEqual(expect.objectContaining({ tasks: [], boardRevision: 0 }));
    const createdResponse = await handleTodoRequest(request('/tasks', 'POST', { title: 'Follow up', checklist: valid }, requestId), store);
    expect(createdResponse.status).toBe(201);
    const created = await createdResponse.json() as { task: { id: string; revision: number }; boardRevision: number };
    const editId = crypto.randomUUID();
    expect((await handleTodoRequest(request(`/tasks/${created.task.id}`, 'PATCH', { expectedRevision: 1, checklist: duplicate }, editId), store)).status).toBe(400);
    const current = await (await handleTodoRequest(new Request(`http://office.internal/todo/tasks/${created.task.id}`), store)).json() as { task: { revision: number; checklist: unknown[] }; boardRevision: number };
    expect(current.task.revision).toBe(1);
    expect(current.task.checklist).toEqual(valid);
    expect(current.boardRevision).toBe(created.boardRevision);
    expect((await handleTodoRequest(request(`/tasks/${created.task.id}`, 'PATCH', { expectedRevision: 1, checklist: valid }, editId), store)).status).toBe(200);
  });

  it('rejects both explicit agent checklist replacement and proactive updates at the shared owner', async () => {
    const store = new WorkspaceStore(database().storage as never);
    const created = await (await handleTodoRequest(request('/tasks', 'POST', { title: 'Follow up', checklist: valid }), store)).json() as { task: { id: string }; boardRevision: number };
    const requestOwner = async (path: string, options: any) => {
      const req = new Request(`http://office.internal${path}`, { method: options.method, headers: options.requestId ? { 'idempotency-key': options.requestId } : {}, body: JSON.stringify(options.body) });
      const response = path === '/todo/proactive' ? await handleTodoProactiveRequest(req, store, actor) : await handleTodoRequest(req, store);
      return { status: response.status, body: await response.json() };
    };
    const tools = todoTools(requestOwner as any, async () => ({ callId: 'call', rootCallId: 'call', turnStartSeq: 1 }));
    const checklist = tools.find(tool => tool.name === 'todo_checklist') as any;
    const proactive = tools.find(tool => tool.name === 'todo_proactive_update') as any;
    const update = tools.find(tool => tool.name === 'todo_update') as any;
    const changeId = crypto.randomUUID();
    expect((await update.execute({ task_id: created.task.id, expected_revision: 1, request_id: crypto.randomUUID() }, exec)).status).toBe(400);
    expect((await checklist.execute({ task_id: created.task.id, expected_revision: 1, request_id: crypto.randomUUID(), items: duplicate }, exec)).status).toBe(400);
    expect((await proactive.execute({ task_id: created.task.id, expected_revision: 1, request_id: changeId, checklist: duplicate }, exec)).status).toBe(400);
    const current = await (await handleTodoRequest(new Request(`http://office.internal/todo/tasks/${created.task.id}`), store)).json() as { task: { revision: number; checklist: unknown[] }; boardRevision: number };
    expect(current.task).toMatchObject({ revision: 1, checklist: valid });
    expect(current.boardRevision).toBe(created.boardRevision);
    expect((await proactive.execute({ task_id: created.task.id, expected_revision: 1, request_id: changeId, checklist: valid }, exec)).status).toBe(200);
  });

  it('allows unrelated edits and explicit repair of legacy duplicate IDs without rewriting data on read', async () => {
    const store = new WorkspaceStore(database().storage as never);
    const created = await (await handleTodoRequest(request('/tasks', 'POST', { title: 'Legacy' }), store)).json() as { task: { id: string } };
    const key = `task:${created.task.id}`;
    store.todoTransaction(records => {
      const task = JSON.parse(records.get(key)!) as Record<string, unknown>;
      records.put(key, JSON.stringify({ ...task, checklist: duplicate }));
    });
    expect((await handleTodoRequest(request(`/tasks/${created.task.id}`, 'PATCH', { expectedRevision: 1, title: 'Legacy renamed' }), store)).status).toBe(200);
    const legacy = await (await handleTodoRequest(new Request(`http://office.internal/todo/tasks/${created.task.id}`), store)).json() as { task: { revision: number; checklist: unknown[] } };
    expect(legacy.task.checklist).toEqual(duplicate);
    expect((await handleTodoRequest(request(`/tasks/${created.task.id}`, 'PATCH', { expectedRevision: 2, checklist: valid }), store)).status).toBe(200);
  });
});
