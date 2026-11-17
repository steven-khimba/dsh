import { describe, expect, it } from 'vitest';
import { WorkspaceStore } from '../apps/gateway/src/workspace-store.js';
import { guardedTodoStore, handleTodoRequest } from '../apps/gateway/src/todo.js';
import { database } from './helpers.js';

function api(store: WorkspaceStore, path: string, method = 'GET', body?: unknown, requestId?: string) {
  return handleTodoRequest(new Request(`http://office.internal/todo${path}`, {
    method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(requestId ? { 'idempotency-key': requestId } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), store);
}

describe('private to-do storage', () => {
  it('rejects source substitution before and during owner validation', async () => {
    const store = new WorkspaceStore(database().storage as never);
    const make = new Request('http://office.internal/todo/tasks', { method: 'POST', body: JSON.stringify({ title: 'Follow up', sources: [{ type: 'property', id: 'one' }] }) });
    const created = await (await handleTodoRequest(make, store, async () => {})).json() as { task: { id: string } };
    const path = `/tasks/${created.task.id}/sources/0?revision=1&type=property&id=one`;
    const validate = async () => {
      const edit = new Request(`http://office.internal/todo/tasks/${created.task.id}`, { method: 'PATCH', body: JSON.stringify({ expectedRevision: 1, sources: [{ type: 'property', id: 'two' }] }) });
      expect((await handleTodoRequest(edit, store, async () => {})).status).toBe(200);
    };
    expect((await handleTodoRequest(new Request(`http://office.internal/todo${path}`), store, validate)).status).toBe(409);
    expect((await handleTodoRequest(new Request(`http://office.internal/todo${path}`), store, async () => {})).status).toBe(409);
    const valid = `/tasks/${created.task.id}/sources/0?revision=2&type=property&id=two`;
    expect((await handleTodoRequest(new Request(`http://office.internal/todo${valid}`), store, async () => {})).status).toBe(200);
  });
  it('persists and deduplicates creates while rejecting conflicting retries', async () => {
    const db = database();
    const store = new WorkspaceStore(db.storage as never);
    const requestId = crypto.randomUUID();
    const first = await api(store, '/tasks', 'POST', { title: 'Call vendor' }, requestId);
    expect(first.status).toBe(201);
    const created = await first.json() as { task: { id: string } };
    const retry = await api(new WorkspaceStore(db.storage as never), '/tasks', 'POST', { title: 'Call vendor' }, requestId);
    expect((await retry.json() as { task: { id: string } }).task.id).toBe(created.task.id);
    expect((await api(store, '/tasks', 'POST', { title: 'Different' }, requestId)).status).toBe(409);
    expect((await api(new WorkspaceStore(database().storage as never), `/tasks/${created.task.id}`)).status).toBe(404);
  });

  it('protects task and board revisions and returns due work before pagination', async () => {
    const store = new WorkspaceStore(database().storage as never);
    const first = await (await api(store, '/tasks', 'POST', { title: 'Later', dueDate: '2026-12-10' })).json() as { task: { id: string; revision: number } };
    const second = await (await api(store, '/tasks', 'POST', { title: 'Soon', dueDate: '2026-11-18' })).json() as { task: { id: string; revision: number }; boardRevision: number };
    const today = await (await api(store, '/tasks?dueThrough=2026-11-20&limit=1')).json() as { tasks: { id: string }[]; total: number };
    expect(today.total).toBe(1);
    expect(today.tasks[0]?.id).toBe(second.task.id);
    expect((await api(store, `/tasks/${first.task.id}`, 'PATCH', { expectedRevision: 2, title: 'Stale' })).status).toBe(409);
    const move = await api(store, `/tasks/${first.task.id}/move`, 'POST', { expectedRevision: 1, expectedBoardRevision: second.boardRevision, status: 'waiting', beforeId: null });
    expect(move.status).toBe(200);
    expect((await api(store, `/tasks/${second.task.id}/move`, 'POST', { expectedRevision: 1, expectedBoardRevision: second.boardRevision, status: 'waiting', beforeId: null })).status).toBe(409);
  });

  it('rejects source references when no owner validator is available', async () => {
    const store = new WorkspaceStore(database().storage as never);
    expect((await api(store, '/tasks', 'POST', { title: 'Follow up', sources: [{ type: 'property', id: 'property-1' }] })).status).toBe(503);
  });

  it('retries updates safely and rejects a reused key with different contents', async () => {
    const store = new WorkspaceStore(database().storage as never);
    const created = await (await api(store, '/tasks', 'POST', { title: 'First' })).json() as { task: { id: string } };
    const requestId = crypto.randomUUID();
    const input = { expectedRevision: 1, title: 'Updated' };
    expect((await api(store, `/tasks/${created.task.id}`, 'PATCH', input, requestId)).status).toBe(200);
    const retry = await api(store, `/tasks/${created.task.id}`, 'PATCH', input, requestId);
    expect(retry.status).toBe(200);
    expect((await retry.json() as { task: { revision: number } }).task.revision).toBe(2);
    expect((await api(store, `/tasks/${created.task.id}`, 'PATCH', { ...input, title: 'Different' }, requestId)).status).toBe(409);
  });

  it('rejects a write if its agent run ends while source validation is pending', async () => {
    const store = new WorkspaceStore(database().storage as never);
    let live = true;
    let resume!: () => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const request = new Request('http://office.internal/todo/tasks', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Follow up', sources: [{ type: 'property', id: 'property-1' }] }),
    });
    const pending = handleTodoRequest(request, guardedTodoStore(store, () => live), async () => { entered(); await gate; });
    await started;
    live = false;
    resume();
    expect((await pending).status).toBe(403);
    expect((await (await api(store, '/tasks')).json() as { tasks: unknown[] }).tasks).toHaveLength(0);
  });
});
