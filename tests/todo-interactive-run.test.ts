import { describe, expect, it, vi } from 'vitest';
import { createWorkspaceFixture } from './workspace-fixture.js';

describe('proactive To-Do run origin', () => {
  it('admits interactive runs and fails closed for scheduled and unknown origins', async () => {
    const { workspace } = await createWorkspaceFixture();
    const call = (path: string, body: unknown, session = false) => workspace.runtimeRequest(new Request(`http://office.internal${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(session ? { 'x-office-session-id': 'todo-run', 'x-office-todo-call-id': 'call-1', 'x-office-todo-root-call-id': 'call-1', 'x-office-todo-turn-start': '0' } : {}) },
      body: JSON.stringify(body),
    }), 'current');
    expect((await call('/sessions', { header: { id: 'todo-run', createdAt: 1000 } })).status).toBe(200);
    await call('/sessions/todo-run/append', [{ seq: 0, type: 'turn/start', data: { turn: 1 } }, { seq: 1, type: 'tool/call', data: { turn: 1, step: 1, callId: 'call-1', name: 'todo_capture', arguments: '{}' } }]);
    const change = () => call('/todo/proactive', { operation: 'create', requestId: crypto.randomUUID(), title: 'Call vendor' }, true);
    await call('/run/start', { sessionId: 'todo-run', scheduled: false });
    expect((await change()).status).toBe(201);
    await call('/run/start', { sessionId: 'todo-run', scheduled: true });
    expect((await change()).status).toBe(403);
    await call('/run/start', { sessionId: 'todo-run', scheduled: false });
    expect((await change()).status).toBe(403);
    await call('/run/end', { sessionId: 'todo-run' });
    await call('/run/start', { sessionId: 'todo-run' });
    expect((await change()).status).toBe(403);
  });
  it('attests live direct and nested calls, and rejects forged or settled calls', async () => {
    const { workspace } = await createWorkspaceFixture();
    const call = (path: string, body: unknown, headers: Record<string, string> = {}) => workspace.runtimeRequest(new Request(`http://office.internal${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    }), 'current');
    await call('/sessions', { header: { id: 'todo-run', createdAt: 1000 } });
    await call('/sessions/todo-run/append', [
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'tool/call', data: { turn: 1, step: 1, callId: 'direct', name: 'todo_capture', arguments: '{}' } },
      { seq: 2, type: 'tool/call', data: { turn: 1, step: 1, callId: 'outer', name: 'run_code', arguments: '{}' } },
    ]);
    await call('/run/start', { sessionId: 'todo-run', scheduled: false });
    const create = (callId: string, rootCallId: string, start = '0') => call('/todo/proactive', { operation: 'create', requestId: crypto.randomUUID(), title: 'Follow up' }, {
      'x-office-session-id': 'todo-run', 'x-office-todo-call-id': callId, 'x-office-todo-root-call-id': rootCallId, 'x-office-todo-turn-start': start,
    });
    expect((await create('direct', 'direct')).status).toBe(201);
    expect((await create('inner', 'outer')).status).toBe(201);
    expect((await create('forged', 'forged')).status).toBe(403);
    expect((await create('direct', 'direct', '1')).status).toBe(403);
    expect((await call('/todo/proactive', { operation: 'create', requestId: crypto.randomUUID(), title: 'Missing' }, { 'x-office-session-id': 'todo-run' })).status).toBe(403);
    await call('/sessions/todo-run/append', [{ seq: 3, type: 'tool/result', data: { turn: 1, step: 1, message: { source: { callId: 'direct' } } } }]);
    expect((await create('direct', 'direct')).status).toBe(403);
    await call('/sessions/todo-run/append', [{ seq: 4, type: 'turn/end', data: { turn: 1 } }]);
    expect((await create('inner', 'outer')).status).toBe(403);
    await call('/sessions/todo-run/append', [
      { seq: 5, type: 'turn/start', data: { turn: 2 } },
      { seq: 6, type: 'tool/call', data: { turn: 2, step: 1, callId: 'next', name: 'todo_capture', arguments: '{}' } },
    ]);
    expect((await create('next', 'next', '5')).status).toBe(201);
  });
  it('fences a delayed runtime write when the run ends before its transaction', async () => {
    const { workspace } = await createWorkspaceFixture();
    const call = (path: string, body: unknown, headers: Record<string, string> = {}) => workspace.runtimeRequest(new Request(`http://office.internal${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    }), 'current');
    await call('/sessions', { header: { id: 'todo-run', createdAt: 1000 } });
    await call('/sessions/todo-run/append', [
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'tool/call', data: { turn: 1, step: 1, callId: 'direct', name: 'todo_capture', arguments: '{}' } },
    ]);
    await call('/run/start', { sessionId: 'todo-run', scheduled: false });
    let release!: () => void;
    let entered!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const original = workspace.todoRequest.bind(workspace);
    vi.spyOn(workspace, 'todoRequest').mockImplementationOnce(async (...args) => { entered(); await wait; return original(...args); });
    const pending = call('/todo/proactive', { operation: 'create', requestId: crypto.randomUUID(), title: 'Must not be saved' }, {
      'x-office-session-id': 'todo-run', 'x-office-todo-call-id': 'direct', 'x-office-todo-root-call-id': 'direct', 'x-office-todo-turn-start': '0',
    });
    await ready;
    await call('/run/end', { sessionId: 'todo-run' });
    release();
    expect((await pending).status).toBeGreaterThanOrEqual(400);
    const list = await workspace.todoRequest(new Request('http://office.internal/todo/tasks'));
    expect((await list.json() as { tasks: unknown[] }).tasks).toHaveLength(0);
  });
});
